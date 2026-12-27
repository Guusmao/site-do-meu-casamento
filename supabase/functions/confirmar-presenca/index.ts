// supabase/functions/confirmar-presenca/index.ts
// Recebe { grupo_id, nomes: [{nome, vai}], whatsapp? }
// Valida contra a lista fechada, grava a confirmação, gera o token
// assinado do QR Code e chama a função enviar-ingresso (WhatsApp).
// O ingresso vai para o número digitado no site. Depois da primeira
// confirmação o número fica travado (só os noivos trocam, direto no banco).
// Também avisa os noivos pelo robô (função avisar-noivos).

import { createClient } from "npm:@supabase/supabase-js@2";
import { assinarToken } from "../_shared/qrToken.ts";
import { normalizarTelefone } from "../_shared/whatsapp.ts";

// Disponível no runtime das Edge Functions: mantém a tarefa viva depois da resposta
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const { grupo_id, nomes, whatsapp: whatsappDigitado } = await req.json();

    if (!grupo_id || !Array.isArray(nomes) || nomes.length === 0) {
      return new Response(JSON.stringify({ error: "Dados incompletos." }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // 1) Confere se o grupo existe e pega a quantidade máxima permitida
    const { data: grupo, error: erroGrupo } = await supabase
      .from("convidados_lista")
      .select("id, responsavel, quantidade_maxima, whatsapp, nomes")
      .eq("id", grupo_id)
      .single();

    if (erroGrupo || !grupo) {
      return new Response(JSON.stringify({ error: "Grupo não encontrado na lista de convidados." }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // 2) Regra de ouro: nunca pode confirmar mais gente do que o permitido
    const quantosVao = nomes.filter((n: any) => n.vai === true).length;
    if (nomes.length > grupo.quantidade_maxima || quantosVao > grupo.quantidade_maxima) {
      return new Response(
        JSON.stringify({ error: `Este grupo tem no máximo ${grupo.quantidade_maxima} convidados.` }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // 2b) Só valem os nomes da lista de convidados deste grupo, cada um uma vez.
    // O nome gravado é sempre o da lista (não o que veio do navegador).
    const nomesLista: string[] = Array.isArray(grupo.nomes) ? grupo.nomes : [];
    if (nomesLista.length > 0) {
      const porChave = new Map(nomesLista.map((n) => [chaveNome(n), n]));
      const vistos = new Set<string>();
      for (const n of nomes) {
        const chave = chaveNome(String(n?.nome ?? ""));
        if (!porChave.has(chave) || vistos.has(chave)) {
          return new Response(
            JSON.stringify({ error: "Só é possível confirmar os nomes que estão no convite." }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
        vistos.add(chave);
        n.nome = porChave.get(chave);
        n.vai = n.vai === true;
      }
    }

    // 3) Para onde vai o ingresso: o número digitado no site.
    // Depois da primeira confirmação o número fica travado: só os noivos trocam.
    // Assim ninguém refaz a confirmação de outro grupo para desviar o ingresso.
    const { data: anterior } = await supabase
      .from("confirmacoes")
      .select("whatsapp")
      .eq("grupo_id", grupo_id)
      .maybeSingle();
    const numeroTravado: string | null = anterior?.whatsapp ?? null;

    let whatsapp: string | null = null;
    if (whatsappDigitado) {
      whatsapp = normalizarTelefone(whatsappDigitado);
      if (!whatsapp) {
        return new Response(JSON.stringify({ error: "WhatsApp inválido. Escolha o país e digite com DDD, ex: (11) 98765-4321." }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }
    if (numeroTravado) {
      if (whatsapp && whatsapp !== numeroTravado) {
        return new Response(
          JSON.stringify({
            error: `Este convite já foi confirmado com o WhatsApp final ${numeroTravado.slice(-4)}. Para trocar o número, fale com os noivos.`,
          }),
          { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
      whatsapp = numeroTravado;
    }
    if (!whatsapp && quantosVao > 0) {
      return new Response(JSON.stringify({ error: "Digite seu WhatsApp para receber o convite." }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // 4) Cria/atualiza a confirmação (upsert por grupo_id, só 1 confirmação por grupo)
    const { data: confirmacao, error: erroUpsert } = await supabase
      .from("confirmacoes")
      .upsert(
        {
          grupo_id,
          whatsapp,
          nomes_confirmados: nomes,
          atualizado_em: new Date().toISOString(),
        },
        { onConflict: "grupo_id" }
      )
      .select()
      .single();

    if (erroUpsert) throw erroUpsert;

    // 5) Gera o token assinado do QR (só entra quem vier com vai:true)
    const qrSecret = Deno.env.get("QR_SECRET")!;
    const nomesVao = nomes.filter((n: any) => n.vai).map((n: any) => n.nome);

    const token = await assinarToken(
      {
        confirmacao_id: confirmacao.id,
        grupo_id,
        nomes: nomesVao,
        v: 1,
      },
      qrSecret
    );

    await supabase
      .from("confirmacoes")
      .update({ qr_token: token })
      .eq("id", confirmacao.id);

    // 6) Dispara o envio do ingresso pelo WhatsApp em segundo plano
    // (a resposta ao site não espera, e uma falha no envio não desfaz a confirmação)
    const enviarUrl = `${Deno.env.get("SUPABASE_URL")}/functions/v1/enviar-ingresso`;
    const envio = fetch(enviarUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
      },
      body: JSON.stringify({ confirmacao_id: confirmacao.id }),
    }).catch((e) => console.error("Falha ao chamar enviar-ingresso:", e));
    EdgeRuntime.waitUntil(envio);

    // 7) Avisa os noivos pelo robô (também em segundo plano)
    const aviso = fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/avisar-noivos`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
      },
      body: JSON.stringify({ confirmacao_id: confirmacao.id, atualizacao: Boolean(anterior) }),
    }).catch((e) => console.error("Falha ao chamar avisar-noivos:", e));
    EdgeRuntime.waitUntil(aviso);

    return new Response(
      JSON.stringify({
        ok: true,
        responsavel: grupo.responsavel,
        nomes_confirmados: nomesVao,
        whatsapp_final: whatsapp ? whatsapp.slice(-4) : null,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});

// Compara nomes sem diferenciar maiúsculas, acentos e espaços extras
function chaveNome(nome: string) {
  return nome.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

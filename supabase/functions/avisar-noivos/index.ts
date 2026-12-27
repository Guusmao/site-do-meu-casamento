// supabase/functions/avisar-noivos/index.ts
// Recebe { confirmacao_id, atualizacao? } e manda pelo robô (WAHA) um aviso
// para os noivos: quem confirmou, quem vai, quem não vai e o placar geral.
// Chamada em segundo plano pela confirmar-presenca, só com a service_role.
//
// Para quem vai o aviso: segredo "noivos_whatsapp" no Vault do Supabase,
// lido pela função config_noivos() (só service_role). Vários destinos
// separados por vírgula: número com DDI (5585999998888) ou chatId do WAHA
// (...@lid). Para incluir alguém, é só atualizar esse segredo no Vault.

import { createClient } from "npm:@supabase/supabase-js@2";
import { enviarTextoWaha } from "../_shared/waha.ts";

Deno.serve(async (req: Request) => {
  if (req.headers.get("Authorization") !== `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`) {
    return json({ error: "Não autorizado." }, 401);
  }

  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  try {
    const { confirmacao_id, atualizacao } = await req.json();

    const { data: destinosTexto } = await supabase.rpc("config_noivos");
    const destinos = String(destinosTexto ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (destinos.length === 0) return json({ ok: true, skip: "sem destinos" });

    const { data: conf, error } = await supabase
      .from("confirmacoes")
      .select("id, nomes_confirmados, whatsapp, convidados_lista(responsavel)")
      .eq("id", confirmacao_id)
      .single();
    if (error || !conf) throw error ?? new Error("Confirmação não encontrada");

    const nomes = (conf.nomes_confirmados as { nome: string; vai: boolean }[]) ?? [];
    const vao = nomes.filter((n) => n.vai).map((n) => n.nome);
    const naoVao = nomes.filter((n) => !n.vai).map((n) => n.nome);
    const grupo = (conf as any).convidados_lista?.responsavel ?? "Convite";

    // Placar geral
    const { data: todas } = await supabase.from("confirmacoes").select("nomes_confirmados");
    const { data: lista } = await supabase.from("convidados_lista").select("nomes");
    let pessoasVao = 0;
    let pessoasNaoVao = 0;
    for (const c of todas ?? []) {
      for (const n of (c.nomes_confirmados as any[]) ?? []) n.vai ? pessoasVao++ : pessoasNaoVao++;
    }
    const totalConvites = lista?.length ?? 0;
    const totalPessoas = (lista ?? []).reduce((s, g: any) => s + (Array.isArray(g.nomes) ? g.nomes.length : 0), 0);
    const respondidos = todas?.length ?? 0;

    const linhas = [
      `${atualizacao ? "🔄 *Confirmação atualizada*" : vao.length ? "✅ *Nova confirmação*" : "❌ *Não poderão ir*"}: ${grupo}`,
      "",
    ];
    if (vao.length) linhas.push(`Vão (${vao.length}): ${vao.join(", ")}`);
    if (naoVao.length) linhas.push(`Não vão (${naoVao.length}): ${naoVao.join(", ")}`);
    if (conf.whatsapp && vao.length) linhas.push(`Ingresso enviado para o WhatsApp final ${conf.whatsapp.slice(-4)}.`);
    linhas.push(
      "",
      `📊 Até agora: *${pessoasVao}* confirmados, ${pessoasNaoVao} não vão.`,
      `${respondidos} de ${totalConvites} convites responderam (${totalPessoas} convidados na lista).`
    );
    const texto = linhas.join("\n");

    const resultados: Record<string, string> = {};
    for (const d of destinos) {
      const rotulo = d.split("@")[0].slice(-4);
      try {
        await enviarTextoWaha(d, texto);
        resultados[rotulo] = "ok";
      } catch (e) {
        console.error("avisar-noivos: falha para", rotulo, e);
        resultados[rotulo] = String(e);
      }
    }
    return json({ ok: true, resultados });
  } catch (err) {
    console.error(err);
    return json({ error: String(err) }, 400);
  }
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

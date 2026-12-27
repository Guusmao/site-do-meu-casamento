-- Para quem o robô manda o aviso de cada confirmação (função avisar-noivos).
-- Os destinos ficam no Vault, segredo "noivos_whatsapp" (separados por vírgula:
-- número com DDI ou chatId do WAHA). Nunca no código. Para criar/trocar:
--   select vault.create_secret('<destinos>', 'noivos_whatsapp');
--   select vault.update_secret((select id from vault.secrets where name = 'noivos_whatsapp'), '<destinos>');
create or replace function public.config_noivos()
returns text
language sql
security definer
set search_path to ''
as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'noivos_whatsapp';
$$;

revoke all on function public.config_noivos() from public, anon, authenticated;
grant execute on function public.config_noivos() to service_role;

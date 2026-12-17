-- LGPD: escolha do cliente sobre receber ofertas (Gestão Smart + CheckSmart, mesmo banco).
-- Sem data em nenhuma das duas = nunca foi perguntado.
alter table public.customers
  add column if not exists marketing_opt_in_at      timestamptz,
  add column if not exists marketing_opt_out_at     timestamptz,
  add column if not exists marketing_consent_source text;

comment on column public.customers.marketing_opt_out_at is 'Cliente não quer ofertas: bloqueia aniversário e reativação e deve ficar fora das listas enviadas à Meta';

-- Traz as respostas do formulário a domicílio dadas antes desta migration (vale a mais recente)
with ultima as (
  select distinct on (customer_id)
         customer_id,
         (submitted_data->>'marketing_opt_in')::boolean as aceita,
         submitted_at
    from public.home_service_tokens
   where customer_id is not null
     and submitted_data ? 'marketing_opt_in'
   order by customer_id, submitted_at desc
)
update public.customers c
   set marketing_opt_in_at      = case when u.aceita then u.submitted_at end,
       marketing_opt_out_at     = case when u.aceita then null else u.submitted_at end,
       marketing_consent_source = 'formulario_domicilio'
  from ultima u
 where c.id = u.customer_id
   and c.marketing_consent_source is null;

notify pgrst, 'reload schema';

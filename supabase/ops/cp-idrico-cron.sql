-- Eseguire come postgres dopo il deploy dell'Edge Function e la verifica manuale.
-- Creare in Vault cp_idrico_project_ref e cp_idrico_cron_secret, quest'ultimo identico
-- al secret CP_IDRICO_CRON_SECRET della funzione. Il job resta in pausa finché enabled è false.
begin;
create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

alter table cp_idrico.runs add column if not exists source_request_id bigint;

create or replace function public.cp_idrico_fonte_avvia(p_run uuid) returns bigint
language plpgsql security definer set search_path = '' as $$
declare req bigint;
begin
  if not exists(select 1 from cp_idrico.settings where lease=p_run and lease_until>now()) then return null; end if;
  select source_request_id into req from cp_idrico.runs where id=p_run and status='running' for update;
  if not found or req is not null then return req; end if;
  req := net.http_get(url:='https://www.aicaonline.it/turni-idrici-2/', headers:='{"Accept":"text/html"}'::jsonb,timeout_milliseconds:=15000);
  update cp_idrico.runs set source_request_id=req where id=p_run;
  return req;
end $$;

create or replace function public.cp_idrico_fonte_leggi(p_run uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when h.id is null then null when h.status_code=200 and not coalesce(h.timed_out,false)
    and length(h.content) between 1 and 2500000
    and (select coalesce(bool_or(lower(e.value) like '%text/html%'),false) from jsonb_each_text(h.headers) e where lower(e.key)='content-type')
    then jsonb_build_object('html',h.content) else '{"failed":true}'::jsonb end
  from cp_idrico.runs r left join net._http_response h on h.id=r.source_request_id
  where r.id=p_run and r.status='running' and exists(select 1 from cp_idrico.settings where lease=p_run and lease_until>now());
$$;

revoke all on function public.cp_idrico_fonte_avvia(uuid), public.cp_idrico_fonte_leggi(uuid) from public, anon, authenticated;
grant execute on function public.cp_idrico_fonte_avvia(uuid), public.cp_idrico_fonte_leggi(uuid) to service_role;
notify pgrst, 'reload schema';

create table if not exists cp_idrico.cron_dispatch (
  singleton boolean primary key default true check(singleton),
  request_id bigint,
  dispatched_at timestamptz
);
insert into cp_idrico.cron_dispatch default values on conflict do nothing;
alter table cp_idrico.cron_dispatch enable row level security;
revoke all on cp_idrico.cron_dispatch from public, anon, authenticated;

create or replace function cp_idrico.dispatch() returns void
language plpgsql security definer set search_path = '' as $$
declare
  target text;
  secret text;
  last_id bigint;
  last_at timestamptz;
  last_status integer;
  last_timeout boolean;
  next_id bigint;
begin
  perform cp_idrico.expire_report_details();
  if not (select enabled from cp_idrico.settings) then return; end if;
  select request_id,dispatched_at into strict last_id,last_at from cp_idrico.cron_dispatch for update;
  if last_at > now()-interval '10 minutes' then return; end if;
  if last_id is not null then
    select status_code,timed_out into last_status,last_timeout from net._http_response where id=last_id;
    if (last_status is null or last_status >= 400 or last_timeout is true)
      and not exists(select 1 from cp_idrico.runs where started >= last_at) then
      insert into cp_idrico.alerts(key,kind,details)
        values('cron:'||date_trunc('day',now() at time zone 'Europe/Rome'),'cron_transport',
          jsonb_build_object('status',last_status,'timed_out',last_timeout))
        on conflict(key) do nothing;
    end if;
  end if;

  select decrypted_secret into target from vault.decrypted_secrets where name='cp_idrico_project_ref';
  select decrypted_secret into secret from vault.decrypted_secrets where name='cp_idrico_cron_secret';
  if target is null or target !~ '^[a-z0-9]{20}$' or secret is null or char_length(secret) < 32 then
    insert into cp_idrico.alerts(key,kind,details)
      values('cron_config:'||date_trunc('day',now() at time zone 'Europe/Rome'),'cron_configuration','{}')
      on conflict(key) do nothing;
    return;
  end if;

  next_id := net.http_post(
    url := 'https://'||target||'.supabase.co/functions/v1/cp-idrico',
    headers := jsonb_build_object('Content-Type','application/json','x-cp-cron',secret),
    body := '{"action":"sync"}'::jsonb,
    timeout_milliseconds := 120000
  );
  update cp_idrico.cron_dispatch set request_id=next_id,dispatched_at=now();
end
$$;
revoke all on function cp_idrico.dispatch() from public, anon, authenticated;

-- L'intervallo resta di due ore durante i cambi d'ora. Date, orari e indicatori usano Europe/Rome.
select cron.schedule('cp-idrico-sync', '17 */2 * * *', 'select cp_idrico.dispatch()');
commit;

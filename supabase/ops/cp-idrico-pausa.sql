-- Rollback operativo senza perdita di dati. Applicare prima di rimuovere i collegamenti frontend.
-- Ripristino: rieseguire cp-idrico-cron.sql e abilitare dal pannello dopo una prova manuale.
begin;
update cp_idrico.settings set enabled=false, notify_admin_email=false;
do $$
begin
  if to_regclass('cron.job') is not null then
    if exists(select 1 from cron.job where jobname='cp-idrico-sync') then
      perform cron.unschedule('cp-idrico-sync');
    end if;
  end if;
end
$$;
commit;

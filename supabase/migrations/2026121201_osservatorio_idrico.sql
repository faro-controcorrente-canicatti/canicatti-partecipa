begin;
set local lock_timeout = '4s';
set local statement_timeout = '60s';

create schema cp_idrico;
revoke all on schema cp_idrico from public, anon, authenticated;

create table cp_idrico.settings (
  singleton boolean primary key default true check (singleton),
  enabled boolean not null default false,
  public_visible boolean not null default false,
  notify_admin_email boolean not null default false,
  thresholds smallint[] not null default '{2,4,6,9}' check (
    array_dims(thresholds) = '[1:4]' and array_position(thresholds, null) is null
    and 0 <= thresholds[1] and thresholds[1] < thresholds[2]
    and thresholds[2] < thresholds[3] and thresholds[3] < thresholds[4] and thresholds[4] < 366
  ),
  alert_wait_days integer not null default 10 check (alert_wait_days between 1 and 365),
  alert_missing_count integer not null default 3 check (alert_missing_count between 2 and 1000),
  anchor_date date,
  anchor_signature text check (char_length(anchor_signature) between 1 and 400),
  check ((anchor_date is null) = (anchor_signature is null)),
  last_success timestamptz,
  calendar date[],
  signature text,
  date_basis text check (date_basis in ('source','verified_anchor','aica_today_rule','reused')),
  lease uuid,
  lease_until timestamptz
);
insert into cp_idrico.settings default values;

create table cp_idrico.runs (
  id uuid primary key default gen_random_uuid(),
  started timestamptz not null default now(),
  finished timestamptz,
  trigger text not null check (trigger in ('cron','admin')),
  status text not null default 'running' check (status in ('running','ok','failed')),
  error_code text check (char_length(error_code) <= 80),
  detail jsonb,
  source_url text not null default 'https://www.aicaonline.it/turni-idrici-2/'
);
create index cp_idrico_runs_started on cp_idrico.runs(started desc);

create table cp_idrico.reservoirs (
  id bigint generated always as identity primary key,
  key text not null unique check (char_length(key) between 1 and 140),
  label text not null check (char_length(label) between 1 and 140)
);

create table cp_idrico.zones (
  id uuid primary key default gen_random_uuid(),
  reservoir_id bigint not null references cp_idrico.reservoirs,
  number text not null check (char_length(number) between 1 and 40),
  label text not null check (char_length(label) between 1 and 180),
  streets text not null check (char_length(streets) <= 10000),
  last_seen timestamptz not null default now(),
  unique (reservoir_id, number)
);

create table cp_idrico.zone_streets (
  zone_id uuid not null references cp_idrico.zones,
  position integer not null check (position between 1 and 500),
  description text not null check (char_length(description) between 1 and 5000),
  primary key (zone_id, position)
);

create table cp_idrico.zone_revisions (
  id bigint generated always as identity primary key,
  zone_id uuid not null references cp_idrico.zones,
  reservoir_label text not null,
  label text not null,
  streets text not null,
  run_id uuid not null references cp_idrico.runs,
  changed_at timestamptz not null default now()
);
create index cp_idrico_zone_revisions_zone on cp_idrico.zone_revisions(zone_id,id desc);

create table cp_idrico.geography (
  zone_id uuid primary key references cp_idrico.zones,
  lat double precision check (lat between 37.20 and 37.55),
  lng double precision check (lng between 13.65 and 14.06),
  streets text check (char_length(streets) <= 10000),
  source text not null check (char_length(btrim(source)) between 1 and 400),
  check ((lat is null) = (lng is null))
);

create table cp_idrico.turns (
  zone_id uuid not null references cp_idrico.zones,
  date date not null,
  start time,
  "end" time,
  status text not null check (status in ('scheduled','postponed','cancelled','suspended','withdrawn','notice','unknown')),
  note text check (char_length(note) <= 2000),
  run_id uuid not null references cp_idrico.runs,
  primary key (zone_id, date)
);
create index cp_idrico_turns_date on cp_idrico.turns(date);

create table cp_idrico.turn_revisions (
  id bigint generated always as identity primary key,
  zone_id uuid not null references cp_idrico.zones,
  date date not null,
  start time,
  "end" time,
  status text not null,
  note text,
  run_id uuid not null references cp_idrico.runs,
  changed_at timestamptz not null default now()
);
create index cp_idrico_revisions_zone_date on cp_idrico.turn_revisions(zone_id, date, changed_at);

create table cp_idrico.coverage (
  zone_id uuid not null references cp_idrico.zones,
  date date not null,
  run_id uuid not null references cp_idrico.runs,
  primary key (zone_id, date)
);
create index cp_idrico_coverage_date on cp_idrico.coverage(date);

create table cp_idrico.confirmations (
  zone_id uuid not null references cp_idrico.zones,
  served_on date not null,
  source_url text not null check (source_url ~ '^https://www[.]aicaonline[.]it/'),
  confirmed_at timestamptz not null default now(),
  primary key (zone_id, served_on)
);

create table cp_idrico.reports (
  id uuid primary key default gen_random_uuid(),
  zone_id uuid not null references cp_idrico.zones,
  date date not null,
  time time,
  kind text not null check (kind in ('regular','missing','low_pressure','late','ended_early')),
  note text check (char_length(note) <= 500),
  created_at timestamptz not null default now(),
  review_status text not null default 'pending' check (review_status in ('pending','verified','rejected')),
  reviewed_at timestamptz
);
create index cp_idrico_reports_date on cp_idrico.reports(date desc, zone_id);
create index cp_idrico_reports_created on cp_idrico.reports(created_at desc);

create table cp_idrico.report_rate (
  happened timestamptz not null default now(),
  client_key text not null check (client_key ~ '^[0-9a-f]{64}$')
);
create index cp_idrico_report_rate_time on cp_idrico.report_rate(happened);
create index cp_idrico_report_rate_client on cp_idrico.report_rate(client_key, happened);

create table cp_idrico.audit (
  id bigint generated always as identity primary key,
  happened timestamptz not null default now(),
  actor uuid not null,
  action text not null,
  details jsonb not null
);

create table cp_idrico.alerts (
  key text primary key,
  created_at timestamptz not null default now(),
  kind text not null,
  zone_id uuid references cp_idrico.zones,
  details jsonb,
  mail_sent_at timestamptz,
  mail_attempted_at timestamptz,
  mail_attempts smallint not null default 0
);
create index cp_idrico_alert_date on cp_idrico.alerts(created_at desc);

do $$
declare item record;
begin
  for item in select tablename from pg_catalog.pg_tables where schemaname = 'cp_idrico' loop
    execute format('alter table cp_idrico.%I enable row level security', item.tablename);
    execute format('revoke all on cp_idrico.%I from public, anon, authenticated', item.tablename);
  end loop;
end
$$;

create function cp_idrico.admin_required() returns void
language plpgsql stable security invoker set search_path = '' as $$
begin
  if auth.uid() is distinct from '74b7a543-e730-4b67-9065-a05364f0ea50'::uuid
     or auth.jwt()->>'aal' is distinct from 'aal2' then
    raise exception 'Accesso amministrativo con secondo fattore richiesto' using errcode = '42501';
  end if;
end
$$;

create function cp_idrico.turn_json(p cp_idrico.turns) returns jsonb
language sql stable set search_path = '' as $$
  select case when p.zone_id is null then null else jsonb_build_object(
    'zone_id', p.zone_id, 'date', p.date, 'start', to_char(p.start,'HH24:MI'),
    'end', to_char(p."end",'HH24:MI'), 'status', p.status, 'note', p.note
  ) end
$$;

create function cp_idrico.zones_public(p_now timestamptz) returns setof jsonb
language sql stable set search_path = '' as $$
  with clock as (
    select (p_now at time zone 'Europe/Rome')::date as today, s.last_success
    from cp_idrico.settings s
  )
  select jsonb_build_object(
    'id', z.id, 'reservoir', r.label, 'number', z.number, 'label',z.label,
    'active', z.last_seen = clock.last_success,
    'streets', z.streets, 'street_override', g.streets, 'geometry_source', g.source,
    'lat',g.lat,'lng',g.lng,
    'scheduled_days', clock.today - past.date,
    'confirmed_days', clock.today - confirmation.served_on,
    'last_scheduled',cp_idrico.turn_json(past), 'next_scheduled',cp_idrico.turn_json(upcoming),
    'last_confirmed',confirmation.served_on,'confirmation_source',confirmation.source_url,
    'history_since', coverage.first,'covered_through', coverage.last,
    'interval_days', upcoming.date - past.date,
    'average_interval_days', intervals.average_days
  )
  from cp_idrico.zones z
  join cp_idrico.reservoirs r on r.id = z.reservoir_id
  left join cp_idrico.geography g on g.zone_id = z.id
  cross join clock
  left join lateral (
    select t.* from cp_idrico.turns t
    where t.zone_id = z.id and t.status = 'scheduled'
      and (t.date < clock.today or (t.date = clock.today and (t.date + t.start) at time zone 'Europe/Rome' <= p_now))
    order by t.date desc limit 1
  ) past on true
  left join lateral (
    select t.* from cp_idrico.turns t
    where t.zone_id = z.id and t.status = 'scheduled'
      and (t.date > clock.today or (t.date = clock.today and (t.start is null or (t.date + t.start) at time zone 'Europe/Rome' > p_now)))
    order by t.date limit 1
  ) upcoming on true
  left join lateral (
    select c.served_on, c.source_url from cp_idrico.confirmations c where c.zone_id = z.id
      and c.served_on <= clock.today order by c.served_on desc limit 1
  ) confirmation on true
  left join lateral (
    select min(c.date) as first, max(c.date) as last from cp_idrico.coverage c where c.zone_id = z.id
  ) coverage on true
  left join lateral (
    select round(avg(observed.date - observed.previous), 1) as average_days
    from (
      select t.date, lag(t.date) over (order by t.date) as previous from cp_idrico.turns t
      where t.zone_id = z.id and t.status = 'scheduled' and t.date <= past.date
    ) observed
    where not exists (
      select 1 from generate_series(1, observed.date - observed.previous - 1) as gap(day_offset)
      where not exists (
        select 1 from cp_idrico.coverage c where c.zone_id = z.id
          and c.date = observed.previous + gap.day_offset
      )
    )
  ) intervals on true
  order by r.label, lpad(z.number, 40, '0')
$$;

create function public.cp_idrico_pubblico(p_da date default null, p_a date default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  today date := (now() at time zone 'Europe/Rome')::date;
  start_day date := coalesce(p_da, today - 29);
  end_day date := coalesce(p_a, today + 14);
  opts cp_idrico.settings;
begin
  if not isfinite(start_day) or not isfinite(end_day) or end_day < start_day or end_day - start_day > 366 then
    raise exception 'Intervallo massimo di 367 giorni';
  end if;
  select * into strict opts from cp_idrico.settings;
  if not opts.public_visible and not coalesce(
    auth.uid() = '74b7a543-e730-4b67-9065-a05364f0ea50'::uuid and auth.jwt()->>'aal' = 'aal2', false
  ) then
    return jsonb_build_object('public_visible',false,'zones','[]'::jsonb,'turns','[]'::jsonb);
  end if;
  return jsonb_build_object(
    'public_visible',opts.public_visible,
    'as_of',today,
    'last_success',opts.last_success, 'date_basis',opts.date_basis, 'calendar',opts.calendar,
    'source','https://www.aicaonline.it/turni-idrici-2/',
    'stale',opts.last_success is null or opts.last_success < now() - interval '5 hours'
      or coalesce(opts.calendar[array_upper(opts.calendar, 1)] < today, true)
      or exists (select 1 from cp_idrico.runs where status = 'failed' and started > opts.last_success),
    'thresholds',opts.thresholds,
    'zones',coalesce((select jsonb_agg(zone) from cp_idrico.zones_public(now()) as zone),'[]'::jsonb),
    'turns',coalesce((select jsonb_agg(cp_idrico.turn_json(t) order by t.date, t.start)
      from cp_idrico.turns t where t.date between start_day and end_day),'[]'::jsonb),
    'revisions',coalesce((select jsonb_agg(jsonb_build_object(
        'zone_id',r.zone_id,'date',r.date,'start',to_char(r.start,'HH24:MI'),'end',to_char(r."end",'HH24:MI'),
        'status',r.status,'note',r.note,'changed_at',r.changed_at) order by r.date,r.id)
      from cp_idrico.turn_revisions r where r.date between start_day and end_day),'[]'::jsonb),
    'coverage',coalesce((select jsonb_agg(to_jsonb(c) - 'run_id' order by c.date)
      from cp_idrico.coverage c where c.date between start_day and end_day),'[]'::jsonb),
    'confirmations',coalesce((select jsonb_agg(to_jsonb(c) - 'confirmed_at' order by c.served_on)
      from cp_idrico.confirmations c where c.served_on between start_day and end_day),'[]'::jsonb),
    'reports',coalesce((select jsonb_agg(to_jsonb(r) order by r.date)
      from (select zone_id,date,kind,review_status,count(*) as count from cp_idrico.reports
        where date between start_day and end_day and review_status <> 'rejected'
        group by zone_id,date,kind,review_status) r),'[]'::jsonb)
  );
end
$$;

create function public.cp_idrico_admin_autorizza() returns boolean
language plpgsql stable security definer set search_path = '' as $$
begin
  perform cp_idrico.admin_required();
  return true;
end
$$;

create function public.cp_idrico_admin() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform cp_idrico.admin_required();
  return jsonb_build_object(
    'settings',(select to_jsonb(s) - 'lease' - 'lease_until' - 'singleton' from cp_idrico.settings s),
    'zones',coalesce((select jsonb_agg(z) from cp_idrico.zones_public(now()) z),'[]'::jsonb),
    'runs',coalesce((select jsonb_agg(to_jsonb(r) order by r.started desc)
      from (select * from cp_idrico.runs order by started desc limit 80) r),'[]'::jsonb),
    'reports',coalesce((select jsonb_agg(to_jsonb(r) order by r.created_at desc)
      from (select * from cp_idrico.reports order by created_at desc limit 100) r),'[]'::jsonb),
    'alerts',coalesce((select jsonb_agg(to_jsonb(a) order by a.created_at desc)
      from (select * from cp_idrico.alerts order by created_at desc limit 80) a),'[]'::jsonb),
    'audit',coalesce((select jsonb_agg(to_jsonb(a) order by a.id desc)
      from (select * from cp_idrico.audit order by id desc limit 80) a),'[]'::jsonb)
  );
end
$$;

create function public.cp_idrico_configura(p_settings jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare old_settings jsonb;
begin
  perform cp_idrico.admin_required();
  if p_settings is null or jsonb_typeof(p_settings) <> 'object' or
    (p_settings - array['enabled','public_visible','notify_admin_email','thresholds','alert_wait_days','alert_missing_count','anchor_date','anchor_signature']) <> '{}'::jsonb then
    raise exception 'Impostazioni non valide';
  end if;
  select to_jsonb(s) - 'lease' - 'lease_until' into old_settings from cp_idrico.settings s for update;
  if (p_settings ? 'anchor_date') <> (p_settings ? 'anchor_signature') then
    raise exception 'La data e la firma del calendario vanno impostate insieme';
  end if;
  update cp_idrico.settings s set
    enabled = coalesce((p_settings->>'enabled')::boolean, s.enabled),
    public_visible = coalesce((p_settings->>'public_visible')::boolean, s.public_visible),
    notify_admin_email = coalesce((p_settings->>'notify_admin_email')::boolean, s.notify_admin_email),
    thresholds = case when p_settings ? 'thresholds' then
      array(select jsonb_array_elements_text(p_settings->'thresholds')::smallint)
      else s.thresholds end,
    alert_wait_days = coalesce((p_settings->>'alert_wait_days')::integer,s.alert_wait_days),
    alert_missing_count = coalesce((p_settings->>'alert_missing_count')::integer,s.alert_missing_count),
    anchor_date = case when p_settings ? 'anchor_date' then (p_settings->>'anchor_date')::date else s.anchor_date end,
    anchor_signature = case when p_settings ? 'anchor_signature' then p_settings->>'anchor_signature' else s.anchor_signature end where singleton;
  insert into cp_idrico.audit(actor,action,details)
  values(auth.uid(),'settings',jsonb_build_object('old',old_settings,'changes',p_settings));
end
$$;

create function public.cp_idrico_geografia(p_zone uuid,p_lat float,p_lng float,p_streets text,p_source text) returns void
language plpgsql security definer set search_path = '' as $$
declare previous jsonb;
begin
  perform cp_idrico.admin_required();
  perform 1 from cp_idrico.zones where id = p_zone for update;
  if not found then raise exception 'Zona sconosciuta'; end if;
  select to_jsonb(g) into previous from cp_idrico.geography g where zone_id = p_zone;
  insert into cp_idrico.geography(zone_id,lat,lng,streets,source)
    values(p_zone,p_lat,p_lng,nullif(btrim(p_streets),''),btrim(p_source))
    on conflict(zone_id) do update set
      lat=excluded.lat,lng=excluded.lng,streets=excluded.streets,source=excluded.source;
  insert into cp_idrico.audit(actor,action,details)
  select auth.uid(),'geography',jsonb_build_object('old',previous,'new',to_jsonb(g))
  from cp_idrico.geography g where g.zone_id = p_zone;
end
$$;

create function public.cp_idrico_verifica(p_id uuid,p_status text) returns void
language plpgsql security definer set search_path = '' as $$
declare previous text;
begin
  perform cp_idrico.admin_required();
  if p_status is null or p_status not in ('verified','rejected') then raise exception 'Esito non valido'; end if;
  select review_status into previous from cp_idrico.reports where id = p_id for update;
  if not found then raise exception 'Segnalazione sconosciuta'; end if;
  update cp_idrico.reports set review_status=p_status, reviewed_at=now() where id=p_id;
  insert into cp_idrico.audit(actor,action,details)
  values(auth.uid(),'review',jsonb_build_object('id',p_id,'old',previous,'new',p_status));
end
$$;

create function public.cp_idrico_storico_admin(p_zone uuid, p_da date, p_a date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform cp_idrico.admin_required();
  if p_da is null or p_a is null or not isfinite(p_da) or not isfinite(p_a) or p_a-p_da not between 0 and 366 then
    raise exception 'Intervallo non valido';
  end if;
  return coalesce((select jsonb_agg(to_jsonb(r) order by r.date, r.id)
    from cp_idrico.turn_revisions r where r.zone_id=p_zone and r.date between p_da and p_a),'[]');
end
$$;

create function cp_idrico.expire_report_details() returns void
language sql volatile security invoker set search_path = '' as $$
  update cp_idrico.reports set note=null
  where note is not null and coalesce(reviewed_at,created_at) < now()-interval '12 months'
$$;

create function public.cp_idrico_inizia(p_trigger text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare opts cp_idrico.settings; new_id uuid;
begin
  select * into strict opts from cp_idrico.settings for update;
  if p_trigger = 'cron' and not opts.enabled then return jsonb_build_object('status','paused'); end if;
  if opts.lease_until > now() then return jsonb_build_object('status','busy'); end if;
  if exists (select 1 from cp_idrico.runs where started > now() - interval '90 seconds') then
    return jsonb_build_object('status','limited');
  end if;
  if opts.lease is not null then
    update cp_idrico.runs set finished=now(), status='failed', error_code='lease_expired' where id=opts.lease;
  end if;
  perform cp_idrico.expire_report_details();
  insert into cp_idrico.runs(trigger) values (p_trigger) returning id into new_id;
  update cp_idrico.settings set lease=new_id,lease_until=now()+interval '3 minutes' where singleton;
  return jsonb_build_object('status','running','run_id',new_id,
    'previous',case when opts.calendar is null then null else jsonb_build_object(
      'calendar',opts.calendar,'signature',opts.signature,'dateBasis',opts.date_basis,
      'last_seen',(opts.last_success at time zone 'Europe/Rome')::date) end,
    'anchor_date',opts.anchor_date,'anchor_signature',opts.anchor_signature);
end
$$;

create function public.cp_idrico_fallita(p_run uuid,p_error text,p_detail jsonb default null) returns void
language plpgsql security definer set search_path = '' as $$
declare opts cp_idrico.settings; alert_key text;
begin
  select * into strict opts from cp_idrico.settings for update;
  if opts.lease is distinct from p_run then return; end if;
  update cp_idrico.runs set status='failed', finished=now(), error_code=p_error, detail=p_detail where id=p_run;
  update cp_idrico.settings set lease=null,lease_until=null where singleton;
  if p_error in ('source_structure','ambiguous_calendar','anchor_mismatch','source_incomplete','stale_calendar') or
    (opts.last_success < now()-interval '6 hours' or
      (opts.last_success is null and exists (select 1 from cp_idrico.runs where started < now()-interval '6 hours'))) then
    alert_key := p_error || ':' || coalesce(opts.last_success::text,'initial');
    insert into cp_idrico.alerts(key,kind,details)
      values(alert_key,p_error,jsonb_build_object('run_id',p_run))
      on conflict (key) do nothing;
  end if;
end
$$;

create function public.cp_idrico_importa(p_run uuid,p_calendar date[],p_signature text,p_date_basis text,p_zones jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  opts cp_idrico.settings;
  batch_zone jsonb;
  batch_turn jsonb;
  reservoir_key text;
  new_reservoir bigint;
  new_zone uuid;
  removed_count integer;
  previous_count integer;
  previous_zone cp_idrico.zone_revisions;
  staged cp_idrico.turns;
  changed cp_idrico.turns;
  seen uuid[] := '{}';
  seen_dates date[];
  zone_calendar date[];
  total_changes integer := 0;
  number_of_days integer := cardinality(p_calendar);
begin
  select * into strict opts from cp_idrico.settings for update;
  if opts.lease is distinct from p_run or opts.lease_until <= now() then
    raise exception 'Sincronizzazione scaduta';
  end if;
  if number_of_days is null or number_of_days not between 2 and 21 or
     p_signature is null or char_length(p_signature) not between 1 and 400
     or p_date_basis is null or p_date_basis not in ('source','verified_anchor','aica_today_rule','reused')
     or p_zones is null or jsonb_typeof(p_zones) <> 'array' or jsonb_array_length(p_zones) not between 1 and 500 then
    raise exception 'Acquisizione incompleta';
  end if;
  if opts.calendar is not null and p_calendar[1] < opts.calendar[1] then
    return jsonb_build_object('status','failed','error','calendar_regression');
  end if;
  select count(*) into previous_count from cp_idrico.zones where last_seen=opts.last_success;
  if previous_count >= 5 and jsonb_array_length(p_zones) * 4 < previous_count * 3 and
      p_date_basis <> 'verified_anchor' then
    return jsonb_build_object('status','failed','error','source_incomplete',
      'detail',jsonb_build_object('signature',p_signature,'zones',jsonb_array_length(p_zones),'previous_zones',previous_count));
  end if;
  for i in 1..number_of_days loop
    if p_calendar[i] is null or not isfinite(p_calendar[i]) or p_calendar[i] <> p_calendar[1]+(i-1) then
      raise exception 'Calendario non consecutivo';
    end if;
  end loop;

  for batch_zone in select value from jsonb_array_elements(p_zones) loop
    reservoir_key := regexp_replace(lower(translate(batch_zone->>'reservoir','àèéìòù','aeeiou')), '[^a-z0-9]+',' ','g');
    insert into cp_idrico.reservoirs(key,label)
      values(btrim(reservoir_key),batch_zone->>'reservoir')
      on conflict(key) do update set label=excluded.label
      returning id into new_reservoir;
    insert into cp_idrico.zones(reservoir_id,number,label,streets)
      values(new_reservoir,batch_zone->>'number',batch_zone->>'label',batch_zone->>'streets')
      on conflict (reservoir_id,number) do update set
        label=excluded.label,streets=excluded.streets,last_seen=now()
      returning id into new_zone;
    if new_zone = any(seen) then raise exception 'Zona duplicata'; end if;
    seen := array_append(seen,new_zone);

    select * into previous_zone from cp_idrico.zone_revisions
    where zone_id=new_zone order by id desc limit 1;
    if not found or (previous_zone.reservoir_label,previous_zone.label,previous_zone.streets)
        is distinct from (batch_zone->>'reservoir',batch_zone->>'label',batch_zone->>'streets') then
      insert into cp_idrico.zone_revisions(zone_id,reservoir_label,label,streets,run_id)
        values(new_zone,batch_zone->>'reservoir',batch_zone->>'label',batch_zone->>'streets',p_run);
      if jsonb_typeof(batch_zone->'street_list')='array' then
        delete from cp_idrico.zone_streets where zone_id=new_zone;
        insert into cp_idrico.zone_streets(zone_id,position,description)
          select new_zone, position, description
          from jsonb_array_elements_text(batch_zone->'street_list') with ordinality as list(description,position);
      end if;
    end if;

    zone_calendar := case when batch_zone ? 'calendar' then
      array(select jsonb_array_elements_text(batch_zone->'calendar')::date) else p_calendar end;
    if cardinality(zone_calendar) < 2 or not (p_calendar @> zone_calendar) then
      raise exception 'Calendario di zona non valido';
    end if;
    insert into cp_idrico.coverage(zone_id,date,run_id)
      select new_zone,d,p_run from unnest(zone_calendar) d on conflict(zone_id,date) do nothing;

    seen_dates := '{}';
    if jsonb_typeof(batch_zone->'turns') is distinct from 'array' then raise exception 'Turni mancanti'; end if;
    for batch_turn in select value from jsonb_array_elements(batch_zone->'turns') loop
      staged.date := (batch_turn->>'date')::date;
      if staged.date is null or not staged.date = any(zone_calendar) or staged.date = any(seen_dates) then
        raise exception 'Data duplicata o fuori calendario';
      end if;
      seen_dates := array_append(seen_dates, staged.date);
      staged.start := (batch_turn->>'start')::time;
      staged."end" := (batch_turn->>'end')::time;
      staged.status := batch_turn->>'status';
      staged.note := batch_turn->>'note';
      insert into cp_idrico.turns as previous(zone_id,date,start,"end",status,note,run_id)
        values(new_zone,staged.date,staged.start,staged."end",staged.status,staged.note,p_run)
        on conflict(zone_id,date) do update set
          start=excluded.start,"end"=excluded."end",status=excluded.status,note=excluded.note,run_id=excluded.run_id
        where (previous.start,previous."end",previous.status,previous.note)
          is distinct from (excluded.start,excluded."end",excluded.status,excluded.note)
        returning * into changed;
      if found then
        insert into cp_idrico.turn_revisions(zone_id,date,start,"end",status,note,run_id)
          values(changed.zone_id,changed.date,changed.start,changed."end",changed.status,changed.note,p_run);
        if changed.status in ('postponed','cancelled','suspended') then
          insert into cp_idrico.alerts(key,kind,zone_id,details)
            values(changed.zone_id||':'||changed.date||':'||changed.status,changed.status,changed.zone_id,
              jsonb_build_object('date',changed.date,'run_id',p_run)) on conflict(key) do nothing;
        end if;
        total_changes := total_changes + 1;
      end if;
    end loop;

    with removed as (
      update cp_idrico.turns t set status='withdrawn',note=null,run_id=p_run
      where t.zone_id=new_zone and t.date=any(zone_calendar) and not t.date=any(seen_dates)
        and t.status <> 'withdrawn'
      returning *
    )
    insert into cp_idrico.turn_revisions(zone_id,date,start,"end",status,note,run_id)
      select zone_id,date,start,"end",status,note,run_id from removed;
    get diagnostics removed_count = row_count;
    total_changes := total_changes + removed_count;
  end loop;

  update cp_idrico.settings set calendar=p_calendar,signature=p_signature,date_basis=p_date_basis,last_success=now(),
    lease=null,lease_until=null,
    anchor_date=case when anchor_signature=p_signature and anchor_date=p_calendar[1] then null else anchor_date end,
    anchor_signature=case when anchor_signature=p_signature and anchor_date=p_calendar[1] then null else anchor_signature end where singleton;
  update cp_idrico.runs set status='ok',finished=now(),
    detail=jsonb_build_object('zones',cardinality(seen),'changes',total_changes,'calendar',p_calendar,'date_basis',p_date_basis)
    where id=p_run;
  insert into cp_idrico.alerts(key,kind,zone_id,details)
    select 'wait:'||(z->>'id')||':'||(z->'last_scheduled'->>'date')||':'||opts.alert_wait_days,
      'long_wait',(z->>'id')::uuid,jsonb_build_object('days',z->'scheduled_days','threshold',opts.alert_wait_days)
    from cp_idrico.zones_public(now()) z where (z->>'active')::boolean
      and (z->>'scheduled_days')::integer >= opts.alert_wait_days
    on conflict (key) do nothing;
  return jsonb_build_object('status','ok','zones',cardinality(seen),'changes',total_changes);
end
$$;

create function public.cp_idrico_segnala(p_key text,p_zone uuid,p_date date,p_time time,p_kind text,p_note text) returns text
language plpgsql security definer set search_path = '' as $$
declare
  today date := (now() at time zone 'Europe/Rome')::date;
  alert_count integer;
  threshold integer;
begin
  if not (select public_visible from cp_idrico.settings) then return 'invalid'; end if;
  if p_key is null or p_key !~ '^[0-9a-f]{64}$' or p_date is null
    or p_date not between today-30 and today
    or (p_date=today and (p_date+p_time) at time zone 'Europe/Rome' > now())
    or p_kind is null or p_kind not in ('regular','missing','low_pressure','late','ended_early')
    or char_length(coalesce(p_note,'')) > 500 or p_zone is null
    or not exists(select 1 from cp_idrico.zones where id=p_zone) then
    return 'invalid';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(61212, 731);
  delete from cp_idrico.report_rate where happened < now()-interval '48 hours';
  if (select count(*) from cp_idrico.report_rate where happened > now()-interval '1 hour') >= 120
    or (select count(*) from cp_idrico.report_rate where client_key=p_key and happened > now()-interval '1 hour') >= 4
    or (select count(*) from cp_idrico.report_rate where client_key=p_key and happened > now()-interval '24 hours') >= 10 then
    return 'limited';
  end if;
  insert into cp_idrico.report_rate(client_key) values(p_key);
  insert into cp_idrico.reports(zone_id,date,time,kind,note)
    values(p_zone,p_date,p_time,p_kind,nullif(btrim(p_note),''));
  if p_kind = 'missing' then
    select alert_missing_count into strict threshold from cp_idrico.settings;
    select count(*) into alert_count from cp_idrico.reports
      where zone_id=p_zone and date=p_date and kind='missing' and review_status <> 'rejected';
    if alert_count >= threshold then
      insert into cp_idrico.alerts(key,kind,zone_id,details)
        values('reports:'||p_zone||':'||p_date,'reported_missing',p_zone,
          jsonb_build_object('date',p_date,'count',alert_count)) on conflict(key) do nothing;
    end if;
  end if;
  return 'ok';
end
$$;

create function public.cp_idrico_email_da_inviare() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare payload jsonb;
begin
  if not (select notify_admin_email from cp_idrico.settings) then return '[]'::jsonb; end if;
  with selected as (
    select key from cp_idrico.alerts
    where mail_sent_at is null and mail_attempts < 7
      and (mail_attempted_at is null or mail_attempted_at < now() - interval '100 minutes')
      and created_at >= now() - interval '23 hours'
    order by created_at, key limit 6 for update skip locked
  ), claimed as (
    update cp_idrico.alerts a set mail_attempted_at=now(), mail_attempts=mail_attempts+1
    from selected s where a.key=s.key
    returning a.key,a.kind,a.zone_id,a.details,a.created_at
  )
  select coalesce(jsonb_agg(to_jsonb(c) || jsonb_build_object('zone_label', z.label, 'reservoir', r.label)), '[]'::jsonb)
  into payload from claimed c
    left join cp_idrico.zones z on z.id=c.zone_id
    left join cp_idrico.reservoirs r on r.id=z.reservoir_id;
  return payload;
end
$$;

create function public.cp_idrico_email_inviata(p_key text) returns void
language sql security definer set search_path = '' as $$
  update cp_idrico.alerts set mail_sent_at=now() where key=p_key and mail_sent_at is null
$$;

revoke all on function public.cp_idrico_email_da_inviare(),public.cp_idrico_email_inviata(text)
  from public, anon, authenticated;
grant execute on function public.cp_idrico_email_da_inviare(),public.cp_idrico_email_inviata(text) to service_role;
revoke all on all functions in schema cp_idrico from public, anon, authenticated;
revoke all on function public.cp_idrico_pubblico(date,date) from public, anon, authenticated;
grant execute on function public.cp_idrico_pubblico(date,date) to anon, authenticated;
revoke all on function public.cp_idrico_admin(), public.cp_idrico_admin_autorizza(), public.cp_idrico_configura(jsonb),
  public.cp_idrico_geografia(uuid,float,float,text,text), public.cp_idrico_verifica(uuid,text),
  public.cp_idrico_storico_admin(uuid,date,date) from public, anon, authenticated;
grant execute on function public.cp_idrico_admin(), public.cp_idrico_admin_autorizza(), public.cp_idrico_configura(jsonb),
  public.cp_idrico_geografia(uuid,float,float,text,text), public.cp_idrico_verifica(uuid,text),
  public.cp_idrico_storico_admin(uuid,date,date) to authenticated;
revoke all on function public.cp_idrico_inizia(text),public.cp_idrico_fallita(uuid,text,jsonb),
  public.cp_idrico_importa(uuid,date[],text,text,jsonb),public.cp_idrico_segnala(text,uuid,date,time,text,text)
  from public, anon, authenticated;
grant execute on function public.cp_idrico_inizia(text),public.cp_idrico_fallita(uuid,text,jsonb),
  public.cp_idrico_importa(uuid,date[],text,text,jsonb),public.cp_idrico_segnala(text,uuid,date,time,text,text)
  to service_role;
notify pgrst, 'reload schema';
commit;

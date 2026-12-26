import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const fixture = process.env.AICA_FIXTURE;
const ownerId = "74b7a543-e730-4b67-9065-a05364f0ea50";
const origin = "https://canicattipartecipa.it";
const cronSecret = "ci-only-cron-shared-secret-at-least-32";
const adminToken = "Bearer ci-admin-session";

test("Osservatorio Idrico: Edge, acquisizione reale e autorizzazioni PostgreSQL", { skip: !fixture }, async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    create function auth.jwt() returns jsonb language sql stable as $$
      select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
    $$;
    grant usage on schema auth to anon,authenticated,service_role;
  `);
  const migration = new URL("../migrations/2026121201_osservatorio_idrico.sql", import.meta.url);
  await db.exec(await readFile(migration, "utf8"));

  async function value(sql, params = []) {
    const { rows } = await db.query(sql, params);
    return rows[0]?.value;
  }
  async function authorize(aal) {
    await db.exec(`
      set role authenticated;
      select set_config('request.jwt.claim.sub', '${ownerId}', false);
      select set_config('request.jwt.claims', '{"aal":"${aal}"}', false);
    `);
  }
  await db.exec("set role anon");
  assert.deepEqual((await value("select public.cp_idrico_pubblico() as value")).zones, []);
  await assert.rejects(() => db.query("select public.cp_idrico_admin()"), { code: "42501" });
  await assert.rejects(() => db.query("select public.cp_idrico_inizia('admin')"), { code: "42501" });
  await assert.rejects(() => db.query("select * from cp_idrico.reports"), { code: "42501" });
  await assert.rejects(() => db.query("select public.cp_idrico_email_da_inviare()"), { code: "42501" });
  await db.exec("reset role");
  await authorize("aal1");
  await assert.rejects(() => db.query("select public.cp_idrico_admin()"), { code: "42501" });
  await db.exec("reset role");
  await authorize("aal2");
  assert.equal((await value("select public.cp_idrico_admin() as value")).settings.enabled, false);
  await db.exec("reset role");

  const originalFetch = globalThis.fetch;
  const originalDeno = globalThis.Deno;
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.Deno = originalDeno;
  });
  const aica = await readFile(fixture, "utf8");
  const properties = new Map([
    ["SUPABASE_URL", "https://test-db.invalid"],
    ["SUPABASE_SERVICE_ROLE_KEY", "ci-test-service-key"],
    ["SUPABASE_ANON_KEY", "ci-test-anon-key"],
    ["CP_IDRICO_CRON_SECRET", cronSecret],
    ["CP_IDRICO_REPORT_SECRET", "ci-report-rate-limiting-key-of-32-characters"],
  ]);
  let handler;
  globalThis.Deno = { env: { get: key => properties.get(key) }, serve: value => { handler = value; } };
  const endpoints = new Map([
    ["cp_idrico_inizia", [["p_trigger", "text"]]],
    ["cp_idrico_importa", [["p_run", "uuid"], ["p_calendar", "date[]"], ["p_signature", "text"],
      ["p_date_basis", "text"], ["p_zones", "jsonb"]]],
    ["cp_idrico_fallita", [["p_run", "uuid"], ["p_error", "text"], ["p_detail", "jsonb"]]],
    ["cp_idrico_segnala", [["p_key", "text"], ["p_zone", "uuid"], ["p_date", "date"],
      ["p_time", "time"], ["p_kind", "text"], ["p_note", "text"]]],
    ["cp_idrico_admin_autorizza", []],
    ["cp_idrico_email_da_inviare", []],
    ["cp_idrico_email_inviata", [["p_key", "text"]]],
  ]);
  let source = aica;
  let sourceCalls = 0;
  globalThis.fetch = async (target, options) => {
    const url = new URL(target);
    if (url.hostname === "www.aicaonline.it") {
      sourceCalls++;
      assert.equal(url.pathname, "/turni-idrici-2/");
      return new Response(source, { headers: { "content-type": "text/html" } });
    }
    assert.equal(url.hostname, "test-db.invalid");
    const name = url.pathname.split("/").at(-1);
    const parameters = endpoints.get(name);
    assert.ok(parameters, "RPC riconosciuta");
    const body = JSON.parse(options.body);
    const key = options.headers.apikey;
    const values = parameters.map(([arg, type]) =>
      type === "jsonb" && body[arg] !== null ? JSON.stringify(body[arg]) : body[arg]);
    const argumentsSql = parameters.map(([, type], index) => "$" + (index + 1) + "::" + type).join(",");
    try {
      if (key === "ci-test-anon-key") {
        assert.equal(name, "cp_idrico_admin_autorizza");
        await authorize(options.headers.Authorization === adminToken ? "aal2" : "aal1");
      } else {
        assert.equal(key, "ci-test-service-key");
        await db.exec("set role service_role");
      }
      const result = await value("select public." + name + "(" + argumentsSql + ") as value", values);
      return result == null ? new Response(null, { status: 204 }) : Response.json(result);
    } catch (error) {
      if (error.code === "42501") return Response.json({}, { status: 403 });
      throw error;
    } finally {
      await db.exec("reset role");
    }
  };
  await import("../functions/cp-idrico/index.ts");
  function request(body, headers = {}) {
    return handler(new Request("https://test-db.invalid/functions/v1/cp-idrico", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }));
  }
  function manual() {
    return request({ action: "sync" }, { origin, authorization: adminToken });
  }
  async function advanceRateWindow() {
    await db.exec("update cp_idrico.runs set started=now()-interval '10 minutes' where started > now()-interval '10 minutes'");
  }

  assert.equal((await request({ action: "sync" }, { "x-cp-cron": "errato" })).status, 403);
  assert.equal((await request({ action: "sync" }, { origin, authorization: "Bearer ci-aal1" })).status, 403);
  assert.equal((await (await request({ action: "sync" }, { "x-cp-cron": cronSecret })).json()).status, "paused");
  assert.equal(sourceCalls, 0);

  // L'ancoraggio riproduce le caratteristiche del campione ufficiale anche se il test
  // viene eseguito in un altro periodo. I valori sono impostati solo nel DB usa e getta.
  await authorize("aal2");
  await db.query("select public.cp_idrico_configura($1::jsonb)", [JSON.stringify({
    public_visible: true,
    anchor_date: process.env.AICA_FIXTURE_START || "2026-12-06",
    anchor_signature: process.env.AICA_FIXTURE_SIGNATURE || "0:6,1:7,2:8,3:9,4:10,5:11,6:12,0:13",
  })]);
  await db.exec("reset role");
  let response = await manual();
  assert.equal(response.status, 200);
  let result = await response.json();
  assert.equal(result.zones, 29);
  assert.equal(result.changes, 32);
  assert.equal(sourceCalls, 1);
  assert.equal(await value("select count(*)::int as value from cp_idrico.zone_streets") > 100, true);

  const firstView = await value("select public.cp_idrico_pubblico('2026-12-06','2026-12-13') as value");
  assert.equal(firstView.zones.length, 29);
  assert.equal(firstView.turns.filter(turn => turn.status === "scheduled").length, 30);
  assert.equal(firstView.turns.filter(turn => turn.status === "notice").length, 2);
  assert.deepEqual(firstView.confirmations, []);
  assert.ok(firstView.zones.every(zone => zone.confirmed_days === null && zone.last_confirmed === null));

  const firstTurn = firstView.turns.find(turn => turn.status === "scheduled");
  const zoneId = firstTurn.zone_id;
  assert.ok(firstView.coverage.some(c => c.zone_id === zoneId && c.date === firstTurn.date));
  assert.ok(firstView.zones.every(zone => zone.active && zone.history_since === "2026-12-06"));

  // Nello storico le note e i cambi restano a disposizione, e la stessa acquisizione non duplica.
  const snapshot = await value("select count(*)::int as value from cp_idrico.turn_revisions");
  const leaseRate = await value("select public.cp_idrico_inizia('admin') as value");
  assert.equal(leaseRate.status, "limited");
  await advanceRateWindow();
  const lease = await value("select public.cp_idrico_inizia('admin') as value");
  assert.equal(lease.status, "running");
  assert.equal((await value("select public.cp_idrico_inizia('admin') as value")).status, "busy");
  const { parseAica } = await import("../functions/cp-idrico/aica.mjs");
  const data = parseAica(aica, {
    today: "2026-12-12",
    anchorStart: "2026-12-06",
    anchorSignature: lease.previous.signature,
  });
  const payload = data.zones.map(zone => ({ ...zone, streets: zone.streets.join(", ") }));
  const importSql = "select public.cp_idrico_importa($1,$2,$3,$4,$5::jsonb) as value";
  result = await value(importSql, [lease.run_id, data.calendar, data.signature, data.dateBasis, JSON.stringify(payload)]);
  assert.equal(result.changes, 0);
  assert.equal(await value("select count(*)::int as value from cp_idrico.turn_revisions"), snapshot);

  await advanceRateWindow();
  const modifiedLease = await value("select public.cp_idrico_inizia('admin') as value");
  const modifiedZone = payload.find(zone => zone.turns.some(turn => turn.status === "scheduled"));
  const changedTurn = modifiedZone.turns.find(turn => turn.status === "scheduled");
  changedTurn.status = "cancelled";
  changedTurn.note = "Cancellazione: fixture di test";
  result = await value(importSql, [modifiedLease.run_id, data.calendar, data.signature, data.dateBasis, JSON.stringify(payload)]);
  assert.equal(result.changes, 1);
  assert.equal(await value("select count(*)::int as value from cp_idrico.turn_revisions"), snapshot + 1);

  await advanceRateWindow();
  source = "<html><title>Sito temporaneamente incompleto</title></html>";
  response = await manual();
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "source_structure");
  let publicView = await value("select public.cp_idrico_pubblico('2026-12-06','2026-12-13') as value");
  assert.equal(publicView.zones.length, 29);
  assert.equal(publicView.stale, true);
  assert.equal(publicView.turns.filter(turn => turn.status === "cancelled").length, 1);
  assert.deepEqual(publicView.revisions.filter(turn => turn.zone_id === zoneId && turn.date === firstTurn.date)
    .map(turn => turn.status), ["scheduled","cancelled"]);

  await authorize("aal2");
  const admin = await value("select public.cp_idrico_admin() as value");
  assert.ok(admin.runs.some(run => run.error_code === "source_structure"));
  assert.ok(admin.alerts.some(alert => alert.kind === "cancelled"));
  assert.ok(admin.alerts.some(alert => alert.kind === "source_structure"));
  assert.ok(admin.audit.some(action => action.action === "settings"));
  await db.exec("reset role");

  const today = await value("select to_char(now() at time zone 'Europe/Rome','YYYY-MM-DD') as value");
  const report = { action: "report", zone_id: zoneId, date: today, kind: "missing", note: "Nota privata del test" };
  assert.equal((await request(report, { "cf-connecting-ip": "203.0.113.8" })).status, 400);
  const citizen = { origin, "cf-connecting-ip": "203.0.113.8" };
  assert.equal((await request({ ...report, website: "test spam" }, citizen)).status, 200);
  assert.equal(await value("select count(*)::int as value from cp_idrico.reports"), 0);
  for (let hit = 0; hit < 4; hit++) assert.equal((await request(report, citizen)).status, 200);
  assert.equal((await request(report, citizen)).status, 429);
  publicView = await value("select public.cp_idrico_pubblico($1,$1) as value", [today]);
  assert.equal(publicView.reports[0].count, 4);
  assert.equal(publicView.reports[0].review_status, "pending");
  assert.ok(!JSON.stringify(publicView).includes("Nota privata"));

  await authorize("aal2");
  await db.query("select public.cp_idrico_configura($1::jsonb)", [{ public_visible: false }]);
  assert.equal((await value("select public.cp_idrico_pubblico() as value")).zones.length, 29);
  await db.exec("reset role");
  await db.exec("set role anon; reset request.jwt.claim.sub; reset request.jwt.claims");
  assert.deepEqual(await value("select public.cp_idrico_pubblico() as value"), {
    public_visible: false, zones: [], turns: [],
  });
  await db.exec("reset role");
  assert.equal((await request(report, citizen)).status, 400);

  const reportId = await value("select id as value from cp_idrico.reports limit 1");
  await authorize("aal2");
  await db.query("select public.cp_idrico_verifica($1,'verified')", [reportId]);
  await db.exec("reset role");
  await db.query("update cp_idrico.reports set created_at=now()-interval '13 months', reviewed_at=now()-interval '13 months' where id=$1", [reportId]);
  await db.exec("select cp_idrico.expire_report_details()");
  assert.equal(await value("select note as value from cp_idrico.reports where id=$1", [reportId]), null);
  assert.equal(await value("select review_status as value from cp_idrico.reports where id=$1", [reportId]), "verified");
  // Gli orari AICA sono ore civili di Roma. Nell'ora duplicata di ottobre si usa
  // l'occorrenza standard di PostgreSQL, evitando che il contatore torni indietro.
  await db.query(`
    insert into cp_idrico.turns(zone_id,date,start,status,run_id)
    values ($1,'2026-03-29','02:30','scheduled',$2),
           ($1,'2026-10-25','02:30','scheduled',$2),
           ($1,'2026-10-26','08:00','postponed',$2)
  `, [zoneId, modifiedLease.run_id]);
  const zoneAt = timestamp => value(`
    select jsonb_path_query_first(jsonb_agg(z),'$[*] ? (@.id == $id)',jsonb_build_object('id',$1::text)) as value
    from cp_idrico.zones_public($2::timestamptz) z
  `, [zoneId, timestamp]);
  assert.equal((await zoneAt("2026-03-29T01:20:00Z")).next_scheduled.date, "2026-03-29");
  assert.equal((await zoneAt("2026-03-29T01:40:00Z")).last_scheduled.date, "2026-03-29");
  assert.equal((await zoneAt("2026-10-25T00:45:00Z")).next_scheduled.date, "2026-10-25");
  assert.equal((await zoneAt("2026-10-25T01:35:00Z")).last_scheduled.date, "2026-10-25");
  assert.equal((await zoneAt("2026-10-26T14:00:00Z")).scheduled_days, 1);

  // Simula le sole estensioni gestite. Verifica il comando SQL, la frequenza e il
  // controllo delle risposte, senza effettuare chiamate HTTP o attivare un job vivo.
  await db.exec(`
    create schema cron;
    create schema net;
    create schema vault;
    create table cron.job(jobname text primary key, schedule text, command text);
    create function cron.schedule(text,text,text) returns bigint language sql as $$
      insert into cron.job values($1,$2,$3) returning 1::bigint
    $$;
    create function cron.unschedule(text) returns boolean language sql as $$
      delete from cron.job where jobname=$1 returning true
    $$;
    create table net._http_response(id bigint,status_code integer,timed_out boolean,headers jsonb,content text);
    create table net.requests(id bigint generated always as identity, url text, body jsonb, headers jsonb, timeout integer);
    create function net.http_post(url text,body jsonb,headers jsonb,timeout_milliseconds integer)
      returns bigint language sql as $$
        insert into net.requests(url,body,headers,timeout) values($1,$2,$3,$4) returning id
      $$;
    create table vault.decrypted_secrets(name text,decrypted_secret text);
  `);
  const cron = new URL("../ops/cp-idrico-cron.sql", import.meta.url);
  await db.exec((await readFile(cron, "utf8")).replace(/^create extension.*;$/gm, ""));
  assert.equal(await value("select schedule as value from cron.job"), "17 */2 * * *");
  await db.exec("select cp_idrico.dispatch()");
  assert.equal(await value("select count(*)::int as value from net.requests"), 0);
  await db.exec("update cp_idrico.settings set enabled=true");
  await db.exec("select cp_idrico.dispatch()");
  assert.ok(await value("select exists(select 1 from cp_idrico.alerts where kind='cron_configuration') as value"));
  await db.query("insert into vault.decrypted_secrets values('cp_idrico_project_ref','abcdefghijklmnopqrst'),('cp_idrico_cron_secret',$1)", [cronSecret]);
  await db.exec("select cp_idrico.dispatch()");
  assert.equal(await value("select body->>'action' as value from net.requests"), "sync");
  await db.exec("update cp_idrico.cron_dispatch set dispatched_at=now()-interval '4 minutes'; select cp_idrico.dispatch()");
  assert.equal(await value("select count(*)::int as value from net.requests"), 1);
  await db.exec("update cp_idrico.cron_dispatch set dispatched_at=now()-interval '2 hours'; update cp_idrico.runs set started=now()-interval '1 day'; select cp_idrico.dispatch()");
  assert.ok(await value("select exists(select 1 from cp_idrico.alerts where kind='cron_transport') as value"));
  assert.equal(await value("select count(*)::int as value from net.requests"), 2);
  const pause = new URL("../ops/cp-idrico-pausa.sql", import.meta.url);
  await db.exec(await readFile(pause, "utf8"));
  assert.equal(await value("select enabled as value from cp_idrico.settings"), false);
  assert.equal(await value("select count(*)::int as value from cron.job"), 0);
  assert.equal(await value("select count(*)::int as value from cp_idrico.reports"), 4);
});

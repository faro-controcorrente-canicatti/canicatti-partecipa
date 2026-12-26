import { AICA_URL, AicaParseError, parseAica } from "./aica.mjs";

const origins = new Set([
  "https://canicattipartecipa.it",
  "https://www.canicattipartecipa.it",
  "https://faro-controcorrente-canicatti.github.io",
]);
const kinds = new Set(["regular", "missing", "low_pressure", "late", "ended_early"]);
const encoder = new TextEncoder();
const dayFormat = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit",
});

type SyncLease = {
  status: string;
  run_id: string;
  previous: Parameters<typeof parseAica>[1]["previous"];
  anchor_date: string | null;
  anchor_signature: string | null;
};

class RequestError extends Error {
  constructor(public status: number, public code: string) {
    super(code);
  }
}

function env(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new RequestError(503, "configuration");
  return value;
}

function readKey(legacy: string, plural: string): string {
  return (JSON.parse(Deno.env.get(plural) ?? "{}").default as string) ?? Deno.env.get(legacy) ?? env(legacy);
}

async function bodyText(message: Request | Response, maximum: number): Promise<string> {
  const contentLength = message.headers.get("content-length");
  if (contentLength && Number(contentLength) > maximum) throw new RequestError(413, "body_too_large");
  const reader = message.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > maximum) throw new RequestError(413, "body_too_large");
      parts.push(part.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

async function rpc(name: string, args: Record<string, unknown>, authorization?: string): Promise<unknown> {
  const key = authorization
    ? readKey("SUPABASE_ANON_KEY", "SUPABASE_PUBLISHABLE_KEYS")
    : readKey("SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SECRET_KEYS");
  const headers: Record<string, string> = { apikey: key, "content-type": "application/json" };
  if (authorization) headers.Authorization = authorization;
  else if (key.startsWith("eyJ")) headers.Authorization = "Bearer " + key;
  const response = await fetch(env("SUPABASE_URL") + "/rest/v1/rpc/" + name, {
    method: "POST",
    headers,
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(35_000),
  });
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    console.warn("cp-idrico RPC", name, response.status, failure?.code ?? "unknown");
    if (authorization && [401, 403].includes(response.status)) throw new RequestError(403, "admin_required");
    throw new RequestError(503, "database");
  }
  return response.status === 204 ? null : await response.json();
}

async function sameSecret(supplied: string, expected: string): Promise<boolean> {
  if (!supplied || supplied.length > 200 || expected.length < 32) return false;
  const [lhs, rhs] = await Promise.all([supplied, expected].map(async value =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)))));
  let difference = 0;
  for (let i = 0; i < lhs.length; i++) difference |= lhs[i] ^ rhs[i];
  return difference === 0;
}

async function getAica(): Promise<string> {
  const attempts = 2;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetch(AICA_URL, {
        headers: { accept: "text/html", "user-agent": "CanicattiPartecipa-OsservatorioIdrico/1.0 (+https://canicattipartecipa.it)" },
        redirect: "error",
        signal: AbortSignal.timeout(12_000),
      });
      if (response.ok && response.headers.get("content-type")?.toLowerCase().includes("text/html")) {
        return await bodyText(response, 2_500_000);
      }
      await response.body?.cancel();
      if (response.status < 500 || response.headers.has("retry-after")) break;
    } catch (error) {
      if (error instanceof RequestError || error instanceof TypeError && attempt + 1 === attempts) break;
    }
    if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, 1_500));
  }
  throw new RequestError(503, "source_unavailable");
}

async function getAicaFromDatabase(runId: string): Promise<string> {
  const args = { p_run: runId };
  if (!await rpc("cp_idrico_fonte_avvia", args)) throw new RequestError(503, "source_unavailable");
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    const result = await rpc("cp_idrico_fonte_leggi", args) as { html?: string; failed?: boolean } | null;
    if (typeof result?.html === "string") return result.html;
    if (result?.failed) break;
  }
  throw new RequestError(503, "source_unavailable");
}

type Alert = {
  key: string;
  kind: string;
  created_at: string;
  zone_label?: string;
  reservoir?: string;
  details?: Record<string, unknown>;
};

const alertLabels: Record<string, string> = {
  postponed: "Turno rinviato",
  cancelled: "Turno annullato",
  suspended: "Turno sospeso",
  long_wait: "Soglia di attesa raggiunta",
  reported_missing: "Segnalazioni di mancata erogazione",
  ambiguous_calendar: "Periodo AICA da verificare",
  anchor_mismatch: "Ancoraggio AICA da verificare",
  stale_calendar: "Calendario AICA scaduto",
  source_unavailable: "Fonte AICA non disponibile",
  source_structure: "Struttura della fonte AICA modificata",
  source_incomplete: "Fonte AICA incompleta",
  cron_transport: "Errore di consegna della sincronizzazione automatica",
};

async function sendAdminAlerts() {
  const apiKey = Deno.env.get("RESEND_API_KEY");
  const recipient = Deno.env.get("CP_IDRICO_ADMIN_EMAIL");
  if (!apiKey || !recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) return;
  const alerts = await rpc("cp_idrico_email_da_inviare", {}) as Alert[];
  await Promise.allSettled(alerts.map(async alert => {
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(alert.key)));
    const id = Array.from(hash, value => value.toString(16).padStart(2, "0")).join("");
    const label = alertLabels[alert.kind] ?? "Avviso di sincronizzazione";
    const text = [
      label,
      alert.reservoir && alert.zone_label ? alert.reservoir + " · " + alert.zone_label : null,
      typeof alert.details?.date === "string" ? "Data: " + alert.details.date : null,
      typeof alert.details?.days === "number" ? "Giorni dall’ultimo turno programmato: " + alert.details.days : null,
      typeof alert.details?.count === "number" ? "Segnalazioni ricevute: " + alert.details.count : null,
      "Consultare la sezione Osservatorio Idrico nel pannello amministrativo per i dettagli.",
      "https://canicattipartecipa.it/admin.html",
    ].filter(Boolean).join("\n");
    const result = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        "Idempotency-Key": "cp-idrico-" + id,
      },
      body: JSON.stringify({
        from: "Canicattì Partecipa <info@canicattipartecipa.it>",
        to: [recipient],
        subject: "Osservatorio Idrico · " + label,
        text,
      }),
      signal: AbortSignal.timeout(6_000),
    });
    await result.body?.cancel();
    if (result.ok) await rpc("cp_idrico_email_inviata", { p_key: alert.key });
  }));
}

async function sync(request: Request, origin: string): Promise<Record<string, unknown>> {
  const cron = request.headers.get("x-cp-cron");
  if (cron !== null) {
    if (origin || !await sameSecret(cron, env("CP_IDRICO_CRON_SECRET"))) throw new RequestError(403, "admin_required");
  } else {
    const authorization = request.headers.get("authorization");
    if (!origin || !authorization?.startsWith("Bearer ")) throw new RequestError(403, "admin_required");
    if (await rpc("cp_idrico_admin_autorizza", {}, authorization) !== true) throw new RequestError(403, "admin_required");
  }

  const lease = await rpc("cp_idrico_inizia", { p_trigger: cron === null ? "admin" : "cron" }) as SyncLease;
  if (lease.status !== "running") return { status: lease.status };
  try {
    const html = await getAica().catch(() => getAicaFromDatabase(lease.run_id!));
    const result = parseAica(html, {
      today: dayFormat.format(new Date()),
      previous: lease.previous ?? undefined,
      anchorStart: lease.anchor_date ?? undefined,
      anchorSignature: lease.anchor_signature ?? undefined,
    });
    const data = await rpc("cp_idrico_importa", {
      p_run: lease.run_id,
      p_calendar: result.calendar,
      p_signature: result.signature,
      p_date_basis: result.dateBasis,
      p_zones: result.zones.map(zone => ({ ...zone, street_list: zone.streets, streets: zone.streets.join(", ") })),
    });
    const resultState = data as Record<string, unknown>;
    if (resultState.status === "failed") {
      await rpc("cp_idrico_fallita", { p_run: lease.run_id, p_error: resultState.error, p_detail: resultState.detail ?? null });
    }
    await sendAdminAlerts().catch(() => undefined);
    return resultState;
  } catch (error) {
    const code = error instanceof AicaParseError || error instanceof RequestError ? error.code : "internal";
    const detail = error instanceof AicaParseError ? { ...error.details, message: error.message } : null;
    await rpc("cp_idrico_fallita", { p_run: lease.run_id, p_error: code, p_detail: detail });
    await sendAdminAlerts().catch(() => undefined);
    return { status: "failed", error: code, detail };
  }
}

function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

async function report(request: Request, data: Record<string, unknown>) {
  if (data.website) return { status: "ok" };
  if (typeof data.zone_id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(data.zone_id)
      || !validDate(data.date) || typeof data.kind !== "string" || !kinds.has(data.kind)
      || (data.time && (typeof data.time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(data.time)))
      || (data.note != null && (typeof data.note !== "string" || data.note.length > 500))) {
    throw new RequestError(400, "invalid");
  }
  const gatewayAddress = request.headers.get("cf-connecting-ip") ?? request.headers.get("x-real-ip");
  if (!gatewayAddress || !/^[\da-f.:]{3,45}$/i.test(gatewayAddress)) {
    throw new RequestError(503, "client_unavailable");
  }
  const secret = env("CP_IDRICO_REPORT_SECRET");
  if (secret.length < 32) throw new RequestError(503, "configuration");
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), {
    name: "HMAC", hash: "SHA-256",
  }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key,
    encoder.encode("cp-idrico:" + dayFormat.format(new Date()) + ":" + gatewayAddress.toLowerCase())));
  const fingerprint = Array.from(digest, value => value.toString(16).padStart(2, "0")).join("");
  const status = await rpc("cp_idrico_segnala", {
    p_key: fingerprint, p_zone: data.zone_id, p_date: data.date,
    p_time: data.time || null, p_kind: data.kind, p_note: data.note ?? null,
  });
  if (status === "limited") throw new RequestError(429, "limited");
  if (status !== "ok") throw new RequestError(400, "invalid");
  return { status };
}

Deno.serve(async request => {
  const origin = request.headers.get("origin") ?? "";
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    vary: "Origin",
    "access-control-allow-headers": "authorization,apikey,content-type",
    "access-control-allow-methods": "POST, OPTIONS",
  };
  if (origins.has(origin)) headers["access-control-allow-origin"] = origin;
  const reply = (status: number, value: unknown) =>
    new Response(JSON.stringify(value), { status, headers });

  if (origin && !origins.has(origin)) return reply(403, { error: "origin" });
  if (request.method === "OPTIONS" && origins.has(origin)) return new Response(null, { status: 204, headers });
  if (request.method !== "POST") return reply(405, { error: "method" });
  if (!request.headers.get("content-type")?.startsWith("application/json")) return reply(415, { error: "content_type" });

  try {
    const data: unknown = JSON.parse(await bodyText(request, 3_000));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new RequestError(400, "invalid");
    const payload = data as Record<string, unknown>;
    if (payload.action === "sync") {
      const result = await sync(request, origin);
      return reply(result.status === "failed" ? 503 : 200, result);
    }
    if (payload.action === "report" && origins.has(origin)) return reply(200, await report(request, payload));
    return reply(400, { error: "invalid" });
  } catch (error) {
    if (error instanceof RequestError) return reply(error.status, { status: "failed", error: error.code });
    if (error instanceof SyntaxError) return reply(400, { status: "failed", error: "invalid" });
    return reply(503, { status: "failed", error: "internal" });
  }
});

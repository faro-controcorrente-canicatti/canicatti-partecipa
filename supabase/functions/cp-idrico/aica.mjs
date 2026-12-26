import { parse } from "npm:parse5@7.3.0";

const DAY = 86_400_000;
const WEEKDAYS = ["dom", "lun", "mar", "mer", "gio", "ven", "sab"];
const MONTHS = ["gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno",
  "luglio", "agosto", "settembre", "ottobre", "novembre", "dicembre"];
const ISO = /^\d{4}-\d{2}-\d{2}$/;

export const AICA_URL = "https://www.aicaonline.it/turni-idrici-2/";

const clean = value => value.replace(/\s+/gu, " ").trim();
const fold = value => clean(value).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const attr = (node, name) => node.attrs?.find(entry => entry.name === name)?.value;
const hasClass = (node, name) => (attr(node, "class") ?? "").split(/\s+/).includes(name);

function descendants(node, match) {
  const found = [];
  for (const child of node.childNodes ?? []) {
    if (match(child)) found.push(child);
    found.push(...descendants(child, match));
  }
  return found;
}

function nodeText(node) {
  if (node.nodeName === "#text") return node.value ?? "";
  if (node.tagName === "br") return " ";
  if (["style", "script", "template"].includes(node.tagName)) return "";
  return (node.childNodes ?? []).map(nodeText).join("");
}

export class AicaParseError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = "AicaParseError";
    this.code = code;
    this.details = details;
  }
}

function fail(message, code = "source_structure", details = {}) {
  throw new AicaParseError(message, code, details);
}

function asDate(isoDate) {
  if (typeof isoDate !== "string" || !ISO.test(isoDate)) fail("Data AICA non valida");
  const parsed = Date.parse(isoDate + "T00:00:00Z");
  if (!Number.isFinite(parsed) || stamp(parsed) !== isoDate) fail("Data AICA non valida");
  return parsed;
}

const stamp = milliseconds => new Date(milliseconds).toISOString().slice(0, 10);

function dateFromText(value) {
  const iso = value.match(/\b(\d{4}-\d{2}-\d{2})\b/u);
  if (iso) return asDate(iso[1]);
  const numeric = value.match(/\b(\d{1,2})[./-](\d{1,2})[./-](\d{4})\b/u);
  if (numeric) return asDate([numeric[3], numeric[2].padStart(2, "0"), numeric[1].padStart(2, "0")].join("-"));
  const text = value.match(/\b(\d{1,2}) ([a-z]+) (\d{4})\b/u);
  const month = text ? MONTHS.indexOf(text[2]) + 1 : 0;
  if (month) return asDate([text[3], String(month).padStart(2, "0"), text[1].padStart(2, "0")].join("-"));
  return null;
}

function headerDate(cell) {
  const label = fold(nodeText(cell));
  const weekday = label.match(/^(dom|lun|mar|mer|gio|ven|sab)[a-z]*\.?\s+(\d{1,2})\b/u);
  const time = descendants(cell, n => n.tagName === "time")[0];
  const machineDate = attr(cell, "data-date") ?? attr(time ?? {}, "datetime");
  const date = machineDate ? asDate(machineDate) : dateFromText(label);
  if (weekday) {
    const day = Number(weekday[2]);
    const suffix = label.slice(weekday[0].length);
    const numericMonth = suffix.match(/^[./-](\d{1,2})\b/u);
    const writtenMonth = suffix.match(/^\s+([a-z]+)\b/u);
    const month = numericMonth ? Number(numericMonth[1]) :
      writtenMonth ? MONTHS.findIndex(name => name === writtenMonth[1] ||
        name.slice(0, 3) === writtenMonth[1]) + 1 : 0;
    if (day < 1 || day > 31) fail("Giorno AICA non valido");
    if (numericMonth && (month < 1 || month > 12)) fail("Mese AICA non valido");
    return { day, weekday: WEEKDAYS.indexOf(weekday[1]), month, date };
  }
  if (date !== null) {
    return { day: new Date(date).getUTCDate(), weekday: new Date(date).getUTCDay(), date };
  }
  fail("Intestazione dei giorni AICA sconosciuta");
}

function matchesHeader(milliseconds, header) {
  const date = new Date(milliseconds);
  return date.getUTCDate() === header.day && date.getUTCDay() === header.weekday &&
    (!header.month || date.getUTCMonth() + 1 === header.month) &&
    (header.date === null || milliseconds === header.date);
}

function readSpan(cell, name) {
  const raw = attr(cell, name) ?? "1";
  if (!/^[1-9]\d?$/u.test(raw) || Number(raw) > 31) fail("Estensione cella AICA non supportata");
  return Number(raw);
}

function tableGrid(rows) {
  const grid = rows.map(() => []);
  rows.forEach((row, y) => {
    let x = 0;
    const cells = row.childNodes.filter(node => node.tagName === "td" || node.tagName === "th");
    for (const cell of cells) {
      while (grid[y][x]) x++;
      const height = readSpan(cell, "rowspan");
      const width = readSpan(cell, "colspan");
      if (y + height > grid.length || x + width > 32) fail("Dimensioni tabella AICA inattese");
      for (let dy = 0; dy < height; dy++) {
        for (let dx = 0; dx < width; dx++) {
          if (grid[y + dy][x + dx]) fail("Celle AICA sovrapposte");
          grid[y + dy][x + dx] = cell;
        }
      }
      x += width;
    }
  });
  return grid;
}

function parseReservoir(block) {
  const headings = descendants(block, node => node.tagName === "h3");
  const tables = descendants(block, node => node.tagName === "table");
  if (headings.length !== 1 || tables.length !== 1) fail("Struttura serbatoio AICA inattesa");
  const reservoir = clean(nodeText(headings[0])).replace(/^serbatoio\s+/iu, "");
  if (!reservoir || reservoir.length > 200) fail("Nome serbatoio AICA non valido");

  const table = tables[0];
  const header = table.childNodes.filter(node => node.tagName === "thead");
  const bodies = table.childNodes.filter(node => node.tagName === "tbody");
  if (header.length !== 1 || bodies.length !== 1) fail("Righe AICA mancanti");
  const headerRows = tableGrid(header[0].childNodes.filter(node => node.tagName === "tr"));
  const [zoneHeading, streetHeading, ...dateCells] = headerRows.at(-1) ?? [];
  if (!zoneHeading || !streetHeading || !/^zona$/u.test(fold(nodeText(zoneHeading))) ||
      !/^vie(?: servite)?$/u.test(fold(nodeText(streetHeading))) ||
      new Set(dateCells).size !== dateCells.length || dateCells.length < 2 || dateCells.length > 16) {
    fail("Colonne dei turni AICA inattese");
  }

  const dates = dateCells.map(headerDate);
  const rows = tableGrid(bodies[0].childNodes.filter(node => node.tagName === "tr"));
  if (!rows.length || rows.length > 200) fail("Numero di righe AICA inatteso");
  return { reservoir, dates, rows };
}

function signatureOf(tables) {
  return [...new Set(tables.map(({ dates }) => dates.map(({ weekday, day }) =>
    `${weekday}:${day}`).join(",")))].sort().join("|");
}

function align(previousDays, dates) {
  const matches = [];
  for (let index = 0; index + dates.length <= previousDays.length; index++) {
    const candidate = previousDays.slice(index, index + dates.length);
    if (candidate.every((day, offset) => matchesHeader(day, dates[offset]))) matches.push(candidate);
  }
  return matches.length === 1 ? matches[0] : null;
}

function forAnchor(tables, anchor, today, previousDays) {
  // Il primo giorno di ogni tabella può differire. Il periodo complessivo deve essere continuo.
  const possible = Array.from({ length: 16 }, (_, offset) => anchor + offset * DAY);
  const aligned = tables.map(({ dates }) => align(possible, dates));
  if (aligned.some(days => !days)) return null;
  const calendar = [...new Set(aligned.flat())].sort((a, b) => a - b);
  if (calendar[0] !== anchor || !calendar.every((date, index) => date === anchor + index * DAY)) return null;
  if (previousDays && (anchor < previousDays[0] || anchor > previousDays.at(-1) + DAY)) return null;
  if (today !== null && !calendar.includes(today)) return null;
  return { aligned, calendar };
}

function resolveCalendar(tables, options, signature) {
  const today = asDate(options.today);
  const sameHeaders = options.previous?.signature === signature;
  const datesWithYear = tables.flatMap(({ dates }) => dates).some(header => header.date !== null);
  const previous = options.previous?.calendar?.map(asDate) ?? null;

  if (sameHeaders && !options.anchorStart && !datesWithYear && previous?.length) {
    const aligned = tables.map(({ dates }) => align(previous, dates));
    if (aligned.every(Boolean)) {
      if (today > previous.at(-1)) {
        fail("Programmazione AICA scaduta: intestazioni già acquisite", "stale_calendar", { signature });
      }
      return { aligned, calendar: previous, dateBasis: options.previous.dateBasis ?? "reused" };
    }
  }

  const anchors = new Set();
  if (options.anchorStart) {
    anchors.add(asDate(options.anchorStart));
  } else if (datesWithYear) {
    const dates = tables.flatMap(table => table.dates).filter(header => header.date !== null);
    const earliest = Math.min(...dates.map(header => header.date));
    for (let index = 0; index < 16; index++) anchors.add(earliest - index * DAY);
  } else {
    // Solo una sequenza che comprende oggi può essere ancorata alla regola
    // del comando AICA «Evidenzia oggi». Un intervallo scaduto non viene ridatato.
    for (let index = 0; index < 16; index++) anchors.add(today - index * DAY);
  }

  const explicit = Boolean(options.anchorStart || datesWithYear);
  const calendars = [...anchors].map(anchor => forAnchor(tables, anchor, explicit ? null : today,
    explicit ? null : previous?.length ? previous : null)).filter(Boolean);
  if (calendars.length !== 1) {
    fail("Periodo AICA assente o ambiguo: verificare le date della programmazione", "ambiguous_calendar", { signature });
  }
  return {
    ...calendars[0],
    dateBasis: options.anchorStart ? "verified_anchor" : datesWithYear ? "source" : "aica_today_rule",
  };
}

function streetList(text) {
  // Preserva qualificazioni, civici e delimitatori originali nella descrizione.
  const afterLabel = text.replace(/^turno\b[^:]*:\s*/iu, label =>
    /\b(?:via|viale|piazza|corso)\b/iu.test(label) ? label : "");
  return [...new Set(afterLabel.split(/[,;]|\n/gu).map(clean).filter(Boolean))];
}

function parseTurn(raw, date) {
  if (!raw || /^[–—-]+$/u.test(raw)) return null;
  if (raw.length > 500) fail("Nota turno AICA troppo lunga");
  const value = fold(raw);
  const status = /\b(?:rinviat[oaie]|posticipat[oaie])\b/u.test(value) ? "postponed"
    : /\b(?:annullat[oaie]|cancellat[oaie])\b/u.test(value) ? "cancelled"
    : /\b(?:sospes[oaie]|interrott[oaie])\b/u.test(value) ? "suspended"
    : /\bconfermat[oaie]\b/u.test(value) && /\berogazion[ei]\b/u.test(value) ? "notice"
    : null;
  const time = "(?:[01]?\\d|2[0-3])[:.][0-5]\\d";
  const hours = value.match(new RegExp(`^(?:dalle? |ore )?(${time})(?:\\s*(?:[-–—/]|alle|fino alle)\\s*(${time}))?(?:\\s*\\(([^()]+)\\))?$`, "u"));
  const normalizeTime = input => input?.replace(".", ":").padStart(5, "0") ?? null;
  return {
    date: stamp(date),
    start: status ? null : normalizeTime(hours?.[1]),
    end: status ? null : normalizeTime(hours?.[2]),
    status: status ?? (hours ? "scheduled" : "notice"),
    note: raw,
  };
}

export function parseAica(html, options) {
  if (typeof html !== "string" || html.length > 2_500_000) fail("Dimensione pagina AICA non valida");
  const document = parse(html, { scriptingEnabled: false });
  const municipalities = descendants(document, node => attr(node, "id") === "turni-canicatti");
  if (municipalities.length !== 1) fail("Sezione Canicattì AICA assente o duplicata");
  const municipality = municipalities[0];
  const headings = descendants(municipality, node => node.tagName === "h2");
  if (headings.length !== 1 || fold(nodeText(headings[0])).replace(/['’]/gu, "") !== "canicatti") {
    fail("Titolo comune AICA inatteso");
  }
  const blocks = descendants(municipality, node => hasClass(node, "turni-serbatoio"));
  const tableCount = descendants(municipality, node => node.tagName === "table").length;
  if (!blocks.length || blocks.length !== tableCount || blocks.length > 50) fail("Tabelle Canicattì AICA mancanti");
  const tables = blocks.map(parseReservoir);
  const signature = signatureOf(tables);
  if (options.anchorStart && options.anchorSignature && options.anchorSignature !== signature) {
    fail("L’ancoraggio non corrisponde alle intestazioni attualmente pubblicate", "anchor_mismatch", { signature });
  }
  const { aligned, calendar, dateBasis } = resolveCalendar(tables, options, signature);
  const identifiers = new Set();
  const zones = tables.flatMap(({ reservoir, dates, rows }, index) => {
    const schedule = aligned[index];
    return rows.map(row => {
      if (row.length !== dates.length + 2 || dates.some((_, offset) => !row[offset + 2]) || !row[0] || !row[1]) {
        fail("Riga dei turni AICA incompleta");
      }
      const code = clean(nodeText(row[0]));
      const match = code.match(/^zona\s+([0-9]+[a-z]?(?:\s*[-–—/]\s*[0-9]+[a-z]?)*)(?:\s*[:–-]\s*(.+))?$/iu);
      if (!match) fail("Codice zona AICA inatteso");
      const number = match[1].toUpperCase().replace(/\s+/gu, "").replace(/[–—]/gu, "-");
      const key = fold(reservoir) + ":" + number;
      if (identifiers.has(key)) fail("Zona AICA duplicata");
      identifiers.add(key);
      const description = nodeText(row[1]).trim();
      if (description.length > 5000) fail("Descrizione zona AICA troppo lunga");
      const label = match[2] ?? clean(description).match(/^turno\s+([^:]+):/iu)?.[1] ?? code;
      const turns = schedule.map((date, offset) => {
        const cell = row[offset + 2];
        const idx = attr(cell, "data-giorno-idx");
        const firstOffset = row.indexOf(cell, 2) - 2;
        if (idx !== undefined && idx !== String(firstOffset)) fail("Indice giorno AICA inatteso");
        return parseTurn(clean(nodeText(cell)), date);
      }).filter(Boolean);
      return { reservoir, number, label, streets: streetList(description), calendar: schedule.map(stamp), turns };
    });
  });
  if (!zones.some(zone => zone.turns.length)) fail("Nessuna informazione di turnazione nella fonte AICA");
  return { zones, calendar: calendar.map(stamp), signature, dateBasis };
}

import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAica } from "./aica.mjs";

const fixture = (headers, rows, { reservoir = "Santo Spirito", heading = "CANICATT&Igrave;" } = {}) => `
  <div id="turni-canicatti">
    <h2>${heading}</h2>
    <div class="turni-serbatoio">
      <h3>Serbatoio ${reservoir}</h3>
      <table>
        <thead><tr><th>Zona</th><th>Vie servite</th>${headers.map(h => `<th>${h}</th>`).join("")}</tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </div>
  <div id="turni-naro">
    <h2>NARO</h2><table><tr><td>Via Canicattì</td></tr></table>
  </div>`;

const row = '<tr><td>ZONA 1</td><td>Turno Alta: Via dell&rsquo;Oro (punti alti)</td><td>8:00 – 10:30</td><td>Rinviato</td><td>Accumulo</td></tr>';

test("isola Canicattì e attraversa mese e anno conservando note e orari", () => {
  const snapshot = parseAica(fixture(["Gio 31", "Ven 1", "Sab 2"], row), { today: "2027-01-01" });
  assert.deepEqual(snapshot.calendar, ["2026-12-31", "2027-01-01", "2027-01-02"]);
  assert.equal(snapshot.dateBasis, "aica_today_rule");
  assert.deepEqual(snapshot.zones[0], {
    reservoir: "Santo Spirito",
    number: "1",
    label: "Alta",
    streets: ["Via dell’Oro (punti alti)"],
    calendar: ["2026-12-31", "2027-01-01", "2027-01-02"],
    turns: [
      { date: "2026-12-31", start: "08:00", end: "10:30", status: "scheduled", note: "8:00 – 10:30" },
      { date: "2027-01-01", start: null, end: null, status: "postponed", note: "Rinviato" },
      { date: "2027-01-02", start: null, end: null, status: "notice", note: "Accumulo" },
    ],
  });
});

test("interpreta colonne esplicite e celle unite, inclusi annullati e sospesi", () => {
  const headers = ["<time datetime='2026-10-24'>Sab 24</time>", "Dom 25", "Lun 26"];
  const rows = `
    <tr><td>ZONA 7A</td><td rowspan="2">Via De Amicis, parte alta</td><td colspan="2" data-giorno-idx="0">Annullato</td><td>Sospeso</td></tr>
    <tr><td>ZONA 8–9</td><td></td><td>08:45</td><td>–</td></tr>`;
  const snapshot = parseAica(fixture(headers, rows), { today: "2026-12-12" });
  assert.equal(snapshot.dateBasis, "source");
  assert.deepEqual(snapshot.calendar, ["2026-10-24", "2026-10-25", "2026-10-26"]);
  assert.deepEqual(snapshot.zones.map(zone => zone.number), ["7A", "8-9"]);
  assert.deepEqual(snapshot.zones[0].turns.map(turn => turn.status), ["cancelled", "cancelled", "suspended"]);
  assert.equal(snapshot.zones[1].turns[0].date, "2026-10-25");
  assert.equal(snapshot.zones[1].turns[0].start, "08:45");
});

test("conserva l’ancoraggio nelle revisioni ed evita di ridatare la stessa intestazione", () => {
  const html = fixture(["Gio 31", "Ven 1", "Sab 2"], row);
  const previous = parseAica(html, { today: "2027-01-01" });
  const result = parseAica(html.replace("Rinviato", "Sospeso"), { today: "2027-01-02", previous });
  assert.deepEqual(result.calendar, previous.calendar);
  assert.equal(result.zones[0].turns[1].status, "suspended");
  assert.throws(() => parseAica(html, { today: "2028-09-01", previous }), /scaduta/);
});

test("rifiuta date non verificabili, struttura incoerente e risultati vuoti", () => {
  const html = fixture(["Gio 31", "Ven 1", "Sab 2"], row);
  assert.throws(() => parseAica(html, { today: "2027-01-03" }), /Periodo AICA/);
  assert.throws(() => parseAica(fixture(["Gio 31", "Ven 1", "Sab 3"], row), { today: "2027-01-01" }), /Periodo AICA/);
  assert.throws(() => parseAica(fixture(["Gio 31 marzo", "Ven 1", "Sab 2"], row), { today: "2027-01-01" }), /Periodo AICA/);
  assert.throws(() => parseAica(fixture(["Gio 31", "Ven 1", "Sab 2"], row, { heading: "Naro" }), { today: "2027-01-01" }), /Titolo/);
  assert.throws(() => parseAica(html.replace("<td>Accumulo</td>", ""), { today: "2027-01-01" }), /Riga/);
  assert.throws(() => parseAica(html.replace(/8:00 – 10:30|Rinviato|Accumulo/gu, ""), { today: "2027-01-01" }), /Nessuna/);
});

test("riconosce una settimana contigua e accetta un ancoraggio esplicito", () => {
  const day = '<tr><td>ZONA 1</td><td>Via Roma</td><td>8:00</td><td></td><td></td></tr>';
  const previous = parseAica(fixture(["Gio 31", "Ven 1", "Sab 2"], day), { today: "2027-01-02" });
  const next = parseAica(fixture(["Dom 3", "Lun 4", "Mar 5"], day), { today: "2027-01-04", previous });
  assert.deepEqual(next.calendar, ["2027-01-03", "2027-01-04", "2027-01-05"]);
  assert.throws(() => parseAica(fixture(["Dom 10", "Lun 11", "Mar 12"], day), { today: "2027-01-11", previous }), /Periodo AICA/);
  assert.equal(parseAica(fixture(["Dom 10", "Lun 11", "Mar 12"], day), {
    today: "2027-01-11", previous, anchorStart: "2027-01-10",
  }).dateBasis, "verified_anchor");
  assert.throws(() => parseAica(fixture(["Dom 10", "Lun 11", "Mar 12"], day), {
    today: "2027-01-11", previous, anchorStart: "2027-01-10", anchorSignature: previous.signature,
  }), { code: "anchor_mismatch" });
});

const realFixture = process.env.AICA_TEST_HTML;

test("confronta il campione AICA del 12 dicembre 2026 con la fonte ufficiale", { skip: !realFixture }, () => {
  const { zones } = parseAica(readFileSync(realFixture, "utf8"), { today: "2026-12-12" });
  const totals = {};
  for (const zone of zones) totals[zone.reservoir] = (totals[zone.reservoir] ?? 0) + 1;
  assert.deepEqual(totals, { "Madonna Della Rocca": 10, "Bastianella": 8, "Santo Spirito": 11 });
  assert.equal(zones.find(zone => zone.reservoir === "Madonna Della Rocca" && zone.number === "8").turns[0].start, "09:00");
  assert.ok(zones.find(zone => zone.reservoir === "Bastianella" && zone.number === "2").streets.includes("Via De Amicis punti alti"));
  assert.deepEqual(zones.find(zone => zone.reservoir === "Santo Spirito" && zone.number === "10").turns[0], {
    date: "2026-12-07", start: "11:00", end: null, status: "scheduled", note: "11:00",
  });
  assert.equal(zones.flatMap(zone => zone.turns).filter(turn => turn.status === "notice").length, 2);
});

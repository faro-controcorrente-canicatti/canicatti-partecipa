'use strict';

window.cpIdrico = (() => {
  const origine = 'https://zkwwxxmbikxpzedcmjxx.supabase.co';
  const chiave = 'sb_publishable_5usTyC1lIfP6ykIY456Glw_iJdy6NvP';
  const fonte = 'https://www.aicaonline.it/turni-idrici-2/';
  const el = id => document.getElementById(id);
  const stati = {
    scheduled: 'Programmato', postponed: 'Rinviato', cancelled: 'Annullato',
    suspended: 'Sospeso', accumulation: 'Accumulo', modified: 'Modificato',
    confirmed: 'Erogazione confermata', withdrawn: 'Rimosso dalla programmazione', notice: 'Nota AICA', unknown: 'Stato da verificare'
  };
  const esiti = {
    regular: 'Regolare', missing: 'Mancata erogazione', low_pressure: 'Pressione insufficiente',
    late: 'In ritardo', ended_early: 'Interrotta in anticipo'
  };
  const oggiRoma = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Rome', dateStyle: 'short' });
  const oraRoma = new Intl.DateTimeFormat('it-IT', { timeZone: 'Europe/Rome', dateStyle: 'short', timeStyle: 'short' });
  const formatoNumero = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 1 });
  const nomeData = data => data ? data.split('-').reverse().join('/') : 'Dato non disponibile';
  const nomeZona = zona => [zona.reservoir, zona.label].filter(Boolean).join(' · ');
  const nomeTurno = turno => turno?.date
    ? nomeData(turno.date) + (turno.start ? ' alle ' + turno.start.slice(0, 5) : '') +
      (turno.end ? ' fino alle ' + turno.end.slice(0, 5) : '')
    : 'Dato non disponibile';
  const giorni = valore => Number.isFinite(valore) ? formatoNumero.format(valore) + ' gg' : 'Dato non disponibile';
  const confrontaGiorni = campo => (a, b) => (b[campo] ?? -1) - (a[campo] ?? -1) || nomeZona(a).localeCompare(nomeZona(b), 'it');

  function nodo(tag, testo, classe) {
    const elemento = document.createElement(tag);
    if (testo !== undefined) elemento.textContent = testo;
    if (classe) elemento.className = classe;
    return elemento;
  }

  function link(testo, href) {
    const a = nodo('a', testo);
    a.href = href;
    return a;
  }

  function spostaData(data, delta) {
    const istante = new Date(data + 'T12:00:00Z');
    istante.setUTCDate(istante.getUTCDate() + delta);
    return istante.toISOString().slice(0, 10);
  }

  async function richiesta(path, body) {
    const risposta = await fetch(origine + path, {
      method: 'POST',
      headers: { apikey: chiave, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(18000)
    });
    if (!risposta.ok) throw new Error(String(risposta.status));
    return risposta.json();
  }

  let panoramica;

  async function leggi(filtri = {}) {
    const endpoint = '/rest/v1/rpc/cp_idrico_pubblico';
    const dati = await (Object.keys(filtri).length ? richiesta(endpoint, filtri) : (panoramica ??= richiesta(endpoint, filtri).catch(errore => {
      panoramica = undefined;
      throw errore;
    })));
    if (!Array.isArray(dati?.zones) || !Array.isArray(dati?.turns)) throw new Error('Dati incompleti');
    return dati;
  }

  function banda(valore, soglie = [2, 4, 6, 9]) {
    if (!Number.isFinite(valore)) return 'idrico-banda-sconosciuta';
    const indice = soglie.findIndex(limite => valore <= limite);
    return 'idrico-banda-' + (indice === -1 ? 4 : indice);
  }

  function normalizza(testo) {
    return String(testo || '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
      .replace(/\bc\s*\/\s*da\b|\bcontr\.?\b/g, 'contrada')
      .replace(/\bv\.\s*(le\b|ia\b)?/g, (match, tipo) => tipo === 'le' ? 'viale ' : 'via ')
      .replace(/[^a-z0-9]+/g, ' ').trim();
  }

  function quasiUguale(a, b) {
    if (a === b) return true;
    if (a.length < 5 || Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    if (a.length === b.length) {
      return a.slice(i + 1) === b.slice(i + 1) ||
        (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
    }
    return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
  }

  function cerca(zona, testo) {
    const query = normalizza(testo);
    if (!query) return true;
    const lessico = normalizza([nomeZona(zona), zona.streets, zona.street_override].filter(Boolean).join(' '));
    if (lessico.includes(query)) return true;
    const parole = lessico.split(' ');
    return query.split(' ').every(termine => parole.some(parola => quasiUguale(termine, parola)));
  }

  function riga(etichetta, valore) {
    const p = nodo('p');
    p.append(nodo('strong', etichetta), document.createTextNode(' ' + valore));
    return p;
  }

  function scheda(zona, dati, azioni) {
    const box = nodo('article', undefined, 'idrico-scheda');
    box.append(nodo('h3', nomeZona(zona)),
      nodo('p', giorni(zona.scheduled_days), 'idrico-attesa ' + banda(zona.scheduled_days, dati.thresholds)),
      riga('Giorni dall’ultimo turno programmato', giorni(zona.scheduled_days)),
      riga('Ultimo turno programmato', nomeTurno(zona.last_scheduled)),
      riga('Giorni dall’ultima erogazione confermata', giorni(zona.confirmed_days)),
      riga('Ultima erogazione confermata', zona.last_confirmed ? nomeData(zona.last_confirmed) : 'Erogazione effettiva non verificata'),
      riga('Prossimo turno previsto', nomeTurno(zona.next_scheduled)));
    const dettagli = nodo('details');
    dettagli.append(nodo('summary', 'Vie, intervalli e aggiornamenti'),
      riga('Vie pubblicate da AICA', zona.streets || 'Dato non disponibile'),
      riga('Intervallo previsto', giorni(zona.interval_days)),
      riga('Intervallo medio storico programmato', giorni(zona.average_interval_days)),
      riga('Storico disponibile dal', nomeData(zona.history_since)));
    if (zona.street_override) dettagli.append(riga('Associazioni geografiche verificate dalla redazione', zona.street_override));
    if (zona.confirmation_source && zona.confirmation_source.startsWith('https://www.aicaonline.it/')) {
      dettagli.append(link('Fonte della conferma', zona.confirmation_source));
    }
    const aggiornamenti = dati.turns.filter(t => t.zone_id === zona.id &&
      ['postponed', 'cancelled', 'suspended', 'withdrawn', 'modified', 'notice'].includes(t.status));
    for (const turno of aggiornamenti.slice(-5)) {
      dettagli.append(riga(stati[turno.status], nomeTurno(turno) + (turno.note ? ' · ' + turno.note : '')));
    }
    if (dati.last_success) dettagli.append(riga('Ultima acquisizione', oraRoma.format(new Date(dati.last_success))));
    dettagli.append(link('Fonte ufficiale AICA', fonte));
    box.append(dettagli);
    if (azioni) box.append(azioni(zona));
    return box;
  }

  function indicatori(dati) {
    const attese = dati.zones.map(z => z.scheduled_days).filter(Number.isFinite);
    const voci = [
      ['Zone monitorate', dati.zones.length], ['Entro 2 giorni', attese.filter(v => v <= 2).length],
      ['Oltre 4 giorni', attese.filter(v => v > 4).length], ['Oltre 7 giorni', attese.filter(v => v > 7).length],
      ['Almeno 10 giorni', attese.filter(v => v >= 10).length],
      ['Attesa media programmata', attese.length ? giorni(attese.reduce((a, b) => a + b, 0) / attese.length) : '—'],
      ['Attesa massima programmata', attese.length ? giorni(Math.max(...attese)) : '—'],
      ['Zone con dati insufficienti', dati.zones.length - attese.length]
    ];
    el('idrico-indicatori').replaceChildren(...voci.map(([etichetta, valore]) => {
      const li = nodo('li');
      li.append(nodo('strong', valore), document.createTextNode(etichetta));
      return li;
    }));
    const piuLunghe = [...dati.zones].sort(confrontaGiorni('scheduled_days')).filter(z => Number.isFinite(z.scheduled_days)).slice(0, 3);
    el('idrico-sintesi').textContent = piuLunghe.length
      ? 'Attese più lunghe: ' + piuLunghe.map(z => nomeZona(z) + ' (' + giorni(z.scheduled_days) + ')').join(' · ')
      : 'Dati insufficienti per ordinare le zone per attesa.';
  }

  function agenda(dati, oggi) {
    const gruppi = [
      ['Oggi', t => ['scheduled', 'modified'].includes(t.status) && t.date === oggi],
      ['Domani', t => ['scheduled', 'modified'].includes(t.status) && t.date === spostaData(oggi, 1)],
      ['Rinvii, annullamenti e sospensioni', t => ['postponed', 'cancelled', 'suspended'].includes(t.status)]
    ];
    const zone = new Map(dati.zones.map(z => [z.id, nomeZona(z)]));
    for (const [nome, predicato] of gruppi) {
      const card = nodo('div', undefined, 'idrico-scheda');
      card.append(nodo('h3', nome));
      const selezione = dati.turns.filter(predicato).sort((a, b) => a.date.localeCompare(b.date));
      const lista = nodo('ul');
      for (const t of selezione) lista.append(nodo('li', [zone.get(t.zone_id), nomeTurno(t), stati[t.status], t.note].filter(Boolean).join(' · ')));
      card.append(selezione.length ? lista : nodo('p', 'Nessun dato pubblicato nel periodo consultabile.'));
      el('idrico-agenda-gruppi').append(card);
    }
    const mancata = (dati.reports || []).filter(r => r.kind === 'missing');
    const card = nodo('div', undefined, 'idrico-scheda');
    card.append(nodo('h3', 'Segnalazioni dei cittadini'),
      riga('Mancata erogazione, verificate', mancata.filter(r => r.review_status === 'verified').reduce((n, r) => n + r.count, 0)),
      riga('Mancata erogazione, da verificare', mancata.filter(r => r.review_status === 'pending').reduce((n, r) => n + r.count, 0)));
    el('idrico-agenda-gruppi').append(card);
  }

  function opzione(select, valore, testo) {
    const option = nodo('option', testo);
    option.value = valore;
    select.append(option);
  }

  function csvCampo(valore) {
    let testo = String(valore ?? '');
    if (/^[\s\uFEFF]*[=+@-]|^[\t\r\n]/u.test(testo)) testo = "'" + testo;
    return '"' + testo.replaceAll('"', '""') + '"';
  }

  function scaricaCsv(righe) {
    const csv = '\ufeff' + righe.map(campi => campi.map(csvCampo).join(';')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = link('Scarica CSV', url);
    a.download = 'osservatorio-idrico-canicatti.csv';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function tabella(titoli, righe) {
    const contenitore = nodo('div', undefined, 'idrico-tabella');
    const t = nodo('table');
    const head = t.createTHead().insertRow();
    for (const titolo of titoli) {
      const th = nodo('th', titolo);
      th.scope = 'col';
      head.append(th);
    }
    const corpo = t.createTBody();
    for (const r of righe) {
      const tr = corpo.insertRow();
      for (const campo of r) tr.append(nodo('td', campo));
    }
    contenitore.append(t);
    return contenitore;
  }

  function report(dati, da, a, zone) {
    const perId = new Map(zone.map(z => [z.id, z]));
    const turni = dati.turns.filter(t => perId.has(t.zone_id)).sort((x, y) => x.date.localeCompare(y.date));
    const segnalazioni = (dati.reports || []).filter(r => perId.has(r.zone_id));
    const box = el('idrico-report');
    box.replaceChildren(nodo('h3', 'Report dal ' + nomeData(da) + ' al ' + nomeData(a)),
      riga('Zone incluse', zone.length),
      riga('Fonte dei turni', fonte),
      nodo('p', 'Gli intervalli sono differenze in giorni di calendario tra date distinte con turni programmati. La copertura dipende dalle pubblicazioni acquisite. Le segnalazioni sono testimonianze e restano separate dalle eventuali conferme ufficiali.'));
    const copertura = new Map();
    for (const c of dati.coverage || []) {
      if (!copertura.has(c.zone_id)) copertura.set(c.zone_id, new Set());
      copertura.get(c.zone_id).add(c.date);
    }
    const attesi = Math.round((Date.parse(a) - Date.parse(da)) / 86400000) + 1;
    const conteggi = zone.map(z => {
      const giorniCoperti = copertura.get(z.id) || new Set();
      const programmati = turni.filter(t => t.zone_id === z.id && ['scheduled', 'modified'].includes(t.status));
      const date = [...new Set(programmati.map(t => t.date))];
      const intervalli = date.slice(1).flatMap((giorno, i) => {
        const gap = (Date.parse(giorno) - Date.parse(date[i])) / 86400000;
        for (let d = 1; d < gap; d++) {
          if (!giorniCoperti.has(spostaData(date[i], d))) return [];
        }
        return [gap];
      });
      return {
        label: nomeZona(z), count: programmati.length,
        media: intervalli.length ? giorni(intervalli.reduce((x, y) => x + y, 0) / intervalli.length) : '—',
        max: intervalli.length ? giorni(Math.max(...intervalli)) : '—',
        storico: nomeData(z.history_since), giorniCoperti: giorniCoperti.size, copertura: giorniCoperti.size + "/" + attesi
      };
    });
    const lista = nodo('ul', undefined, 'idrico-barre');
    const massimo = Math.max(1, ...conteggi.map(z => z.count));
    for (const z of conteggi) {
      const li = nodo('li');
      const p = nodo('progress');
      p.max = massimo;
      p.value = z.count;
      p.setAttribute('aria-label', z.label + ', turni programmati');
      li.append(document.createTextNode(z.label + ' · ' + z.count + ' '), p);
      lista.append(li);
    }
    if (conteggi.length) {
      box.append(nodo('h4', 'Turni programmati per zona'), lista,
        tabella(['Zona', 'Turni', 'Intervallo medio', 'Intervallo massimo', 'Storico dal', 'Giorni coperti'],
          conteggi.map(z => [z.label, z.count, z.media, z.max, z.storico, z.copertura])));
    }
    const serie = [
      {
        titolo: 'Programmazione AICA', colonne: ['Zona', 'Data', 'Inizio', 'Fine', 'Stato', 'Nota'],
        righe: turni.map(t => [nomeZona(perId.get(t.zone_id)), t.date, t.start || '', t.end || '', stati[t.status] || t.status, t.note || ''])
      }, {
        titolo: 'Erogazioni documentate', colonne: ['Zona', 'Data', 'Fonte della conferma'],
        righe: (dati.confirmations || []).filter(c => perId.has(c.zone_id))
          .map(c => [nomeZona(perId.get(c.zone_id)), c.served_on, c.source_url])
      }, {
        titolo: 'Segnalazioni aggregate', colonne: ['Zona', 'Data', 'Esito', 'Verifica', 'Numero'],
        righe: segnalazioni.map(r => [nomeZona(perId.get(r.zone_id)), r.date, esiti[r.kind] || r.kind, r.review_status === 'verified' ? 'Verificata' : 'Da verificare', r.count])
      }
    ];
    for (const sezione of serie) {
      box.append(nodo('h4', sezione.titolo), sezione.righe.length ? tabella(sezione.colonne, sezione.righe)
        : nodo('p', 'Dati non disponibili per i filtri selezionati.'));
    }
    if (conteggi.some(z => z.giorniCoperti < attesi) || dati.stale) {
      box.append(nodo('p', 'Copertura incompleta. Controlla la data di inizio dello storico e l’ultimo aggiornamento riuscito.'));
    }
    const contenuto = [
      ['Periodo dal', da, 'al', a], ['Fonte', fonte],
      ['Zona', 'Turni programmati', 'Intervallo medio', 'Intervallo massimo', 'Storico dal', 'Giorni coperti'],
      ...conteggi.map(z => [z.label, z.count, z.media, z.max, z.storico, z.copertura]),
      ...serie.flatMap(x => [[], [x.titolo], x.colonne, ...x.righe])
    ];
    el('idrico-csv').onclick = () => scaricaCsv(contenuto);
    el('idrico-csv').disabled = false;
    el('idrico-stampa').disabled = false;
  }

  async function avvia() {
    const messaggio = el('idrico-aggiornamento');
    let oggi = oggiRoma.format(new Date());
    const periodo = el('idrico-periodo');
    const da = el('idrico-da');
    const a = el('idrico-a');
    const selectZona = el('idrico-zona');
    const selectSerbatoio = el('idrico-serbatoio');
    const form = el('idrico-form');
    function periodoScelto() {
      if (periodo.value === 'personalizzato') return;
      a.value = oggi;
      da.value = periodo.value === 'anno' ? oggi.slice(0, 4) + '-01-01' : spostaData(oggi, 1 - Number(periodo.value));
    }
    periodoScelto();
    periodo.addEventListener('change', periodoScelto);
    for (const campo of [da, a]) campo.addEventListener('change', () => { periodo.value = 'personalizzato'; });
    let dati;
    try {
      dati = await leggi();
    } catch {
      messaggio.textContent = 'Dati temporaneamente non disponibili. Consulta la fonte ufficiale AICA.';
      return;
    }
    if (!dati.public_visible) return;
    el('cp-idrico').hidden = false;
    el('cp-idrico-accesso').hidden = false;
    if (!dati.last_success) {
      messaggio.textContent = 'Prima acquisizione in attesa. Consulta la fonte ufficiale AICA.';
      return;
    }
    oggi = dati.as_of || oggi;
    periodoScelto();
    messaggio.textContent = 'Ultimo aggiornamento riuscito ' + oraRoma.format(new Date(dati.last_success)) +
      (dati.stale ? ' · Aggiornamento in ritardo. Sono visualizzati gli ultimi dati validi.' : '') +
      (dati.date_basis === 'aica_today_rule' || dati.date_basis === 'reused'
        ? ' · Calendario ricostruito dalle intestazioni settimanali AICA.' : '');
    el('idrico-contenuto').hidden = false;
    indicatori(dati);
    agenda(dati, oggi);
    const formZona = form.elements.zone_id;
    const zone = [...dati.zones].sort(confrontaGiorni('scheduled_days'));
    for (const z of [...zone].sort((x, y) => nomeZona(x).localeCompare(nomeZona(y), 'it', { numeric: true }))) {
      opzione(formZona, z.id, nomeZona(z));
    }
    for (const nome of [...new Set(zone.map(z => z.reservoir))].sort()) opzione(selectSerbatoio, nome, nome);
    function opzioniZona() {
      const corrente = selectZona.value;
      selectZona.replaceChildren();
      opzione(selectZona, '', 'Tutte');
      for (const z of zone.filter(z => !selectSerbatoio.value || z.reservoir === selectSerbatoio.value)) opzione(selectZona, z.id, nomeZona(z));
      if ([...selectZona.options].some(o => o.value === corrente)) selectZona.value = corrente;
    }
    opzioniZona();
    selectSerbatoio.addEventListener('change', opzioniZona);
    function azioni(zona) {
      const box = nodo('div', undefined, 'idrico-azioni');
      const storico = link('Storico della zona', '#idrico-storico');
      storico.addEventListener('click', () => {
        selectSerbatoio.value = zona.reservoir;
        opzioniZona();
        selectZona.value = zona.id;
        caricaReport();
      });
      const segnala = link('Segnala l’erogazione', '#idrico-segnalazioni');
      segnala.addEventListener('click', () => { formZona.value = zona.id; });
      box.append(storico, segnala);
      return box;
    }
    const input = el('idrico-ricerca');
    function mostraZone() {
      const risultati = zone.filter(z => cerca(z, input.value));
      el('idrico-esito').textContent = risultati.length + ' zone' +
        (input.value.trim() && risultati.length > 1 ? ' · Confronta le vie e i tratti indicati prima di scegliere.' : '');
      el('idrico-zone').replaceChildren(...risultati.map(z => scheda(z, dati, azioni)));
    }
    input.addEventListener('input', mostraZone);
    const idZona = new URLSearchParams(location.search).get('zona');
    if (zone.some(z => z.id === idZona)) {
      const z = zone.find(z => z.id === idZona);
      input.value = nomeZona(z);
      formZona.value = idZona;
      selectZona.value = idZona;
    }
    mostraZone();
    const conferme = zone.filter(z => Number.isFinite(z.confirmed_days)).sort(confrontaGiorni('confirmed_days'));
    el('idrico-conferme').replaceChildren(...(conferme.length
      ? conferme.map(z => nodo('li', nomeZona(z) + ' · ' + giorni(z.confirmed_days)))
      : [nodo('li', 'Erogazione effettiva non verificata')]));
    let richiestaReport = 0;
    async function caricaReport() {
      const indice = ++richiestaReport;
      const inizio = da.value;
      const fine = a.value;
      const selezione = zone.filter(z =>
        (!selectSerbatoio.value || z.reservoir === selectSerbatoio.value) && (!selectZona.value || z.id === selectZona.value));
      const stato = el('idrico-report-stato');
      el('idrico-report').replaceChildren();
      el('idrico-csv').disabled = true;
      el('idrico-stampa').disabled = true;
      if (!inizio || !fine || inizio > fine || (Date.parse(fine) - Date.parse(inizio)) / 86400000 > 366) {
        stato.textContent = 'Seleziona un intervallo valido di massimo 367 giorni.';
        return;
      }
      stato.textContent = 'Caricamento del report…';
      try {
        const storico = await leggi({ p_da: inizio, p_a: fine });
        if (indice !== richiestaReport) return;
        report(storico, inizio, fine, selezione);
        stato.textContent = '';
      } catch {
        if (indice === richiestaReport) stato.textContent = 'Report non disponibile. Riprova o scegli un intervallo più breve.';
      }
    }
    el('idrico-filtri').addEventListener('submit', evento => { evento.preventDefault(); caricaReport(); });
    el('idrico-stampa').addEventListener('click', () => window.print());
    form.elements.date.min = spostaData(oggi, -30);
    form.elements.date.max = oggi;
    form.elements.date.value = oggi;
    form.addEventListener('submit', async evento => {
      evento.preventDefault();
      const invio = el('idrico-invio');
      const bottone = form.querySelector('button');
      bottone.disabled = true;
      invio.textContent = 'Invio in corso…';
      try {
        const corpo = Object.fromEntries(new FormData(form));
        await richiesta('/functions/v1/cp-idrico', { action: 'report', ...corpo, time: corpo.time || null });
        form.elements.note.value = '';
        invio.textContent = 'Segnalazione inviata. Sarà esaminata dalla redazione.';
      } catch (errore) {
        invio.textContent = errore.message === '429' ? 'Hai raggiunto il limite di invii. Riprova più tardi.'
          : 'Invio non riuscito. Controlla i dati e riprova.';
      } finally {
        bottone.disabled = false;
      }
    });
    caricaReport();
  }

  async function integraMappa(mappa, perdite) {
    const controllo = el('cp-idrico-modalita');
    const scelta = el('cp-idrico-modo');
    const legenda = el('cp-idrico-legenda');
    const legendaPerdite = document.querySelector('#cp-perdite-home .cp-perdite-legenda');
    if (!controllo) return;
    const dati = await leggi().catch(() => null);
    if (!dati?.public_visible) return;
    if (!perdite) {
      scelta.value = 'distribuzione';
      for (const opzione of scelta.options) opzione.disabled = opzione.value !== 'distribuzione';
    }
    controllo.hidden = false;
    const distribuzione = window.L.layerGroup();

    function mostraModo() {
      const modo = scelta.value;
      mappa.closePopup();
      if (perdite) {
        if (modo === 'distribuzione') mappa.removeLayer(perdite);
        else perdite.addTo(mappa);
      }
      if (modo === 'perdite') mappa.removeLayer(distribuzione);
      else distribuzione.addTo(mappa);
      legenda.hidden = modo === 'perdite';
      if (legendaPerdite) legendaPerdite.hidden = modo === 'distribuzione';
      if (!distribuzione.getLayers().length) {
        legenda.replaceChildren(document.createTextNode('Punti delle zone in attesa di validazione. '),
          link('Consulta le zone e cerca per via', '#cp-idrico'));
        return;
      }
      const soglie = dati.thresholds || [2, 4, 6, 9];
      legenda.replaceChildren(document.createTextNode('Giorni dall’ultimo turno programmato · '));
      const nomi = soglie.map((limite, i) => (i ? soglie[i - 1] + 1 : 0) + '–' + limite);
      nomi.push((soglie[3] + 1) + '+', 'Dato insufficiente');
      nomi.forEach((nome, i) => legenda.append(nodo('span', nome, 'idrico-attesa idrico-banda-' + i), document.createTextNode(' ')));
      legenda.append(document.createTextNode('Soglie informative della piattaforma. I punti indicano riferimenti verificati per zona.'));
    }
    scelta.addEventListener('change', mostraModo);
    for (const z of dati.zones.filter(z => Number.isFinite(z.lat) && Number.isFinite(z.lng))) {
      const testo = Number.isFinite(z.scheduled_days) ? String(z.scheduled_days) : '?';
      const marker = window.L.marker([z.lat, z.lng], {
        title: nomeZona(z) + ' · ' + giorni(z.scheduled_days),
        alt: nomeZona(z) + ' · ' + giorni(z.scheduled_days),
        icon: window.L.divIcon({
          className: 'idrico-marker', iconSize: [32, 32], iconAnchor: [16, 16],
          html: nodo('span', testo, banda(z.scheduled_days, dati.thresholds))
        })
      }).addTo(distribuzione);
      marker.bindPopup(() => scheda(z, dati, zona => link('Storico e segnalazioni', 'perdite-idriche.html?zona=' + encodeURIComponent(zona.id) + '#cp-idrico')),
        { maxWidth: 310, maxHeight: 340 });
    }
    mostraModo();
  }

  async function mappaAutonoma(creaMappa) {
    const contenitore = el('cp-idrico-mappa-autonoma');
    if (!contenitore) return;
    const dati = await leggi().catch(() => null);
    if (!dati?.public_visible) return;
    contenitore.hidden = false;
    try {
      await integraMappa(await creaMappa(contenitore.id), null);
    } catch {
      contenitore.hidden = true;
    }
  }

  if (el('cp-idrico')) avvia();
  const anteprima = el('cp-idrico-anteprima');
  if (anteprima) leggi().then(dati => { anteprima.hidden = !dati.public_visible; }).catch(() => {});
  return { integraMappa, mappaAutonoma };
})();

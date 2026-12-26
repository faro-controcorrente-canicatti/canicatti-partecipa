'use strict';

const cpIdricoAdmin = (() => {
  const el = name => document.getElementById('cp-ia-' + name);
  const section = document.getElementById('sezioneIdrico');
  const thresholds = ['verde', 'giallo', 'arancio', 'rosso'];
  const dateTimeFormatter = new Intl.DateTimeFormat('it-IT', {
    dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Rome'
  });
  const calendarFormatter = new Intl.DateTimeFormat('it-IT', {
    dateStyle: 'short', timeZone: 'UTC'
  });
  const romeFormatter = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Europe/Rome'
  });
  const numberFormatter = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 1 });
  const turnStatus = {
    scheduled: 'Programmato', cancelled: 'Annullato', postponed: 'Rinviato',
    suspended: 'Sospeso', confirmed: 'Erogazione confermata', changed: 'Modificato',
    unknown: 'Da verificare', withdrawn: 'Rimosso dal foglio AICA'
  };
  const reportTypes = {
    regular: 'Arrivo regolare', missing: 'Mancato arrivo',
    low_pressure: 'Pressione insufficiente', late: 'Arrivo in ritardo',
    ended_early: 'Interruzione anticipata'
  };
  const reportStatus = {
    pending: 'Da verificare', verified: 'Verificata', rejected: 'Archiviata'
  };
  const syncStatus = {
    ok: 'Riuscita', success: 'Riuscita', running: 'In corso', failed: 'Fallita',
    paused: 'In pausa', limited: 'Intervallo minimo non trascorso', busy: 'Già in corso'
  };
  const syncError = {
    source_structure: 'Struttura della fonte da verificare', stale_calendar: 'Calendario scaduto',
    ambiguous_calendar: 'Periodo da verificare', anchor_mismatch: 'Data e intestazioni non corrispondenti',
    source_unavailable: 'Fonte AICA non raggiungibile', database: 'Errore di archiviazione',
    lease_expired: 'Sincronizzazione scaduta'
  };
  const dateBasis = {
    source: 'Data esplicita nella fonte', verified_anchor: 'Data verificata nel pannello',
    aica_today_rule: 'Periodo attribuito con la regola “Evidenzia oggi” di AICA', reused: 'Periodo già acquisito'
  };
  const alertKinds = {
    stale: 'Aggiornamento in ritardo', sync_failure: 'Sincronizzazione fallita',
    source_structure: 'Struttura AICA variata', long_wait: 'Attesa oltre la soglia',
    reported_missing: 'Segnalazioni di mancato arrivo', postponed: 'Turno rinviato',
    cancelled: 'Turno annullato', suspended: 'Turno sospeso'
  };
  let operation, snapshot, history, anchorSignature, map, mapLoading, marker;
  let generation = 0;

  function authorized() {
    return token && cpIsOwner() && cpTokenLevel(token) === 'aal2';
  }

  function node(tag, value) {
    const element = document.createElement(tag);
    if (value !== undefined) element.textContent = value;
    return element;
  }

  function button(label, action) {
    const element = node('button', label);
    element.type = 'button';
    element.addEventListener('click', action);
    return element;
  }

  function message(value) {
    el('stato').textContent = value;
  }

  function date(value) {
    if (!value) return 'Dato non disponibile';
    const parsed = new Date(value);
    if (!Number.isFinite(parsed.valueOf())) return 'Dato non disponibile';
    return (/^\d{4}-\d{2}-\d{2}$/.test(value) ? calendarFormatter : dateTimeFormatter).format(parsed);
  }

  function label(zone) {
    return [zone.reservoir, zone.label].filter(Boolean).join(' · ');
  }

  function rows(container, columns, items, empty) {
    container.replaceChildren();
    if (!items.length) {
      container.append(node('p', empty));
      return;
    }
    const wrap = node('div');
    wrap.style.overflowX = 'auto';
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', columns.join(', '));
    const table = node('table');
    table.className = 'cp-visite-table';
    const headerRow = table.createTHead().insertRow();
    for (const column of columns) {
      const header = node('th', column);
      header.scope = 'col';
      headerRow.append(header);
    }
    const body = table.createTBody();
    for (const item of items) {
      const row = body.insertRow();
      for (const value of item) {
        const cell = row.insertCell();
        if (value instanceof Node) cell.append(value);
        else cell.textContent = value ?? '—';
      }
    }
    wrap.append(table);
    container.append(wrap);
  }

  async function request(path, data, signal) {
    if (!authorized()) throw new Error('Accesso riservato al proprietario con secondo fattore.');
    const response = await fetch(SUPABASE_URL + path, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      signal,
      cache: 'no-store'
    });
    if (response.status === 204) return null;
    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error('Risposta del server non disponibile (HTTP ' + response.status + ').');
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw new Error('Sessione o autorizzazione non valida. Accedi con il secondo fattore.');
      throw new Error(result?.message || result?.error || ('Errore HTTP ' + response.status + '.'));
    }
    return result;
  }

  function rpc(name, data, signal) {
    return request('/rest/v1/rpc/' + name, data, signal);
  }

  function setBusy(busy) {
    el('contenuto').inert = busy;
    el('comandi').inert = busy;
    section.setAttribute('aria-busy', String(busy));
  }

  async function run(work, pending) {
    if (!authorized()) {
      message('Accedi come proprietario con il secondo fattore.');
      return;
    }
    if (operation) return;
    const controller = new AbortController();
    operation = controller;
    setBusy(true);
    message(pending);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]);
    try {
      await work(signal);
    } catch (error) {
      if (!controller.signal.aborted) {
        message(signal.aborted ? 'Tempo di attesa esaurito. Ricarica lo stato per verificare l’esito.' : error.message);
      }
    } finally {
      if (operation === controller) {
        operation = undefined;
        setBusy(false);
      }
    }
  }

  function selectedZone() {
    return snapshot?.zones?.find(zone => String(zone.id) === el('zona').value);
  }

  function position(center) {
    marker?.remove();
    marker = undefined;
    const lat = el('lat').valueAsNumber;
    const lng = el('lng').valueAsNumber;
    if (!map || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
    marker = cpPerdite.punto(map, [lat, lng], 'Punto rappresentativo selezionato', 'scelta');
    if (center) map.setView([lat, lng], 16);
  }

  async function openMap() {
    if (!authorized() || !selectedZone()) return;
    el('mappa').hidden = false;
    if (map) {
      map.invalidateSize();
      position(true);
      return;
    }
    if (mapLoading) return;
    const current = generation;
    el('mappa-stato').textContent = 'Caricamento mappa…';
    const loading = cpPerdite.creaMappa(el('mappa').id);
    mapLoading = loading;
    try {
      const instance = await loading;
      if (current !== generation || !authorized()) {
        instance.remove();
        return;
      }
      map = instance;
      map.on('click', event => {
        if (!authorized() || !selectedZone() || operation) return;
        el('lat').value = event.latlng.lat.toFixed(6);
        el('lng').value = event.latlng.lng.toFixed(6);
        position(false);
      });
      position(true);
      el('mappa-stato').textContent = 'Seleziona un punto verificato oppure inserisci le coordinate.';
    } catch {
      if (current === generation) el('mappa-stato').textContent = 'Mappa non disponibile. Puoi inserire le coordinate.';
    } finally {
      if (mapLoading === loading) mapLoading = undefined;
    }
  }

  function renderZone() {
    const zone = selectedZone();
    const details = el('zona-dettagli');
    details.replaceChildren();
    el('geo').hidden = !zone;
    if (!zone) return;
    const official = Array.isArray(zone.streets) ? zone.streets.join(' · ') : zone.streets;
    details.append(
      node('h4', 'Vie pubblicate da AICA'),
      node('p', official || 'Vie non disponibili.'),
      node('p', zone.history_since ? 'Storico disponibile dal ' + date(zone.history_since) : 'Storico della zona non disponibile.'),
      node('p', 'Ultimo turno programmato: ' + turnDate(zone.last_scheduled)),
      node('p', 'Prossimo turno: ' + turnDate(zone.next_scheduled)),
      node('p', zone.last_confirmed ? 'Ultima erogazione confermata: ' + date(zone.last_confirmed) : 'Erogazione effettiva non verificata')
    );
    el('lat').value = zone.lat ?? '';
    el('lng').value = zone.lng ?? '';
    el('vie').value = zone.street_override ?? '';
    el('fonte-geo').value = zone.geometry_source ?? '';
    position(true);
  }

  function turnDate(turn) {
    if (!turn?.date) return 'Dato non disponibile';
    return [date(turn.date), turn.start?.slice(0, 5)].filter(Boolean).join(' · ');
  }

  function displayZones(zones) {
    const select = el('zona');
    const before = select.value;
    select.replaceChildren(new Option(zones.length ? 'Seleziona una zona' : 'Nessuna zona acquisita', ''));
    for (const zone of zones) select.add(new Option(label(zone), String(zone.id)));
    if (zones.some(zone => String(zone.id) === before)) select.value = before;
    select.disabled = zones.length === 0;
    renderZone();
  }

  function renderLogs(logs) {
    rows(el('log'),
      ['Inizio', 'Fine', 'Avvio', 'Esito', 'Dettagli'],
      logs.map(log => [
        date(log.started), date(log.finished), { cron: 'Pianificato', admin: 'Manuale' }[log.trigger] || log.trigger,
        syncStatus[log.status] || log.status, [
          syncError[log.error_code] || log.error_code,
          log.detail?.message,
          log.detail?.zones !== undefined ? log.detail.zones + ' zone' : '',
          log.detail?.changes !== undefined ? log.detail.changes + ' variazioni' : '',
          dateBasis[log.detail?.date_basis]
        ].filter(Boolean).join(' · ')
      ]),
      'Nessuna sincronizzazione registrata.');
  }

  function renderAlerts(alerts) {
    const zoneNames = new Map((snapshot.zones || []).map(zone => [zone.id, label(zone)]));
    rows(el('avvisi'), ['Rilevato il', 'Avviso', 'Zona', 'Dettagli'], alerts.map(alert => [
      date(alert.created_at), alertKinds[alert.kind] || syncError[alert.kind] || alert.kind,
      zoneNames.get(alert.zone_id), [
        alert.details?.date ? date(alert.details.date) : '',
        alert.details?.days !== undefined ? alert.details.days + ' giorni' : '',
        alert.details?.count !== undefined ? alert.details.count + ' segnalazioni' : '',
        alert.details?.threshold !== undefined ? 'Soglia ' + alert.details.threshold : ''
      ].filter(Boolean).join(' · ')
    ]), 'Nessun avviso registrato.');
  }

  function renderAudit(entries) {
    const zoneNames = new Map((snapshot.zones || []).map(zone => [zone.id, label(zone)]));
    const actions = {
      geography: 'Associazioni territoriali', settings: 'Impostazioni',
      review: 'Verifica segnalazione'
    };
    rows(el('audit'), ['Data', 'Intervento', 'Dettagli'], entries.map(entry => {
      const { details = {} } = entry;
      const next = details.new;
      let context;
      if (entry.action === 'geography') {
        context = [zoneNames.get(next?.zone_id), next?.source].filter(Boolean).join(' · ');
      } else if (entry.action === 'review') {
        context = [reportStatus[details.old], reportStatus[next], details.id].filter(Boolean).join(' · ');
      } else if (entry.action === 'settings') {
        const changes = details.changes || {};
        context = [
          'public_visible' in changes ? (changes.public_visible ? 'Turni pubblici' : 'Turni nascosti sul sito') : '',
          'enabled' in changes ? (changes.enabled ? 'Pianificazione attiva' : 'Pianificazione in pausa') : '',
          changes.thresholds?.length ? 'Soglie: ' + changes.thresholds.join(', ') : '',
          changes.anchor_date ? 'Data di riferimento: ' + date(changes.anchor_date) : '',
          changes.alert_wait_days != null ? 'Soglia di attesa: ' + changes.alert_wait_days : '',
          changes.alert_missing_count != null ? 'Soglia segnalazioni: ' + changes.alert_missing_count : '',
          'notify_admin_email' in changes ? (changes.notify_admin_email ? 'Email attive' : 'Email disattivate') : ''
        ].filter(Boolean).join(' · ');
      }
      return [date(entry.happened), actions[entry.action] || entry.action, context];
    }), 'Nessuna modifica amministrativa registrata.');
  }

  function renderReports(reports) {
    const zoneNames = new Map((snapshot.zones || []).map(zone => [zone.id, label(zone)]));
    rows(el('segnalazioni'), ['Data osservata', 'Zona', 'Esito', 'Dettagli', 'Verifica'],
      reports.map(report => {
        const actions = node('div');
        actions.append(node('p', reportStatus[report.review_status] || report.review_status));
        if (report.review_status !== 'verified') actions.append(button('Verifica', () => moderate(report.id, 'verified')));
        if (report.review_status !== 'rejected') actions.append(button('Archivia', () => moderate(report.id, 'rejected')));
        const observation = [date(report.date), report.time].filter(Boolean).join(' ');
        return [
          observation, zoneNames.get(report.zone_id) || 'Zona senza denominazione',
          reportTypes[report.kind] || report.kind, [report.street, report.note].filter(Boolean).join(' · '), actions
        ];
      }), 'Nessuna segnalazione registrata.');
  }

  function renderState(result) {
    snapshot = result;
    el('contenuto').hidden = false;
    el('sync').disabled = false;
    const config = result.settings;
    const pending = result.runs?.[0];
    anchorSignature = ['ambiguous_calendar', 'anchor_mismatch', 'stale_calendar'].includes(pending?.error_code)
      ? pending.detail?.signature : undefined;
    el('abilitata').checked = config.enabled;
    el('pubblica').checked = config.public_visible === true;
    el('avviso-giorni').value = config.alert_wait_days;
    el('avviso-segnalazioni').value = config.alert_missing_count;
    el('avviso-email').checked = config.notify_admin_email;
    el('ancora').value = '';
    el('ancora').disabled = !anchorSignature;
    el('data-foglio').textContent = anchorSignature
      ? 'L’ultimo controllo richiede una verifica del periodo. Dopo aver salvato, avvia una sincronizzazione.'
      : 'Il campo si attiva quando il registro segnala un periodo ambiguo.';
    const calendar = config.calendar || [];
    el('periodo').textContent = [
      calendar.length ? 'Periodo acquisito: ' + date(calendar[0]) + ' – ' + date(calendar.at(-1)) : 'Nessun periodo acquisito.',
      dateBasis[config.date_basis],
      config.anchor_date ? 'Data di riferimento salvata: ' + date(config.anchor_date) : ''
    ].filter(Boolean).join(' · ');
    config.thresholds.forEach((value, index) => { el(thresholds[index]).value = value; });
    el('aggiornamento').textContent = config.last_success
      ? 'Ultima sincronizzazione riuscita: ' + date(config.last_success)
      : 'Nessuna sincronizzazione riuscita registrata.';
    displayZones(result.zones || []);
    renderLogs(result.runs || []);
    renderAlerts(result.alerts || []);
    renderAudit(result.audit || []);
    renderReports(result.reports || []);
  }

  async function refresh(signal, completion = 'Dati amministrativi aggiornati.') {
    const result = await rpc('cp_idrico_admin', {}, signal);
    if (signal.aborted) return;
    renderState(result);
    message(completion);
  }

  function changedZone() {
    history = undefined;
    el('csv').disabled = true;
    el('statistiche').replaceChildren();
    renderZone();
  }

  async function configure(action, values, pending, completion) {
    await run(async signal => {
      await rpc(action, values, signal);
      await refresh(signal, completion);
    }, pending);
  }

  function moderate(id, status) {
    if (!authorized() || operation) return;
    configure('cp_idrico_verifica', { p_id: id, p_status: status },
      'Salvataggio verifica…', 'Esito della verifica salvato.');
  }

  function bindForm(name, action) {
    el(name).addEventListener('submit', event => {
      event.preventDefault();
      if (authorized() && !operation) action();
    });
  }

  function saveSettings() {
    const values = thresholds.map(name => el(name).valueAsNumber);
    if (values.some((value, index) => !Number.isInteger(value) || (index > 0 && value <= values[index - 1]))) {
      message('Inserisci quattro soglie di giorni intere e in ordine crescente.');
      el('verde').focus();
      return;
    }
    const anchor = el('ancora').value;
    const settings = {
      enabled: el('abilitata').checked,
      public_visible: el('pubblica').checked,
      thresholds: values,
      alert_wait_days: el('avviso-giorni').valueAsNumber,
      alert_missing_count: el('avviso-segnalazioni').valueAsNumber,
      notify_admin_email: el('avviso-email').checked
    };
    if (anchor && anchorSignature) {
      settings.anchor_date = anchor;
      settings.anchor_signature = anchorSignature;
    }
    configure('cp_idrico_configura', { p_settings: settings },
      'Salvataggio impostazioni…', 'Impostazioni salvate.');
  }

  function savePosition() {
    const zone = selectedZone();
    if (!zone) return;
    const lat = el('lat').value === '' ? null : el('lat').valueAsNumber;
    const lng = el('lng').value === '' ? null : el('lng').valueAsNumber;
    if ((lat === null) !== (lng === null) || (lat !== null && (!Number.isFinite(lat) || !Number.isFinite(lng)))) {
      message('Inserisci entrambe le coordinate o svuota entrambi i campi.');
      el('lat').focus();
      return;
    }
    const source = el('fonte-geo').value.trim();
    if (!source) {
      message('Indica la fonte o la motivazione della modifica.');
      el('fonte-geo').focus();
      return;
    }
    configure('cp_idrico_geografia', {
      p_zone: zone.id, p_lat: lat, p_lng: lng, p_streets: el('vie').value.trim() || null, p_source: source
    }, 'Salvataggio cartografia…', 'Associazione locale salvata.');
  }

  function summarize(turns) {
    const byZone = new Map();
    for (const turn of turns) {
      if (!byZone.has(turn.zone_id)) byZone.set(turn.zone_id, { scheduled: [], variations: 0 });
      const entry = byZone.get(turn.zone_id);
      if (turn.status === 'scheduled') entry.scheduled.push(turn.date);
      if (['postponed', 'cancelled', 'suspended'].includes(turn.status)) entry.variations++;
    }
    return byZone;
  }

  function formatInterval(scheduled) {
    const times = Array.from(new Set(scheduled.map(day => Date.parse(day)))).sort((a, b) => a - b);
    if (times.length < 2) return ['Dato non disponibile', 'Dato non disponibile'];
    const intervals = times.slice(1).map((time, index) => (time - times[index]) / 86400000);
    return [
      numberFormatter.format(intervals.reduce((sum, days) => sum + days, 0) / intervals.length),
      numberFormatter.format(Math.max(...intervals))
    ];
  }

  function renderHistory(data) {
    history = data;
    const stats = el('statistiche');
    const intervals = summarize(data.turns);
    const groups = node('div');
    rows(groups, ['Zona', 'Giorni coperti', 'Turni programmati', 'Variazioni', 'Intervallo medio (giorni)', 'Intervallo massimo (giorni)'],
      Array.from(data.zones.values(), zone => {
        const aggregate = intervals.get(zone.id);
        const scheduled = aggregate?.scheduled || [];
        const covered = data.coverage.get(zone.id) || 0;
        const coverage = covered + ' su ' + data.days + (covered < data.days ? ' · Copertura parziale' : '');
        return [label(zone), coverage, scheduled.length, aggregate?.variations || 0, ...formatInterval(scheduled)];
      }), 'Nessuna zona per questo periodo.');
    stats.replaceChildren(groups);
    const turns = node('div');
    rows(turns, ['Zona', 'Data', 'Inizio', 'Fine', 'Stato', 'Nota AICA'],
      data.turns.map(turn => [
        label(data.zones.get(turn.zone_id) || {}), date(turn.date), turn.start, turn.end,
        turnStatus[turn.status] || turn.status, turn.note
      ]), 'Nessun turno disponibile nel periodo.');
    stats.append(node('h4', 'Turni nel periodo'), turns);
    if (data.revisions) {
      const revisions = node('div');
      rows(revisions, ['Acquisita il', 'Data del turno', 'Inizio', 'Fine', 'Stato', 'Nota AICA'],
        data.revisions.map(turn => [
          date(turn.changed_at), date(turn.date), turn.start, turn.end,
          turnStatus[turn.status] || turn.status, turn.note
        ]), 'Nessuna revisione disponibile nel periodo.');
      stats.append(node('h4', 'Versioni della programmazione'), revisions);
    }
    el('csv').disabled = data.turns.length === 0;
  }

  function loadHistory() {
    const localDate = Object.fromEntries(romeFormatter.formatToParts(new Date()).map(part => [part.type, part.value]));
    const midday = Date.UTC(Number(localDate.year), Number(localDate.month) - 1, Number(localDate.day), 12);
    const shift = days => new Date(midday + days * 86400000).toISOString().slice(0, 10);
    const from = el('da').value || shift(-29);
    const to = el('a').value || shift(14);
    if (from && to && from > to) {
      message('Scegli una data finale uguale o successiva alla data iniziale.');
      return;
    }
    if (Date.parse(to) - Date.parse(from) > 366 * 86400000) {
      message('Seleziona un intervallo di al massimo 367 giorni.');
      return;
    }
    const zone = selectedZone();
    run(async signal => {
      const range = { p_da: from, p_a: to };
      const [data, revisions] = await Promise.all([
        rpc('cp_idrico_pubblico', range, signal),
        zone ? rpc('cp_idrico_storico_admin', { p_zone: zone.id, ...range }, signal) : null
      ]);
      if (signal.aborted) return;
      const zones = new Map(data.zones.filter(item => !zone || item.id === zone.id).map(item => [item.id, item]));
      const coverage = new Map();
      for (const day of data.coverage || []) coverage.set(day.zone_id, (coverage.get(day.zone_id) || 0) + 1);
      renderHistory({
        zones, revisions, turns: data.turns.filter(turn => zones.has(turn.zone_id)),
        coverage, days: (Date.parse(to) - Date.parse(from)) / 86400000 + 1,
        source: data.source || 'https://www.aicaonline.it/turni-idrici-2/'
      });
      message('Storico caricato.');
    }, 'Caricamento storico…');
  }

  function csvField(value) {
    const text = String(value ?? '');
    const safe = /^[\s\uFEFF]*[=+@\-]/u.test(text) || /^[\t\r\n]/u.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
  }

  function exportCsv() {
    if (!authorized() || !history?.turns.length) return;
    const values = [
      ['Serbatoio', 'Zona', 'Data', 'Inizio', 'Fine', 'Stato', 'Nota AICA', 'Fonte'],
      ...history.turns.map(turn => {
        const zone = history.zones.get(turn.zone_id);
        return [zone.reservoir, zone.label, turn.date, turn.start, turn.end,
          turnStatus[turn.status] || turn.status, turn.note, history.source];
      })
    ];
    const csv = values.map(row => row.map(csvField).join(';')).join('\r\n');
    const download = node('a');
    download.href = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }));
    download.download = 'osservatorio-idrico-turni.csv';
    download.click();
    setTimeout(() => URL.revokeObjectURL(download.href), 1000);
  }

  function sync() {
    run(async signal => {
      try {
        const result = await request('/functions/v1/cp-idrico', { action: 'sync' }, signal);
        await refresh(signal, result.status === 'ok'
          ? 'Controllo AICA completato.'
          : 'Sincronizzazione: ' + (syncError[result.error] || syncStatus[result.status] || 'controlla il registro') + '.');
      } catch (error) {
        await refresh(signal, 'Sincronizzazione: ' + error.message).catch(() => { throw error; });
        return;
      }
    }, 'Controllo della fonte AICA in corso…');
  }

  function apri() {
    return run(signal => refresh(signal), 'Caricamento dei dati amministrativi…');
  }

  function reset() {
    generation++;
    operation?.abort();
    operation = snapshot = history = anchorSignature = undefined;
    section.classList.add('hidden');
    el('contenuto').hidden = true;
    el('sync').disabled = true;
    el('csv').disabled = true;
    el('mappa').hidden = true;
    map?.remove();
    map = marker = undefined;
    for (const name of ['zona', 'zona-dettagli', 'statistiche', 'segnalazioni', 'avvisi', 'log', 'audit']) el(name).replaceChildren();
    for (const name of ['config', 'geo', 'storico']) el(name).reset();
    el('aggiornamento').textContent = '';
    el('mappa-stato').textContent = '';
    el('geo').hidden = true;
    setBusy(false);
    message('');
  }

  bindForm('config', saveSettings);
  bindForm('geo', savePosition);
  bindForm('storico', loadHistory);
  el('ricarica').addEventListener('click', apri);
  el('sync').addEventListener('click', sync);
  el('zona').addEventListener('change', changedZone);
  el('csv').addEventListener('click', exportCsv);
  el('apri-mappa').addEventListener('click', openMap);
  el('lat').addEventListener('change', () => position(true));
  el('lng').addEventListener('change', () => position(true));
  el('rimuovi-punto').addEventListener('click', () => {
    el('lat').value = el('lng').value = '';
    position(false);
  });

  return { apri, reset };
})();

# Osservatorio Idrico Canicattì

Aggiornato il 12 dicembre 2026. Branch locale `osservatorio-idrico`, dalla base pubblicata `5a82f7d5c20119beb0dce2f50b81ebbceb16df58`. Il branch remoto non è stato creato perché il connettore GitHub ha risposto HTTP 403. La copia Git locale preserva `main`.

## Completato nella copia di lavoro

- Parser deterministico del blocco Canicattì, acquisizione server, archivio con revisioni, controllo di concorrenza, log, avvisi e conservazione dell’ultimo dato valido.
- Dashboard pubblica, ricerca per via e zona, indicatori distinti per programmazione ed erogazione confermata, agenda, classifiche, segnalazioni e aggregati, filtri e CSV. La stampa A4 del report include il logo ed è salvabile in PDF dal browser.
- Dashboard e mappa Leaflet riunite nella pagina esistente `perdite-idriche.html`. La homepage punta direttamente alla dashboard. Il precedente URL dell’Osservatorio inoltra alla pagina unica. La distribuzione può usare punti validati dall’amministrazione. In assenza di punti resta consultabile l’elenco delle zone.
- Pannello per il proprietario con secondo fattore. Sincronizzazione manuale, soglie, pausa, periodo da verificare, punti e correzioni geografiche, moderazione, audit, revisioni ed esportazione. Notifiche amministrative in pannello e, con configurazione dedicata, via Resend.
- Migrazione additiva, installazione cron separata, pausa reversibile con conservazione dell’archivio. Nessuna migrazione eseguita sul progetto online.

## Evidenze ufficiali

- Il campione scaricato il 12 dicembre contiene 29 zone, 30 orari programmati e 2 note di accumulo. Madonna della Rocca 10, Bastianella 8 e Santo Spirito 11. La testata settimanale è compatibile con il periodo 6–13 dicembre 2026. L’anno e il mese derivano dalla regola «Evidenzia oggi» della fonte e l’interfaccia segnala l’inferenza. [Turni AICA](https://www.aicaonline.it/turni-idrici-2/)
- Le due pagine di ingresso AICA convergono sulla stessa fonte. Le direttive robots.txt esaminate consentono quel percorso. Il job è progettato per una richiesta ogni due ore con retry limitati. [Scheda del servizio](https://www.aicaonline.it/servizi/turni-idrici-settimanali/) · [Direttive robots.txt](https://www.aicaonline.it/robots.txt)
- Nessuno storico zonale precedente e nessuna conferma di erogazione recuperati da fonti ufficiali. Gli interventi di rete e gli avvisi di sospensione documentano eventi diversi. I confini delle zone non sono emersi dal servizio cartografico esaminato. [Archivio AICA](https://www.aicaonline.it/argomenti/orari-turni-erogazione/) · [Interventi programmati](https://www.aicaonline.it/interventi_programmati/) · [Servizio Idrico Integrato](https://webgis.abdac.it/server/rest/services/Servizio_Idrico_Integrato/MapServer)

La mappa perdite e la visibilità pubblica dei turni hanno comandi separati. La sincronizzazione può continuare anche con i turni nascosti. I turni partono nascosti e si pubblicano dal pannello dopo il collaudo.

## Collaudo eseguito

- Parser testato con HTML ufficiale e casi di celle unite, date ambigue, cambio mese e anno, formato orario e variazioni di struttura.
- Importazione reale in PostgreSQL locale tramite PGlite e Edge Function con richieste controllate. Verifiche di accessi anonimo, AAL1 e AAL2, storicizzazione, concorrenza, duplicati, errori e conservazione dei dati, limiti d’invio e rimozione periodica delle note.
- Chrome in viewport mobile 375 × 812 con API controllate. Ricerca e ambiguità dei tratti, storico, segnalazione, CSV, generazione PDF, mappa a tre modalità. Collaudati separatamente ruoli amministrativi, configurazione, ancoraggio, sincronizzazione, Leaflet, moderazione, tracciamento, CSV e chiusura sessione.
- In produzione la configurazione pubblica della mappa perdite risponde con `attiva=false` e la nuova RPC non risulta installata. Il test locale delle perdite usa righe controllate e verifica i marker esistenti. Restano da verificare le funzionalità preesistenti e la consegna reale di cron e notifiche in staging.

## Attivazione in ambiente autorizzato

1. Aprire il branch locale o applicare il pacchetto sul commit indicato. Configurare una preview GitHub Pages o un hosting di collaudo con il progetto Supabase di staging. Il frontend usa le coordinate Supabase attualmente presenti nel progetto. Per lo staging sostituire URL e chiave pubblicabile nelle copie di collaudo e autorizzare il relativo origin nella Edge Function.
2. Verificare che siano disponibili PostgreSQL, Edge Functions, Vault, `pg_cron` e `pg_net`, oltre alla quota dell’organizzazione. Applicare separatamente `supabase/migrations/2026121201_osservatorio_idrico.sql`. Verificare prima le versioni delle migrazioni pregresse perché il repository contiene più file con prefisso `20261009`.
3. Distribuire `cp-idrico` con le impostazioni del repository. Configurare due segreti indipendenti di almeno 32 caratteri, `CP_IDRICO_CRON_SECRET` e `CP_IDRICO_REPORT_SECRET`. Conservare il riferimento progetto e lo stesso segreto cron in Vault con nomi `cp_idrico_project_ref` e `cp_idrico_cron_secret`. Configurare `CP_IDRICO_ADMIN_EMAIL` e il segreto Resend già usato dal sito solo se si attiva l’invio degli avvisi.
4. Accedere come proprietario con secondo fattore e scegliere **Osservatorio Idrico → Sincronizza con AICA**. Confrontare più zone con AICA. Se il periodo è ambiguo, associare la data ufficialmente riscontrata alla firma proposta nel pannello e ripetere la sincronizzazione.
5. Applicare `supabase/ops/cp-idrico-cron.sql`, abilitare l’automazione nel pannello e osservare almeno un’esecuzione pianificata con esito positivo. La frequenza è di due ore, con date e orari civili in Europe/Rome. Sono circa 372 esecuzioni Edge mensili al massimo per il solo cron, oltre agli invii e alle prove manuali. Nessun servizio a pagamento attivato. [Quote Supabase](https://supabase.com/docs/guides/platform/manage-your-usage/edge-function-invocations)
6. Collaudare accesso, moderazione, configurazione, mappa, segnalazioni, turni, esportazioni, cron e regressioni in staging. Pubblicare il frontend dopo una prima acquisizione valida.

Per sospendere il servizio usare il pannello o `supabase/ops/cp-idrico-pausa.sql`. Il rollback del frontend consiste nel ripristinare il rilascio precedente. Lo schema separato conserva turni, acquisizioni e revisioni.

## Attività aperte

- Accesso GitHub in scrittura, ambiente Supabase autorizzato, verifica piano, segreti, attivazione, collaudo reale e pubblicazione.
- Validazione cartografica puntuale tramite il pannello, recupero di eventuali calendari storici datati e conferme di erogazione zonali, se AICA li rende disponibili.
- Adesione individuale alle notifiche sui turni con consenso e disiscrizione. Il flusso esistente «Segui la tua via o il tuo quartiere» gestisce adesioni a un’iniziativa e non fornisce un registro di sottoscrizioni ai turni.

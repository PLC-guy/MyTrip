/**
 * SERVER DEI VIAGGI CONDIVISI IN DIRETTA (Cloudflare Worker + Durable Objects)
 *
 * Serve solo ai viaggi che l'utente decide di condividere: chi viaggia carica le
 * novità, chi segue le scarica. ⚠️ Il server non può leggere niente: l'app cifra
 * tutto prima di caricarlo (AES-GCM, `src/crypt.ts`) e la chiave sta solo nel
 * link dato a chi segue, dopo il «#», che non arriva mai qui.
 *
 * UN ARCHIVIO PER VIAGGIO (15/11/2026, fase 1 del server nuovo)
 * Ogni viaggio condiviso (id casuale di 22 caratteri) ha un suo Durable Object
 * (`Viaggio`, archivio SQLite) con dentro tutto ciò che lo riguarda:
 *   stato     impronta (SHA-256) del permesso di scrittura, versione dell'indice,
 *             chiuso o no
 *   pezzi     `m` = indice cifrato (viaggio, tappe, percorsi, elenco delle foto),
 *             `p/<foto>` = miniatura cifrata, una per foto
 *   iscritti  telefoni che seguono con le notifiche attive, una riga ciascuno
 * Prima stava tutto in Workers KV, che non ha transazioni e nel piano gratuito
 * dà 1000 scritture e 1000 cancellazioni al giorno. Da lì venivano tre difetti
 * della revisione di robustezza del 2/11/2026:
 * - D4: «Smetti di condividere» cancellava le chiavi una per una e con molte
 *   foto non finiva. Ora è una sola operazione dentro l'archivio del viaggio.
 * - D5: le prime 4 foto in parallelo scrivevano insieme la stessa chiave. Ora
 *   un viaggio riceve una richiesta alla volta.
 * - D6: tutte le iscrizioni alle notifiche in una chiave sola, riscritta da
 *   quattro parti: un'iscrizione nuova poteva sparire. Ora una riga per
 *   telefono, e i riepiloghi li manda la sveglia del viaggio (`alarm`) invece
 *   di un elenco generale.
 * SCHEDE (fase 2): il viaggio non sta più in un indice unico riscritto a ogni
 * modifica, ma in schede cifrate con un numero d'ordine dato dal server
 * (tabella `schede`, vedi `writeCards`). L'indice `m` e `v` restano per le
 * app non ancora aggiornate e per i viaggi condivisi prima: si toglieranno
 * nella fase 6.
 *
 * Leggere: chiunque conosca l'id (inutile senza la chiave). Scrivere e
 * cancellare: solo con il permesso di scrittura, che resta sul telefono di chi
 * viaggia. Il primo caricamento registra l'impronta del permesso.
 *
 * ⚠️ PASSAGGIO DA KV (`fromKV`): un viaggio condiviso col server di prima passa
 * nell'archivio nuovo la prima volta che qualcuno lo tocca, con lo stesso id e
 * lo stesso link: chi segue non deve fare niente. Passano subito permesso,
 * indice e iscrizioni. Le foto restano elencate in `in_kv` e si leggono ancora
 * da KV, poi la sveglia del viaggio le porta qui a gruppi. Al primo giro del
 * cron un censimento fa passare tutti i viaggi ancora aperti. Le copie in KV
 * dei viaggi aperti NON si cancellano (servono se si dovesse tornare al server
 * di prima): si toglieranno in una fase successiva.
 *
 * NOTIFICHE (Web Push, idea dell'utente del 30/10/2026): chi segue sceglie «a
 * ogni novità» o «una al giorno» all'ora che vuole. Chi viaggia, dopo aver
 * caricato foto nuove, manda qui un messaggio GIÀ CIFRATO con la chiave del
 * viaggio (`POST <id>/n`); il server lo mette in coda per ogni iscritto e lo
 * inoltra subito o nel riepilogo. Lo decifra il telefono che lo riceve
 * (`public/push-sw.js`). Chiave privata VAPID: segreto `VAPID_JWK` del Worker.
 *
 * ⚠️ Piano gratuito dei Durable Objects (per tutto l'account, contatore
 * compreso): 100.000 richieste e 100.000 righe scritte al giorno, 5 milioni di
 * righe lette, 5 GB in tutto e 1 GB per archivio. Oltre, le operazioni
 * falliscono fino alla mezzanotte di Greenwich: l'app riprova da sola. Per
 * questo le righe lette si tengono basse (conteggi in memoria, niente
 * scansioni a ogni richiesta) e ci sono dei tetti (`MAX_PHOTOS`, `MAX_BYTES`,
 * `NEW_SHARES_DAY`, `PING_NEW_DAY`).
 *
 * SICUREZZA (revisioni del 1/11 e del 15/11/2026):
 * - S9: «Smetti di condividere» non libera l'id: l'archivio resta segnato come
 *   chiuso per sempre, così chi aveva il vecchio link non può riprenderselo e
 *   mandare un viaggio falso (o vuoto) a chi seguiva. L'impronta del permesso
 *   resta: «Smetti di condividere» si può ripetere, e una chiusura rimasta a
 *   metà si finisce riprovando (prima rispondeva 403).
 * - S3: limite di richieste per indirizzo IP (binding `RL`). ⚠️ È un filtro
 *   largo, non una difesa completa.
 * - S4: iscrizioni alle notifiche controllate (al massimo SUBS_MAX per viaggio,
 *   solo servizi push veri, campi di lunghezza fissa) e coda tenuta se l'invio
 *   non riesce per un problema momentaneo.
 * - K1: `POST /ping` ha un limite per indirizzo tutto suo (`RLP`) e un tetto ai
 *   codici nuovi; il controllo di salute fa anche una scrittura; la scadenza
 *   dei link conta i giorni in cui il server ha funzionato (vedi SCADENZA).
 * - K2: niente più lettura di una chiave per ogni id mai creato. Viaggi aperti
 *   e chiusi stanno nel contatore.
 *
 * CONTEGGIO E PAGINA DI STATO (richiesta dell'utente, 2/11/2026, fase di prova):
 * - `POST /ping`: ogni app manda una volta al giorno un codice casuale, la
 *   versione, se è installata e il sistema (`src/ping.ts`). Niente dati dei
 *   viaggi. Si contano i codici diversi.
 * - Conteggi e date delle condivisioni stanno in un Durable Object a parte
 *   (`Contatore`), uno solo per tutto il server: è anche l'elenco dei viaggi
 *   condivisi, perché gli archivi dei viaggi non si possono elencare.
 * - `GET /stato`: pagina per l'utente, protetta dal segreto `ADMIN_KEY` del
 *   Worker. La chiave va dopo il «#» del link (non arriva al server) e la
 *   pagina la manda in un'intestazione a `GET /stato/dati`. Senza il segreto
 *   impostato la pagina non esiste.
 */

import { DurableObject } from 'cloudflare:workers'

const ORIGINS = ['https://plc-guy.github.io', 'http://localhost:5180', 'http://localhost:4180']
const MAX_INDEX = 8 * 1024 * 1024
const MAX_PHOTO = 2 * 1024 * 1024
const ID = '([A-Za-z0-9_-]{22})'
/** «A ogni novità»: almeno questo intervallo fra due notifiche; le novità nel mezzo partono insieme. */
const GAP_MS = 15 * 60_000
/** Messaggi tenuti in coda per iscritto: bastano per un riepilogo, stanno in una notifica. */
const QUEUE_MAX = 12
const VAPID_SUBJECT = 'https://plc-guy.github.io/MyTrip/'
/** In KV, al posto dell'impronta del permesso: viaggio condiviso e poi revocato col server di prima. */
const REVOKED = 'revocato'
/** Telefoni che possono seguire un viaggio con le notifiche attive. */
const SUBS_MAX = 20
/** Servizi push veri (Apple, Google, Mozilla, Microsoft): solo verso questi si mandano notifiche. */
const PUSH_HOSTS = [/^web\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/]

/**
 * Un pezzo si salva a fette: una riga dell'archivio ha un peso massimo (2 MB o
 * 8 MB secondo la pagina della documentazione), l'indice può arrivare a 8 MB.
 */
const SLICE = 1_000_000
/** Tetti per viaggio: miniature (copertina compresa) e peso. Un archivio gratuito tiene 1 GB. */
const MAX_PHOTOS = 3000
const MAX_BYTES = 800_000_000
/** Viaggi condivisi nuovi in un giorno, in tutto: chi inventa id non riempie l'archivio. */
const NEW_SHARES_DAY = 100
/** Codici nuovi di `/ping` in un giorno e in tutto: oltre si risponde «ok» senza scrivere (K1). */
const PING_NEW_DAY = 200
const PING_TOTAL = 5000
/** Foto portate da KV a ogni sveglia, e ogni quanto. */
const MOVE_PHOTOS = 20
const MOVE_MS = 30_000
/** Il viaggio sta vicino a chi segue da casa: chi viaggia carica da lontano, ma senza fretta. */
const WHERE_HINT = 'weur'
/**
 * Schede (fase 2): una scheda cifrata al massimo SLICE (sta in una riga), un
 * invio al massimo CARDS_BATCH schede e CARDS_BODY byte, una lettura si ferma
 * verso CARDS_PAGE byte. Tetto per viaggio: MAX_CARDS schede vive.
 */
const CARDS_BATCH = 500
const CARDS_BODY = 4 * 1024 * 1024
const CARDS_PAGE = 2 * 1024 * 1024
const MAX_CARDS = 20_000
/** Nome di una scheda: `t`, oppure tipo e id (`s/…`, `r/…`, `f/…`). */
const CARD_KEY = /^(t|[a-z]\/[A-Za-z0-9|_.:-]{1,100})$/
/** «Nessun controllo di revisione» in un invio di schede. */
const NO_BASE = 0xffffffff
/**
 * Viaggi insieme (fase 3): persone al massimo in un viaggio, creatore
 * compreso (inviti in attesa compresi), e durata di un invito non usato.
 * Il creatore è il permesso di scrittura di sempre: nei conti è il membro «c».
 */
const MAX_TEAM = 10
const INVITE_MS = 7 * 86_400_000
const CREATOR = 'c'
const HEX64 = /^[0-9a-f]{64}$/
/** Codice di un partecipante (fase 4). */
const MID = /^[A-Za-z0-9_-]{8}$/
/**
 * Fase 4: chi non apre l'app da AWAY_MS esce da solo (le sue foto restano).
 * Se è il creatore, il ruolo passa prima a chi ha la modifica, poi a chi è
 * entrato per primo.
 */
const AWAY_MS = 30 * 86_400_000
/**
 * Fase 5: link per chi segue di ogni partecipante, al massimo LINKS_EACH a
 * testa e LINKS_MAX per viaggio. Chi segue si fa contare al massimo
 * READERS_MAX volte per viaggio (un telefono = un codice, vedi `readers`).
 */
const LINKS_EACH = 5
const LINKS_MAX = 30
const READERS_MAX = 200
/**
 * Fase 6: un viaggio insieme chiuso dal creatore resta da guardare finché
 * tutti (partecipanti e chi segue e si fa contare) hanno l'ultima scheda, al
 * massimo KEEP_MS. Poi si cancella come «Smetti di condividere».
 */
const KEEP_MS = 60 * 86_400_000

/** Errore con il suo codice HTTP, da mostrare senza dettagli interni. */
class Refused extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/** Risposte degli archivi dei viaggi: `[codice]` o `[codice, testo]`. */
const TEXTS = { 200: 'ok', 403: 'non autorizzato', 404: 'non trovato', 413: 'troppo grande', 429: 'troppe richieste' }
/** Solo fra Worker e archivio: «questo id non esiste, per scrivere va creato». */
const TO_CREATE = 449

/**
 * Limite per indirizzo IP (filtro largo: vedi in cima). Senza il binding (per
 * esempio in locale) non limita niente.
 */
async function tooMany(limiter, key) {
  if (!limiter) return false
  const { success } = await limiter.limit({ key })
  return !success
}

const bearer = (req) => {
  const header = req.headers.get('Authorization')
  return header?.startsWith('Bearer ') ? header.slice(7) : ''
}

/** L'archivio di un viaggio condiviso. */
const tripOf = (env, id) => env.VIAGGI.get(env.VIAGGI.idFromName(id), { locationHint: WHERE_HINT })

export default {
  async fetch(req, env, ctx) {
    const origin = req.headers.get('Origin')
    const cors = {
      'Access-Control-Allow-Origin': ORIGINS.includes(origin) ? origin : ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Version',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    }
    const reply = (body, status = 200, extra = {}) => new Response(body, { status, headers: { ...cors, 'Cache-Control': 'no-store', ...extra } })
    const answer = ([status, text]) => reply(text ?? TEXTS[status] ?? 'errore', status)
    if (req.method === 'OPTIONS') return reply(null, 204)

    const path = new URL(req.url).pathname
    const ip = req.headers.get('CF-Connecting-IP') ?? 'sconosciuto'
    try {
      let m
      if (req.method !== 'GET' && (await tooMany(env.RL, `w:${ip}`))) return reply('troppe richieste', 429)
      if (path === '/ping' && req.method === 'POST') {
        // Un telefono manda un segnale al giorno: il limite per indirizzo è stretto (K1).
        if (await tooMany(env.RLP, ip)) return reply('troppe richieste', 429)
        const t = await req.json().catch(() => null)
        if (!validPing(t)) return reply('non valido', 400)
        await counter(env).ping(t.i, t.v, t.m, t.o)
        return reply('ok')
      }
      if (path === '/stato' && req.method === 'GET') return env.ADMIN_KEY ? new Response(STATO_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }) : reply('non trovato', 404)
      if (path === '/stato/dati' && req.method === 'GET') {
        if (!env.ADMIN_KEY || !(await sameSecret(req.headers.get('Authorization') ?? '', `Bearer ${env.ADMIN_KEY}`))) return reply('non autorizzato', 403)
        return reply(JSON.stringify(await statusReport(env)), 200, { 'Content-Type': 'application/json' })
      }
      if ((m = new RegExp(`^/s/${ID}/sub$`).exec(path)) && req.method === 'POST') return answer(await tripOf(env, m[1]).subscribe(m[1], await validSub(await req.json()), bearer(req)))
      if ((m = new RegExp(`^/s/${ID}/sub/([A-Za-z0-9_-]{43})$`).exec(path)) && req.method === 'DELETE') return answer(await tripOf(env, m[1]).unsubscribe(m[1], m[2]))
      // «Ci sono ancora» di chi viaggia, creatore o partecipante (vedi SCADENZA
      // più sotto): basta che uno si faccia vivo e il viaggio resta aperto.
      if ((m = new RegExp(`^/s/${ID}/vivo$`).exec(path)) && req.method === 'POST') {
        if (!(await tripOf(env, m[1]).seen(m[1], bearer(req)))) return reply('non autorizzato', 403)
        await counter(env).shareSeen(m[1])
        return reply('ok')
      }
      // VIAGGI INSIEME (fase 3): inviti, entrare, uscire, chi c'è. Vedi `invite`.
      if ((m = new RegExp(`^/s/${ID}/inviti$`).exec(path)) && req.method === 'POST') {
        const { d } = await req.json().catch(() => ({}))
        if (typeof d !== 'string' || !HEX64.test(d)) return reply('invito non valido', 400)
        return answer(await tripOf(env, m[1]).invite(m[1], bearer(req), d))
      }
      if ((m = new RegExp(`^/s/${ID}/inviti/([0-9a-f]{64})$`).exec(path)) && req.method === 'DELETE') return answer(await tripOf(env, m[1]).uninvite(m[1], bearer(req), m[2]))
      if ((m = new RegExp(`^/s/${ID}/membri$`).exec(path)) && req.method === 'GET') {
        const [code, text] = await tripOf(env, m[1]).team(m[1], bearer(req))
        return reply(text ?? TEXTS[code], code, code === 200 ? { 'Content-Type': 'application/json' } : {})
      }
      if ((m = new RegExp(`^/s/${ID}/entra$`).exec(path)) && req.method === 'POST') {
        const { i } = await req.json().catch(() => ({}))
        if (typeof i !== 'string' || i.length !== 43) return reply('invito non valido', 400)
        const [code, text] = await tripOf(env, m[1]).join(m[1], bearer(req), i)
        return reply(text ?? TEXTS[code], code, code === 200 ? { 'Content-Type': 'application/json' } : {})
      }
      if ((m = new RegExp(`^/s/${ID}/esci$`).exec(path)) && req.method === 'POST') return answer(await tripOf(env, m[1]).leave(m[1], bearer(req)))
      // FASE 5: link per chi segue di un partecipante (`a` = id del link, scelto dal telefono).
      if ((m = new RegExp(`^/s/${ID}/link$`).exec(path)) && req.method === 'POST') {
        const { a } = await req.json().catch(() => ({}))
        if (typeof a !== 'string' || !new RegExp(`^${ID}$`).test(a) || a === m[1]) return reply('link non valido', 400)
        return answer(await tripOf(env, m[1]).addLink(m[1], bearer(req), a))
      }
      if ((m = new RegExp(`^/s/${ID}/link/${ID}$`).exec(path)) && req.method === 'DELETE') return answer(await tripOf(env, m[1]).dropLink(m[1], bearer(req), m[2]))
      // Chi segue si fa contare: `f` codice casuale del telefono, `n` ultima scheda scaricata.
      if ((m = new RegExp(`^/s/${ID}/letto$`).exec(path)) && req.method === 'POST') {
        const { f, n } = await req.json().catch(() => ({}))
        if (typeof f !== 'string' || !new RegExp(`^${ID}$`).test(f) || !Number.isSafeInteger(n) || n < 0) return reply('non valido', 400)
        return answer(await tripOf(env, m[1]).readBy(m[1], f, n, undefined, bearer(req)))
      }
      // FASE 6: il creatore chiude il viaggio insieme (resta da guardare, poi si cancella).
      if ((m = new RegExp(`^/s/${ID}/fine$`).exec(path)) && req.method === 'POST') return answer(await tripOf(env, m[1]).finish(m[1], bearer(req)))
      // FASE 4, solo il creatore: ruolo di un partecipante, escluderlo, passargli il ruolo di creatore.
      if ((m = new RegExp(`^/s/${ID}/(ruolo|escludi|passa)$`).exec(path)) && req.method === 'POST') {
        const x = await req.json().catch(() => ({}))
        if (typeof x.m !== 'string' || !MID.test(x.m)) return reply('partecipante non valido', 400)
        if (m[2] === 'ruolo' && x.r !== 'base' && x.r !== 'modifica') return reply('ruolo non valido', 400)
        const trip = tripOf(env, m[1])
        const [code, text] = m[2] === 'ruolo' ? await trip.setRole(m[1], bearer(req), x.m, x.r) : m[2] === 'escludi' ? await trip.exclude(m[1], bearer(req), x.m) : await trip.handOver(m[1], bearer(req), x.m)
        return reply(text ?? TEXTS[code], code, code === 200 && text ? { 'Content-Type': 'application/json' } : {})
      }
      if ((m = new RegExp(`^/s/${ID}/n$`).exec(path)) && req.method === 'POST') {
        const { c } = await req.json()
        if (typeof c !== 'string' || c.length > 600) return reply('messaggio non valido', 400)
        return answer(await tripOf(env, m[1]).notify(m[1], bearer(req), c))
      }

      // SCHEDE (fase 2): `GET c?dopo=N` = le schede cambiate dopo il numero N,
      // `POST c` = un gruppo di schede di chi viaggia. Formato a byte: vedi readCards.
      if ((m = new RegExp(`^/s/${ID}/c$`).exec(path))) {
        const trip = tripOf(env, m[1])
        if (req.method === 'GET') {
          const after = Number(new URL(req.url).searchParams.get('dopo') ?? '0')
          if (!Number.isSafeInteger(after) || after < 0) return reply('non valido', 400)
          const page = await trip.cards(m[1], after)
          return page ? reply(page, 200, { 'Content-Type': 'application/octet-stream' }) : reply('non trovato', 404)
        }
        if (req.method !== 'POST') return reply('metodo non ammesso', 405)
        const body = await req.arrayBuffer()
        if (body.byteLength > CARDS_BODY) return reply('troppo grande', 413)
        let done = await trip.writeCards(m[1], body, bearer(req), false)
        if (done[0] === TO_CREATE) done = (await tooMany(env.RL, `nuovo:${ip}`)) ? [429] : await trip.writeCards(m[1], body, bearer(req), true)
        if (done[0] === 200) ctx.waitUntil(counter(env).shareSeen(m[1]).catch(() => {}))
        return reply(done[1] ?? TEXTS[done[0]] ?? 'errore', done[0], done[1] && done[0] !== 413 ? { 'Content-Type': 'application/json' } : {})
      }

      const match = new RegExp(`^/s/${ID}(?:/(m|v|p/([A-Za-z0-9-]{1,64})))?$`).exec(path)
      if (!match) return reply('non trovato', 404)
      const [, id, part, photo] = match
      const trip = tripOf(env, id)

      if (req.method === 'GET') {
        if (!part) return reply('non trovato', 404)
        if (part === 'v') {
          // Solo la versione dell'indice: chi segue la chiede spesso, l'indice intero solo se è cambiato.
          const v = await trip.version(id)
          return v === null ? reply('non trovato', 404) : reply(v, 200, { 'Content-Type': 'text/plain' })
        }
        const value = await trip.read(id, part)
        return value ? reply(value, 200, { 'Content-Type': 'application/octet-stream' }) : reply('non trovato', 404)
      }

      if (req.method !== 'PUT' && req.method !== 'DELETE') return reply('metodo non ammesso', 405)

      if (req.method === 'PUT') {
        if (!part || part === 'v') return reply('non trovato', 404)
        const body = await req.arrayBuffer()
        if (body.byteLength > (photo ? MAX_PHOTO : MAX_INDEX)) return reply('troppo grande', 413)
        const version = req.headers.get('X-Version') ?? String(Date.now())
        let done = await trip.write(id, part, body, bearer(req), version, false)
        // Id mai visto: il viaggio nasce adesso, con un limite a parte per indirizzo.
        if (done[0] === TO_CREATE) done = (await tooMany(env.RL, `nuovo:${ip}`)) ? [429] : await trip.write(id, part, body, bearer(req), version, true)
        // Data dell'ultimo aggiornamento, per la scadenza e la pagina di stato (non blocca la risposta).
        if (done[0] === 200 && part === 'm') ctx.waitUntil(counter(env).shareSeen(id).catch(() => {}))
        return answer(done)
      }

      // DELETE di una foto, oppure dell'intero viaggio condiviso (iscrizioni comprese).
      return answer(part && part !== 'v' ? await trip.remove(id, part, bearer(req)) : part ? [404] : await trip.close(id, bearer(req)))
    } catch (e) {
      // Niente dettagli interni nella risposta.
      if (e instanceof Refused) return reply(e.message, e.status)
      return reply('errore', 500)
    }
  },

  /**
   * Ogni 15 minuti. I riepiloghi delle notifiche non passano più di qui: li
   * manda la sveglia di ogni viaggio.
   */
  async scheduled(event, env) {
    let problem
    try {
      await firstCensus(env)
      const at = new Date(event.scheduledTime)
      // Una volta al giorno, alle 3 (ora di Greenwich).
      if (at.getUTCHours() === 3 && at.getUTCMinutes() < 15) await expireShares(env)
      await counter(env).alive()
      // Ultimo giro della giornata andato bene fin qui: oggi il server ha funzionato.
      if (at.getUTCHours() === 23 && at.getUTCMinutes() >= 45) await counter(env).goodDay()
    } catch (e) {
      problem = e
    }
    await heartbeat(env, problem)
  },
}

/**
 * L'ARCHIVIO DI UN VIAGGIO CONDIVISO
 *
 * Uno per id (`tripOf(env, id)`). Riceve una richiesta alla volta: fra una
 * lettura e una scrittura dell'archivio non si infila nessuno, e le scritture
 * fatte senza attese nel mezzo entrano tutte insieme o per niente.
 * ⚠️ Dopo ogni attesa (KV, contatore, invio di una notifica) lo stato si
 * riguarda: nel frattempo può essere passata un'altra richiesta.
 *
 * ⚠️ Un id inventato non deve lasciare niente: le tabelle nascono solo quando
 * il viaggio nasce davvero (`create`), non all'apertura dell'archivio.
 *
 * L'id arriva come primo argomento di ogni chiamata: l'archivio da solo non
 * conosce il proprio nome. Lo ricorda in `stato` per la sveglia.
 */
export class Viaggio extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
  }

  /**
   * ⚠️ LINK PER CHI SEGUE (fase 5). Un link di un partecipante è un archivio a
   * parte, con solo `stato.alias` = id del viaggio: chi segue legge da qui e
   * la richiesta passa al viaggio, che controlla che il link sia ancora nella
   * sua tabella `link`. Chi segue non vede mai l'id del viaggio dal server.
   * Restituisce l'id del viaggio, null per un link interrotto, undefined se
   * questo archivio non è un link.
   */
  via() {
    const s = this.state()
    if (!s?.alias) return undefined
    return s.chiuso ? null : s.alias
  }

  /** Il viaggio accetta questo link? (`a` undefined = letto col suo id). Senza attese. */
  linkOk(a) {
    if (a === undefined) return true
    this.linkTables()
    return this.sql.exec('SELECT 1 FROM link WHERE a = ?', a).toArray().length > 0
  }

  linkTables() {
    if (!this.lt) {
      this.sql.exec('CREATE TABLE IF NOT EXISTS link (a TEXT PRIMARY KEY, mid TEXT, nato INTEGER)')
      this.sql.exec('CREATE TABLE IF NOT EXISTS lettori (f TEXT PRIMARY KEY, via TEXT, seq INTEGER, visto INTEGER)')
      this.lt = true
    }
  }

  /** Iscritti alle notifiche: da chi segue con un link (`via`) e dai partecipanti (`mid`). */
  subsTable() {
    if (!this.sv) {
      const cols = this.sql.exec('PRAGMA table_info(iscritti)').toArray().map((r) => r.name)
      if (!cols.includes('via')) this.sql.exec('ALTER TABLE iscritti ADD COLUMN via TEXT')
      if (!cols.includes('mid')) this.sql.exec('ALTER TABLE iscritti ADD COLUMN mid TEXT')
      this.sv = true
    }
  }

  /** Nasce un link: solo su un id mai visto. */
  async makeAlias(a, id) {
    if (this.state()) return false
    this.sql.exec('CREATE TABLE IF NOT EXISTS stato (k TEXT PRIMARY KEY, v)')
    this.s = {}
    this.set('id', a)
    this.set('alias', id)
    return true
  }

  async endAlias() {
    if (this.via()) this.set('chiuso', Date.now())
  }

  /** Lo stato in memoria; `null` = qui questo viaggio non esiste. */
  state() {
    if (this.s === undefined) {
      const born = this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'stato'").toArray().length > 0
      this.s = born ? Object.fromEntries(this.sql.exec('SELECT k, v FROM stato').toArray().map((r) => [r.k, r.v])) : null
    }
    return this.s
  }

  set(k, v) {
    this.sql.exec('INSERT INTO stato VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v)
    this.s[k] = v
  }

  create(id, origine, permesso) {
    this.sql.exec('CREATE TABLE IF NOT EXISTS stato (k TEXT PRIMARY KEY, v)')
    this.sql.exec('CREATE TABLE IF NOT EXISTS pezzi (nome TEXT, parte INTEGER, dati BLOB, PRIMARY KEY (nome, parte))')
    // Foto di un viaggio arrivato da KV non ancora portate qui.
    this.sql.exec('CREATE TABLE IF NOT EXISTS in_kv (nome TEXT PRIMARY KEY)')
    this.sql.exec('CREATE TABLE IF NOT EXISTS iscritti (h TEXT PRIMARY KEY, endpoint TEXT, p256dh TEXT, auth TEXT, modo TEXT, ora INTEGER, fuso TEXT, ultima INTEGER, giorno TEXT, coda TEXT, via TEXT, mid TEXT)')
    this.sv = true
    this.s = {}
    this.set('id', id)
    this.set('origine', origine)
    this.set('permesso', permesso)
  }

  /** 'aperto', 'chiuso' (per sempre) o 'ignoto' (id mai visto). */
  async status(id) {
    const s = this.state()
    if (s) return s.alias ? 'link' : s.chiuso ? 'chiuso' : 'aperto'
    // Qui non c'è: forse è un viaggio del server di prima. Si guarda una volta sola.
    this.old ??= this.fromKV(id).catch((e) => {
      this.old = undefined
      throw e
    })
    return this.old
  }

  /** Vedi PASSAGGIO DA KV in cima. */
  async fromKV(id) {
    const permesso = await this.env.KV.get(`a/${id}`)
    if (!permesso) return 'ignoto'
    // Revocato col server di prima: resta chiuso, e il permesso non c'è più.
    if (permesso === REVOKED) return 'chiuso'
    const { value: indice, metadata } = await this.env.KV.getWithMetadata(`${id}/m`, 'arrayBuffer')
    const subs = (await this.env.KV.get(`${id}/subs`, 'json')) ?? {}
    const foto = []
    let cursor
    do {
      const page = await this.env.KV.list({ prefix: `${id}/p/`, cursor })
      for (const k of page.keys) foto.push(k.name.slice(id.length + 1))
      cursor = page.list_complete ? undefined : page.cursor
    } while (cursor)
    // Da qui niente attese: entra tutto insieme.
    if (this.state()) return this.s.chiuso ? 'chiuso' : 'aperto'
    this.create(id, 'kv', permesso)
    if (indice) {
      this.store('m', indice)
      this.set('versione', metadata?.v ?? '0')
    }
    for (const nome of foto) this.sql.exec('INSERT INTO in_kv VALUES (?) ON CONFLICT(nome) DO NOTHING', nome)
    for (const [h, x] of Object.entries(subs)) {
      if (typeof x?.endpoint !== 'string' || typeof x.keys?.p256dh !== 'string' || typeof x.keys?.auth !== 'string') continue
      this.sql.exec(
        'INSERT INTO iscritti (h, endpoint, p256dh, auth, modo, ora, fuso, ultima, giorno, coda) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(h) DO NOTHING',
        h,
        x.endpoint,
        x.keys.p256dh,
        x.keys.auth,
        x.mode === 'daily' ? 'daily' : 'each',
        Number(x.hour) || 0,
        typeof x.tz === 'string' ? x.tz : 'Europe/Rome',
        x.last ?? null,
        x.day ?? null,
        JSON.stringify(Array.isArray(x.queue) ? x.queue : []),
      )
    }
    await this.wake()
    return 'aperto'
  }

  // --- Pezzi -------------------------------------------------------------------

  store(nome, dati) {
    const bytes = new Uint8Array(dati)
    this.sql.exec('DELETE FROM pezzi WHERE nome = ?', nome)
    for (let i = 0, parte = 0; i < bytes.length || parte === 0; i += SLICE, parte++) this.sql.exec('INSERT INTO pezzi VALUES (?, ?, ?)', nome, parte, bytes.slice(i, i + SLICE).buffer)
  }

  load(nome) {
    const parti = this.sql.exec('SELECT dati FROM pezzi WHERE nome = ? ORDER BY parte', nome).toArray()
    if (!parti.length) return null
    return parti.length === 1 ? parti[0].dati : concat(...parti.map((p) => new Uint8Array(p.dati))).buffer
  }

  /** Fette e peso di un pezzo che c'è già. */
  weight(nome) {
    return this.sql.exec('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(dati)), 0) AS b FROM pezzi WHERE nome = ?', nome).one()
  }

  inKV(nome) {
    return this.s.origine === 'kv' && this.sql.exec('SELECT 1 FROM in_kv WHERE nome = ?', nome).toArray().length > 0
  }

  /**
   * Quante miniature e quanto pesano. ⚠️ Si conta una volta sola, alla prima
   * foto che arriva, e poi si tiene in memoria: contare a ogni foto leggerebbe
   * tutte le righe ogni volta, e le righe lette al giorno hanno un limite.
   */
  tally() {
    if (!this.c) {
      const qui = this.sql.exec("SELECT COUNT(DISTINCT nome) AS n, COALESCE(SUM(LENGTH(dati)), 0) AS b FROM pezzi WHERE nome != 'm'").one()
      this.c = { n: qui.n + this.sql.exec('SELECT COUNT(*) AS n FROM in_kv').one().n, b: qui.b }
    }
    return this.c
  }

  async read(id, nome, a) {
    const v = this.via()
    if (v !== undefined) return v && tripOf(this.env, v).read(v, nome, id)
    if ((await this.status(id)) !== 'aperto' || !this.linkOk(a)) return null
    return this.load(nome) ?? (this.inKV(nome) ? this.env.KV.get(`${id}/${nome}`, 'arrayBuffer') : null)
  }

  async version(id, a) {
    const v = this.via()
    if (v !== undefined) return v && tripOf(this.env, v).version(v, id)
    if ((await this.status(id)) !== 'aperto' || !this.linkOk(a)) return null
    return this.s.versione ?? null
  }

  /** Il permesso si confronta con la sua impronta: il server non conserva il permesso. */
  async allowed(id, token) {
    const h = await digestOf(token)
    return !!h && (await this.status(id)) === 'aperto' && this.s.permesso === h
  }

  async write(id, nome, dati, token, versione, crea) {
    const h = await digestOf(token)
    if (!h) return [403]
    if ((await this.status(id)) === 'ignoto') {
      if (!crea) return [TO_CREATE]
      if (!(await counter(this.env).born(id))) return [429]
      // Le prime foto partono 4 alla volta: può essere nato nel frattempo (D5).
      if (!this.state()) this.create(id, 'nuovo', h)
    }
    const io = this.s && !this.s.chiuso ? this.whoHere(h) : null
    if (!io) return [403]
    // Viaggio chiuso dal creatore (fase 6): da qui solo da guardare.
    if (this.s.finito) return [410, 'finito']
    if (nome === 'm') {
      // L'indice di prima: solo il creatore (le app di prima).
      if (io.mid !== CREATOR) return [403]
      this.store('m', dati)
      this.set('versione', versione)
      return [200]
    }
    const c = this.tally()
    const prima = this.weight(nome)
    const vecchia = this.inKV(nome)
    const nuova = !prima.n && !vecchia
    // Un partecipante base cambia solo le miniature che ha messo lui.
    if (io.ruolo === 'base' && !nuova && this.authorOf(nome) !== io.mid) return [403]
    if ((nuova && c.n >= MAX_PHOTOS) || c.b - prima.b + dati.byteLength > MAX_BYTES) return [413]
    this.store(nome, dati)
    if (nuova && io.mid !== CREATOR) this.sql.exec('INSERT INTO autori VALUES (?, ?) ON CONFLICT(nome) DO NOTHING', nome, io.mid)
    if (vecchia) this.sql.exec('DELETE FROM in_kv WHERE nome = ?', nome)
    if (nuova) c.n++
    c.b += dati.byteLength - prima.b
    return [200]
  }

  // --- Schede (fase 2, «Viaggi insieme») ------------------------------------
  //
  // Al posto dell'indice unico (`m`), che si riscriveva intero a ogni modifica,
  // il viaggio sta in tante schede cifrate: `t` (il viaggio), `s/<tappa>`,
  // `r/<percorso>`, `f/<foto>` (i dati della foto, la miniatura resta `p/…`).
  // Ogni scheda scritta riceve dal server un numero d'ordine (`seq`) che cresce
  // sempre: chi segue chiede «le schede dopo il numero N» e riceve solo le
  // novità. Una scheda tolta resta come riga vuota col suo numero, così anche
  // chi segue la toglie. Il server non sa cosa c'è dentro: vede solo nomi,
  // numeri e byte cifrati.
  //
  // Controllo di revisione: chi scrive manda per ogni scheda il numero che
  // conosce (0 = «per me non esiste»). Se nel frattempo un altro l'ha cambiata,
  // il gruppo intero è rifiutato (409) con i numeri attuali: prima si scarica,
  // poi si manda. Con un solo viaggiatore (fase 2) non succede quasi mai.

  /** Crea la tabella delle schede negli archivi nati prima della fase 2. */
  cardsTable() {
    if (!this.kt) {
      this.sql.exec('CREATE TABLE IF NOT EXISTS schede (k TEXT PRIMARY KEY, seq INTEGER UNIQUE, dati BLOB)')
      this.kt = true
    }
  }

  /** Schede vive e loro peso: contati una volta, poi tenuti in memoria (come `tally`). */
  cardsTally() {
    if (!this.kc) this.kc = this.sql.exec('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(dati)), 0) AS b FROM schede WHERE dati IS NOT NULL').one()
    return this.kc
  }

  /**
   * Le schede dopo il numero `after`, in ordine, fino a circa CARDS_PAGE byte.
   * Risposta a byte: u32 ultimo numero del viaggio, u8 «ce ne sono altre»,
   * poi per ogni scheda u16 lunghezza del nome, nome, u32 numero, i32
   * lunghezza dei dati (-1 = tolta), dati. `null` = viaggio non condiviso.
   */
  async cards(id, after, a) {
    const v = this.via()
    if (v !== undefined) return v && tripOf(this.env, v).cards(v, after, id)
    if ((await this.status(id)) !== 'aperto' || !this.linkOk(a)) return null
    this.cardsTable()
    const parts = []
    let size = 5
    let more = 0
    // Il cursore si ferma presto: si pagano solo le righe lette davvero.
    for (const r of this.sql.exec('SELECT k, seq, dati FROM schede WHERE seq > ? ORDER BY seq', after)) {
      const len = r.dati ? r.dati.byteLength : 0
      if (parts.length && size + len > CARDS_PAGE) {
        more = 1
        break
      }
      const key = enc(r.k)
      const head = new DataView(new ArrayBuffer(2 + key.length + 8))
      head.setUint16(0, key.length)
      new Uint8Array(head.buffer).set(key, 2)
      head.setUint32(2 + key.length, r.seq)
      head.setInt32(6 + key.length, r.dati ? len : -1)
      parts.push(new Uint8Array(head.buffer))
      if (r.dati) parts.push(new Uint8Array(r.dati))
      size += head.byteLength + len
    }
    const top = new DataView(new ArrayBuffer(5))
    top.setUint32(0, this.s.seq ?? 0)
    // Secondo bit, solo nell'ultima pagina: il creatore ha chiuso il viaggio
    // (fase 6). Le app di prima guardano solo «=== 1» e non lo vedono.
    top.setUint8(4, more || (this.s.finito ? 2 : 0))
    return joinAll([new Uint8Array(top.buffer), ...parts]).buffer
  }

  /**
   * Un gruppo di schede di chi viaggia. Corpo a byte: per ogni scheda u16
   * lunghezza del nome, nome, u32 numero conosciuto (NO_BASE = nessun
   * controllo), i32 lunghezza dei dati (-1 = togli), dati. Tutto il gruppo
   * entra insieme o niente. Risposta: `{ s, q }` = ultimo numero e numero di
   * ogni scheda, oppure 409 con `{ c: [[nome, numero attuale]] }`.
   */
  async writeCards(id, body, token, crea) {
    const list = readCards(body)
    if (!list) return [400, 'schede non valide']
    const h = await digestOf(token)
    if (!h) return [403]
    if ((await this.status(id)) === 'ignoto') {
      if (!crea) return [TO_CREATE]
      if (!(await counter(this.env).born(id))) return [429]
      if (!this.state()) this.create(id, 'nuovo', h)
    }
    const io = this.s && !this.s.chiuso ? this.whoHere(h) : null
    if (!io) return [403]
    // Viaggio chiuso dal creatore (fase 6): da qui solo da guardare.
    if (this.s.finito) return [410, 'finito']
    // Da qui niente attese: il gruppo entra tutto insieme.
    this.cardsTable()
    const now = new Map()
    for (const c of list) {
      if (now.has(c.k)) continue
      now.set(c.k, this.sql.exec('SELECT seq, LENGTH(dati) AS b FROM schede WHERE k = ?', c.k).toArray()[0] ?? null)
    }
    // PERMESSI PER SCHEDA (fase 3). Il nome (`m/<membro>`) lo scrive solo il
    // suo membro. Un partecipante base scrive solo foto e tappe: nuove, o
    // messe da lui. Il resto (viaggio, percorsi, schede degli altri) solo il
    // creatore e chi ha la modifica. Il contenuto è cifrato: il server
    // controlla nomi e autori, l'app il resto.
    const refused = list.filter((c) => {
      if (c.k.startsWith('m/')) return c.k !== `m/${io.mid}`
      if (io.ruolo !== 'base') return false
      if (!c.k.startsWith('f/') && !c.k.startsWith('s/')) return true
      return !!now.get(c.k) && this.authorOf(`c/${c.k}`) !== io.mid
    })
    if (refused.length) return [403, JSON.stringify({ k: refused.map((c) => c.k) })]
    const conflicts = list.filter((c) => c.base !== NO_BASE && (now.get(c.k)?.seq ?? 0) !== c.base)
    if (conflicts.length) return [409, JSON.stringify({ c: conflicts.map((c) => [c.k, now.get(c.k)?.seq ?? 0]) })]
    // Schede che nascono adesso (o rinascono dopo essere state tolte): chi le scrive ne è l'autore.
    const fresh = new Set(list.filter((c) => now.get(c.k)?.b == null).map((c) => c.k))
    const k = this.cardsTally()
    let n = k.n
    let b = k.b
    for (const c of list) {
      const was = now.get(c.k)
      if (was?.b != null) {
        n--
        b -= was.b
      }
      if (c.data) {
        n++
        b += c.data.byteLength
      }
      now.set(c.k, { seq: 0, b: c.data ? c.data.byteLength : null })
    }
    if (n > MAX_CARDS || this.tally().b + b > MAX_BYTES) return [413]
    let seq = this.s.seq ?? 0
    const q = []
    for (const c of list) {
      seq++
      this.sql.exec('INSERT INTO schede VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET seq = excluded.seq, dati = excluded.dati', c.k, seq, c.data ?? null)
      // Chi la crea ne resta l'autore (anche se poi la cambia chi ha la modifica).
      // ⚠️ Solo alla nascita: prima (fase 3) chi cambiava per primo una
      // scheda del creatore ne diventava l'autore.
      if (fresh.has(c.k) && c.data) {
        if (io.mid === CREATOR) this.sql.exec('DELETE FROM autori WHERE nome = ?', `c/${c.k}`)
        else this.sql.exec('INSERT INTO autori VALUES (?, ?) ON CONFLICT(nome) DO UPDATE SET mid = excluded.mid', `c/${c.k}`, io.mid)
      }
      q.push(seq)
    }
    this.set('seq', seq)
    k.n = n
    k.b = b
    return [200, JSON.stringify({ s: seq, q })]
  }

  // --- Viaggi insieme (fase 3) -------------------------------------------------
  //
  // Il creatore è chi ha creato la condivisione (il permesso di scrittura di
  // sempre, `stato.permesso`). Gli altri entrano con un invito personale:
  // il creatore (o chi ha la modifica) sceglie un segreto, ne manda qui solo
  // l'impronta (`inviti`) e lo mette nel link insieme alla chiave del
  // viaggio. Chi riceve il link sceglie il SUO permesso di scrittura e lo
  // presenta col segreto (`entra`): l'invito si consuma, il permesso diventa
  // un membro (`membri`, solo l'impronta). Ognuno ha il suo permesso:
  // escludere uno non cambia niente agli altri. I nomi delle persone non
  // stanno qui: sono nelle schede `m/<membro>`, cifrate.
  //   membri  mid (8 caratteri), h impronta del permesso, ruolo (base o
  //           modifica), entrato, visto
  //   inviti  d impronta del segreto, da (chi l'ha fatto), scade
  //   autori  nome (`p/…` o `c/<scheda>`) → chi l'ha creato, se non è il
  //           creatore: un partecipante base cambia solo le sue cose

  teamTables() {
    if (!this.tt) {
      this.sql.exec('CREATE TABLE IF NOT EXISTS membri (mid TEXT PRIMARY KEY, h TEXT UNIQUE, ruolo TEXT, entrato INTEGER, visto INTEGER, seq INTEGER)')
      // Fase 6: fin dove ha scaricato. Gli archivi di prima prendono la colonna adesso.
      if (!this.sql.exec('PRAGMA table_info(membri)').toArray().some((r) => r.name === 'seq')) this.sql.exec('ALTER TABLE membri ADD COLUMN seq INTEGER')
      this.sql.exec('CREATE TABLE IF NOT EXISTS inviti (d TEXT PRIMARY KEY, da TEXT, scade INTEGER)')
      this.sql.exec('CREATE TABLE IF NOT EXISTS autori (nome TEXT PRIMARY KEY, mid TEXT)')
      this.tt = true
    }
  }

  /** Chi è questo permesso, in un viaggio aperto: `{ mid, ruolo }` o null. Senza attese. */
  whoHere(h) {
    if (!h || !this.s || this.s.chiuso || this.s.alias) return null
    this.teamTables()
    if (this.s.permesso === h) return { mid: CREATOR, ruolo: 'creatore' }
    return this.sql.exec('SELECT mid, ruolo FROM membri WHERE h = ?', h).toArray()[0] ?? null
  }

  async who(id, token) {
    const h = await digestOf(token)
    if (!h || (await this.status(id)) !== 'aperto') return null
    return this.whoHere(h)
  }

  authorOf(nome) {
    this.teamTables()
    return this.sql.exec('SELECT mid FROM autori WHERE nome = ?', nome).toArray()[0]?.mid ?? CREATOR
  }

  /** Persone nel viaggio più inviti ancora validi (gli scaduti si tolgono qui). */
  headcount() {
    this.sql.exec('DELETE FROM inviti WHERE scade < ?', Date.now())
    return 1 + this.sql.exec('SELECT COUNT(*) AS n FROM membri').one().n + this.sql.exec('SELECT COUNT(*) AS n FROM inviti').one().n
  }

  /** «Ci sono ancora»: true se il permesso è di qualcuno del viaggio. */
  async seen(id, token) {
    const io = await this.who(id, token)
    if (!io) return false
    this.touch(io)
    return true
  }

  /** Chi chiama è vivo: si segna, poi si guarda chi non c'è più. */
  touch(io) {
    if (io.mid !== CREATOR) this.sql.exec('UPDATE membri SET visto = ? WHERE mid = ?', Date.now(), io.mid)
    else this.set('visto_c', Date.now())
    this.tidy()
  }

  /**
   * ⚠️ CHI NON C'È PIÙ (fase 4). Chi non si fa vivo da AWAY_MS esce da solo.
   * Il creatore sparito passa il ruolo (a chi ha la modifica ed è entrato per
   * primo, altrimenti a chi è entrato per primo) e poi esce anche lui. Gira a
   * ogni «ci sono ancora» e a ogni «chi c'è»: niente giri notturni su tutti gli
   * archivi. Un viaggio dove non si fa vivo nessuno lo chiude la scadenza.
   */
  tidy() {
    const now = Date.now()
    // Viaggi nati prima della fase 4: il conto parte da adesso.
    if (this.s.visto_c == null) this.set('visto_c', now)
    for (const r of this.sql.exec('SELECT mid FROM membri WHERE visto < ?', now - AWAY_MS).toArray()) this.drop(r.mid)
    // Viaggio chiuso (fase 6): il ruolo non passa più a nessuno.
    if (this.s.finito || this.s.visto_c >= now - AWAY_MS) return
    const next = this.sql.exec("SELECT mid FROM membri ORDER BY ruolo = 'modifica' DESC, entrato LIMIT 1").toArray()[0]
    if (next) this.drop(this.handTo(next.mid))
  }

  /** Fuori dal viaggio: le sue foto restano, i suoi inviti non valgono più. */
  drop(mid) {
    this.sql.exec('DELETE FROM membri WHERE mid = ?', mid)
    this.sql.exec('DELETE FROM inviti WHERE da = ?', mid)
    // I suoi link per chi segue si interrompono, e le sue notifiche finiscono (fase 5).
    this.linkTables()
    this.subsTable()
    for (const { a } of this.sql.exec('SELECT a FROM link WHERE mid = ?', mid).toArray()) this.unlink(a)
    this.sql.exec('DELETE FROM iscritti WHERE mid = ?', mid)
  }

  /** Link interrotto: chi lo usava non legge più e non riceve più notifiche. Senza attese. */
  unlink(a) {
    this.sql.exec('DELETE FROM link WHERE a = ?', a)
    this.sql.exec('DELETE FROM iscritti WHERE via = ?', a)
    this.sql.exec('DELETE FROM lettori WHERE via = ?', a)
    // Il link stesso si chiude dopo (`dropLink`); intanto il viaggio non lo accetta più.
  }

  /** Un partecipante (o il creatore) crea un suo link per chi segue. */
  async addLink(id, token, a) {
    const io = await this.who(id, token)
    if (!io) return [403]
    // Viaggio chiuso dal creatore (fase 6): da qui solo da guardare.
    if (this.s.finito) return [410, 'finito']
    this.linkTables()
    const n = this.sql.exec('SELECT COUNT(*) AS n, COALESCE(SUM(mid = ?), 0) AS miei FROM link', io.mid).one()
    if (n.miei >= LINKS_EACH || n.n >= LINKS_MAX) return [409, 'troppi']
    if (!(await tripOf(this.env, a).makeAlias(a, id))) return [409, 'esiste']
    // Durante l'attesa il viaggio può essere stato chiuso, o io escluso.
    const ancora = this.whoHere(await digestOf(token))
    if (!ancora) {
      await tripOf(this.env, a).endAlias()
      return [403]
    }
    this.sql.exec('INSERT INTO link VALUES (?, ?, ?)', a, ancora.mid, Date.now())
    return [200]
  }

  /** Interrompe un link: solo chi l'ha creato. */
  async dropLink(id, token, a) {
    const io = await this.who(id, token)
    if (!io) return [403]
    this.linkTables()
    this.subsTable()
    const r = this.sql.exec('SELECT mid FROM link WHERE a = ?', a).toArray()[0]
    if (!r) return [404]
    if (r.mid !== io.mid) return [403]
    this.unlink(a)
    await tripOf(this.env, a).endAlias()
    return [200]
  }

  /**
   * Chi segue si fa contare (al massimo ogni 12 ore, dall'app): un codice
   * casuale per telefono, il link da cui legge e fin dove ha scaricato.
   * Serve a «Seguito da N persone» e, in fase 6, a sapere quando tutti hanno
   * l'ultima versione. Chi non si fa vivo da 30 giorni non conta più.
   */
  async readBy(id, f, n, a, token) {
    const v = this.via()
    if (v !== undefined) return v ? tripOf(this.env, v).readBy(v, f, n, id) : [404]
    const h = token ? await digestOf(token) : null
    if ((await this.status(id)) !== 'aperto' || !this.linkOk(a)) return [404]
    this.linkTables()
    const now = Date.now()
    // Un partecipante (fase 6): si segna fin dove ha scaricato, non conta fra chi segue.
    const io = h ? this.whoHere(h) : null
    if (io) {
      if (io.mid !== CREATOR) this.sql.exec('UPDATE membri SET seq = ? WHERE mid = ?', n, io.mid)
      return this.s.finito ? this.maybeDone(id) : [200]
    }
    this.sql.exec('DELETE FROM lettori WHERE visto < ?', now - AWAY_MS)
    const c = this.sql.exec('SELECT COUNT(*) AS n, COALESCE(SUM(f = ?), 0) AS mio FROM lettori', f).one()
    if (!c.mio && c.n >= READERS_MAX) return [200]
    this.sql.exec('INSERT INTO lettori VALUES (?, ?, ?, ?) ON CONFLICT(f) DO UPDATE SET via = excluded.via, seq = excluded.seq, visto = excluded.visto', f, a ?? null, n, now)
    return this.s.finito ? this.maybeDone(id) : [200]
  }

  /**
   * ⚠️ CHIUDERE UN VIAGGIO INSIEME (fase 6, scelta dell'utente del 7/12/2026).
   * Lo chiude solo il creatore. Da lì niente scritture (410), ma le letture
   * continuano: chi viaggia e chi segue ricevono le ultime novità. Il viaggio
   * si cancella quando tutti i partecipanti e tutti quelli che seguono e si
   * fanno contare hanno l'ultima scheda (`maybeDone`), o dopo KEEP_MS (sveglia).
   * Chi segue con un'app che non si fa contare non viene aspettato.
   */
  async finish(id, token) {
    const io = await this.who(id, token)
    if (io?.mid !== CREATOR) return [403]
    if (this.s.finito) return [200]
    this.set('finito', Date.now())
    this.set('fine_seq', this.s.seq ?? 0)
    this.sql.exec('DELETE FROM inviti')
    await this.wake()
    return this.maybeDone(id)
  }

  /** Quanti (partecipanti e chi segue e si fa contare) non hanno ancora l'ultima scheda. */
  missing() {
    this.teamTables()
    this.linkTables()
    const fine = this.s.fine_seq ?? 0
    return this.sql.exec('SELECT COUNT(*) AS n FROM membri WHERE COALESCE(seq, 0) < ?', fine).one().n + this.sql.exec('SELECT COUNT(*) AS n FROM lettori WHERE visto >= ? AND seq < ?', Date.now() - AWAY_MS, fine).one().n
  }

  /** Tutti hanno l'ultima scheda? Allora il viaggio si cancella. */
  async maybeDone(id) {
    if (!this.s.finito || this.s.chiuso || this.missing()) return [200]
    const resti = await this.closeHere()
    await counter(this.env).shareEnded(id, !resti)
    return [200]
  }

  /**
   * Il ruolo di creatore passa a `mid`: il suo permesso diventa quello del
   * creatore, e il creatore di prima diventa un partecipante con la modifica,
   * con un codice nuovo (restituito). Le cose del creatore di prima restano
   * sue (`autori`), quelle del nuovo diventano «del creatore». Senza attese.
   */
  handTo(mid) {
    const m = this.sql.exec('SELECT h, visto FROM membri WHERE mid = ?', mid).toArray()[0]
    const nuovo = b64u(crypto.getRandomValues(new Uint8Array(6)))
    this.cardsTable()
    this.sql.exec("INSERT INTO autori SELECT 'c/' || k, ? FROM schede WHERE dati IS NOT NULL AND k NOT LIKE 'm/%' ON CONFLICT(nome) DO NOTHING", nuovo)
    this.sql.exec("INSERT INTO autori SELECT DISTINCT nome, ? FROM pezzi WHERE nome != 'm' ON CONFLICT(nome) DO NOTHING", nuovo)
    this.sql.exec('INSERT INTO autori SELECT nome, ? FROM in_kv WHERE 1 ON CONFLICT(nome) DO NOTHING', nuovo)
    this.sql.exec('DELETE FROM autori WHERE mid = ?', mid)
    this.sql.exec('UPDATE inviti SET da = ? WHERE da = ?', nuovo, CREATOR)
    this.sql.exec('UPDATE inviti SET da = ? WHERE da = ?', CREATOR, mid)
    this.linkTables()
    this.subsTable()
    for (const t of ['link', 'iscritti']) {
      this.sql.exec(`UPDATE ${t} SET mid = ? WHERE mid = ?`, nuovo, CREATOR)
      this.sql.exec(`UPDATE ${t} SET mid = ? WHERE mid = ?`, CREATOR, mid)
    }
    this.sql.exec('DELETE FROM membri WHERE mid = ?', mid)
    // Il creatore di prima resta il primo entrato.
    this.sql.exec("INSERT INTO membri (mid, h, ruolo, entrato, visto) VALUES (?, ?, 'modifica', 0, ?)", nuovo, this.s.permesso, this.s.visto_c ?? Date.now())
    this.set('permesso', m.h)
    this.set('visto_c', m.visto)
    return nuovo
  }

  /** Solo il creatore: il ruolo di un partecipante (base o modifica). */
  async setRole(id, token, mid, ruolo) {
    const io = await this.who(id, token)
    if (io?.mid !== CREATOR) return [403]
    // Viaggio chiuso dal creatore (fase 6): da qui solo da guardare.
    if (this.s.finito) return [410, 'finito']
    if (!this.sql.exec('SELECT 1 FROM membri WHERE mid = ?', mid).toArray().length) return [404]
    this.sql.exec('UPDATE membri SET ruolo = ? WHERE mid = ?', ruolo, mid)
    return [200]
  }

  /** Solo il creatore: fuori un partecipante, senza cambiare niente agli altri. */
  async exclude(id, token, mid) {
    const io = await this.who(id, token)
    if (io?.mid !== CREATOR) return [403]
    // Viaggio chiuso dal creatore (fase 6): da qui solo da guardare.
    if (this.s.finito) return [410, 'finito']
    if (!this.sql.exec('SELECT 1 FROM membri WHERE mid = ?', mid).toArray().length) return [404]
    this.drop(mid)
    return [200]
  }

  /** Solo il creatore: passa il suo ruolo. Risposta: il suo codice nuovo di partecipante. */
  async handOver(id, token, mid) {
    const io = await this.who(id, token)
    if (io?.mid !== CREATOR) return [403]
    // Viaggio chiuso dal creatore (fase 6): da qui solo da guardare.
    if (this.s.finito) return [410, 'finito']
    if (!this.sql.exec('SELECT 1 FROM membri WHERE mid = ?', mid).toArray().length) return [404]
    return [200, JSON.stringify({ mid: this.handTo(mid) })]
  }

  /** Nuovo invito: `d` = impronta del segreto che sta nel link. */
  async invite(id, token, d) {
    const io = await this.who(id, token)
    if (!io || io.ruolo === 'base') return [403]
    // Viaggio chiuso dal creatore (fase 6): da qui solo da guardare.
    if (this.s.finito) return [410, 'finito']
    if (this.headcount() >= MAX_TEAM) return [409, 'pieno']
    this.sql.exec('INSERT INTO inviti VALUES (?, ?, ?) ON CONFLICT(d) DO NOTHING', d, io.mid, Date.now() + INVITE_MS)
    return [200]
  }

  async uninvite(id, token, d) {
    const io = await this.who(id, token)
    if (!io || io.ruolo === 'base') return [403]
    this.sql.exec('DELETE FROM inviti WHERE d = ?', d)
    return [200]
  }

  /** Chi c'è e gli inviti in attesa, per chi è nel viaggio. */
  async team(id, token) {
    const io = await this.who(id, token)
    if (!io) return [403]
    this.touch(io)
    this.headcount()
    this.linkTables()
    const since = Date.now() - AWAY_MS
    const per = Object.fromEntries(this.sql.exec('SELECT via, COUNT(*) AS n FROM lettori WHERE visto >= ? GROUP BY via', since).toArray().map((r) => [r.via ?? '', r.n]))
    return [
      200,
      JSON.stringify({
        io: io.mid,
        // Fase 5: i miei link per chi segue [id, nato, persone], e chi segue in tutto.
        l: this.sql.exec('SELECT a, nato FROM link WHERE mid = ? ORDER BY nato', io.mid).toArray().map((r) => [r.a, r.nato, per[r.a] ?? 0]),
        f: Object.values(per).reduce((x, y) => x + y, 0),
        m: this.sql.exec('SELECT mid, ruolo, entrato, visto FROM membri ORDER BY entrato').toArray().map((r) => [r.mid, r.ruolo, r.entrato, r.visto]),
        i: this.sql.exec('SELECT d, scade FROM inviti ORDER BY scade').toArray().map((r) => [r.d, r.scade]),
        // Fase 6: quando il creatore ha chiuso il viaggio, e quanti devono ancora scaricare.
        x: this.s.finito ?? 0,
        r: this.s.finito ? this.missing() : 0,
      }),
    ]
  }

  /**
   * Entrare: `token` = il permesso scelto da chi entra, `secret` = il
   * segreto dell'invito. L'invito vale una volta sola.
   */
  async join(id, token, secret) {
    const h = await digestOf(token)
    const d = await digestOf(secret)
    if (!h || !d || (await this.status(id)) !== 'aperto') return [404]
    if (this.whoHere(h)) return [409, 'dentro']
    this.headcount()
    if (!this.sql.exec('SELECT 1 FROM inviti WHERE d = ?', d).toArray().length) return [404]
    const mid = b64u(crypto.getRandomValues(new Uint8Array(6)))
    this.sql.exec('DELETE FROM inviti WHERE d = ?', d)
    this.sql.exec("INSERT INTO membri (mid, h, ruolo, entrato, visto) VALUES (?, ?, 'base', ?, ?)", mid, h, Date.now(), Date.now())
    return [200, JSON.stringify({ mid })]
  }

  /** Un partecipante esce da solo. Le sue foto restano (scelta dell'utente). Il creatore no. */
  async leave(id, token) {
    const io = await this.who(id, token)
    if (!io || io.mid === CREATOR) return [403]
    this.drop(io.mid)
    return [200]
  }

  async remove(id, nome, token) {
    const io = await this.who(id, token)
    if (!io || (nome === 'm' && io.mid !== CREATOR)) return [403]
    // Viaggio chiuso dal creatore (fase 6): da qui solo da guardare.
    if (this.s.finito) return [410, 'finito']
    if (io.ruolo === 'base' && this.authorOf(nome) !== io.mid) return [403]
    // Tolta da chiunque: chi la rimette ne diventa l'autore.
    this.sql.exec('DELETE FROM autori WHERE nome = ?', nome)
    const prima = this.weight(nome)
    const vecchia = this.inKV(nome)
    this.sql.exec('DELETE FROM pezzi WHERE nome = ?', nome)
    this.sql.exec('DELETE FROM in_kv WHERE nome = ?', nome)
    if (nome === 'm') this.set('versione', null)
    else if (this.c && (prima.n || vecchia)) {
      this.c.n--
      this.c.b -= prima.b
    }
    return [200]
  }

  /**
   * «Smetti di condividere». Il viaggio si chiude e si svuota in un colpo solo
   * (D4), poi lo si dice al contatore. ⚠️ Si può ripetere: l'impronta del
   * permesso resta, quindi se il contatore non ha risposto il telefono riprova
   * e la chiusura si completa (prima un id chiuso rispondeva 403 e una
   * rimozione a metà restava a metà, N4).
   */
  async close(id, token) {
    const h = await digestOf(token)
    if (!h || (await this.status(id)) === 'ignoto' || !this.s || this.s.permesso !== h) return [403]
    const resti = await this.closeHere()
    await counter(this.env).shareEnded(id, !resti)
    return [200]
  }

  /** Restituisce true se in KV restano copie da cancellare (le toglie il giro notturno). */
  async closeHere() {
    if (!this.s.chiuso) {
      this.sql.exec('DELETE FROM pezzi')
      this.sql.exec('DELETE FROM in_kv')
      this.sql.exec('DELETE FROM iscritti')
      this.sql.exec('DROP TABLE IF EXISTS schede')
      this.sql.exec('DROP TABLE IF EXISTS membri')
      this.sql.exec('DROP TABLE IF EXISTS inviti')
      this.sql.exec('DROP TABLE IF EXISTS autori')
      this.sql.exec('DROP TABLE IF EXISTS link')
      this.sql.exec('DROP TABLE IF EXISTS lettori')
      this.lt = false
      this.kt = false
      this.kc = undefined
      this.tt = false
      this.set('versione', null)
      this.set('chiuso', Date.now())
      this.c = undefined
      await this.ctx.storage.deleteAlarm()
    }
    return this.s.origine === 'kv'
  }

  /** Link scaduto (giro notturno): si chiude senza permesso. Solo il Worker può chiamarlo. */
  async expire(id) {
    const che = await this.status(id)
    if (che === 'ignoto') return false
    // Revocato col server di prima: qui non c'è niente, in KV forse sì.
    if (!this.s) return true
    // Chiuso dal creatore (fase 6): lo cancella la sua sveglia, dopo KEEP_MS.
    if (this.s.finito && !this.s.chiuso && Date.now() < this.s.finito + KEEP_MS) return 'aspetta'
    return this.closeHere()
  }

  /** Per la pagina di stato e per il censimento (fa passare qui un viaggio di KV). */
  async summary(id) {
    const status = await this.status(id)
    if (status !== 'aperto') return { status }
    const old = this.sql.exec('SELECT COUNT(*) AS n FROM in_kv').one().n
    const has = (t) => this.sql.exec('SELECT 1 FROM sqlite_master WHERE name = ?', t).toArray().length > 0
    return {
      status,
      photos: this.sql.exec("SELECT COUNT(*) AS n FROM pezzi WHERE parte = 0 AND nome != 'm'").one().n + old,
      old,
      subs: this.sql.exec('SELECT COUNT(*) AS n FROM iscritti').one().n,
      // Viaggi insieme (fasi 3–6): persone oltre al creatore, link, chi segue, chiuso dal creatore.
      team: has('membri') ? this.sql.exec('SELECT COUNT(*) AS n FROM membri').one().n : 0,
      links: has('link') ? this.sql.exec('SELECT COUNT(*) AS n FROM link').one().n : 0,
      readers: has('lettori') ? this.sql.exec('SELECT COUNT(*) AS n FROM lettori WHERE visto >= ?', Date.now() - AWAY_MS).one().n : 0,
      finito: this.s.finito ?? null,
    }
  }

  // --- Notifiche ---------------------------------------------------------------

  /**
   * Iscrizione alle notifiche. Da un link (`a`): le notifiche portano l'id
   * del link. Col permesso di un partecipante (fase 5): non riceve le
   * notifiche delle foto che manda lui.
   */
  async subscribe(id, x, token, a) {
    const v = this.via()
    if (v !== undefined) return v ? tripOf(this.env, v).subscribe(v, x, '', id) : [404, 'viaggio non condiviso']
    const h = token ? await digestOf(token) : null
    // Solo viaggi condivisi adesso: niente iscrizioni a id inventati o revocati.
    if ((await this.status(id)) !== 'aperto' || !this.linkOk(a)) return [404, 'viaggio non condiviso']
    const io = h ? this.whoHere(h) : null
    if (token && !io) return [403]
    this.subsTable()
    const c = this.sql.exec('SELECT COUNT(*) AS n, COALESCE(SUM(h = ?), 0) AS mia FROM iscritti', x.h).one()
    if (!c.mia && c.n >= SUBS_MAX) return [429, 'troppe iscrizioni']
    // Chi cambia modalità o ora tiene la sua coda e l'ultima notifica.
    this.sql.exec(
      "INSERT INTO iscritti (h, endpoint, p256dh, auth, modo, ora, fuso, ultima, giorno, coda, via, mid) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, '[]', ?, ?) ON CONFLICT(h) DO UPDATE SET endpoint = excluded.endpoint, p256dh = excluded.p256dh, auth = excluded.auth, modo = excluded.modo, ora = excluded.ora, fuso = excluded.fuso, via = excluded.via, mid = excluded.mid",
      x.h,
      x.endpoint,
      x.p256dh,
      x.auth,
      x.mode,
      x.hour,
      x.tz,
      a ?? null,
      io?.mid ?? null,
    )
    return [200]
  }

  async unsubscribe(id, h) {
    const v = this.via()
    if (v !== undefined) return v ? tripOf(this.env, v).unsubscribe(v, h) : [200]
    if ((await this.status(id)) === 'aperto') this.sql.exec('DELETE FROM iscritti WHERE h = ?', h)
    return [200]
  }

  /** Novità da chi viaggia: in coda per ogni iscritto; «a ogni novità» parte subito se è passato GAP_MS. */
  async notify(id, token, c) {
    const io = await this.who(id, token)
    if (!io) return [403]
    // Viaggio chiuso dal creatore (fase 6): da qui solo da guardare.
    if (this.s.finito) return [410, 'finito']
    this.subsTable()
    // Chi manda non riceve la notifica delle sue foto (fase 5).
    const righe = this.sql.exec('SELECT h, coda FROM iscritti WHERE mid IS NULL OR mid != ?', io.mid).toArray()
    if (!righe.length) return [200, 'nessuno']
    for (const r of righe) this.sql.exec('UPDATE iscritti SET coda = ? WHERE h = ?', JSON.stringify([...JSON.parse(r.coda), c].slice(-QUEUE_MAX)), r.h)
    // Prima la sveglia: se l'invio qui sotto si interrompe, ci pensa lei.
    await this.wake()
    await this.flush(id, true)
    return [200]
  }

  /** Un invio alla volta: avviso e sveglia insieme manderebbero la stessa notifica due volte. */
  flush(id, daAvviso) {
    const giro = (this.turn ?? Promise.resolve()).then(() => this.flushNow(id, daAvviso))
    this.turn = giro.catch(() => {})
    return giro
  }

  /** Invia ciò che è dovuto: ogni iscritto si aggiorna per conto suo, sulla sua riga. */
  async flushNow(id, daAvviso) {
    const now = Date.now()
    for (const s of this.sql.exec("SELECT * FROM iscritti WHERE coda != '[]'").toArray()) {
      const coda = JSON.parse(s.coda)
      let giorno = s.giorno
      let riepilogo = false
      if (s.modo === 'each') {
        if (s.ultima && now - s.ultima < GAP_MS) continue
      } else {
        // Riepilogo: nel primo giro della sua ora, una volta al giorno, nel fuso di chi segue.
        if (daAvviso) continue
        const { hour, day } = localTime(now, s.fuso)
        if (hour !== s.ora || s.giorno === day) continue
        giorno = day
        riepilogo = true
      }
      let status = 0
      try {
        status = await sendPush(this.env, { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify({ s: s.via ?? id, d: riepilogo ? 1 : 0, m: coda }))
      } catch {
        // Iscrizione guasta (chiavi illeggibili): si toglie.
        status = 410
      }
      if (status === 404 || status === 410) {
        // Iscrizione scaduta o notifiche disattivate sul telefono.
        this.sql.exec('DELETE FROM iscritti WHERE h = ?', s.h)
        continue
      }
      // Errore momentaneo (rete, troppe richieste, servizio push giù): la coda resta,
      // si riprova alla prossima sveglia. Il riepilogo del giorno si ritenta nella stessa ora.
      if (status === 0 || status === 429 || status >= 500) continue
      // Si tolgono solo i messaggi partiti: durante l'invio può esserne arrivato un altro.
      const adesso = this.sql.exec('SELECT coda FROM iscritti WHERE h = ?', s.h).toArray()[0]
      if (!adesso) continue
      const partiti = new Set(coda)
      this.sql.exec('UPDATE iscritti SET coda = ?, ultima = ?, giorno = ? WHERE h = ?', JSON.stringify(JSON.parse(adesso.coda).filter((x) => !partiti.has(x))), now, giorno, s.h)
    }
  }

  /**
   * La sveglia del viaggio: suona finché c'è qualcosa da fare. Con messaggi in
   * coda, a ogni quarto d'ora preciso (come faceva il cron: il riepilogo delle
   * 20 parte alle 20:00); con foto ancora in KV, ogni MOVE_MS.
   */
  async wake() {
    const foto = this.sql.exec('SELECT 1 FROM in_kv LIMIT 1').toArray().length > 0
    const code = this.sql.exec("SELECT 1 FROM iscritti WHERE coda != '[]' LIMIT 1").toArray().length > 0
    let t = foto ? Date.now() + MOVE_MS : code ? (Math.floor(Date.now() / GAP_MS) + 1) * GAP_MS : null
    // Viaggio insieme chiuso: la sveglia lo cancella dopo KEEP_MS (fase 6).
    if (this.s?.finito && !this.s.chiuso) t = Math.min(t ?? Infinity, this.s.finito + KEEP_MS)
    if (t !== null) await this.ctx.storage.setAlarm(t)
  }

  async alarm() {
    const s = this.state()
    if (!s || s.chiuso || s.alias) return
    if (s.finito && Date.now() >= s.finito + KEEP_MS) {
      const resti = await this.closeHere()
      await counter(this.env).shareEnded(s.id, !resti)
      return
    }
    // Un guasto momentaneo non deve fermare la sveglia: si riprova alla prossima.
    await this.flush(s.id, false).catch(() => {})
    await this.moveSome(s.id).catch(() => {})
    await this.wake()
  }

  /** Porta qui da KV un gruppo di foto di un viaggio del server di prima. */
  async moveSome(id) {
    for (const { nome } of this.sql.exec('SELECT nome FROM in_kv LIMIT ?', MOVE_PHOTOS).toArray()) {
      const dati = await this.env.KV.get(`${id}/${nome}`, 'arrayBuffer')
      // Durante la lettura la foto può essere stata sostituita o tolta, o il viaggio chiuso.
      if (this.s.chiuso || !this.inKV(nome)) continue
      if (dati) this.store(nome, dati)
      this.sql.exec('DELETE FROM in_kv WHERE nome = ?', nome)
      if (this.c) {
        if (dati) this.c.b += dati.byteLength
        else this.c.n--
      }
    }
  }
}

/** Impronta del permesso di scrittura, come stava in KV (SHA-256 in esadecimale). */
async function digestOf(token) {
  if (typeof token !== 'string' || token.length < 32) return null
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * ⚠️ SCADENZA DEI LINK ABBANDONATI (scelta dell'utente, 3/11/2026)
 *
 * Un viaggio condiviso il cui telefono sparisce (perso, rotto, app cancellata
 * senza eliminare il viaggio) restava sul server per sempre: il permesso di
 * scrittura c'era solo su quel telefono, e un import non riprende mai la
 * condivisione. Chiuderla da un altro telefono non va: si chiuderebbe il link
 * di chi è ancora in viaggio. Quindi il telefono che condivide si fa vivo a
 * ogni apertura dell'app (`POST <id>/vivo`), e un link senza segni di vita per
 * EXPIRE_DAYS giorni si chiude da solo. Chi segue vede «non è più condiviso» e
 * tiene ciò che ha; chi viaggia può ricondividere da capo.
 *
 * ⚠️ I giorni che contano sono quelli in cui il server ha funzionato
 * (revisione del 15/11/2026, K1): con le quote del giorno finite, per un
 * attacco o per un guasto, i «ci sono ancora» non si registrano, e dopo un
 * fermo lungo si sarebbero chiusi tutti i link di telefoni ben vivi. Il
 * contatore segna un giorno come buono all'ultimo giro della giornata
 * (`goodDay`): se a quell'ora non riesce a scrivere, il giorno non conta.
 *
 * Le copie rimaste in KV dei viaggi chiusi si cancellano un po' al giorno
 * (`da_pulire` nel contatore, EXPIRE_BUDGET): da fuori non si leggono già più,
 * perché tutte le letture passano dall'archivio del viaggio, che è chiuso.
 */
const EXPIRE_DAYS = 30
const EXPIRE_BUDGET = 300

async function expireShares(env) {
  for (const id of await counter(env).stale(EXPIRE_DAYS)) {
    const resti = await tripOf(env, id).expire(id)
    // Viaggio insieme chiuso che aspetta chi deve ancora scaricare (fase 6).
    if (resti === 'aspetta') {
      await counter(env).shareSeen(id)
      continue
    }
    await counter(env).shareEnded(id, !resti)
  }
  let budget = EXPIRE_BUDGET
  for (const id of await counter(env).toClean()) {
    const done = await emptyKV(env, id, budget)
    if (done < 0) break
    budget -= done
  }
}

/**
 * Cancella da KV le copie di un viaggio chiuso, al massimo `budget` chiavi.
 * Restituisce le cancellazioni fatte, o -1 se ne restano per domani.
 */
async function emptyKV(env, id, budget) {
  let done = 0
  let cursor
  do {
    const page = await env.KV.list({ prefix: `${id}/`, cursor })
    if (done + page.keys.length > budget) {
      await Promise.all(page.keys.slice(0, Math.max(0, budget - done)).map((k) => env.KV.delete(k.name)))
      return -1
    }
    await Promise.all(page.keys.map((k) => env.KV.delete(k.name)))
    done += page.keys.length
    cursor = page.list_complete ? undefined : page.cursor
  } while (cursor)
  await counter(env).shareEnded(id, true)
  return done
}

/**
 * CENSIMENTO, una volta sola dopo il passaggio al server nuovo: i viaggi di KV
 * entrano nel contatore (aperti e revocati) e quelli aperti passano subito nel
 * loro archivio, così le notifiche in coda ripartono senza aspettare che
 * qualcuno li tocchi. È l'ultima volta che si legge una chiave per ogni id
 * (K2). Se si interrompe, riparte al giro dopo: rifarlo non cambia niente.
 */
async function firstCensus(env) {
  if (await counter(env).note('censimento')) return
  const open = []
  const closed = []
  let cursor
  do {
    const page = await env.KV.list({ prefix: 'a/', cursor })
    for (const k of page.keys) ((await env.KV.get(k.name)) === REVOKED ? closed : open).push(k.name.slice(2))
    cursor = page.list_complete ? undefined : page.cursor
  } while (cursor)
  await counter(env).census(open, closed)
  for (const id of open) await tripOf(env, id).summary(id)
  await counter(env).setNote('censimento', Date.now())
}

/**
 * SALUTE DEL SERVER (richiesta dell'utente, 2/11/2026): a ogni giro del cron,
 * ogni 15 minuti, si avvisa healthchecks.io (segreto `HC_URL`, l'indirizzo del
 * controllo). Se il giro va bene parte un «tutto a posto», se KV o il contatore
 * danno errore parte «/fail» con l'errore. Se Cloudflare è giù non parte niente:
 * healthchecks.io se ne accorge dal silenzio e avvisa l'utente su Telegram.
 * Senza il segreto non fa niente.
 */
async function heartbeat(env, problem) {
  if (!env.HC_URL) return
  try {
    await fetch(problem ? `${env.HC_URL}/fail` : env.HC_URL, { method: 'POST', body: problem ? String(problem?.message ?? problem).slice(0, 500) : 'ok' })
  } catch {
    // healthchecks.io non raggiungibile: il silenzio basta a farlo scattare.
  }
}

// --- Notifiche ---------------------------------------------------------------

/** Impronta dell'indirizzo push, come la calcola l'app (sha256 in base64url). */
async function subHash(endpoint) {
  return b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', enc(endpoint))))
}

/** Un'iscrizione alle notifiche controllata campo per campo (S4): niente indirizzi qualsiasi né campi enormi. */
async function validSub(body) {
  const { h, endpoint, keys, mode, hour, tz } = body ?? {}
  let host = ''
  try {
    if (typeof endpoint === 'string' && endpoint.length <= 1024 && endpoint.startsWith('https://')) host = new URL(endpoint).hostname
  } catch {
    // indirizzo non valido
  }
  if (!PUSH_HOSTS.some((r) => r.test(host))) throw new Refused(400, 'iscrizione non valida')
  if (typeof keys?.p256dh !== 'string' || !/^[A-Za-z0-9_-]{87}=?$/.test(keys.p256dh) || typeof keys?.auth !== 'string' || !/^[A-Za-z0-9_-]{22}(==)?$/.test(keys.auth)) throw new Refused(400, 'iscrizione non valida')
  if (typeof h !== 'string' || h !== (await subHash(endpoint))) throw new Refused(400, 'iscrizione non valida')
  if (mode !== 'each' && mode !== 'daily') throw new Refused(400, 'modalità non valida')
  if (typeof tz !== 'string' || tz.length > 64) throw new Refused(400, 'fuso non valido')
  return { h, endpoint, p256dh: keys.p256dh, auth: keys.auth, mode, hour: Math.min(23, Math.max(0, Number(hour) || 20)), tz: tz || 'Europe/Rome' }
}

function localTime(ms, tz) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', hourCycle: 'h23' }).formatToParts(new Date(ms))
    const get = (t) => parts.find((p) => p.type === t)?.value
    return { hour: Number(get('hour')), day: `${get('year')}-${get('month')}-${get('day')}` }
  } catch {
    return localTime(ms, 'Europe/Rome')
  }
}

// --- Web Push (RFC 8291 per il contenuto, RFC 8292 per VAPID) -----------------

const enc = (s) => new TextEncoder().encode(s)
const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let i = 0
  for (const p of parts) {
    out.set(p, i)
    i += p.length
  }
  return out
}

/** Come concat, ma per elenchi lunghi (una pagina di schede): niente argomenti sparsi. */
function joinAll(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let i = 0
  for (const p of parts) {
    out.set(p, i)
    i += p.length
  }
  return out
}

/**
 * Legge un gruppo di schede mandato da chi viaggia (formato in `writeCards`).
 * `null` se non è valido: nomi strani, dati troppo grandi, troppe schede.
 */
function readCards(body) {
  const view = new DataView(body)
  const list = []
  let i = 0
  const dec = new TextDecoder()
  try {
    while (i < body.byteLength) {
      const kl = view.getUint16(i)
      const k = dec.decode(new Uint8Array(body, i + 2, kl))
      const base = view.getUint32(i + 2 + kl)
      const len = view.getInt32(i + 6 + kl)
      i += 10 + kl
      if (!CARD_KEY.test(k) || len < -1 || len > SLICE || i + Math.max(len, 0) > body.byteLength) return null
      list.push({ k, base, data: len >= 0 ? body.slice(i, i + len) : null })
      i += Math.max(len, 0)
      if (list.length > CARDS_BATCH) return null
    }
  } catch {
    return null
  }
  return list.length ? list : null
}

async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits'])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8))
}

/** Contenuto cifrato per quel telefono (aes128gcm): solo lui può leggerlo. */
async function encryptFor(sub, payload) {
  const uaPublic = unb64u(sub.keys.p256dh)
  const auth = unb64u(sub.keys.auth)
  const local = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey))
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256))
  const ikm = await hkdf(auth, shared, concat(enc('WebPush: info\0'), uaPublic, asPublic), 32)
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const cek = await hkdf(salt, ikm, enc('Content-Encoding: aes128gcm\0'), 16)
  const nonce = await hkdf(salt, ikm, enc('Content-Encoding: nonce\0'), 12)
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt'])
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(enc(payload), new Uint8Array([2]))))
  const header = new Uint8Array(21)
  header.set(salt)
  new DataView(header.buffer).setUint32(16, 4096)
  header[20] = asPublic.length
  return concat(header, asPublic, body)
}

let vapid
async function vapidKeys(env) {
  if (!vapid) {
    const jwk = JSON.parse(env.VAPID_JWK)
    vapid = {
      key: await crypto.subtle.importKey('jwk', { ...jwk, key_ops: ['sign'] }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']),
      pub: b64u(concat(new Uint8Array([4]), unb64u(jwk.x), unb64u(jwk.y))),
    }
  }
  return vapid
}

async function sendPush(env, sub, payload) {
  const { key, pub } = await vapidKeys(env)
  const head = b64u(enc(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
  const claims = b64u(enc(JSON.stringify({ aud: new URL(sub.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT })))
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc(`${head}.${claims}`)))
  try {
    const r = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `vapid t=${head}.${claims}.${b64u(sig)}, k=${pub}`,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(24 * 3600),
        Urgency: 'normal',
      },
      body: await encryptFor(sub, payload),
    })
    return r.status
  } catch {
    return 0
  }
}

// --- Conteggio e pagina di stato ---------------------------------------------

/** Il contatore è uno solo per tutto il server. */
const counter = (env) => env.CONTA.get(env.CONTA.idFromName('mytrip'))

function validPing(t) {
  return (
    !!t &&
    typeof t.i === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(t.i) &&
    typeof t.v === 'string' &&
    /^[0-9A-Za-z.+-]{1,24}$/.test(t.v) &&
    (t.m === 'app' || t.m === 'browser') &&
    (t.o === 'ios' || t.o === 'android' || t.o === 'desktop')
  )
}

/** Confronto del segreto senza dare indizi col tempo di risposta. */
async function sameSecret(a, b) {
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', enc(s))))
  return crypto.subtle.timingSafeEqual(x, y)
}

/** Viaggi elencati nella pagina di stato: ognuno è una domanda al suo archivio. */
const STATUS_MAX = 100

/**
 * Telefoni e viaggi condivisi adesso (dal contatore), con foto e iscritti alle
 * notifiche chiesti all'archivio di ogni viaggio. Chi segue senza notifiche non
 * si vede: legge e basta, senza lasciare traccia.
 */
async function statusReport(env) {
  const { telefoni, condivisioni, aperte, chiuse } = await counter(env).report(STATUS_MAX)
  const shares = []
  for (const c of condivisioni) {
    const r = await tripOf(env, c.id).summary(c.id)
    // Chiuso, ma il contatore non l'ha saputo: si rimette in pari.
    if (r.status === 'chiuso') await counter(env).shareEnded(c.id, false)
    if (r.status !== 'aperto') continue
    // Solo l'inizio del codice: basta a distinguerli, e la pagina non dà il link.
    shares.push({ id: c.id.slice(0, 6), photos: r.photos, old: r.old, subs: r.subs, team: r.team, links: r.links, readers: r.readers, finito: r.finito, first: c.primo, last: c.ultimo })
  }
  return { now: Date.now(), telefoni, shares, more: Math.max(0, aperte - condivisioni.length), revoked: chiuse }
}

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10)

/**
 * Archivio SQLite del conteggio: una riga per telefono, una per viaggio
 * condiviso (aperto o chiuso). È anche l'elenco dei viaggi condivisi.
 */
export class Contatore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec('CREATE TABLE IF NOT EXISTS telefoni (id TEXT PRIMARY KEY, primo INTEGER, ultimo INTEGER, versione TEXT, modo TEXT, sistema TEXT)')
    this.sql.exec('CREATE TABLE IF NOT EXISTS condivisioni (id TEXT PRIMARY KEY, primo INTEGER, ultimo INTEGER, fine INTEGER)')
    // Viaggi chiusi con copie in KV non ancora cancellate del tutto (SCADENZA).
    this.sql.exec('CREATE TABLE IF NOT EXISTS da_pulire (id TEXT PRIMARY KEY)')
    // Giorni in cui il server ha funzionato (SCADENZA) e appunti del server.
    this.sql.exec('CREATE TABLE IF NOT EXISTS giorni (giorno TEXT PRIMARY KEY)')
    this.sql.exec('CREATE TABLE IF NOT EXISTS note (k TEXT PRIMARY KEY, v)')
    // Prima la scadenza contava i giorni di calendario: i 30 giorni prima del
    // passaggio valgono come buoni, così nessun link scade più tardi di prima.
    if (!this.note('giorni')) {
      for (let d = 1; d <= EXPIRE_DAYS; d++) this.sql.exec('INSERT INTO giorni VALUES (?) ON CONFLICT(giorno) DO NOTHING', dayOf(Date.now() - d * 86_400_000))
      this.setNote('giorni', Date.now())
    }
  }

  note(k) {
    return this.sql.exec('SELECT v FROM note WHERE k = ?', k).toArray()[0]?.v ?? null
  }

  setNote(k, v) {
    this.sql.exec('INSERT INTO note VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v)
  }

  /**
   * Righe nate oggi in una tabella, e righe in tutto. Si conta una volta e poi
   * si tiene in memoria: sotto una raffica di codici inventati non si rilegge
   * la tabella a ogni richiesta.
   */
  fresh(table) {
    const day = dayOf(Date.now())
    this.seen ??= {}
    if (this.seen[table]?.day !== day) {
      const r = this.sql.exec(`SELECT COUNT(*) AS all_, COALESCE(SUM(primo >= ?), 0) AS today FROM ${table}`, Date.parse(day)).one()
      this.seen[table] = { day, today: r.today, all: r.all_ }
    }
    return this.seen[table]
  }

  /**
   * ⚠️ Chiunque può mandare codici inventati (K1): un codice nuovo si scrive
   * solo sotto i tetti, oltre si risponde lo stesso «ok». I codici già visti si
   * aggiornano sempre.
   */
  ping(i, v, m, o) {
    const now = Date.now()
    if (this.sql.exec('SELECT 1 FROM telefoni WHERE id = ?', i).toArray().length) {
      this.sql.exec('UPDATE telefoni SET ultimo = ?, versione = ?, modo = ?, sistema = ? WHERE id = ?', now, v, m, o, i)
      return
    }
    const c = this.fresh('telefoni')
    if (c.today >= PING_NEW_DAY || c.all >= PING_TOTAL) return
    this.sql.exec('INSERT INTO telefoni VALUES (?, ?, ?, ?, ?, ?)', i, now, now, v, m, o)
    c.today++
    c.all++
  }

  /** Un viaggio condiviso nuovo entra nell'elenco. false = per oggi basta (NEW_SHARES_DAY). */
  born(id) {
    if (this.sql.exec('SELECT 1 FROM condivisioni WHERE id = ?', id).toArray().length) return true
    const c = this.fresh('condivisioni')
    if (c.today >= NEW_SHARES_DAY) return false
    const now = Date.now()
    this.sql.exec('INSERT INTO condivisioni VALUES (?, ?, ?, NULL)', id, now, now)
    c.today++
    c.all++
    return true
  }

  shareSeen(id) {
    const now = Date.now()
    this.sql.exec('INSERT INTO condivisioni VALUES (?, ?, ?, NULL) ON CONFLICT(id) DO UPDATE SET ultimo = excluded.ultimo', id, now, now)
  }

  /**
   * Per il controllo di salute. Fa anche una scrittura (K1): se le righe
   * scritte del giorno sono finite, il controllo deve accorgersene.
   */
  alive() {
    this.setNote('vivo', Date.now())
    return true
  }

  /** Oggi il server ha funzionato (vedi SCADENZA). I giorni vecchi non servono più. */
  goodDay() {
    this.sql.exec('INSERT INTO giorni VALUES (?) ON CONFLICT(giorno) DO NOTHING', dayOf(Date.now()))
    this.sql.exec('DELETE FROM giorni WHERE giorno < ?', dayOf(Date.now() - 3 * EXPIRE_DAYS * 86_400_000))
  }

  /** `clean` = in KV non resta niente; altrimenti il giro notturno continua a cancellare. */
  shareEnded(id, clean = true) {
    this.sql.exec('UPDATE condivisioni SET fine = ? WHERE id = ? AND fine IS NULL', Date.now(), id)
    if (clean) this.sql.exec('DELETE FROM da_pulire WHERE id = ?', id)
    else this.sql.exec('INSERT INTO da_pulire VALUES (?) ON CONFLICT(id) DO NOTHING', id)
  }

  /** Viaggi aperti senza segni di vita da `days` giorni buoni (vedi SCADENZA). */
  stale(days) {
    return this.sql
      .exec("SELECT id FROM condivisioni c WHERE fine IS NULL AND (SELECT COUNT(*) FROM giorni g WHERE g.giorno > strftime('%Y-%m-%d', c.ultimo / 1000, 'unixepoch')) >= ?", days)
      .toArray()
      .map((r) => r.id)
  }

  toClean() {
    return this.sql.exec('SELECT id FROM da_pulire').toArray().map((r) => r.id)
  }

  /** Dal censimento: i viaggi di KV che il contatore non conosceva. Le date di quelli noti non cambiano. */
  census(open, closed) {
    const now = Date.now()
    for (const id of open) this.sql.exec('INSERT INTO condivisioni VALUES (?, ?, ?, NULL) ON CONFLICT(id) DO NOTHING', id, now, now)
    for (const id of closed) this.sql.exec('INSERT INTO condivisioni VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET fine = COALESCE(fine, excluded.fine)', id, now, now, now)
  }

  report(max) {
    const count = (where) => this.sql.exec(`SELECT COUNT(*) AS n FROM condivisioni WHERE ${where}`).one().n
    return {
      telefoni: this.sql.exec('SELECT primo, ultimo, versione, modo, sistema FROM telefoni').toArray(),
      condivisioni: this.sql.exec('SELECT id, primo, ultimo FROM condivisioni WHERE fine IS NULL ORDER BY ultimo DESC LIMIT ?', max).toArray(),
      aperte: count('fine IS NULL'),
      chiuse: count('fine IS NOT NULL'),
    }
  }
}

/** La pagina di stato: legge la chiave dopo il «#» e chiede i dati. */
const STATO_HTML = `<!doctype html>
<html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>MyTrip · stato</title>
<style>
body{font:16px/1.45 -apple-system,system-ui,sans-serif;margin:0 auto;padding:16px;background:#f4f1e8;color:#1d2a24;max-width:640px}
h1{font-size:22px;margin:4px 0 2px}h2{font-size:17px;margin:22px 0 8px}
.grid{display:grid;grid-template-columns:repeat(2,1fr);gap:8px}
.box{background:#fff;border-radius:10px;padding:10px 12px}.box b{display:block;font-size:24px}
table{width:100%;border-collapse:collapse;background:#fff;border-radius:10px;overflow:hidden}
td,th{padding:7px 10px;text-align:left;border-bottom:1px solid #eee;font-size:14px}
.small{font-size:13px;color:#5b6660}.old{color:#a3432a;font-weight:600}
</style></head><body>
<h1>MyTrip · stato</h1><p class="small" id="when">Carico…</p><div id="out"></div>
<script>
const key = decodeURIComponent(location.hash.slice(1))
const out = document.getElementById('out')
const when = document.getElementById('when')
const DAY = 86400000
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const fmt = (ms) => (ms ? new Date(ms).toLocaleString('it-IT', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '–')
const group = (list, f) => Object.entries(list.reduce((a, x) => ((a[f(x)] = (a[f(x)] || 0) + 1), a), {})).sort((a, b) => b[1] - a[1])
const rows = (pairs) => (pairs.length ? '<table>' + pairs.map(([k, n]) => '<tr><td>' + esc(k) + '</td><td>' + n + '</td></tr>').join('') + '</table>' : '<p class="small">Nessuna.</p>')
async function load() {
  if (!key) { when.textContent = 'Manca la chiave: apri il link completo, con la parte dopo il #.'; return }
  const r = await fetch('/stato/dati', { headers: { Authorization: 'Bearer ' + key }, cache: 'no-store' })
  if (!r.ok) { when.textContent = r.status === 403 ? 'Chiave non valida.' : 'Il server non risponde.'; return }
  const d = await r.json()
  const t = d.telefoni
  const active = (n, list = t) => list.filter((x) => d.now - x.ultimo < n * DAY)
  const m30 = active(30)
  // I numeri principali contano solo le app installate: ogni installazione ha
  // il suo codice e Safari non lo cancella. Le aperture nel browser sono a parte
  // (di solito il passaggio prima di installare, Safari e app hanno memorie separate).
  const app = t.filter((x) => x.modo === 'app')
  when.textContent = 'Aggiornato ' + fmt(d.now) + '. Ogni app si fa contare al massimo una volta al giorno, quando si apre.'
  let h = '<h2>App installate</h2><div class="grid">'
  h += '<div class="box"><b>' + active(1, app).length + '</b>aperte nelle ultime 24 ore</div>'
  h += '<div class="box"><b>' + active(7, app).length + '</b>aperte negli ultimi 7 giorni</div>'
  h += '<div class="box"><b>' + active(30, app).length + '</b>aperte negli ultimi 30 giorni</div>'
  h += '<div class="box"><b>' + app.length + '</b>viste in tutto</div>'
  h += '<div class="box"><b>' + app.filter((x) => d.now - x.primo < 7 * DAY).length + '</b>nuove negli ultimi 7 giorni</div>'
  h += '<div class="box"><b>' + active(30, t.filter((x) => x.modo !== 'app')).length + '</b>aperture solo nel browser negli ultimi 30 giorni</div></div>'
  h += '<p class="small">Un’installazione conta una volta sola. Una persona conta due volte solo se cancella l’app e la installa di nuovo.</p>'
  h += '<h2>Ultimi 30 giorni, per versione</h2>' + rows(group(m30, (x) => x.versione))
  h += '<h2>Installata o nel browser</h2>' + rows(group(m30, (x) => (x.modo === 'app' ? 'installata' : 'nel browser') + ' · ' + x.sistema))
  // Una riga per codice, in ordine di comparsa: due codici nati lo stesso giorno,
  // uno nel browser e uno installato, sono quasi sempre la stessa persona.
  h += '<h2>Una riga per app</h2>'
  if (t.length) {
    h += '<table><tr><th>#</th><th>Comparsa</th><th>Ultima volta</th><th>Come</th><th>Versione</th></tr>'
    const sorted = t.slice().sort((a, b) => a.primo - b.primo)
    sorted.forEach((x, n) => {
      const away = d.now - x.ultimo >= 30 * DAY
      // Solo un'indicazione, le righe restano tutte: aperta nel browser e,
      // entro 2 minuti, installata sullo stesso sistema. Due persone che
      // installano insieme darebbero lo stesso quadro, quindi non si accorpa.
      const same = x.modo === 'app' ? [] : sorted.map((y, k) => (y.modo === 'app' && y.sistema === x.sistema && y.primo >= x.primo && y.primo - x.primo <= 2 * 60000 ? '#' + (k + 1) : '')).filter(Boolean)
      h += '<tr' + (away ? ' class="small"' : '') + '><td>' + (n + 1) + '</td><td>' + fmt(x.primo) + '</td><td>' + fmt(x.ultimo) + '</td><td>' + (x.modo === 'app' ? 'installata' : 'nel browser') + ' · ' + esc(x.sistema) + (same.length ? '<br><span class="small">forse la stessa di ' + same.join(', ') + '</span>' : '') + '</td><td>' + esc(x.versione) + '</td></tr>'
    })
    h += '</table><p class="small">In grigio quelle non aperte negli ultimi 30 giorni. Safari e l’app installata hanno memorie separate, quindi chi apre il link in Safari e poi installa compare due volte. «Forse la stessa» vuol dire installata entro 2 minuti dall’apertura nel browser.</p>'
  } else h += '<p class="small">Nessuna.</p>'
  h += '<h2>Viaggi condivisi adesso: ' + d.shares.length + '</h2>'
  if (d.shares.length) {
    h += '<table><tr><th>Codice</th><th>Foto</th><th>Notifiche</th><th>Insieme</th><th>Ultimo aggiornamento</th></tr>'
    for (const s of d.shares.sort((a, b) => (b.last || 0) - (a.last || 0))) {
      const age = s.last ? Math.floor((d.now - s.last) / DAY) : null
      // Viaggi insieme: persone (creatore compreso), link dei partecipanti, chi segue e si fa contare, chiuso.
      const insieme = s.team ? (s.team + 1) + ' persone' + (s.links ? ' · ' + s.links + ' link' : '') + (s.finito ? ' · chiuso' : '') : ''
      h += '<tr><td>' + esc(s.id) + '…</td><td>' + esc(s.photos) + '</td><td>' + s.subs + (s.readers ? '<br><span class="small">' + s.readers + ' seguono</span>' : '') + '</td><td>' + insieme + '</td><td' + (age !== null && age > 14 ? ' class="old"' : '') + '>' + fmt(s.last) + (age ? ' · ' + age + ' g fa' : '') + '</td></tr>'
    }
    h += '</table>'
  }
  const old = d.shares.reduce((n, s) => n + (s.old || 0), 0)
  if (old) h += '<p class="small">Restano ' + old + ' foto da portare dal magazzino di prima. Passano da sole, a gruppi.</p>'
  if (d.more) h += '<p class="small">Altri ' + d.more + ' viaggi condivisi non sono in tabella, che elenca i ' + d.shares.length + ' aggiornati per ultimi.</p>'
  h += '<p class="small">In rosso quelle ferme da più di 14 giorni. «Notifiche» conta chi segue con le notifiche accese, chi segue senza notifiche non si vede. Un viaggio nuovo compare quando è arrivata la prima foto.</p>'
  h += '<h2>Condivisioni interrotte: ' + d.revoked + '</h2><p class="small">Non sono nella tabella qui sopra. Foto e viaggio sono già stati cancellati dal server, resta solo il codice bloccato perché nessuno possa riusarlo.</p>'
  out.innerHTML = h
}
load().catch(() => { when.textContent = 'Il server non risponde.' })
</script></body></html>`

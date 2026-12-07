import { liveQuery } from 'dexie'
import { useSyncExternalStore } from 'react'
import { asStored, db, stopSummary, toStored, type Photo, type Route, type Share, type Stop, type Trip } from './db'
import { decrypt, encrypt, fromB64url, randomB64url, sha256, toB64url } from './crypt'
import { forgetThumbs } from './thumbUrl'
import { getProfile } from './profile'
import { setBusy } from './update'

/**
 * VIAGGI CONDIVISI IN DIRETTA (richiesta dell'utente, 30/10/2026)
 *
 * Chi viaggia condivide un viaggio; chi riceve il link lo segue in sola lettura
 * e vede le foto nuove man mano. Solo per i viaggi condivisi: gli altri non
 * lasciano mai il telefono, e senza condivisioni l'app non contatta il server.
 *
 * - Server: Cloudflare Worker + Durable Objects (`server/worker.js`), che
 *   conserva solo dati cifrati (crypt.ts). La chiave sta nel link, dopo il «#».
 * - ⚠️ SCHEDE (fase 2 di «Viaggi insieme», 7/12/2026). Sul server il viaggio
 *   sta in schede cifrate una per una: `t` (viaggio e nome di chi viaggia),
 *   `s/<tappa>`, `r/<percorso>`, `f/<foto>` (dati della foto), più una
 *   miniatura per foto (`p/<foto>`). Chi viaggia manda solo le schede cambiate
 *   (`Share.cards` = impronta e numero di ognuna) e le miniature nuove o
 *   cambiate (`Share.sent`). Il server dà a ogni scheda scritta un numero
 *   d'ordine: chi segue chiede «le schede dopo il numero N» (`Share.seq`) e
 *   riceve solo le novità, poi scarica solo le miniature che non ha.
 *   Prima c'era un indice unico (`m`) riscritto intero a ogni modifica: resta
 *   solo per leggere i viaggi di chi non ha ancora aggiornato l'app
 *   (`pullIndex`). Chi aggiorna manda le schede una volta, le miniature no.
 * - ⚠️ VIAGGI INSIEME (fase 3, 7/12/2026). Il creatore (`owner`) invita una
 *   persona alla volta (`invite`): il link porta, oltre a id e chiave, un
 *   segreto che vale una volta sola. Chi entra (`join`, `member`) sceglie il
 *   suo permesso di scrittura. Chi scrive in un viaggio insieme scarica PRIMA
 *   le schede degli altri (`catchUp`), poi manda le sue. Un partecipante base
 *   manda solo le sue foto e tappe e il suo nome (`m/<codice>`); il server
 *   rifiuta il resto (worker.js). Due che cambiano la stessa cosa insieme: il
 *   secondo riceve 409, riscarica e riprova: vince chi arriva prima al server.
 *   Anche scaricando prima di mandare, una modifica degli altri prende il posto
 *   di una mia sulla stessa cosa non ancora partita.
 * - ⚠️ Niente invio in sottofondo su iOS: le novità partono con l'app aperta;
 *   senza rete si riprova al ritorno della connessione o al prossimo avvio.
 */
// ⚠️ Solo per le prove in locale (`wrangler dev`): con `VITE_SYNC_URL` il server
// di sviluppo parla con un server finto, e i dati di prova non arrivano mai a
// quello vero. Nella versione pubblicata la variabile non c'è.
export const SYNC_URL: string = import.meta.env.VITE_SYNC_URL ?? 'https://mytrip-sync.mytrip-viaggi.workers.dev'

type PhotoMeta = Omit<Photo, 'thumb'> & { size: number }
interface Index {
  app: 'mytrip'
  v: 1
  trip: Omit<Trip, 'coverImage'> & { coverImage?: undefined }
  stops: Stop[]
  routes: Route[]
  photos: PhotoMeta[]
  /** Nome di chi viaggia (Impostazioni › Il viaggiatore), facoltativo. */
  by?: string
}

/** Quanto l'avviso per chi segue aspetta i nomi dei luoghi delle foto nuove. */
const NOTE_WAIT_MS = 2 * 60_000

/** Foto caricate o scaricate insieme. */
const PARALLEL = 4

// --- Stato da mostrare (avanzamento) -----------------------------------------

export interface SyncStatus {
  busy?: boolean
  done?: number
  total?: number
}
const status = new Map<string, SyncStatus>()
const listeners = new Set<() => void>()
const IDLE: SyncStatus = {}

function setStatus(tripId: string, s: SyncStatus): void {
  status.set(tripId, s)
  for (const l of listeners) l()
}

export function useSyncStatus(tripId: string): SyncStatus {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => status.get(tripId) ?? IDLE,
  )
}

// --- Rete --------------------------------------------------------------------

function explain(status: number): string {
  // Link chiuso: per esempio scaduto dopo 30 giorni senza aprire l'app (`stillHere`).
  if (status === 403) return LINK_CLOSED
  if (status === 413) return 'Il viaggio è troppo grande per essere condiviso.'
  if (status === 410) return FINISHED
  if (status === 409) return 'Qualcun altro sta cambiando il viaggio. Riprovo tra poco da solo.'
  return 'Il server non risponde. Riprovo più tardi da solo.'
}
const LINK_CLOSED = "Il link non funziona più. Succede per esempio dopo 30 giorni senza aprire l'app. Smetti di condividere e ricomincia."

/**
 * Risposta d'errore del server, col suo codice: si decide sul codice, non sul
 * testo (prima si confrontava il messaggio, che può cambiare).
 */
class ServerError extends Error {
  readonly status: number
  readonly body: string
  constructor(status: number, body = '') {
    super(explain(status))
    this.status = status
    this.body = body
  }
}
const isStatus = (e: unknown, ...codes: number[]) => e instanceof ServerError && codes.includes(e.status)
/**
 * Permesso rifiutato davvero (link chiuso, persona esclusa), non schede che il
 * server non mi lascia scrivere: quelle arrivano col loro elenco (`{"k":…}`),
 * e sarebbe un errore dell'app, non un link morto.
 */
const isRefused = (e: unknown) => isStatus(e, 403) && !(e as ServerError).body.startsWith('{')
/** Per chi è entrato con un invito: il server non lo lascia più scrivere. */
const MEMBER_OUT = 'Non puoi più aggiungere foto a questo viaggio. Resta quello che hai già scaricato.'
/** Viaggio insieme chiuso dal creatore (fase 6). */
const FINISHED = 'Il viaggio è chiuso, da qui solo da guardare.'
/** … e cancellato dal server quando tutti hanno avuto le ultime novità. */
const FINISHED_GONE = 'Il viaggio è chiuso e tutti hanno ricevuto le ultime novità. Resta sul tuo telefono.'
/** Il server non mi riconosce più: perché, detto a chi viaggia. */
const outMessage = (share: Share) => (share.finished ? FINISHED_GONE : share.role === 'member' || share.team ? MEMBER_OUT : LINK_CLOSED)
/** Link chiuso sul server: vecchie condivisioni avevano solo il testo dell'errore. */
const isClosed = (share: Share) => !!share.closed || share.error === LINK_CLOSED

async function call(method: 'GET' | 'PUT' | 'POST' | 'DELETE', path: string, share: Share, body?: Uint8Array<ArrayBuffer>, version?: string): Promise<Response | null> {
  let r: Response
  try {
    r = await fetch(`${SYNC_URL}/s/${share.id}${path}`, {
      method,
      body,
      cache: 'no-store',
      headers: {
        ...((method !== 'GET' || path === '/membri') && share.token ? { Authorization: `Bearer ${share.token}` } : {}),
        ...(version ? { 'X-Version': version } : {}),
      },
    })
  } catch {
    throw new Error('Serve la connessione. Riprovo appena torna.')
  }
  if (r.status === 404 && method === 'GET') return null
  if (!r.ok) throw new ServerError(r.status, r.status === 409 || r.status === 403 ? await r.text().catch(() => '') : '')
  return r
}

/**
 * Aggiorna la condivisione solo se è ancora QUELLA del giro. Mentre un giro
 * lavora, l'utente può smettere di condividere e ricominciare (id nuovo):
 * scrivere lì i progressi del giro vecchio mescolerebbe due condivisioni.
 */
async function saveShare(tripId: string, id: string, patch: Partial<Share>): Promise<boolean> {
  return db.transaction('rw', db.shares, async () => {
    const now = await db.shares.get(tripId)
    if (now?.id !== id) return false
    await db.shares.update(tripId, patch)
    return true
  })
}

/**
 * Telefoni troppo vecchi (iPhone sotto iOS 16.4, per esempio iPhone 7, fermo a
 * iOS 15) non sanno comprimere: prima compariva un errore tecnico in inglese
 * (revisione di robustezza S3, 2/11/2026). Riguarda soprattutto chi segue.
 */
export const NEEDS_NEWER = 'Serve un telefono più aggiornato. Su iPhone almeno iOS 16.4.'
function canZip(): void {
  if (typeof CompressionStream === 'undefined' || typeof DecompressionStream === 'undefined') throw new Error(NEEDS_NEWER)
}

async function gzip(text: string): Promise<Uint8Array<ArrayBuffer>> {
  canZip()
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function gunzip(data: ArrayBuffer): Promise<string> {
  canZip()
  return new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'))).text()
}

/** ⚠️ Il nome cifrato insieme ai dati usa l'id del VIAGGIO, anche per chi legge da un link di un partecipante (fase 5). */
const tripKey = (share: Share) => share.aad ?? share.id
const name = (share: Share, part: string) => `${tripKey(share)}/${part}`

async function putPiece(share: Share, part: string, data: BufferSource, version?: string): Promise<void> {
  await call('PUT', `/${part}`, share, await encrypt(share.key, data, name(share, part)), version)
}

async function getPiece(share: Share, part: string): Promise<ArrayBuffer | null> {
  const r = await call('GET', `/${part}`, share)
  if (!r) return null
  try {
    return await decrypt(share.key, await r.arrayBuffer(), name(share, part))
  } catch {
    throw new Error('Questo link non funziona. Chiedi a chi viaggia di mandartelo di nuovo.')
  }
}

async function getIndex(share: Share): Promise<Index | null> {
  const raw = await getPiece(share, 'm')
  if (!raw) return null
  const index = JSON.parse(await gunzip(raw)) as Index
  if (index?.app !== 'mytrip' || index.v !== 1) throw new Error("Il viaggio viene da una versione più recente dell'app: aggiornala.")
  return index
}

// --- Schede ------------------------------------------------------------------

/** La scheda del viaggio: il viaggio senza copertina, e il nome di chi viaggia. */
interface TripCard {
  trip: Omit<Trip, 'coverImage'> & { coverImage?: undefined }
  by?: string
}
interface Card {
  k: string
  seq: number
  /** Contenuto decifrato; null = scheda tolta. */
  value: unknown
}

/** Le schede lunghe (percorsi, diario) partono compresse: un byte in testa dice come. */
const ZIP_FROM = 2000
/** Una scheda cifrata deve stare in una riga del server (SLICE in worker.js). */
const CARD_MAX = 1_000_000
/** Un invio di schede: al massimo tante schede e tanti byte (il server ne accetta 500 e 4 MB). */
const SEND_CARDS = 200
const SEND_BYTES = 1_500_000

const cardName = (share: Share, k: string) => `${tripKey(share)}/c/${k}`

async function sealCard(share: Share, k: string, json: string): Promise<Uint8Array<ArrayBuffer>> {
  const zip = json.length > ZIP_FROM
  const body = zip ? await gzip(json) : new TextEncoder().encode(json)
  const plain = new Uint8Array(1 + body.length)
  plain[0] = zip ? 1 : 0
  plain.set(body, 1)
  return encrypt(share.key, plain, cardName(share, k))
}

async function openCard(share: Share, k: string, data: ArrayBuffer): Promise<unknown> {
  let plain: Uint8Array<ArrayBuffer>
  try {
    plain = new Uint8Array(await decrypt(share.key, data, cardName(share, k)))
  } catch {
    throw new Error('Questo link non funziona. Chiedi a chi viaggia di mandartelo di nuovo.')
  }
  const body = plain.slice(1)
  if (plain[0] === 1) return JSON.parse(await gunzip(body.buffer))
  if (plain[0] === 0) return JSON.parse(new TextDecoder().decode(body))
  throw new Error("Il viaggio viene da una versione più recente dell'app: aggiornala.")
}

/**
 * Scarica le schede dopo il numero `after`, pagina dopo pagina. Restituisce
 * le schede (in ordine) e l'ultimo numero del viaggio, o null se il viaggio
 * non è più condiviso. Formato a byte: vedi `cards` in worker.js.
 */
async function fetchCards(share: Share, after: number): Promise<{ list: Card[]; top: number; finished?: boolean } | null> {
  const list: Card[] = []
  let top = after
  for (;;) {
    const r = await call('GET', `/c?dopo=${after}`, share)
    if (!r) return null
    const buf = await r.arrayBuffer()
    const view = new DataView(buf)
    top = view.getUint32(0)
    // Primo bit: ci sono altre pagine. Secondo, solo nell'ultima: viaggio chiuso dal creatore (fase 6).
    const flags = view.getUint8(4)
    const more = (flags & 1) === 1
    let i = 5
    const dec = new TextDecoder()
    while (i < buf.byteLength) {
      const kl = view.getUint16(i)
      const k = dec.decode(new Uint8Array(buf, i + 2, kl))
      const seq = view.getUint32(i + 2 + kl)
      const len = view.getInt32(i + 6 + kl)
      i += 10 + kl
      list.push({ k, seq, value: len >= 0 ? await openCard(share, k, buf.slice(i, i + len)) : null })
      i += Math.max(len, 0)
      after = seq
    }
    if (!more) return { list, top, finished: (flags & 2) === 2 }
  }
}

/** Un gruppo di schede per il server: nome, numero conosciuto, dati (null = togli). */
function packCards(items: { k: string; base: number; data: Uint8Array | null }[]): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder()
  const keys = items.map((x) => enc.encode(x.k))
  const out = new Uint8Array(items.reduce((n, x, j) => n + 10 + keys[j].length + (x.data?.length ?? 0), 0))
  const view = new DataView(out.buffer)
  let i = 0
  items.forEach((x, j) => {
    view.setUint16(i, keys[j].length)
    out.set(keys[j], i + 2)
    view.setUint32(i + 2 + keys[j].length, x.base)
    view.setInt32(i + 6 + keys[j].length, x.data ? x.data.length : -1)
    i += 10 + keys[j].length
    if (x.data) {
      out.set(x.data, i)
      i += x.data.length
    }
  })
  return out
}

/**
 * Le schede di questo viaggio come le vede questo telefono: nome → testo.
 * La stessa funzione per mandare e per segnare ciò che arriva dagli altri,
 * così un'impronta segnata dopo lo scaricamento coincide con quella che il
 * giro dopo calcolerebbe (e niente torna indietro al server).
 */
function wanted(share: Share, trip: Trip, stops: Stop[], routes: Route[], photos: Photo[], sent: Record<string, number>): Map<string, string> {
  const want = new Map<string, string>()
  // Il nome nella scheda del viaggio è sempre quello del creatore.
  const by = share.role === 'owner' ? getProfile().name : share.by
  want.set('t', JSON.stringify({ trip: { ...trip, coverImage: undefined }, by } satisfies TripCard))
  // Le tappe ricreate qui per una foto arrivata sola non sono di nessuno.
  const fill = new Set(share.fill ?? [])
  for (const st of stops) if (!fill.has(st.id)) want.set(`s/${st.id}`, JSON.stringify(st))
  for (const r of routes) want.set(`r/${r.id}`, JSON.stringify(r))
  for (const p of photos) if (sent[p.id] === p.thumb.size) want.set(`f/${p.id}`, JSON.stringify({ ...p, thumb: undefined, size: p.thumb.size }))
  if (share.role === 'member' && share.mid) want.set(`m/${share.mid}`, JSON.stringify({ name: getProfile().name }))
  return want
}

/** Un solo giro alla volta per viaggio; una richiesta arrivata a metà ne fa partire un altro alla fine. */
const running = new Map<string, Promise<void>>()
const again = new Set<string>()
function single(tripId: string, job: () => Promise<void>): Promise<void> {
  const current = running.get(tripId)
  if (current) {
    again.add(tripId)
    return current
  }
  const p = (async () => {
    try {
      do {
        again.delete(tripId)
        await job()
      } while (again.has(tripId))
    } finally {
      running.delete(tripId)
      setStatus(tripId, IDLE)
    }
  })()
  running.set(tripId, p)
  return p
}

// --- Chi viaggia -------------------------------------------------------------

/** Carica le novità di un viaggio condiviso. Gli errori restano in `Share.error`. */
export function pushShare(tripId: string): Promise<void> {
  return single(tripId, () => pushOnce(tripId))
}

async function pushOnce(tripId: string): Promise<void> {
  let share = await db.shares.get(tripId)
  if (share?.role !== 'owner' && share?.role !== 'member') return
  // Link chiuso sul server: non passa più niente, si aspetta «Smetti di
  // condividere». Senza questo un giro senza novità cancellava l'errore.
  if (isClosed(share) || share.ended) return
  // Viaggio insieme: prima le novità degli altri (vedi `catchUp`).
  const together = share.role === 'member' || !!share.team
  if (together && share.v) {
    try {
      if (!(await catchUp(share))) return
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e)
      if (error !== share.error) await saveShare(tripId, share.id, { error })
      retryLater(tripId, e)
      return
    }
    const now = await db.shares.get(tripId)
    if (now?.id !== share.id) return
    share = now
  }
  // Viaggio chiuso dal creatore (fase 6): si riceve e basta, poi lo si dice al server.
  if (share.finished) return void (await markRead(share))
  const me = share
  const trip = await db.trips.get(tripId)
  if (!trip) return
  // Un partecipante base manda solo le cose sue (o nuove) e il suo nome.
  const base = share.role === 'member' && share.ruolo !== 'modifica'
  const mineOrNew = (k: string) => !cards[k] || cards[k].length === 3
  // Solo sulla condivisione di questo giro (vedi `saveShare`).
  const save = (patch: Partial<Share>) => saveShare(tripId, share.id, patch)
  const sent = { ...(share.sent ?? {}) }
  const cards = { ...(share.cards ?? {}) }
  let v = share.v
  let changed = false
  let note = share.note
  let busy = false
  // Numero dell'ultima scheda vista: se il server dà ai miei invii i numeri
  // subito dopo, nessun altro ha scritto nel frattempo e non servono riletture.
  let known = together ? share.seq : undefined
  // Il controllo dopo un ripristino (`recheck`, revisione D2) non serve più:
  // un import non riprende mai una condivisione di chi viaggia (backup.ts).
  try {
    const stops = await db.stops.where('tripId').equals(tripId).sortBy('start')
    const photos = await db.photos.where('tripId').equals(tripId).toArray()
    const routes = await db.routes.where('tripId').equals(tripId).toArray()

    // Foto nuove per l'avviso a chi segue (non alla prima condivisione). Si
    // segnano PRIMA di caricarle: se il caricamento si interrompe, l'avviso resta.
    // Viaggio insieme (fase 5): avvisa chiunque aggiunga foto, e solo delle sue
    // (quelle degli altri le ha segnate `catchUp` come già sul server).
    const fresh = share.v ? photos.filter((p) => !(p.id in sent)).map((p) => p.id) : []
    if (fresh.length) note = { ids: [...new Set([...(note?.ids ?? []), ...fresh])], since: note?.since ?? Date.now() }

    // Miniature (e copertina caricata a mano) nuove o cambiate.
    const blobs = photos.filter((p) => !base || mineOrNew(`f/${p.id}`)).map((p) => ({ id: p.id, blob: p.thumb }))
    if (trip.coverImage && trip.coverImageId && !base) blobs.push({ id: trip.coverImageId, blob: trip.coverImage })
    // ⚠️ Foto rifiutata perché troppo pesante (413): `sent` ne tiene il peso col
    // segno meno e non si riprova finché la miniatura non cambia. Rete di
    // sicurezza (2/11/2026): le miniature sono a 1080 px e restano ben sotto i
    // 2 MB del server, ma una sola foto rifiutata bloccava tutta la condivisione.
    const refused = (id: string, size: number) => sent[id] === -size
    const todo = blobs.filter((b) => sent[b.id] !== b.blob.size && !refused(b.id, b.blob.size))
    // Mentre le foto partono l'app non si ricarica per un aggiornamento.
    if (todo.length) {
      setBusy(true)
      busy = true
    }
    for (let i = 0; i < todo.length; i += PARALLEL) {
      setStatus(tripId, { busy: true, done: i, total: todo.length })
      await Promise.all(
        todo.slice(i, i + PARALLEL).map(async (b) => {
          try {
            await putPiece(share, `p/${b.id}`, await b.blob.arrayBuffer())
            sent[b.id] = b.blob.size
          } catch (e) {
            if (!isStatus(e, 413)) throw e
            sent[b.id] = -b.blob.size
          }
          changed = true
        }),
      )
      // ⚠️ PROGRESSI SALVATI MAN MANO (revisione di robustezza D2, 2/11/2026)
      // Prima `sent` si salvava solo a fine giro: se iOS chiudeva l'app a metà
      // della prima condivisione, il giro dopo ricaricava tutte le foto. Questa
      // scrittura sveglia `watch`: alla fine c'è un solo giro in più, che non
      // trova niente da fare e non scrive.
      if (!(await save({ sent, note }))) return
    }

    // SCHEDE: solo quelle cambiate (impronta diversa) e quelle da togliere.
    // Prima le miniature, poi le schede delle foto: chi segue non trova mai
    // una foto che non è ancora sul server. Prima le tappe, poi le foto, e le
    // cose tolte per ultime: chi legge a metà invio trova sempre la tappa di
    // ogni foto.
    const want = wanted(share, trip, stops, routes, photos, sent)
    // Cosa posso scrivere: un partecipante base le sue foto e tappe (o nuove)
    // e il suo nome. Le tappe degli altri cambiate qui (per esempio una mia
    // foto entrata in una loro tappa) le rimette a posto chi ha la modifica.
    // ⚠️ Il nome del creatore nella scheda del viaggio: chi non lo sa ancora
    // (il ruolo di creatore è appena passato, fase 4) non la manda, o lo
    // cancellerebbe. Arriva con la scheda del nuovo creatore.
    const mayWrite = (k: string) => (k === 't' && me.role === 'member' && me.by === undefined ? false : !base || k === `m/${me.mid}` || ((k.startsWith('f/') || k.startsWith('s/')) && mineOrNew(k)))
    const queue: { k: string; json: string | null; h: string }[] = []
    for (const [k, json] of want) {
      if (!mayWrite(k)) continue
      const h = await sha256(json)
      if (cards[k]?.[0] !== h) queue.push({ k, json, h })
    }
    const rank = (k: string) => 'frst'.indexOf(k[0])
    const gone = Object.keys(cards)
      .filter((k) => cards[k][0] && !want.has(k) && k !== 't' && !k.startsWith('m/') && (!base || cards[k].length === 3))
      .sort((a, b) => rank(a) - rank(b))
    for (const k of gone) queue.push({ k, json: null, h: '' })

    let i = 0
    let tries = 0
    while (i < queue.length) {
      setStatus(tripId, { busy: true })
      const group: { k: string; h: string; data: Uint8Array | null }[] = []
      let bytes = 0
      let end = i
      while (end < queue.length && group.length < SEND_CARDS && bytes < SEND_BYTES) {
        const c = queue[end++]
        const data = c.json === null ? null : await sealCard(share, c.k, c.json)
        // Scheda enorme (un percorso lunghissimo): non sta sul server, si salta.
        // Chi segue vede il tratto in linea dritta.
        if (data && data.length > CARD_MAX) continue
        group.push({ k: c.k, h: c.h, data })
        bytes += data?.length ?? 0
      }
      if (!group.length) {
        i = end
        continue
      }
      try {
        const r = await call('POST', '/c', share, packCards(group.map((c) => ({ ...c, base: cards[c.k]?.[1] ?? 0 }))))
        const { s, q } = (await r!.json()) as { s: number; q: number[] }
        group.forEach((c, j) => {
          // Chi è entrato con un invito ricorda le schede create da lui: le può
          // cambiare e togliere anche da partecipante base.
          const mine = me.role === 'member' && (!cards[c.k] || cards[c.k].length === 3)
          cards[c.k] = mine ? [c.h, q[j], 1] : [c.h, q[j]]
        })
        if (known !== undefined && q[0] === known + 1 && s === known + q.length) known = s
        v = `c${s}`
        changed = true
        i = end
        if (!(await save({ cards, ...(together ? { seq: known } : {}) }))) return
      } catch (e) {
        // ⚠️ VIAGGIO INSIEME: qualcuno ha cambiato la stessa scheda prima di
        // me. Si riscarica dal numero più vecchio che il server indica
        // (`catchUp`, nel giro che riparte) e si riprova. La sua versione
        // prende il posto della mia: vince chi arriva prima al server.
        if (together && isStatus(e, 409) && (conflicts.get(tripId) ?? 0) < 3) {
          conflicts.set(tripId, (conflicts.get(tripId) ?? 0) + 1)
          const { c } = JSON.parse((e as ServerError).body) as { c: [string, number][] }
          const from = Math.min(known ?? Infinity, ...c.map(([, n]) => n - 1))
          await save({ sent, cards, seq: Math.max(0, from) })
          again.add(tripId)
          return
        }
        // ⚠️ Il server ha un numero diverso da quello che conosco: per esempio
        // un invio arrivato al server, ma il telefono si è chiuso prima di
        // segnarlo. Con un solo viaggiatore (fase 2) le schede giuste sono le
        // mie: prendo i numeri del server e rimando.
        if (together || !isStatus(e, 409) || ++tries > 3) throw e
        const { c } = JSON.parse((e as ServerError).body) as { c: [string, number][] }
        for (const [k, seq] of c) cards[k] = ['', seq]
      }
    }

    // Notifica per chi segue: solo foto NUOVE (non la prima condivisione, non le
    // miniature ricaricate). Il testo è cifrato con la chiave del viaggio: il
    // server lo inoltra senza leggerlo (public/push-sw.js lo decifra).
    // ⚠️ Le foto partono subito dopo l'import, quando i nomi dei luoghi non ci
    // sono ancora (Nominatim, una richiesta al secondo): l'avviso aspetta i nomi,
    // al massimo NOTE_WAIT_MS, poi parte comunque.
    conflicts.delete(tripId)
    const ids = new Set(photos.map((p) => p.id))
    if (note) {
      note = { ...note, ids: note.ids.filter((id) => ids.has(id)) }
      const stopIds = new Set(photos.filter((p) => note!.ids.includes(p.id)).map((p) => p.stopId))
      const ours = stops.filter((s) => stopIds.has(s.id))
      const named = ours.every((s) => s.geocoded)
      if (note.ids.length === 0) note = undefined
      else if (named || Date.now() - note.since > NOTE_WAIT_MS) {
        const places = [...new Set(ours.map((s) => s.name ?? s.place).filter((n): n is string => !!n))].slice(0, 4)
        // Nel viaggio insieme la notifica dice anche chi ha aggiunto le foto.
        const who = together ? getProfile().name : undefined
        const msg = await encrypt(share.key, new TextEncoder().encode(JSON.stringify({ n: note.ids.length, p: places, ...(who ? { b: who } : {}) })), name(share, 'n'))
        await call('POST', '/n', share, new TextEncoder().encode(JSON.stringify({ c: toB64url(msg) }))).catch(() => {})
        note = undefined
      } else setTimeout(() => void pushShare(tripId), NOTE_WAIT_MS)
    }
    if (JSON.stringify(note) !== JSON.stringify(share.note)) changed = true

    // Miniature delle foto tolte dal viaggio: via anche dal server (dopo le
    // loro schede, già tolte qui sopra).
    // (Tutte le foto del viaggio, non solo quelle mandate da qui: in un viaggio
    // insieme le foto degli altri sono sul server anche se non le mando io.)
    const keep = new Set([...photos.map((p) => p.id), ...(trip.coverImage && trip.coverImageId ? [trip.coverImageId] : [])])
    for (const id of Object.keys(sent)) {
      if (keep.has(id)) continue
      // Una foto degli altri che un partecipante base non ha più: non tocca a lui.
      if (!base || cards[`f/${id}`]?.length === 3) await call('DELETE', `/p/${id}`, share)
      delete sent[id]
      changed = true
    }
    // ⚠️ Si scrive solo se qualcosa è cambiato: la scrittura sveglia `watch`,
    // che rifà un giro; quel giro non trova novità e si ferma lì.
    if (changed || v !== share.v || share.error || known !== share.seq) await save({ sent, cards, v, note, at: Date.now(), error: undefined, ...(together ? { seq: known } : {}) })
    retryLater(tripId)
  } catch (e) {
    // Il creatore ha chiuso il viaggio mentre mandavo (fase 6): da qui solo da guardare.
    if (together && isStatus(e, 410)) {
      await save({ finished: share.finished ?? Date.now(), error: undefined })
      return
    }
    const closed = isRefused(e)
    const error = closed && (share.role === 'member' || share.team) ? outMessage(share) : e instanceof Error ? e.message : String(e)
    // Schede rifiutate una per una: forse il creatore mi ha tolto la modifica.
    if (together && isStatus(e, 403) && !closed) void teamInfo(tripId).catch(() => {})
    // ⚠️ Si scrive solo se qualcosa è cambiato davvero (revisione di robustezza
    // D1, 2/11/2026): ogni scrittura sveglia `watch`, che dopo 4 s rifaceva il
    // giro, all'infinito, ricaricando ogni volta le stesse foto.
    if (changed || closed || error !== share.error || JSON.stringify(note) !== JSON.stringify(share.note)) await save({ sent, cards, note, error, ...(closed ? { closed } : {}) })
    retryLater(tripId, e)
  } finally {
    if (busy) setBusy(false)
  }
}

/**
 * Dopo un errore si riprova da soli con attese sempre più lunghe (1, 5, 15,
 * poi ogni 30 minuti), oltre ai momenti di sempre: avvio, rete che torna,
 * modifiche al viaggio. Un permesso rifiutato o un viaggio troppo grande non
 * passano da soli: lì si aspetta l'utente.
 */
/** Viaggio insieme: invii rifiutati di fila perché qualcuno aveva appena scritto (409). */
const conflicts = new Map<string, number>()

/**
 * ⚠️ VIAGGIO INSIEME: LE NOVITÀ DEGLI ALTRI, PRIMA DI MANDARE (fase 3)
 *
 * Chi scrive in un viaggio insieme (chi è entrato con un invito, o il
 * creatore dopo il primo invito) scarica le schede dopo `Share.seq`, salta le
 * sue (numero già segnato in `cards`) e mette a posto le altre come chi segue
 * (`applyCards`). Poi segna impronta e numero di ciò che è arrivato, così il
 * giro che manda non lo rimanda indietro, e segna le miniature arrivate come
 * già sul server (`sent`). La prima volta di chi entra è «tutto da capo»:
 * ciò che non è nelle schede se ne va (era un viaggio seguito, per esempio).
 * Una foto arrivata in una tappa ne cambia il riepilogo (inizio, fine,
 * posizione): si rifà qui, e chi ha la modifica lo rimanda al server.
 * Restituisce false se il viaggio non va più mandato (chiuso, o cambiato).
 */
async function catchUp(share: Share): Promise<boolean> {
  const tripId = share.tripId
  const save = (patch: Partial<Share>) => saveShare(tripId, share.id, patch)
  const after = share.seq ?? 0
  const got = (after === 0 ? prefetched.get(tripId) : undefined) ?? (await fetchCards(share, after))
  if (!got) {
    // Il creatore ha chiuso il viaggio: resta quello che c'è sul telefono.
    if (share.role === 'member') await save({ ended: share.ended ?? Date.now(), error: share.finished ? FINISHED_GONE : ENDED })
    // Chiuso da me e cancellato dal server (fase 6): tutti hanno l'ultima versione.
    else if (share.finished) await save({ closed: true, error: FINISHED_GONE })
    return share.role === 'owner' && !share.finished
  }
  if (got.finished && !share.finished) await save({ finished: Date.now() })
  const cards = { ...(share.cards ?? {}) }
  const full = share.role === 'member' && !after
  const theirs = full ? got.list : got.list.filter((c) => !(cards[c.k] && cards[c.k][1] >= c.seq))
  const team = { ...(share.team ?? {}) }
  for (const c of theirs) {
    if (!c.k.startsWith('m/')) continue
    const n = (c.value as { name?: unknown } | null)?.name
    if (typeof n === 'string') team[c.k.slice(2)] = n
    else delete team[c.k.slice(2)]
    cards[c.k] = ['', c.seq]
  }
  if (!full && !theirs.some((c) => !c.k.startsWith('m/'))) {
    if (got.top !== after || theirs.length) await save({ seq: got.top, cards, team })
    return true
  }
  // Tappe toccate da foto che arrivano o se ne vanno: il loro riepilogo cambia.
  const removed = theirs.filter((c) => c.k.startsWith('f/') && c.value === null).map((c) => c.k.slice(2))
  const touched = new Set((await db.photos.bulkGet(removed)).flatMap((p) => (p?.tripId === tripId ? [p.stopId] : [])))
  for (const c of theirs) if (c.k.startsWith('f/') && c.value && typeof c.value === 'object') touched.add((c.value as PhotoMeta).stopId)
  await applyCards(share, save, { list: theirs, top: got.top }, full)
  for (const id of touched) {
    const stop = await db.stops.get(id)
    const list = await db.photos.where('stopId').equals(id).toArray()
    if (stop?.tripId !== tripId || !list.length) continue
    const sum = stopSummary(list)
    if ((Object.keys(sum) as (keyof typeof sum)[]).some((k) => stop[k] !== sum[k])) await db.stops.update(id, sum)
  }
  const now = await db.shares.get(tripId)
  const trip = await db.trips.get(tripId)
  if (now?.id !== share.id || !trip) return false
  const sent = { ...(now.sent ?? {}) }
  const photos = await db.photos.where('tripId').equals(tripId).toArray()
  const have = new Map(photos.map((p) => [p.id, p]))
  for (const c of theirs) {
    if (!c.k.startsWith('f/')) continue
    const id = c.k.slice(2)
    const value = c.value as PhotoMeta | null
    if (!value) delete sent[id]
    else if (have.get(id)?.thumb.size === value.size) sent[id] = value.size
  }
  // La copertina arrivata dal server è già lassù.
  if (theirs.some((c) => c.k === 't') && trip.coverImageId && trip.coverImage) sent[trip.coverImageId] = trip.coverImage.size
  const stops = await db.stops.where('tripId').equals(tripId).toArray()
  const routes = await db.routes.where('tripId').equals(tripId).toArray()
  const want = wanted(now, trip, stops, routes, photos, sent)
  for (const c of theirs) {
    if (c.k.startsWith('m/')) continue
    const json = c.value === null ? undefined : want.get(c.k)
    // Non ancora qui (miniatura mancante): il prossimo giro la riprova.
    if (c.value !== null && json === undefined) continue
    const h = json === undefined ? '' : await sha256(json)
    cards[c.k] = cards[c.k]?.length === 3 ? [h, c.seq, 1] : [h, c.seq]
  }
  await save({ cards, sent, team })
  return true
}

const RETRY_MIN = [1, 5, 15, 30]
const retries = new Map<string, { n: number; timer: ReturnType<typeof setTimeout> }>()
function retryLater(tripId: string, error?: unknown): void {
  const cur = retries.get(tripId)
  clearTimeout(cur?.timer)
  retries.delete(tripId)
  if (!error || isStatus(error, 403, 413)) return
  const n = (cur?.n ?? -1) + 1
  const timer = setTimeout(() => void pushShare(tripId), RETRY_MIN[Math.min(n, RETRY_MIN.length - 1)] * 60_000)
  retries.set(tripId, { n, timer })
}

/** Inizia a condividere: crea id, chiave e permesso, poi carica tutto. */
export async function startSharing(tripId: string): Promise<void> {
  await db.shares.put({ tripId, role: 'owner', id: randomB64url(16), key: randomB64url(32), token: randomB64url(32) })
  await pushShare(tripId)
  const share = await db.shares.get(tripId)
  if (share?.error) throw new Error(share.error)
}

/** Smette di condividere: cancella tutto dal server. Chi segue tiene ciò che ha già scaricato. */
export async function stopSharing(tripId: string): Promise<void> {
  const share = await db.shares.get(tripId)
  if (share?.role !== 'owner') return
  try {
    await call('DELETE', '', share)
  } catch (e) {
    // ⚠️ Link già chiuso (segnalazione dell'utente, 3/11/2026): il server
    // rifiuta un id revocato, e la condivisione restava sul telefono per sempre,
    // col pulsante che sembrava non fare niente. Sul server non c'è più niente da
    // cancellare: si toglie solo da qui.
    if (!isStatus(e, 403)) throw e
  }
  await db.shares.delete(tripId)
}

/** Il link per chi segue: la chiave sta dopo il «#», e il «#» non arriva mai al server. */
export function followLink(share: Share): string {
  return `${location.origin}${import.meta.env.BASE_URL}#/segui/${share.id}.${share.key}`
}

// --- Chi segue ---------------------------------------------------------------

/**
 * Trova id e chiave in un link o in un codice incollato, e il segreto se è un
 * invito. Un terzo pezzo di 22 caratteri è l'id del viaggio: il link è di un
 * partecipante (fase 5), e `id` è quello del link.
 */
export function parseFollowCode(text: string): { id: string; key: string; invite?: string; aad?: string } | undefined {
  const m = /([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})(?:\.([A-Za-z0-9_-]{43}|[A-Za-z0-9_-]{22})(?![A-Za-z0-9_-]))?/.exec(text)
  if (!m) return undefined
  if (m[3]?.length === 22) return { id: m[1], key: m[2], aad: m[3] }
  return { id: m[1], key: m[2], ...(m[3] ? { invite: m[3] } : {}) }
}

// --- Viaggi insieme ----------------------------------------------------------

/** Quanto vale un invito non usato (INVITE_MS in worker.js). */
const INVITE_MS = 7 * 86_400_000
/** Persone al massimo in un viaggio, creatore compreso (MAX_TEAM in worker.js). */
export const MAX_TEAM = 10
const FULL = 'Nel viaggio ci sono già 10 persone.'
const BAD_INVITE = 'Questo invito non vale più. Chiedine uno nuovo a chi ti ha invitato.'

async function hexSha(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('')
}
const asJson = (x: unknown) => new TextEncoder().encode(JSON.stringify(x))

/** Posso invitare? Il creatore e chi ha la modifica, in un viaggio già sul server. */
export function canInvite(share: Share | undefined): boolean {
  return !!share?.v && !isClosed(share) && !share.ended && !share.finished && (share.role === 'owner' || (share.role === 'member' && share.ruolo === 'modifica'))
}

/**
 * Un invito per UNA persona: un segreto nuovo, di cui il server tiene solo
 * l'impronta. Vale una volta sola e scade dopo 7 giorni se nessuno lo usa.
 * Restituisce il link da mandare.
 */
export async function invite(tripId: string): Promise<string> {
  const share = await db.shares.get(tripId)
  if (!share || !canInvite(share)) throw new Error('Il viaggio non è ancora condiviso.')
  const secret = randomB64url(32)
  const d = await hexSha(secret)
  try {
    await call('POST', '/inviti', share, asJson({ d }))
  } catch (e) {
    if (isStatus(e, 409)) throw new Error(FULL)
    throw e
  }
  const now = Date.now()
  const invites = Object.fromEntries(Object.entries(share.invites ?? {}).filter(([, t]) => t > now))
  // Da qui il creatore scarica anche le novità degli altri (`catchUp`).
  await db.shares.update(tripId, { team: share.team ?? {}, invites: { ...invites, [d]: now + INVITE_MS } })
  return `${followLink(share)}.${secret}`
}

/** Annulla gli inviti fatti da questo telefono e non ancora usati. */
export async function cancelInvites(tripId: string): Promise<void> {
  const share = await db.shares.get(tripId)
  if (!share) return
  for (const d of Object.keys(share.invites ?? {})) await call('DELETE', `/inviti/${d}`, share)
  await db.shares.update(tripId, { invites: undefined })
}

/**
 * ⚠️ IL RUOLO DI CREATORE PASSA (fase 4): a mano dal creatore, o da solo
 * quando il creatore non apre l'app da 30 giorni. Il server cambia solo chi è
 * chi: il telefono se ne accorge qui e cambia la sua condivisione. Il creatore
 * di prima diventa un partecipante con la modifica (codice nuovo, nome nella
 * sua scheda `m/`). Il nuovo creatore scrive il suo nome nella scheda del
 * viaggio. Le schede restano quelle: nessuno riscarica niente.
 */
async function becomeWho(share: Share, io: string, ruolo: 'base' | 'modifica' | undefined): Promise<Share> {
  let patch: Partial<Share> | undefined
  if (io === 'c' && share.role === 'member') patch = { role: 'owner', mid: undefined, ruolo: undefined, by: undefined, team: share.team ?? {} }
  else if (io !== 'c' && share.role === 'owner') patch = { role: 'member', mid: io, ruolo: ruolo ?? 'modifica', note: undefined, team: share.team ?? {} }
  else if (share.role === 'member' && ((ruolo && ruolo !== share.ruolo) || io !== share.mid)) patch = { mid: io, ...(ruolo ? { ruolo } : {}) }
  if (!patch || !(await saveShare(share.tripId, share.id, patch))) return share
  if (patch.role) void pushShare(share.tripId)
  return { ...share, ...patch }
}

/** Solo il creatore: dà o toglie la modifica a un partecipante. */
export async function setRole(tripId: string, mid: string, ruolo: 'base' | 'modifica'): Promise<void> {
  const share = await db.shares.get(tripId)
  if (share?.role !== 'owner') return
  await call('POST', '/ruolo', share, asJson({ m: mid, r: ruolo }))
}

/** Solo il creatore: esclude un partecipante. Le sue foto restano nel viaggio. */
export async function exclude(tripId: string, mid: string): Promise<void> {
  const share = await db.shares.get(tripId)
  if (share?.role !== 'owner') return
  await call('POST', '/escludi', share, asJson({ m: mid }))
}

/** Solo il creatore: passa il suo ruolo. Da qui è un partecipante con la modifica. */
export async function handOver(tripId: string, mid: string): Promise<void> {
  const share = await db.shares.get(tripId)
  if (share?.role !== 'owner') return
  const r = await call('POST', '/passa', share, asJson({ m: mid }))
  const got = (await r!.json()) as { mid: string }
  // Il nome del nuovo creatore: quello che avevo per il suo codice.
  await saveShare(tripId, share.id, { by: share.team?.[mid] })
  await becomeWho(share, got.mid, 'modifica')
}

/**
 * ⚠️ LINK PER CHI SEGUE DI UN PARTECIPANTE (fase 5, scelta dell'utente del
 * 2/11/2026). Ognuno crea i suoi link per la sua famiglia e interrompe solo i
 * suoi. Il link ha un id suo, scelto qui, che sul server rimanda al viaggio:
 * interromperlo non cambia niente agli altri. Nel link c'è anche l'id del
 * viaggio, che serve per decifrare (vedi `tripKey`). ⚠️ Chi lo legge dal link
 * potrebbe quindi leggere il viaggio col suo id, che resta aperto come il link
 * del creatore: interrompere un link ferma l'app, non chi sa smontare il link.
 */
export async function createLink(tripId: string): Promise<string> {
  const share = await db.shares.get(tripId)
  if (!share?.v || (share.role !== 'owner' && share.role !== 'member') || isClosed(share) || share.ended) throw new Error('Il viaggio non è ancora condiviso.')
  for (let tries = 0; ; tries++) {
    const a = randomB64url(16)
    try {
      await call('POST', '/link', share, asJson({ a }))
      return linkFor(share, a)
    } catch (e) {
      if (isStatus(e, 409) && (e as ServerError).body === 'troppi') throw new Error('Hai già 5 link aperti. Interrompine uno per crearne un altro.')
      if (!isStatus(e, 409) || tries >= 2) throw e
    }
  }
}

export function linkFor(share: Share, a: string): string {
  return `${location.origin}${import.meta.env.BASE_URL}#/segui/${a}.${share.key}.${share.id}`
}

/** Interrompe un mio link: chi lo usa vede «non è più condiviso», gli altri link non cambiano. */
export async function dropLink(tripId: string, a: string): Promise<void> {
  const share = await db.shares.get(tripId)
  if (!share) return
  try {
    await call('DELETE', `/link/${a}`, share)
  } catch (e) {
    if (!isStatus(e, 404)) throw e
  }
}

export interface TeamInfo {
  /** Chi c'è: nome (o undefined se non l'ha ancora mandato), ruolo, sono io. */
  people: { mid: string; name?: string; ruolo: 'creatore' | 'base' | 'modifica'; me: boolean }[]
  /** Inviti in attesa, di chiunque. */
  pending: number
  /** I miei link per chi segue (fase 5): id, quando l'ho creato, quante persone lo seguono. */
  links: { a: string; at: number; n: number }[]
  /** Quante persone seguono il viaggio, da tutti i link. */
  followers: number
  /** Fase 6: quando il creatore ha chiuso il viaggio (0 = aperto), e quanti devono ancora ricevere le ultime novità. */
  finished: number
  missing: number
}

/**
 * Chi c'è nel viaggio, dal server. Aggiorna anche il mio ruolo, e se il ruolo
 * di creatore è passato a me (o da me a un altro) cambia la condivisione.
 */
export async function teamInfo(tripId: string): Promise<TeamInfo | undefined> {
  let share = await db.shares.get(tripId)
  if (!share?.v || (share.role !== 'owner' && share.role !== 'member') || isClosed(share) || share.ended) return undefined
  let got: { io: string; m: [string, 'base' | 'modifica', number, number][]; i: [string, number][]; l?: [string, number, number][]; f?: number; x?: number; r?: number }
  try {
    const r = await call('GET', '/membri', share)
    if (!r) return undefined
    got = await r.json()
  } catch (e) {
    // Fuori dal viaggio: escluso, o assente da 30 giorni (fase 4).
    if (isRefused(e)) await db.shares.update(tripId, { error: outMessage(share), closed: true })
    throw e
  }
  if (got.x && !share.finished) await db.shares.update(tripId, { finished: Date.now() })
  const mine = got.m.find((x) => x[0] === got.io)
  share = await becomeWho(share, got.io, mine?.[1])
  const pending = new Set(got.i.map((x) => x[0]))
  const invites = Object.fromEntries(Object.entries(share.invites ?? {}).filter(([d]) => pending.has(d)))
  if (Object.keys(invites).length !== Object.keys(share.invites ?? {}).length) await db.shares.update(tripId, { invites: Object.keys(invites).length ? invites : undefined })
  const creator = share.role === 'owner' ? getProfile().name : share.by
  return {
    people: [
      { mid: 'c', name: creator, ruolo: 'creatore', me: got.io === 'c' },
      ...got.m.map(([mid, ruolo]) => ({ mid, name: mid === got.io ? getProfile().name : share.team?.[mid], ruolo, me: mid === got.io })),
    ],
    pending: got.i.length,
    links: (got.l ?? []).map(([a, at, n]) => ({ a, at, n })),
    followers: got.f ?? 0,
    finished: got.x ?? 0,
    missing: got.r ?? 0,
  }
}

/**
 * ⚠️ CHIUDERE IL VIAGGIO INSIEME (fase 6, solo il creatore). Prima parte ciò
 * che resta da mandare, poi il server non accetta più niente da nessuno. Chi
 * viaggia e chi segue ricevono le ultime novità, poi il viaggio si cancella
 * dal server (quando tutti le hanno, o dopo 60 giorni). Sul telefono resta.
 */
export async function finishTrip(tripId: string): Promise<void> {
  await pushShare(tripId)
  const share = await db.shares.get(tripId)
  if (share?.role !== 'owner' || !share.v || isClosed(share)) throw new Error('Il viaggio non è condiviso.')
  if (share.error) throw new Error(share.error)
  await call('POST', '/fine', share)
  await db.shares.update(tripId, { finished: Date.now() })
}

/** Partecipante in un viaggio chiuso: dice al server fin dove ha scaricato (fase 6). */
async function markRead(share: Share): Promise<void> {
  const now = await db.shares.get(share.tripId)
  if (now?.id !== share.id || now.role !== 'member' || now.ended || isClosed(now) || now.seq === undefined || now.seq === now.readSeq) return
  const fid = now.fid ?? randomB64url(16)
  try {
    await call('POST', '/letto', now, asJson({ f: fid, n: now.seq }))
    await saveShare(now.tripId, now.id, { fid, readSeq: now.seq })
  } catch {
    // Riprova al prossimo giro.
  }
}

/**
 * Entrare in un viaggio con un invito. Serve il nome del viaggiatore (lo
 * vedono gli altri). Un viaggio che seguivo diventa un viaggio insieme: le
 * foto già scaricate restano. Restituisce l'id del viaggio.
 */
export async function join(code: { id: string; key: string; invite?: string }): Promise<string> {
  if (!code.invite) throw new Error(BAD_INVITE)
  const probe: Share = { tripId: '', role: 'follow', id: code.id, key: code.key }
  const got = await fetchCards(probe, 0)
  if (!got) throw new Error('Viaggio non trovato: forse non è più condiviso.')
  const tripId = (got.list.find((c) => c.k === 't')?.value as TripCard | null | undefined)?.trip?.id
  if (typeof tripId !== 'string' || !tripId) throw new Error('Viaggio non trovato: forse non è più condiviso.')
  const existing = await db.shares.get(tripId)
  if (existing?.role === 'owner') throw new Error('Questo viaggio è tuo.')
  if (existing?.role === 'member' && existing.id === code.id) throw new Error('Sei già in questo viaggio.')
  if (existing?.role === 'member') throw new Error('Questo viaggio è già sul telefono, quindi non si può seguire.')
  if (!existing && (await db.trips.get(tripId))) throw new Error('Questo viaggio è già sul telefono, quindi non si può seguire.')
  const me: Share = { tripId, role: 'member', id: code.id, key: code.key, token: randomB64url(32), ruolo: 'base', seq: 0, team: {} }
  let mid: string
  try {
    const r = await call('POST', '/entra', me, asJson({ i: code.invite }))
    mid = ((await r!.json()) as { mid: string }).mid
  } catch (e) {
    if (isStatus(e, 404)) throw new Error(BAD_INVITE)
    if (isStatus(e, 409)) throw new Error('Sei già in questo viaggio.')
    throw e
  }
  // Le notifiche di chi seguiva restano (fase 5): l'iscrizione si rifà col permesso nuovo.
  await db.shares.put({ ...me, mid, v: `c${got.top}`, by: existing?.by })
  if (existing?.notify) await resubscribe(tripId, existing).catch(() => {})
  prefetched.set(tripId, got)
  try {
    await pushShare(tripId)
  } finally {
    prefetched.delete(tripId)
  }
  const share = await db.shares.get(tripId)
  if (share?.error) throw new Error(share.error)
  return tripId
}

/** Inizia a seguire un viaggio; restituisce il suo id. */
export async function follow(code: { id: string; key: string; aad?: string }): Promise<string> {
  const probe: Share = { tripId: '', role: 'follow', ...code }
  const got = await fetchCards(probe, 0)
  if (!got) throw new Error('Viaggio non trovato: forse non è più condiviso.')
  const card = got.list.find((c) => c.k === 't')?.value as TripCard | null | undefined
  let tripId = card?.trip?.id
  if (!got.top) {
    // Chi viaggia non ha ancora aggiornato l'app: c'è solo l'indice di prima.
    const index = await getIndex(probe)
    if (!index) throw new Error('Viaggio non trovato: forse non è più condiviso.')
    tripId = index.trip.id
  }
  if (typeof tripId !== 'string' || !tripId) throw new Error('Viaggio non trovato: forse non è più condiviso.')
  const existing = await db.shares.get(tripId)
  if (existing?.role === 'owner') throw new Error('Questo viaggio lo stai condividendo tu.')
  // ⚠️ Un viaggio con lo stesso id già sul telefono e non seguito (per esempio
  // ricevuto prima come file e poi arricchito): seguirlo lo sovrascriverebbe,
  // cancellando le aggiunte (revisione del 1/11/2026, S2).
  if (!existing && (await db.trips.get(tripId))) throw new Error('Questo viaggio è già sul telefono, quindi non si può seguire.')
  await db.shares.put({ ...probe, tripId })
  // Il primo giro usa le schede appena scaricate invece di riscaricarle.
  if (got.top) prefetched.set(tripId, got)
  try {
    await pullShare(tripId)
  } finally {
    prefetched.delete(tripId)
  }
  const share = await db.shares.get(tripId)
  if (share?.error) throw new Error(share.error)
  return tripId
}

/** Scarica le novità di un viaggio seguito. */
export function pullShare(tripId: string): Promise<void> {
  return single(tripId, () => pullOnce(tripId))
}

const ENDED = 'Il viaggio non è più condiviso, resta quello che hai già scaricato.'

/**
 * «SEGUITO DA N PERSONE» (fase 5). Chi segue si fa contare al massimo ogni
 * COUNT_EVERY_MS, con un codice casuale suo (non dice niente di chi è) e il
 * numero dell'ultima scheda scaricata. Chi viaggia vede quante persone
 * seguono, e il server sa quando tutti hanno l'ultima versione (fase 6).
 */
const COUNT_EVERY_MS = 12 * 3_600_000
async function countMe(share: Share, seq: number, finished = false): Promise<void> {
  // Viaggio chiuso (fase 6): appena ho l'ultima scheda, perché il server sa quando cancellarlo.
  if (finished ? share.readSeq === seq : Date.now() - (share.countedAt ?? 0) < COUNT_EVERY_MS) return
  const fid = share.fid ?? randomB64url(16)
  try {
    await call('POST', '/letto', share, asJson({ f: fid, n: seq }))
    await saveShare(share.tripId, share.id, { fid, countedAt: Date.now(), ...(finished ? { readSeq: seq } : {}) })
  } catch {
    // Non importa: riprova al prossimo giro.
  }
}

async function pullOnce(tripId: string): Promise<void> {
  const share = await db.shares.get(tripId)
  if (share?.role !== 'follow') return
  // ⚠️ Non più condiviso = chiuso per sempre. Chi aveva il vecchio link potrebbe
  // riprendersi lo stesso id sul server e mandare un viaggio falso, o vuoto, che
  // cancellerebbe la copia rimasta qui (revisione del 1/11/2026, S9).
  if (share.ended) return
  const save = (patch: Partial<Share>) => saveShare(tripId, share.id, patch)
  // Chi viaggia ha smesso di condividere: da qui il viaggio vive solo su questo telefono.
  const ended = () => save({ ended: share.ended ?? Date.now(), error: share.finished ? FINISHED_GONE : ENDED })
  try {
    const after = share.seq ?? 0
    const got = (after === 0 ? prefetched.get(tripId) : undefined) ?? (await fetchCards(share, after))
    if (!got) return void (await ended())
    if (!got.finished) void countMe(share, got.top)
    else if (!share.finished) await save({ finished: Date.now() })
    // Nessuna scheda sul server: chi viaggia ha ancora l'app di prima.
    if (!got.top) return await pullIndex(share, save, ended)
    if (!got.list.length) {
      if (share.error) await save({ error: undefined })
      if (got.finished) await countMe(share, got.top, true)
      return
    }
    setStatus(tripId, { busy: true })
    await applyCards(share, save, got, after === 0)
    // Viaggio chiuso: le ultime novità sono qui, il server lo sappia (fase 6).
    if (got.finished) await countMe((await db.shares.get(tripId)) ?? share, got.top, true)
  } catch (e) {
    await save({ error: e instanceof Error ? e.message : String(e) })
  }
}

/**
 * Mette a posto sul telefono le schede arrivate. `full` = prima volta (o
 * passaggio dall'indice di prima): ciò che non è nelle schede se ne va.
 * Altrimenti arrivano solo le schede cambiate, e quelle tolte (valore null).
 */
async function applyCards(share: Share, save: (patch: Partial<Share>) => Promise<boolean>, got: { list: Card[]; top: number }, full: boolean): Promise<void> {
  const tripId = share.tripId
  const latest = new Map<string, unknown>()
  for (const c of got.list) latest.set(c.k, c.value)
  const tc = latest.get('t') as TripCard | null | undefined
  if (full && !tc) throw new Error('Viaggio non trovato: forse non è più condiviso.')
  if (tc && tc.trip?.id !== tripId) throw new Error('Il link non corrisponde a questo viaggio.')

  // Il nome della scheda decide id e viaggio, non il contenuto.
  const up = { s: [] as Stop[], r: [] as Route[], f: [] as PhotoMeta[] }
  const down = { s: [] as string[], r: [] as string[], f: [] as string[] }
  for (const [k, value] of latest) {
    const type = k[0] as 's' | 'r' | 'f'
    if (k[1] !== '/' || !(type in up)) continue
    const id = k.slice(2)
    if (value === null) down[type].push(id)
    else if (value && typeof value === 'object') (up[type] as object[]).push({ ...value, id, tripId })
  }
  // ⚠️ Ogni scheda deve essere di QUESTO viaggio, e non può prendere il posto
  // (né togliere) una scheda di un altro viaggio del telefono (revisione, S2).
  const tables = { s: 'stops', r: 'routes', f: 'photos' } as const
  for (const type of ['s', 'r', 'f'] as const) {
    const ids = [...up[type].map((x) => x.id), ...down[type]]
    const bad = new Set((await db[tables[type]].bulkGet(ids)).flatMap((x) => (x && x.tripId !== tripId ? [x.id] : [])))
    ;(up[type] as { id: string }[]) = up[type].filter((x) => !bad.has(x.id))
    down[type] = down[type].filter((id) => !bad.has(id))
  }

  const local = await db.photos.where('tripId').equals(tripId).toArray()
  const localStops = await db.stops.where('tripId').equals(tripId).primaryKeys()
  const localRoutes = await db.routes.where('tripId').equals(tripId).primaryKeys()
  const old = await db.trips.get(tripId)
  const ids = (list: { id: string }[]) => new Set(list.map((x) => x.id))
  const stopsUp = ids(up.s)
  const routesUp = ids(up.r)
  const photosUp = ids(up.f)
  // Prima volta: se ne va ciò che non è nelle schede. Poi: solo le schede tolte.
  const stopGone = full ? localStops.filter((id) => !stopsUp.has(id)) : down.s
  const routeGone = full ? localRoutes.filter((id) => !routesUp.has(id)) : down.r
  const photoGone = full ? local.filter((p) => !photosUp.has(p.id)).map((p) => p.id) : down.f

  // ⚠️ UNA FOTO SENZA TAPPA RICREA LA SUA TAPPA. Chi viaggia manda le tappe
  // prima delle foto, quindi non dovrebbe succedere; ma una foto senza tappa
  // sparirebbe all'avvio (`dropOrphanPhotos`) e non tornerebbe più, perché il
  // numero d'ordine è già andato avanti. La tappa ricreata è «di riserva»
  // (`Share.fill`): se poi arriva la scheda vera prende il suo posto, se
  // resta senza foto si toglie.
  const fill = new Set(share.fill ?? [])
  for (const id of [...stopsUp, ...stopGone]) fill.delete(id)
  const have = new Map(local.map((p) => [p.id, p]))
  const goneSet = new Set(photoGone)
  const finalStops = new Set([...localStops.filter((id) => !stopGone.includes(id)), ...stopsUp])
  const finalPhotos = [...local.filter((p) => !goneSet.has(p.id) && !photosUp.has(p.id)), ...up.f]
  const lost = new Map<string, Pick<Photo, 'lat' | 'lon' | 'time' | 'taken'>[]>()
  for (const p of finalPhotos) if (!finalStops.has(p.stopId)) lost.set(p.stopId, [...(lost.get(p.stopId) ?? []), p])
  for (const [id, list] of lost) {
    up.s.push({ id, tripId, ...stopSummary(list) })
    fill.add(id)
  }

  // Foto che ho già con la stessa miniatura: si aggiornano solo i dati, e solo
  // se sono cambiati. Le altre aspettano la miniatura.
  const sameMeta = (a: Photo, b: PhotoMeta) => JSON.stringify({ ...a, thumb: undefined }) === JSON.stringify(withoutSize(b))
  const moved = await Promise.all(
    up.f.flatMap((p) => {
      const mine = have.get(p.id)
      return mine && mine.thumb.size === p.size && !sameMeta(mine, p) ? [toStored(mine.thumb).then((thumb) => ({ ...mine, ...withoutSize(p), thumb }))] : []
    }),
  )
  const needed = up.f.filter((p) => have.get(p.id)?.thumb.size !== p.size)

  // Immagini già qui che si riscrivono: in byte PRIMA della transazione (db.ts).
  const sameCover = tc && old?.coverImageId && old.coverImageId === tc.trip.coverImageId
  const cover = sameCover && old.coverImage ? await toStored(old.coverImage) : undefined
  await db.transaction('rw', [db.trips, db.stops, db.routes, db.photos], async () => {
    if (tc) await db.trips.put({ ...tc.trip, id: tripId, coverImage: cover })
    await db.stops.bulkDelete(stopGone)
    await db.stops.bulkPut(up.s)
    await db.routes.bulkDelete(routeGone)
    await db.routes.bulkPut(up.r)
    forgetThumbs(photoGone)
    await db.photos.bulkDelete(photoGone)
    await db.photos.bulkPut(moved)
  })

  if (needed.some((p) => !have.has(p.id))) await save({ news: Date.now() })
  let missing = 0
  for (let i = 0; i < needed.length; i += PARALLEL) {
    setStatus(tripId, { busy: true, done: i, total: needed.length })
    const got = await Promise.all(
      needed.slice(i, i + PARALLEL).map(async (p): Promise<Photo | undefined> => {
        const data = await getPiece(share, `p/${p.id}`)
        return data ? { ...withoutSize(p), thumb: asStored(data) } : undefined
      }),
    )
    const ok = got.filter((p): p is Photo => !!p)
    missing += got.length - ok.length
    forgetThumbs(ok.map((p) => p.id))
    await db.photos.bulkPut(ok)
  }

  const coverId = tc?.trip.coverImageId
  if (tc && coverId && !(old?.coverImageId === coverId && old.coverImage)) {
    const data = await getPiece(share, `p/${coverId}`)
    if (data) {
      forgetThumbs([coverId])
      await db.trips.update(tripId, { coverImage: asStored(data) })
    }
  }
  // Tappe di riserva rimaste senza foto: la foto è tornata nella sua tappa vera.
  for (const id of fill) {
    if (await db.photos.where('stopId').equals(id).count()) continue
    if ((await db.stops.get(id))?.tripId === tripId) await db.stops.delete(id)
    fill.delete(id)
  }
  // Numero segnato solo a lavoro finito: se manca una miniatura, il prossimo
  // giro riparte dallo stesso numero e la riprova.
  const done = missing === 0
  await save({
    seq: done ? got.top : share.seq,
    v: done ? `c${got.top}` : share.v,
    at: Date.now(),
    error: undefined,
    ended: undefined,
    fill: fill.size ? [...fill] : undefined,
    ...(tc ? { by: tc.by } : {}),
  })
}

/**
 * Viaggio condiviso da chi ha ancora l'app di prima: un indice unico (`m`) e
 * la sua versione (`v`). Si toglierà nella fase 6.
 */
async function pullIndex(share: Share, save: (patch: Partial<Share>) => Promise<boolean>, ended: () => Promise<boolean>): Promise<void> {
  const tripId = share.tripId
  {
    const r = await call('GET', '/v', share)
    if (!r) return void (await ended())
    const v = await r.text()
    if (v === share.v) {
      if (share.error) await save({ error: undefined })
      return
    }
    setStatus(tripId, { busy: true })
    const index = await getIndex(share)
    if (!index) return void (await ended())
    if (index.trip.id !== tripId) throw new Error('Il link non corrisponde a questo viaggio.')
    // ⚠️ Ogni scheda dell'indice deve essere di QUESTO viaggio, e non può prendere
    // il posto di una scheda di un altro viaggio del telefono (revisione, S2).
    const foreign = async (table: 'stops' | 'photos' | 'routes', ids: string[]) =>
      new Set((await db[table].bulkGet(ids)).flatMap((x) => (x && x.tripId !== tripId ? [x.id] : [])))
    const badStops = await foreign('stops', index.stops.map((s) => s.id))
    const badPhotos = await foreign('photos', index.photos.map((p) => p.id))
    const badRoutes = await foreign('routes', index.routes.map((r) => r.id))
    index.stops = index.stops.filter((s) => !badStops.has(s.id)).map((s) => ({ ...s, tripId }))
    index.photos = index.photos.filter((p) => !badPhotos.has(p.id)).map((p) => ({ ...p, tripId }))
    index.routes = index.routes.filter((r) => !badRoutes.has(r.id)).map((r) => ({ ...r, tripId }))

    // Prima la struttura (tappe, percorsi), così il viaggio si vede subito;
    // poi le miniature mancanti, a gruppi.
    const local = await db.photos.where('tripId').equals(tripId).toArray()
    const old = await db.trips.get(tripId)
    const stopIds = new Set(index.stops.map((s) => s.id))
    const routeIds = new Set(index.routes.map((x) => x.id))
    const photoIds = new Set(index.photos.map((p) => p.id))
    // Immagini già qui che si riscrivono: in byte PRIMA della transazione (db.ts).
    const sameCover = old?.coverImageId && old.coverImageId === index.trip.coverImageId
    const cover = sameCover && old.coverImage ? await toStored(old.coverImage) : undefined
    const have = new Map(local.map((p) => [p.id, p]))
    const moved = await Promise.all(
      index.photos.flatMap((p) => {
        const mine = have.get(p.id)
        return mine && mine.thumb.size === p.size && mine.stopId !== p.stopId ? [toStored(mine.thumb).then((thumb) => ({ ...mine, ...withoutSize(p), thumb }))] : []
      }),
    )
    await db.transaction('rw', [db.trips, db.stops, db.routes, db.photos], async () => {
      await db.trips.put({ ...index.trip, coverImage: cover })
      await db.stops.bulkDelete((await db.stops.where('tripId').equals(tripId).primaryKeys()).filter((id) => !stopIds.has(id)))
      await db.stops.bulkPut(index.stops)
      await db.routes.bulkDelete((await db.routes.where('tripId').equals(tripId).primaryKeys()).filter((id) => !routeIds.has(id)))
      await db.routes.bulkPut(index.routes)
      const gone = local.filter((p) => !photoIds.has(p.id)).map((p) => p.id)
      forgetThumbs(gone)
      await db.photos.bulkDelete(gone)
      // Foto spostate da una tappa all'altra (unire, dividere): basta il dato nuovo.
      await db.photos.bulkPut(moved)
    })

    const sizes = new Map(local.map((p) => [p.id, p.thumb.size]))
    const todo = index.photos.filter((p) => sizes.get(p.id) !== p.size)
    if (todo.some((p) => !sizes.has(p.id))) await save({ news: Date.now() })
    for (let i = 0; i < todo.length; i += PARALLEL) {
      setStatus(tripId, { busy: true, done: i, total: todo.length })
      const got = await Promise.all(
        todo.slice(i, i + PARALLEL).map(async (p): Promise<Photo | undefined> => {
          const data = await getPiece(share, `p/${p.id}`)
          return data ? { ...withoutSize(p), thumb: asStored(data) } : undefined
        }),
      )
      const ok = got.filter((p): p is Photo => !!p)
      forgetThumbs(ok.map((p) => p.id))
      await db.photos.bulkPut(ok)
    }

    const coverId = index.trip.coverImageId
    if (coverId && !(old?.coverImageId === coverId && old.coverImage)) {
      const data = await getPiece(share, `p/${coverId}`)
      if (data) {
        forgetThumbs([coverId])
        await db.trips.update(tripId, { coverImage: asStored(data) })
      }
    }
    // Versione segnata solo a lavoro finito: se qualcosa è mancato, si riprova al prossimo giro.
    const complete = (await db.photos.where('tripId').equals(tripId).count()) === index.photos.length
    await save({ v: complete ? v : undefined, at: Date.now(), error: undefined, ended: undefined, by: index.by })
  }
}

/** Schede scaricate da `follow`, riusate dal primo giro: niente doppio scaricamento. */
const prefetched = new Map<string, { list: Card[]; top: number; finished?: boolean }>()

function withoutSize(p: PhotoMeta): Omit<Photo, 'thumb'> {
  const copy: Partial<PhotoMeta> = { ...p }
  delete copy.size
  return copy as Omit<Photo, 'thumb'>
}

// --- Notifiche per chi segue ---------------------------------------------------

/**
 * Chiave pubblica VAPID del server (la privata è il segreto `VAPID_JWK` del
 * Worker). ⚠️ Se si cambia, le iscrizioni esistenti smettono di funzionare e
 * chi segue deve riattivare le notifiche.
 */
const VAPID_PUBLIC = 'BJ2N99fy49gCtlXSlnXQBz07XrFyJWBmvChiViz257eMB01pxowLtve8sNtgYQUn8hZu8skP_zAbQEjYqCbAeJo'

export type NotifyMode = 'each' | 'daily'

/** Le notifiche web su iPhone esistono solo nell'app installata sulla Home (iOS 16.4+). */
export function notificationsSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
}

/**
 * Attiva, cambia o spegne le notifiche di un viaggio seguito. ⚠️ Va chiamata
 * direttamente dal tocco: iOS chiede il permesso solo subito dopo un gesto.
 */
export async function setNotify(tripId: string, pref: { mode: NotifyMode; hour: number } | null): Promise<void> {
  const permission = pref ? Notification.requestPermission() : undefined
  const share = await db.shares.get(tripId)
  // Chi segue, e dalla fase 5 chi è nel viaggio insieme (col suo permesso: non riceve le sue foto).
  if (!share || (share.role === 'owner' && !share.team)) return
  if (pref && (share.ended || isClosed(share))) throw new Error(share.role === 'follow' ? ENDED : MEMBER_OUT)
  if (!pref) {
    if (share.notify) await call('DELETE', `/sub/${share.notify.sub}`, share)
    await db.shares.update(tripId, { notify: undefined })
    return
  }
  if ((await permission) !== 'granted') throw new Error("Notifiche non permesse. Si attivano nelle Impostazioni dell'iPhone › Notifiche › MyTrip.")
  await subscribeHere(share, pref)
}

/** Chi seguiva ed entra nel viaggio con un invito: stesse notifiche, col permesso nuovo (il permesso c'è già). */
async function resubscribe(tripId: string, old: Share): Promise<void> {
  const share = await db.shares.get(tripId)
  if (!share || !old.notify || Notification.permission !== 'granted') return
  await call('DELETE', `/sub/${old.notify.sub}`, old).catch(() => {})
  await subscribeHere(share, old.notify)
}

async function subscribeHere(share: Share, pref: { mode: NotifyMode; hour: number }): Promise<void> {
  const tripId = share.tripId
  const reg = await navigator.serviceWorker.ready
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64url(VAPID_PUBLIC) }))
  const json = sub.toJSON()
  const h = await sha256(json.endpoint ?? '')
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
  await call('POST', '/sub', share, new TextEncoder().encode(JSON.stringify({ h, endpoint: json.endpoint, keys: json.keys, mode: pref.mode, hour: pref.hour, tz })))
  await db.shares.update(tripId, { notify: { ...pref, sub: h } })
}

/**
 * Impronta dell'iscrizione alle notifiche di QUESTO telefono e di questa
 * installazione dell'app (come `Share.notify.sub`), o undefined se non c'è.
 * Senza attese: in sviluppo il service worker può mancare.
 */
export async function currentPushSub(): Promise<string | undefined> {
  if (!('serviceWorker' in navigator)) return undefined
  try {
    const reg = await navigator.serviceWorker.getRegistration()
    const sub = await reg?.pushManager?.getSubscription()
    return sub ? await sha256(sub.endpoint) : undefined
  } catch {
    return undefined
  }
}

/**
 * Prima di eliminare un viaggio condiviso o seguito: chi viaggia lo toglie dal
 * server, chi segue toglie la sua iscrizione alle notifiche.
 */
export async function leaveShare(tripId: string): Promise<void> {
  const share = await db.shares.get(tripId)
  if (!share || (share.role === 'follow' && !share.notify)) return
  try {
    if (share.role === 'owner') await stopSharing(tripId)
    else if (share.role === 'member') await leaveTrip(share)
    else await setNotify(tripId, null)
  } catch {
    // Il viaggio sta per sparire dal telefono, e con lui il permesso.
    queueLeave(share)
  }
}

/** Chi è entrato con un invito esce: le sue foto restano agli altri. */
async function leaveTrip(share: Share): Promise<void> {
  if (share.ended) return
  try {
    await call('POST', '/esci', share)
  } catch (e) {
    // Già fuori, o viaggio chiuso: non c'è niente da togliere.
    if (!isStatus(e, 403)) throw e
  }
}

/**
 * ⚠️ DA TOGLIERE DAL SERVER (revisione di robustezza D3, 2/11/2026)
 *
 * Eliminando un viaggio condiviso senza rete (o col server in errore) il
 * viaggio restava sul server per sempre: il permesso di scrittura spariva col
 * viaggio e nessuno poteva più revocarlo. Chi aveva il link lo leggeva ancora
 * e non vedeva mai «non è più condiviso». Lo stesso per le notifiche di un
 * viaggio che si smette di seguire. Ora la condivisione resta in coda qui e si
 * riprova all'avvio e al ritorno della rete, finché il server non conferma.
 */
const LEAVE_KEY = 'mytrip:da-togliere'
function leaveQueue(): Share[] {
  try {
    const list = JSON.parse(localStorage.getItem(LEAVE_KEY) ?? '[]') as unknown
    return Array.isArray(list) ? (list as Share[]) : []
  } catch {
    return []
  }
}
function saveLeaveQueue(list: Share[]): void {
  try {
    if (list.length) localStorage.setItem(LEAVE_KEY, JSON.stringify(list))
    else localStorage.removeItem(LEAVE_KEY)
  } catch {
    // ignorata di proposito
  }
}
function queueLeave(share: Share): void {
  saveLeaveQueue([...leaveQueue().filter((s) => s.id !== share.id), { tripId: share.tripId, role: share.role, id: share.id, key: share.key, token: share.token, notify: share.role === 'follow' ? share.notify : undefined }])
}
async function retryLeaves(): Promise<void> {
  for (const s of leaveQueue()) {
    try {
      if (s.role === 'owner') await call('DELETE', '', s)
      else if (s.role === 'member') await call('POST', '/esci', s)
      else if (s.notify) await call('DELETE', `/sub/${s.notify.sub}`, s)
    } catch (e) {
      // Già revocato (403): non c'è più niente da togliere. Altrimenti si riprova.
      if (!isStatus(e, 403)) continue
    }
    saveLeaveQueue(leaveQueue().filter((x) => x.id !== s.id))
  }
}

/**
 * ⚠️ «CI SONO ANCORA» (scelta dell'utente, 3/11/2026)
 *
 * Il server chiude da solo un link che per 30 giorni non dà segni di vita
 * (telefono perso o app cancellata: vedi SCADENZA in `server/worker.js`).
 * All'apertura dell'app, al massimo ogni ALIVE_EVERY_MS, il telefono che
 * condivide si fa vivo per ogni suo viaggio condiviso. Un link già chiuso
 * risponde 403: il viaggio mostra l'errore e si ricomincia.
 */
const ALIVE_KEY = 'mytrip:vivo'
const ALIVE_EVERY_MS = 12 * 3_600_000
async function stillHere(): Promise<void> {
  let last = 0
  try {
    last = Number(localStorage.getItem(ALIVE_KEY)) || 0
  } catch {
    // ignorata di proposito
  }
  if (Date.now() - last < ALIVE_EVERY_MS) return
  let ok = true
  for (const s of await db.shares.where('role').anyOf('owner', 'member').toArray()) {
    // Prima condivisione non ancora finita: il server non conosce l'id.
    if (!s.v || s.ended) continue
    try {
      await call('POST', '/vivo', s)
    } catch (e) {
      if (isStatus(e, 403)) await db.shares.update(s.tripId, { error: outMessage(s), closed: true })
      else ok = false
      continue
    }
    // Viaggio insieme: il mio ruolo può essere cambiato (fase 4).
    if (s.role === 'member' || s.team) await teamInfo(s.tripId).catch(() => {})
  }
  if (!ok) return
  try {
    localStorage.setItem(ALIVE_KEY, String(Date.now()))
  } catch {
    // ignorata di proposito
  }
}

// --- Quando sincronizzare ----------------------------------------------------

const PULL_EVERY_MS = 5 * 60_000
const PUSH_DELAY_MS = 4000

/** Carica le novità di tutti i viaggi condivisi (anche dopo un cambio di nome del viaggiatore). */
export async function pushAll(): Promise<void> {
  for (const s of await db.shares.where('role').anyOf('owner', 'member').toArray()) await pushShare(s.tripId)
}

/** Chi segue scarica; in un viaggio insieme chi scrive scarica e poi manda (`catchUp`). */
export async function pullAll(): Promise<void> {
  for (const s of await db.shares.where('role').anyOf('follow', 'member', 'owner').toArray()) {
    if (s.ended) continue
    if (s.role === 'follow') await pullShare(s.tripId)
    else if (s.role === 'member' || s.team) await pushShare(s.tripId)
  }
}

let started = false

/**
 * All'avvio: carica le novità rimaste in coda e scarica quelle dei viaggi seguiti.
 * Poi: ogni modifica a un viaggio condiviso parte dopo qualche secondo (le
 * modifiche ravvicinate partono insieme); chi segue riguarda ogni 5 minuti con
 * l'app aperta, e ogni volta che l'app torna in primo piano.
 */
export function startSync(): void {
  if (started) return
  started = true
  void stillHere()
  void retryLeaves()
  void pushAll()
  void pullAll()

  let timer: ReturnType<typeof setTimeout> | undefined
  let pending = new Set<string>()
  liveQuery(async () => {
    const owners = await db.shares.where('role').anyOf('owner', 'member').toArray()
    for (const s of owners) {
      await db.trips.get(s.tripId)
      await db.stops.where('tripId').equals(s.tripId).toArray()
      await db.routes.where('tripId').equals(s.tripId).primaryKeys()
      await db.photos.where('tripId').equals(s.tripId).primaryKeys()
    }
    return owners.map((s) => s.tripId)
  }).subscribe((ids) => {
    pending = new Set([...pending, ...ids])
    clearTimeout(timer)
    timer = setTimeout(() => {
      const list = [...pending]
      pending = new Set()
      for (const id of list) void pushShare(id)
    }, PUSH_DELAY_MS)
  })

  window.addEventListener('online', () => {
    void retryLeaves()
    void pushAll()
    void pullAll()
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return
    // Sull'iPhone l'app installata resta spesso aperta dietro: tornarci vale come aprirla.
    void stillHere()
    void pullAll()
  })
  setInterval(() => {
    if (document.visibilityState === 'visible') void pullAll()
  }, PULL_EVERY_MS)
}

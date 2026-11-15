import { liveQuery } from 'dexie'
import { useSyncExternalStore } from 'react'
import { asStored, db, toStored, type Photo, type Route, type Share, type Stop, type Trip } from './db'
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
 * - Server: Cloudflare Worker + Workers KV (`server/worker.js`), che conserva
 *   solo dati cifrati (crypt.ts). La chiave sta nel link, dopo il «#».
 * - Sul server: un indice (viaggio, tappe, percorsi, elenco delle foto, gzip)
 *   e una miniatura per foto. Chi viaggia carica solo le foto nuove o cambiate
 *   (`Share.sent`) e l'indice solo se è cambiato (`Share.v` = impronta).
 * - Chi segue chiede prima la versione dell'indice (pochi byte): scarica
 *   l'indice solo se è cambiato, e solo le miniature che non ha.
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
  if (status === 403) return "Il link non funziona più. Succede per esempio dopo 30 giorni senza aprire l'app. Smetti di condividere e ricomincia."
  if (status === 413) return 'Il viaggio è troppo grande per essere condiviso.'
  return 'Il server non risponde. Riprovo più tardi da solo.'
}

async function call(method: 'GET' | 'PUT' | 'POST' | 'DELETE', path: string, share: Share, body?: Uint8Array<ArrayBuffer>, version?: string): Promise<Response | null> {
  let r: Response
  try {
    r = await fetch(`${SYNC_URL}/s/${share.id}${path}`, {
      method,
      body,
      cache: 'no-store',
      headers: {
        ...(method !== 'GET' && share.token ? { Authorization: `Bearer ${share.token}` } : {}),
        ...(version ? { 'X-Version': version } : {}),
      },
    })
  } catch {
    throw new Error('Serve la connessione. Riprovo appena torna.')
  }
  if (r.status === 404 && method === 'GET') return null
  if (!r.ok) throw new Error(explain(r.status))
  return r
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

const name = (share: Share, part: string) => `${share.id}/${part}`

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
  const share = await db.shares.get(tripId)
  if (share?.role !== 'owner') return
  // Link chiuso sul server: non passa più niente, si aspetta «Smetti di
  // condividere». Senza questo un giro senza novità cancellava l'errore.
  if (share.error === explain(403)) return
  const trip = await db.trips.get(tripId)
  if (!trip) return
  const sent = { ...(share.sent ?? {}) }
  let changed = false
  let note = share.note
  let busy = false
  // Il controllo dopo un ripristino (`recheck`, revisione D2) non serve più:
  // un import non riprende mai una condivisione di chi viaggia (backup.ts).
  try {
    const stops = await db.stops.where('tripId').equals(tripId).sortBy('start')
    const photos = await db.photos.where('tripId').equals(tripId).toArray()
    const routes = await db.routes.where('tripId').equals(tripId).toArray()

    // Foto nuove per l'avviso a chi segue (non alla prima condivisione). Si
    // segnano PRIMA di caricarle: se il caricamento si interrompe, l'avviso resta.
    const fresh = share.v ? photos.filter((p) => !(p.id in sent)).map((p) => p.id) : []
    if (fresh.length) note = { ids: [...new Set([...(note?.ids ?? []), ...fresh])], since: note?.since ?? Date.now() }

    // Miniature (e copertina caricata a mano) nuove o cambiate.
    const blobs = photos.map((p) => ({ id: p.id, blob: p.thumb }))
    if (trip.coverImage && trip.coverImageId) blobs.push({ id: trip.coverImageId, blob: trip.coverImage })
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
            if (!(e instanceof Error && e.message === explain(413))) throw e
            sent[b.id] = -b.blob.size
          }
          changed = true
        }),
      )
      // ⚠️ PROGRESSI SALVATI MAN MANO (revisione di robustezza D2, 2/11/2026)
      // Prima `sent` si salvava solo a fine giro: se iOS chiudeva l'app a metà
      // della prima condivisione, il giro dopo ricaricava tutte le foto (ogni
      // foto è una delle 1000 scritture al giorno del server). Questa scrittura
      // sveglia `watch`: alla fine c'è un solo giro in più, che non trova niente
      // da fare e non scrive.
      await db.shares.update(tripId, { sent, note })
    }

    // L'indice, solo se è cambiato. Prima le foto, poi l'indice: chi segue
    // non trova mai nell'elenco una foto che non è ancora sul server.
    const index: Index = {
      app: 'mytrip',
      v: 1,
      trip: { ...trip, coverImage: undefined },
      stops,
      routes,
      photos: photos.filter((p) => !refused(p.id, p.thumb.size)).map((p) => ({ ...p, thumb: undefined, size: p.thumb.size })),
      by: getProfile().name,
    }
    const json = JSON.stringify(index)
    const v = await sha256(json)
    if (v !== share.v) {
      setStatus(tripId, { busy: true })
      await putPiece(share, 'm', await gzip(json), v)
    }

    // Notifica per chi segue: solo foto NUOVE (non la prima condivisione, non le
    // miniature ricaricate). Il testo è cifrato con la chiave del viaggio: il
    // server lo inoltra senza leggerlo (public/push-sw.js lo decifra).
    // ⚠️ Le foto partono subito dopo l'import, quando i nomi dei luoghi non ci
    // sono ancora (Nominatim, una richiesta al secondo): l'avviso aspetta i nomi,
    // al massimo NOTE_WAIT_MS, poi parte comunque.
    const ids = new Set(photos.map((p) => p.id))
    if (note) {
      note = { ...note, ids: note.ids.filter((id) => ids.has(id)) }
      const stopIds = new Set(photos.filter((p) => note!.ids.includes(p.id)).map((p) => p.stopId))
      const ours = stops.filter((s) => stopIds.has(s.id))
      const named = ours.every((s) => s.geocoded)
      if (note.ids.length === 0) note = undefined
      else if (named || Date.now() - note.since > NOTE_WAIT_MS) {
        const places = [...new Set(ours.map((s) => s.name ?? s.place).filter((n): n is string => !!n))].slice(0, 4)
        const msg = await encrypt(share.key, new TextEncoder().encode(JSON.stringify({ n: note.ids.length, p: places })), name(share, 'n'))
        await call('POST', '/n', share, new TextEncoder().encode(JSON.stringify({ c: toB64url(msg) }))).catch(() => {})
        note = undefined
      } else setTimeout(() => void pushShare(tripId), NOTE_WAIT_MS)
    }
    if (JSON.stringify(note) !== JSON.stringify(share.note)) changed = true

    // Foto tolte dal viaggio: via anche dal server.
    const keep = new Set(blobs.map((b) => b.id))
    for (const id of Object.keys(sent)) {
      if (keep.has(id)) continue
      await call('DELETE', `/p/${id}`, share)
      delete sent[id]
      changed = true
    }
    // ⚠️ Si scrive solo se qualcosa è cambiato: la scrittura sveglia `watch`,
    // che rifà un giro; quel giro non trova novità e si ferma lì.
    if (changed || v !== share.v || share.error) await db.shares.update(tripId, { sent, v, note, at: Date.now(), error: undefined })
    retryLater(tripId, undefined)
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    // ⚠️ Si scrive solo se qualcosa è cambiato davvero (revisione di robustezza
    // D1, 2/11/2026): ogni scrittura sveglia `watch`, che dopo 4 s rifaceva il
    // giro, all'infinito, ricaricando ogni volta le stesse foto.
    if (changed || error !== share.error || JSON.stringify(note) !== JSON.stringify(share.note)) await db.shares.update(tripId, { sent, note, error })
    retryLater(tripId, error)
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
const RETRY_MIN = [1, 5, 15, 30]
const retries = new Map<string, { n: number; timer: ReturnType<typeof setTimeout> }>()
function retryLater(tripId: string, error: string | undefined): void {
  const cur = retries.get(tripId)
  clearTimeout(cur?.timer)
  retries.delete(tripId)
  if (!error || error === explain(403) || error === explain(413)) return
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
    if (!(e instanceof Error && e.message === explain(403))) throw e
  }
  await db.shares.delete(tripId)
}

/** Il link per chi segue: la chiave sta dopo il «#», e il «#» non arriva mai al server. */
export function followLink(share: Share): string {
  return `${location.origin}${import.meta.env.BASE_URL}#/segui/${share.id}.${share.key}`
}

// --- Chi segue ---------------------------------------------------------------

/** Trova id e chiave in un link o in un codice incollato. */
export function parseFollowCode(text: string): { id: string; key: string } | undefined {
  const m = /([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})/.exec(text)
  return m ? { id: m[1], key: m[2] } : undefined
}

/** Inizia a seguire un viaggio; restituisce il suo id. */
export async function follow(code: { id: string; key: string }): Promise<string> {
  const probe: Share = { tripId: '', role: 'follow', ...code }
  const index = await getIndex(probe)
  if (!index) throw new Error('Viaggio non trovato: forse non è più condiviso.')
  const tripId = index.trip.id
  const existing = await db.shares.get(tripId)
  if (existing?.role === 'owner') throw new Error('Questo viaggio lo stai condividendo tu.')
  // ⚠️ Un viaggio con lo stesso id già sul telefono e non seguito (per esempio
  // ricevuto prima come file e poi arricchito): seguirlo lo sovrascriverebbe,
  // cancellando le aggiunte (revisione del 1/11/2026, S2).
  if (!existing && (await db.trips.get(tripId))) throw new Error('Questo viaggio è già sul telefono, quindi non si può seguire.')
  await db.shares.put({ ...probe, tripId })
  await pullShare(tripId)
  const share = await db.shares.get(tripId)
  if (share?.error) throw new Error(share.error)
  return tripId
}

/** Scarica le novità di un viaggio seguito. */
export function pullShare(tripId: string): Promise<void> {
  return single(tripId, () => pullOnce(tripId))
}

const ENDED = 'Il viaggio non è più condiviso, resta quello che hai già scaricato.'

async function pullOnce(tripId: string): Promise<void> {
  const share = await db.shares.get(tripId)
  if (share?.role !== 'follow') return
  // ⚠️ Non più condiviso = chiuso per sempre. Chi aveva il vecchio link potrebbe
  // riprendersi lo stesso id sul server e mandare un viaggio falso, o vuoto, che
  // cancellerebbe la copia rimasta qui (revisione del 1/11/2026, S9).
  if (share.ended) return
  // Chi viaggia ha smesso di condividere: da qui il viaggio vive solo su questo telefono.
  const ended = () => db.shares.update(tripId, { ended: share.ended ?? Date.now(), error: ENDED })
  try {
    const r = await call('GET', '/v', share)
    if (!r) return void (await ended())
    const v = await r.text()
    if (v === share.v) {
      if (share.error) await db.shares.update(tripId, { error: undefined })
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
    if (todo.some((p) => !sizes.has(p.id))) await db.shares.update(tripId, { news: Date.now() })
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
    await db.shares.update(tripId, { v: complete ? v : undefined, at: Date.now(), error: undefined, ended: undefined, by: index.by })
  } catch (e) {
    await db.shares.update(tripId, { error: e instanceof Error ? e.message : String(e) })
  }
}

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
  if (share?.role !== 'follow') return
  if (pref && share.ended) throw new Error(ENDED)
  if (!pref) {
    if (share.notify) await call('DELETE', `/sub/${share.notify.sub}`, share)
    await db.shares.update(tripId, { notify: undefined })
    return
  }
  if ((await permission) !== 'granted') throw new Error("Notifiche non permesse. Si attivano nelle Impostazioni dell'iPhone › Notifiche › MyTrip.")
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
  if (!share || (share.role !== 'owner' && !share.notify)) return
  try {
    if (share.role === 'owner') await stopSharing(tripId)
    else await setNotify(tripId, null)
  } catch {
    // Il viaggio sta per sparire dal telefono, e con lui il permesso.
    queueLeave(share)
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
  saveLeaveQueue([...leaveQueue().filter((s) => s.id !== share.id), { tripId: share.tripId, role: share.role, id: share.id, key: share.key, token: share.token, notify: share.notify }])
}
async function retryLeaves(): Promise<void> {
  for (const s of leaveQueue()) {
    try {
      if (s.role === 'owner') await call('DELETE', '', s)
      else if (s.notify) await call('DELETE', `/sub/${s.notify.sub}`, s)
    } catch (e) {
      // Già revocato (403): non c'è più niente da togliere. Altrimenti si riprova.
      if (!(e instanceof Error && e.message === explain(403))) continue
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
  for (const s of await db.shares.where('role').equals('owner').toArray()) {
    // Prima condivisione non ancora finita: il server non conosce l'id.
    if (!s.v) continue
    try {
      await call('POST', '/vivo', s)
    } catch (e) {
      if (e instanceof Error && e.message === explain(403)) await db.shares.update(s.tripId, { error: e.message })
      else ok = false
    }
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
  for (const s of await db.shares.where('role').equals('owner').toArray()) await pushShare(s.tripId)
}

export async function pullAll(): Promise<void> {
  for (const s of await db.shares.where('role').equals('follow').toArray()) if (!s.ended) await pullShare(s.tripId)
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
    const owners = await db.shares.where('role').equals('owner').toArray()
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

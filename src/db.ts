import Dexie, { type EntityTable } from 'dexie'
import { forgetThumbs } from './thumbUrl'

/**
 * Archivio locale (IndexedDB).
 *
 * ⚠️ Il nome del database `mytrip` e i nomi dei campi NON si rinominano: sono
 * scritti dentro i viaggi già salvati e dentro i file esportati. Per aggiungere
 * un indice si crea una versione nuova dello schema, non si modifica questa.
 *
 * Tutti gli id sono UUID: un viaggio reimportato (anche su un altro dispositivo)
 * si riconosce e si aggiorna invece di duplicarsi.
 */

export interface Trip {
  id: string
  name: string
  createdAt: number
  /** Colore del viaggio sulla mappa generale. */
  color: string
  /**
   * Copertina scelta a mano: una foto qualsiasi dell'app, anche di un altro
   * viaggio. Se manca (o la foto è stata tolta) si usa la prima del viaggio.
   */
  coverPhotoId?: string
  /** Oppure un'immagine caricata solo per la copertina: non è una tappa. */
  coverImage?: Blob
  /** Cambia a ogni nuova immagine di copertina: serve a non mostrare quella vecchia. */
  coverImageId?: string
  /** Diario: un testo per giorno, chiave "2026-09-26". */
  diary?: Record<string, string>
  /** Tipo di viaggio scelto da chi lo crea; se manca vale «piacere». ⚠️ Valori da non rinominare. */
  kind?: TripKind
  /**
   * Pernottamenti: la sera del giorno «2026-09-26» → dove si è dormito (nights.ts).
   * Facoltativo, anche negli export e nella condivisione (viaggia con il viaggio).
   */
  nights?: Record<string, Lodging>
}

/** Un alloggio, scelto fra quelli vicini di OpenStreetMap o scritto a mano (places.ts). */
export interface Lodging {
  /** Uguale per tutte le notti nello stesso posto. */
  id: string
  name: string
  /** «Hotel», «B&B», «Campeggio»… */
  kind?: string
  lat: number
  lon: number
  address?: string
  /** Scritto a mano: la posizione è quella dell'ultima tappa del giorno, non dell'alloggio. */
  approx?: boolean
  /** Voto da 1 a 5, uguale in tutte le notti nello stesso alloggio (venues.ts). */
  rating?: number
}

export type TripKind = 'piacere' | 'lavoro'
export const TRIP_KINDS: { key: TripKind; label: string; icon: string }[] = [
  { key: 'piacere', label: 'Piacere', icon: '🌴' },
  { key: 'lavoro', label: 'Lavoro', icon: '💼' },
]

/** Filtro per tipo di viaggio (Paesi, Home). Un viaggio senza tipo vale «piacere». */
export type KindFilter = 'tutti' | TripKind
export const KIND_FILTERS: { key: KindFilter; label: string }[] = [
  { key: 'tutti', label: 'Tutti' },
  { key: 'piacere', label: '🌴 Piacere' },
  { key: 'lavoro', label: '💼 Lavoro' },
]

/** Meteo all'ora della prima foto della tappa (codici WMO di Open-Meteo). */
export interface Weather {
  temp: number
  code: number
}

/** Una tappa: foto vicine nello spazio e nel tempo. */
export interface Stop {
  id: string
  tripId: string
  /** Centro della tappa: media delle posizioni delle sue foto. */
  lat: number
  lon: number
  /** Istante della prima e dell'ultima foto (per ordinare e raggruppare). */
  start: number
  end: number
  /** Data e ora locali della prima foto, nel luogo dello scatto: "2026-09-26T18:18:45". */
  first: string
  /** Nome del luogo da OpenStreetMap, es. «Bologna». */
  place?: string
  /** Nome scelto a mano: ha la precedenza e il nome automatico non lo tocca mai. */
  name?: string
  country?: string
  /** Codice ISO del paese, «IT», «TH»: serve alla mappa dei paesi visitati. */
  countryCode?: string
  weather?: Weather
  /** true quando il meteo è già stato chiesto (anche se non trovato). */
  weatherDone?: boolean
  /** Mezzo con cui si è arrivati qui dalla tappa precedente (chiave di transport.ts). Se manca si deduce. */
  transport?: string
  /** true = tratto disegnato in linea dritta anche se esiste un percorso stimato. */
  straight?: boolean
  /** true quando il nome del luogo è già stato chiesto (anche se non trovato). */
  geocoded?: boolean
  /** Versione delle regole con cui il nome è stato chiesto (vedi geocode.ts). */
  geoV?: number
  note?: string
  star?: boolean
  /** «Ho mangiato qui»: il locale (vedi places.ts). Facoltativo anche negli export. */
  meal?: Meal
}

/** Il locale dove si è mangiato, scelto fra quelli vicini di OpenStreetMap o scritto a mano. */
export interface Meal {
  name: string
  /** Tipo in italiano: «Ristorante», «Pizzeria», «Bar»… */
  kind?: string
  /** Voto da 1 a 5. */
  rating?: number
  /** Posizione del locale (da OpenStreetMap), se diversa da quella della tappa. */
  lat?: number
  lon?: number
  /** La foto del piatto da cui è partita la ricerca: è la foto del locale negli elenchi. */
  photoId?: string
  /** «Via Rizzoli 1, Bologna»: aiuta Google Maps a trovare il locale giusto. */
  address?: string
}

export interface Photo {
  id: string
  tripId: string
  stopId: string
  /** Impronta dello scatto (data + posizione): riconosce la stessa foto importata due volte. */
  key: string
  /** Data e ora locali nel luogo dello scatto, "2026-09-26T18:18:45". */
  taken: string
  /** Fuso dello scatto se la foto lo dichiara, es. "+02:00". */
  offset?: string
  /** Istante per ordinare: reale se c'è il fuso, altrimenti l'ora locale letta come UTC. */
  time: number
  lat: number
  lon: number
  /** Altitudine in metri, se la foto la dichiara (le foto importate prima della 0.4.0 non ce l'hanno). */
  alt?: number
  /** Miniatura JPEG: l'originale resta nella galleria del telefono. */
  thumb: Blob
  width: number
  height: number
  /** Nome del file originale, per ritrovarlo. */
  name: string
  /**
   * Chi l'ha scattata, se è arrivata da un'altra persona con «Unisci un viaggio
   * ricevuto» (merge.ts): il suo nome del viaggiatore. Le proprie foto non ce
   * l'hanno; negli export da mandare ad altri si scrive il proprio nome.
   */
  by?: string
}

/**
 * Percorso stimato per arrivare a una tappa dalla precedente, con un certo tipo
 * di percorso (auto, piedi…). Si calcola una volta e si conserva; uno per ogni
 * tipo provato su quel tratto, così tornare a un mezzo già usato non richiede
 * nulla al servizio esterno. Vedi `routing.ts`.
 */
export interface Route {
  /** `${toStopId}|${profilo}` */
  id: string
  toStopId: string
  tripId: string
  profile: string
  /** Estremi usati per il calcolo: se le tappe si spostano, il percorso è da rifare. */
  fromLat: number
  fromLon: number
  toLat: number
  toLon: number
  /** ok = trovato; none = nessun percorso con quel mezzo; far = troppo lontano per il servizio. */
  status: 'ok' | 'none' | 'far'
  /** Punti [lat, lon], semplificati. */
  coords?: [number, number][]
  km?: number
  minutes?: number
  /** Il percorso usa un traghetto. */
  ferry?: boolean
  at: number
  /** Profilo usato davvero, se quello del mezzo non trovava strada (vedi routing.ts). */
  via?: string
  /** Versione delle regole con cui è stato chiesto (ROUTE_V in routing.ts). */
  v?: number
}

/**
 * Viaggio condiviso in diretta (sync.ts): da chi viaggia (`owner`, il
 * creatore), da chi è entrato con un invito (`member`, viaggi insieme, fase 3)
 * o da chi lo segue (`follow`, in sola lettura). Una riga per viaggio, a parte dal viaggio
 * stesso: così non finisce negli export da mandare ad altri.
 * ⚠️ `token` è il permesso di scrittura: non deve mai uscire dal telefono, se
 * non nel backup completo.
 */
export interface Share {
  tripId: string
  role: 'owner' | 'follow' | 'member'
  /** Id casuale del viaggio sul server. */
  id: string
  /** Chiave AES della cifratura (crypt.ts). */
  key: string
  /** Owner e member: permesso di scrittura (ognuno il suo). */
  token?: string
  /** Versione dell'indice caricato (owner) o scaricato (follow). */
  v?: string
  /** Owner e member: foto già sul server → peso della miniatura (se cambia, si ricarica). */
  sent?: Record<string, number>
  /** Ultimo aggiornamento riuscito. */
  at?: number
  /** Ultimo errore, da mostrare; sparisce al primo aggiornamento riuscito. */
  error?: string
  /** Follow e member: nome del creatore (profile.ts), arrivato cifrato con l'indice. */
  by?: string
  /**
   * Solo follow: quando ci si è accorti che chi viaggia ha smesso di condividere.
   * Da lì il viaggio esiste solo su questo telefono e conta per il promemoria
   * del backup (backupReminder.ts).
   */
  ended?: number
  /**
   * Solo follow: quando sono arrivate le ultime foto nuove. Un viaggio vecchio
   * condiviso adesso riceve foto con date vecchie: è questo, non la data delle
   * foto, a dire che ci sono novità (osservazione dell'utente, 1/11/2026).
   */
  news?: number
  /**
   * Solo follow: notifiche scelte da chi segue. `each` = a ogni novità (al più
   * una ogni 15 minuti), `daily` = un riepilogo al giorno all'ora `hour`.
   * `sub` = impronta dell'iscrizione sul server, per toglierla.
   */
  notify?: { mode: 'each' | 'daily'; hour: number; sub: string }
  /** Solo owner: foto nuove il cui avviso a chi segue aspetta i nomi dei luoghi (sync.ts). */
  note?: { ids: string[]; since: number }
  /**
   * Owner e member: schede già sul server (fase 2, sync.ts) → [impronta, numero
   * d'ordine, 1 se l'ho creata io]. Impronta vuota = scheda tolta (il server ne
   * tiene il numero) o scheda di un altro che non rimando mai.
   */
  cards?: Record<string, [string, number] | [string, number, 1]>
  /**
   * Numero d'ordine dell'ultima scheda scaricata e messa a posto: chi segue, chi
   * è entrato con un invito e il creatore di un viaggio insieme.
   */
  seq?: number
  /** Solo member: il mio codice nel viaggio (sul server), e cosa posso fare. */
  mid?: string
  ruolo?: 'base' | 'modifica'
  /**
   * Viaggio insieme (fase 3): codice → nome di chi è nel viaggio, dalle schede
   * `m/<codice>`. Nel creatore c'è appena invita qualcuno: da lì scarica
   * anche le novità degli altri.
   */
  team?: Record<string, string>
  /** Owner e member: inviti fatti da questo telefono e non ancora annullati → scadenza. */
  invites?: Record<string, number>
  /** Solo follow: tappe ricreate qui per foto arrivate senza la loro tappa (sync.ts). */
  fill?: string[]
  /**
   * Solo follow, da un link di un partecipante (fase 5): l'id del viaggio sul
   * server, che serve a decifrare. `id` è quello del link, da cui si legge.
   */
  aad?: string
  /** Solo follow (fase 5): codice casuale con cui questo telefono si fa contare fra chi segue, e quando l'ha fatto. */
  fid?: string
  countedAt?: number
  /** Solo owner: il server ha chiuso il link (per esempio scaduto). Si aspetta «Smetti di condividere». */
  closed?: boolean
  /**
   * Viaggio insieme chiuso dal creatore (fase 6): da quando lo so. Da lì il
   * viaggio è solo da guardare, per tutti. `readSeq` = l'ultima scheda che ho
   * detto al server di avere: quando tutti hanno l'ultima, si cancella.
   */
  finished?: number
  readSeq?: number
}

export const db = new Dexie('mytrip') as Dexie & {
  trips: EntityTable<Trip, 'id'>
  stops: EntityTable<Stop, 'id'>
  photos: EntityTable<Photo, 'id'>
  routes: EntityTable<Route, 'id'>
  shares: EntityTable<Share, 'tripId'>
}

db.version(1).stores({
  trips: 'id, createdAt',
  stops: 'id, tripId, start',
  photos: 'id, tripId, stopId, key, [tripId+time]',
})
// Versione 2 (0.6.0): percorsi stimati fra le tappe.
db.version(2).stores({
  routes: 'id, toStopId, tripId',
})
// Versione 3 (0.14.0): viaggi condivisi in diretta.
db.version(3).stores({
  shares: 'tripId, role',
})

/** Colori dei viaggi, a rotazione: la palette del sito di Greta (tè, blu, laterite, zafferano…). */
export const TRIP_COLORS = ['#2F6B4F', '#1F4E8C', '#A3432A', '#C98A1B', '#6B4F8C', '#2F8C86', '#8C5A2F']

/** Nomi dei colori, per VoiceOver (accessibilità): «Colore #2f6b4f» non diceva niente. */
const COLOR_NAMES: Record<string, string> = {
  '#2f6b4f': 'Verde tè',
  '#1f4e8c': 'Blu',
  '#a3432a': 'Laterite',
  '#c98a1b': 'Ocra',
  '#e3a02b': 'Zafferano',
  '#6b4f8c': 'Viola',
  '#2f8c86': 'Verde acqua',
  '#8c5a2f': 'Marrone',
  '#1c2b24': 'Inchiostro',
}
export const colorName = (hex: string) => COLOR_NAMES[hex.toLowerCase()] ?? 'Colore'

/**
 * Vecchia palette (fino alla 0.4.1) → nuova, alla stessa posizione. I viaggi
 * creati prima si ricolorano una volta all'avvio (`recolorTrips`).
 */
const OLD_COLORS = ['#E07A5F', '#3D8B85', '#8E6CB4', '#D4A03A', '#4A7BB7', '#C2577A', '#6A994E']

export async function recolorTrips(): Promise<void> {
  // `return false`: senza cambi Dexie non riscrive il viaggio (prima li
  // riscriveva tutti a ogni avvio, svegliando la condivisione in diretta).
  await db.trips.toCollection().modify((t) => {
    const i = OLD_COLORS.indexOf(t.color)
    if (i < 0) return false
    t.color = TRIP_COLORS[i]
  })
}

export function newId(): string {
  return crypto.randomUUID()
}

/**
 * Viaggi seguiti (di qualcun altro, sync.ts): restano fuori da Paesi, Locali e
 * Posti speciali, che raccontano i viaggi di chi usa l'app (richiesta
 * dell'utente, 30/10/2026). Cerca li trova ma li segna.
 */
export async function followedTripIds(): Promise<Set<string>> {
  return new Set((await db.shares.where('role').equals('follow').toArray()).map((s) => s.tripId))
}

/** Cancella un viaggio con tutte le sue tappe e foto. */
export async function deleteTrip(tripId: string): Promise<void> {
  const trip = await db.trips.get(tripId)
  forgetThumbs([...(await db.photos.where('tripId').equals(tripId).primaryKeys()), ...(trip?.coverImageId ? [trip.coverImageId] : [])])
  await db.transaction('rw', [db.trips, db.stops, db.photos, db.routes, db.shares], async () => {
    await db.shares.delete(tripId)
    await db.photos.where('tripId').equals(tripId).delete()
    await db.stops.where('tripId').equals(tripId).delete()
    await db.routes.where('tripId').equals(tripId).delete()
    await db.trips.delete(tripId)
  })
}

/** Cancella una foto; la tappa si ricalcola, o sparisce se resta vuota. */
export async function deletePhoto(photoId: string): Promise<void> {
  forgetThumbs([photoId])
  await db.transaction('rw', db.stops, db.photos, async () => {
    const photo = await db.photos.get(photoId)
    if (!photo) return
    await db.photos.delete(photoId)
    const rest = await db.photos.where('stopId').equals(photo.stopId).toArray()
    if (rest.length === 0) {
      await db.stops.delete(photo.stopId)
      return
    }
    await db.stops.update(photo.stopId, stopSummary(rest))
  })
}

/** Nome da mostrare: quello scelto a mano, poi quello automatico. */
export function stopTitle(s: Stop): string {
  return s.name ?? s.place ?? (s.geocoded ? `${s.lat.toFixed(4)}, ${s.lon.toFixed(4)}` : 'Cerco il nome del luogo…')
}

/**
 * Unisce la tappa `fromId` in `intoId`: foto, note e stellina passano alla
 * seconda, la prima sparisce. Il nome scelto a mano di `intoId` resta.
 */
/**
 * ⚠️ IMMAGINI SALVATE COME BYTE, MAI COME BLOB (0.15.0, 30/10/2026)
 *
 * Miniature rotte (quadratino blu col punto interrogativo) dopo unire o dividere
 * le tappe, sull'iPhone; chiudendo e riaprendo l'app tornavano a posto. È un
 * difetto di Safari (WebKit bug 235687, aperto dal 2022): un Blob letto da
 * IndexedDB e salvato di nuovo non si riesce più a mostrare fino al riavvio.
 * Spostare una foto riscrive tutta la sua scheda, miniatura compresa. Le due
 * correzioni precedenti (0.13, 0.14.2: indirizzi dimenticati e ricreati) non
 * potevano bastare: anche il Blob riletto era morto.
 *
 * Ora `Photo.thumb` e `Trip.coverImage` si scrivono come byte (`toStored`,
 * `asStored`), che Safari tiene dentro la scheda senza file a parte; in lettura
 * l'hook `reading` li trasforma in un Blob in memoria, così il resto dell'app
 * continua a vedere un Blob. Le miniature salvate prima si convertono una volta
 * all'avvio (`convertThumbs`). ⚠️ Ogni nuova scrittura di immagini passa da qui.
 */
const toBlob = <T>(v: T): T | Blob => (v instanceof ArrayBuffer || ArrayBuffer.isView(v) ? new Blob([v as ArrayBuffer], { type: 'image/jpeg' }) : v)
// ⚠️ Dexie chiama l'hook anche quando la scheda non c'è (`get`/`bulkGet` di un id
// assente → undefined): senza il controllo «Segui un viaggio» si fermava con
// «Cannot read properties of undefined (reading 'coverImage')» (0.15.0–0.16.0).
db.photos.hook('reading', (p) => {
  if (p) p.thumb = toBlob(p.thumb) as Blob
  return p
})
db.trips.hook('reading', (t) => {
  if (t?.coverImage) t.coverImage = toBlob(t.coverImage) as Blob
  return t
})

/** Byte pronti da scrivere al posto di un Blob (il tipo resta Blob per il resto dell'app). */
export const asStored = (bytes: ArrayBuffer | Uint8Array): Blob => bytes as unknown as Blob
export const toStored = async (blob: Blob): Promise<Blob> => asStored(await blob.arrayBuffer())

if (import.meta.env.DEV) {
  // Rete di sicurezza in sviluppo: un Blob che sta per finire nell'archivio è un errore.
  const warn = (o: { thumb?: unknown; coverImage?: unknown } | undefined) => {
    if (o && (o.thumb instanceof Blob || o.coverImage instanceof Blob)) console.error('⚠️ Blob scritto nell\'archivio: usare toStored/asStored (db.ts)')
  }
  db.photos.hook('creating', (_id, p) => warn(p))
  db.trips.hook('creating', (_id, t) => warn(t))
  db.photos.hook('updating', (mods) => warn(mods as Partial<Photo>))
  db.trips.hook('updating', (mods) => warn(mods as Partial<Trip>))
}

/**
 * All'avvio: via le foto di un viaggio che non c'è. Le lascia un ripristino
 * interrotto (backup.ts scrive prima le foto, poi viaggi e tappe). Nessuno le
 * vede, ma risulterebbero «già presenti» importando le stesse foto e
 * occuperebbero spazio. Solo chiavi, senza leggere le miniature. All'avvio
 * nessun ripristino è in corso; rifacendolo, le foto tornano.
 *
 * Lo stesso per le foto di una tappa che non c'è (revisione del 15/11/2026,
 * N3): le lasciava un ripristino interrotto su un viaggio già presente, prima
 * che le tappe si scrivessero insieme alle foto. In un viaggio seguito le
 * riscarica il giro dopo.
 */
export async function dropOrphanPhotos(): Promise<void> {
  // Una transazione sola: un viaggio creato nel frattempo non perde le sue foto.
  await db.transaction('rw', db.trips, db.stops, db.photos, async () => {
    const trips = new Set(await db.trips.toCollection().primaryKeys())
    const stops = new Set(await db.stops.toCollection().primaryKeys())
    const orphans = new Set<string>()
    await db.photos.orderBy('tripId').eachKey((tripId, cursor) => {
      if (!trips.has(tripId as string)) orphans.add(cursor.primaryKey as string)
    })
    await db.photos.orderBy('stopId').eachKey((stopId, cursor) => {
      if (!stops.has(stopId as string)) orphans.add(cursor.primaryKey as string)
    })
    if (orphans.size) {
      forgetThumbs([...orphans])
      await db.photos.bulkDelete([...orphans])
    }
  })
}

/**
 * Una volta: le miniature salvate come Blob prima della 0.15.0 diventano byte.
 * Dopo un giro completo senza Blob non si rifà più (revisione di robustezza S1,
 * 2/11/2026): rileggeva a ogni avvio tutte le miniature dell'archivio.
 */
const THUMBS_OK = 'mytrip:miniature-in-byte'
export async function convertThumbs(): Promise<void> {
  try {
    if (localStorage.getItem(THUMBS_OK)) return
  } catch {
    // ignorata di proposito: si controlla come prima
  }
  let clean = true
  const ids = await db.photos.toCollection().primaryKeys()
  for (let i = 0; i < ids.length; i += 20) {
    const raw = await db.photos.where('id').anyOf(ids.slice(i, i + 20)).raw().toArray()
    const todo: [string, ArrayBuffer][] = []
    for (const p of raw) {
      if (!(p.thumb instanceof Blob)) continue
      try {
        todo.push([p.id, await p.thumb.arrayBuffer()])
      } catch {
        // Illeggibile adesso: si riprova al prossimo avvio.
        clean = false
      }
    }
    if (todo.length) await db.transaction('rw', db.photos, () => Promise.all(todo.map(([id, bytes]) => db.photos.update(id, { thumb: asStored(bytes) }))))
  }
  const trips = (await db.trips.toCollection().raw().toArray()).filter((t) => t.coverImage instanceof Blob)
  for (const t of trips) {
    try {
      const bytes = await t.coverImage!.arrayBuffer()
      await db.trips.update(t.id, { coverImage: asStored(bytes) })
    } catch {
      // Come sopra.
      clean = false
    }
  }
  try {
    if (clean) localStorage.setItem(THUMBS_OK, '1')
  } catch {
    // ignorata di proposito
  }
}

/**
 * Unisce `fromId` in `intoId`. Se tutte e due hanno un locale, ne resta uno
 * solo: `keepMeal` dice quale (revisione di robustezza R3, 2/11/2026: prima
 * restava sempre quello di `intoId` e l'altro spariva col suo voto; ora lo
 * sceglie l'utente).
 */
export async function mergeStops(intoId: string, fromId: string, keepMeal: 'into' | 'from' = 'into'): Promise<void> {
  await db.transaction('rw', db.stops, db.photos, async () => {
    const into = await db.stops.get(intoId)
    const from = await db.stops.get(fromId)
    if (!into || !from) return
    await db.photos.where('stopId').equals(fromId).modify({ stopId: intoId })
    const photos = await db.photos.where('stopId').equals(intoId).toArray()
    const note = [into.note, from.note].filter(Boolean).join('\n') || undefined
    const summary = stopSummary(photos)
    // Se la tappa ora comincia prima, l'arrivo è quello dell'altra tappa (mezzo
    // compreso) e il meteo va richiesto per la nuova ora.
    const startsEarlier = summary.first !== into.first
    await db.stops.update(intoId, {
      ...summary,
      note,
      star: into.star || from.star || undefined,
      meal: keepMeal === 'from' ? (from.meal ?? into.meal) : (into.meal ?? from.meal),
      name: into.name ?? from.name,
      ...(startsEarlier ? { transport: from.transport, weather: undefined, weatherDone: undefined } : {}),
    })
    await db.stops.delete(fromId)
  })
}

/**
 * Divide una tappa: la foto indicata e quelle scattate dopo formano una tappa
 * nuova, con nome e meteo da chiedere di nuovo. Restituisce l'id della nuova.
 */
export async function splitStop(stopId: string, fromPhotoId: string): Promise<string | undefined> {
  return db.transaction('rw', db.stops, db.photos, async () => {
    const stop = await db.stops.get(stopId)
    const photos = (await db.photos.where('stopId').equals(stopId).toArray()).sort((a, b) => a.time - b.time)
    const at = photos.findIndex((p) => p.id === fromPhotoId)
    if (!stop || at <= 0) return undefined
    const before = photos.slice(0, at)
    const after = photos.slice(at)
    const id = newId()
    await db.stops.add({ id, tripId: stop.tripId, ...stopSummary(after) })
    await db.photos.where('id').anyOf(after.map((p) => p.id)).modify({ stopId: id })
    await db.stops.update(stopId, stopSummary(before))
    return id
  })
}

/** Centro e intervallo di tempo di una tappa, dalle sue foto. */
export function stopSummary(photos: Pick<Photo, 'lat' | 'lon' | 'time' | 'taken'>[]) {
  const sorted = [...photos].sort((a, b) => a.time - b.time)
  return {
    lat: sorted.reduce((s, p) => s + p.lat, 0) / sorted.length,
    lon: sorted.reduce((s, p) => s + p.lon, 0) / sorted.length,
    start: sorted[0].time,
    end: sorted[sorted.length - 1].time,
    first: sorted[0].taken,
  }
}

import { useSyncExternalStore } from 'react'
import { db } from './db'
import { exportBackup } from './backup'
import { shareExport } from './exportFlow'

/**
 * PROMEMORIA DI BACKUP
 *
 * I viaggi esistono solo su questo telefono: se l'app si cancella o il telefono
 * si rompe, senza un backup recente si perde tutto. La Home ricorda di farlo:
 * - mai fatto, con almeno una foto;
 * - ultimo backup da REMIND_DAYS giorni o più;
 * - prima, se dall'ultimo backup sono arrivate NEW_PHOTOS foto o più (un viaggio
 *   appena importato vale la pena di salvarlo subito).
 * «Più tardi» lo nasconde per SNOOZE_DAYS giorni.
 *
 * Lo stato sta in localStorage: riguarda questo dispositivo, e se l'app si
 * cancella sparisce insieme ai viaggi, giustamente. Conta solo il backup
 * COMPLETO consegnato davvero (condivisione annullata = non fatto).
 * Struttura ripresa da `backupReminder.ts` di MyBsns.
 */
const KEY = 'mytrip:backup'
export const REMIND_DAYS = 30
const NEW_PHOTOS = 30
const SNOOZE_DAYS = 7

interface BackupState {
  /** Ultimo backup completo consegnato (ISO). */
  at?: string
  /** Foto in archivio in quel momento. */
  photos?: number
  /**
   * Viaggi seguiti in diretta in quel momento → quante foto avevano. Nel conto
   * qui sopra non ci sono, ma nel file sì (vedi `photosToKeep`).
   */
  followed?: Record<string, number>
  /** «Più tardi» fino a questo momento (ISO). */
  snoozeUntil?: string
}

function read(): BackupState {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}') as BackupState
  } catch {
    return {}
  }
}

let current = read()
const listeners = new Set<() => void>()

function write(next: BackupState): void {
  current = next
  try {
    localStorage.setItem(KEY, JSON.stringify(next))
  } catch {
    // Spazio non disponibile: vale per questa apertura.
  }
  for (const l of listeners) l()
}

export function useBackupState(): BackupState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => current,
  )
}

/** Giorni di calendario dall'ultimo backup; undefined = mai fatto. */
export function backupAgeDays(state: BackupState, now = new Date()): number | undefined {
  if (!state.at) return undefined
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())
  return Math.round((day(now) - day(new Date(state.at))) / 86_400_000)
}

export function describeBackupAge(state: BackupState): string {
  const age = backupAgeDays(state)
  if (age === undefined) return 'mai fatto'
  if (age <= 0) return 'oggi'
  if (age === 1) return 'ieri'
  return `${age} giorni fa`
}

/**
 * Foto che esistono solo su questo telefono, quelle che il promemoria conta:
 * tutte, meno quelle dei viaggi seguiti ancora condivisi (si riscaricano dal
 * server). Un viaggio seguito di cui chi viaggia ha smesso la condivisione
 * (`Share.ended`) torna a contare: da lì in poi, senza backup, si perderebbe
 * (osservazione dell'utente, 30/10/2026).
 *
 * ⚠️ Il backup completo contiene anche i viaggi seguiti (revisione del
 * 15/11/2026, A2). Prima, quando la condivisione finiva, TUTTE le foto del
 * viaggio risultavano nuove e compariva il promemoria con «ora sono solo su
 * questo telefono», anche se erano nel backup del giorno prima. Ora il backup
 * ricorda quante foto aveva ogni viaggio seguito (`followed`), e contano solo
 * quelle arrivate dopo.
 */
export async function photosToKeep(): Promise<number> {
  const { own, live } = await census()
  let count = own
  for (const [tripId, n] of Object.entries(await newSinceBackup(current, live))) count -= (await photosIn(tripId)) - n
  return count
}

const photosIn = (tripId: string) => db.photos.where('tripId').equals(tripId).count()

/** Foto dei viaggi che non si riscaricano dal server, e viaggi seguiti ancora in diretta. */
async function census(): Promise<{ own: number; live: Set<string> }> {
  const live = new Set((await db.shares.where('role').equals('follow').toArray()).filter((s) => !s.ended).map((s) => s.tripId))
  // Solo le foto dei viaggi che ci sono: quelle rimaste da un ripristino
  // interrotto (backup.ts) non sono nel backup e non vanno contate.
  const trips = (await db.trips.toCollection().primaryKeys()).filter((id) => !live.has(id))
  return { own: await db.photos.where('tripId').anyOf(trips).count(), live }
}

/**
 * Viaggi che all'ultimo backup erano seguiti in diretta e ora non lo sono più
 * → quante loro foto NON sono in quel backup.
 */
async function newSinceBackup(state: BackupState, live: Set<string>): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const [tripId, saved] of Object.entries(state.followed ?? {})) {
    if (!live.has(tripId)) out[tripId] = Math.max(0, (await photosIn(tripId)) - saved)
  }
  return out
}

/**
 * Viaggi seguiti la cui condivisione è finita dopo l'ultimo backup: le loro
 * foto ora contano (vedi sopra) e possono far comparire il promemoria anche col
 * backup di oggi. La Home lo spiega, altrimenti sembra un errore (segnalazione
 * dell'utente, 3/11/2026). Solo quelli con foto che nel backup non ci sono.
 */
export async function endedSinceBackup(state: BackupState): Promise<string[]> {
  if (!state.at) return []
  const since = Date.parse(state.at)
  const fresh = await newSinceBackup(state, (await census()).live)
  const ended = (await db.shares.where('role').equals('follow').toArray()).filter((s) => s.ended && s.ended > since && fresh[s.tripId] !== 0)
  return (await db.trips.bulkGet(ended.map((s) => s.tripId))).flatMap((t) => (t ? [t.name] : []))
}

export function backupDue(state: BackupState, photos: number, now = new Date()): boolean {
  if (photos === 0) return false
  if (state.snoozeUntil && new Date(state.snoozeUntil) > now) return false
  const age = backupAgeDays(state, now)
  if (age === undefined) return true
  return age >= REMIND_DAYS || photos - (state.photos ?? 0) >= NEW_PHOTOS
}

export function snoozeBackup(): void {
  write({ ...current, snoozeUntil: new Date(Date.now() + SNOOZE_DAYS * 86_400_000).toISOString() })
}

/** Esporta tutti i viaggi; se il file è stato consegnato, il backup risulta fatto. */
export async function runBackup(): Promise<boolean> {
  // Il conto di partenza è quello pieno, senza sconti per il backup di prima.
  const { own, live } = await census()
  const followed: Record<string, number> = {}
  for (const tripId of live) followed[tripId] = await photosIn(tripId)
  const delivered = await shareExport('Backup completo', exportBackup)
  if (delivered) write({ at: new Date().toISOString(), photos: own, followed })
  return delivered
}

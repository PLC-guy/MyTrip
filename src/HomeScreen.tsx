import { useMemo, useState } from 'react'
import { useSessionState } from './sessionState'
import Dexie from 'dexie'
import { useLiveQuery } from 'dexie-react-hooks'
import { db, KIND_FILTERS, newId, TRIP_COLORS, type KindFilter, type Photo, type Share, type Stop, type Trip, type TripKind } from './db'
import { legsToLines } from './legs'
import { useLegs } from './useLegs'
import KindPicker from './KindPicker'
import { daySpan, fmtRange, fmtStamp, plural } from './format'
import { IconChevron, IconGear, IconGlobe, IconPhotos, IconPlus, IconSearch, IconStar } from './icons'
import MapView, { type MapLine, type MapPin } from './MapView'
import Sheet from './Sheet'
import { thumbUrl } from './thumbUrl'
import DayNav from './DayNav'
import FollowSheet from './FollowSheet'
import { backupAgeDays, backupDue, describeBackupAge, endedSinceBackup, photosToKeep, REMIND_DAYS, runBackup, snoozeBackup, useBackupState } from './backupReminder'
import type { Route } from './App'

const KIND_KEY = 'mytrip:home-kind'
// Fino alla 0.25.1 il filtro era in localStorage (ricordato per sempre): si toglie.
try {
  localStorage.removeItem(KIND_KEY)
} catch {
  // Niente da togliere.
}

/** «In viaggio adesso»: ultima foto entro 48 ore (scelta dell'utente, 30/10/2026). */
const LIVE_MS = 48 * 3600_000

/**
 * Sezioni della Home chiuse (richiesta dell'utente, 1/11/2026). Ricordate SOLO
 * finché l'app resta aperta, anche in secondo piano (sessionStorage): chiusa e
 * riaperta, la Home riparte con tutte le sezioni aperte (scelta dell'utente,
 * 2/11/2026). Fino alla 0.25.0 erano in localStorage: la chiave vecchia si toglie.
 */
const CLOSED_KEY = 'mytrip:home-closed'
type Section = 'own' | 'follow'
function readClosed(): Section[] {
  try {
    localStorage.removeItem(CLOSED_KEY)
    return JSON.parse(sessionStorage.getItem(CLOSED_KEY) ?? '[]') as Section[]
  } catch {
    return []
  }
}

interface TripRow {
  trip: Trip
  stops: Stop[]
  cover?: { id: string; thumb: Blob }
  photos: number
  /** Paesi del viaggio, in ordine di visita. */
  countries: string[]
  /** Condiviso in diretta da qui, o seguito da un altro telefono (sync.ts). */
  share?: Share
}

/** `follow`: link «#/segui/…» aperto nell'app (sul computer): il foglio parte già compilato. */
export default function HomeScreen({ go, follow }: { go: (r: Route) => void; follow?: string }) {
  const [creating, setCreating] = useState(false)
  const [following, setFollowing] = useState<string | undefined>(follow)
  const [backingUp, setBackingUp] = useState(false)
  const backup = useBackupState()
  // Il conto dipende anche dall'ultimo backup (viaggi seguiti già nel file).
  const photoCount = useLiveQuery(photosToKeep, [backup])
  const due = photoCount != null && backupDue(backup, photoCount)
  const ended = useLiveQuery(() => endedSinceBackup(backup), [backup.at]) ?? []
  // Il motivo si dice solo quando il backup non è vecchio: altrimenti basta l'età.
  const endedNote =
    ended.length > 0 && (backupAgeDays(backup) ?? REMIND_DAYS) < REMIND_DAYS
      ? `${[ended.slice(0, -1).map((n) => `«${n}»`).join(', '), `«${ended[ended.length - 1]}»`].filter(Boolean).join(' e ')} ${ended.length === 1 ? 'non è più condiviso, le sue foto' : 'non sono più condivisi, le loro foto'} ora sono solo su questo telefono.`
      : undefined

  async function doBackup() {
    setBackingUp(true)
    try {
      await runBackup()
    } finally {
      setBackingUp(false)
    }
  }
  const [name, setName] = useState('')
  const [kind, setKind] = useState<TripKind>('piacere')

  /**
   * Filtro Piacere/Lavoro (richiesta dell'utente, 30/10/2026): vale per elenco,
   * mappa di tutti i viaggi e sottotitolo. Ricordato finché l'app è aperta
   * (sessionState.ts); riaprendola torna «Tutti». Fino alla 0.25.1 era in
   * localStorage: la chiave vecchia si toglie.
   */
  const [kindFilter, chooseKind] = useSessionState<KindFilter>(KIND_KEY, 'tutti', (v: unknown): v is KindFilter => KIND_FILTERS.some((f) => f.key === v))

  const allRows = useLiveQuery(async (): Promise<TripRow[]> => {
    const trips = await db.trips.toArray()
    const stops = await db.stops.orderBy('start').toArray()
    const shares = new Map((await db.shares.toArray()).map((s) => [s.tripId, s]))
    const out: TripRow[] = []
    for (const trip of trips) {
      // Copertina: immagine caricata apposta, poi foto scelta, poi la prima del viaggio.
      const cover: TripRow['cover'] =
        trip.coverImage && trip.coverImageId
          ? { id: trip.coverImageId, thumb: trip.coverImage }
          : ((trip.coverPhotoId ? await db.photos.get(trip.coverPhotoId) : undefined) ??
            (await db.photos.where('[tripId+time]').between([trip.id, Dexie.minKey], [trip.id, Dexie.maxKey]).first()))
      const photos = await db.photos.where('tripId').equals(trip.id).count()
      const own = stops.filter((s) => s.tripId === trip.id)
      const countries = [...new Set(own.map((s) => s.country).filter((c): c is string => !!c))]
      out.push({ trip, stops: own, cover, photos, countries, share: shares.get(trip.id) })
    }
    // Il più recente in alto; i viaggi appena creati e ancora vuoti sopra tutti.
    const when = (r: TripRow) => (r.stops.length ? r.stops[r.stops.length - 1].end : Number.MAX_SAFE_INTEGER - (Date.now() - r.trip.createdAt))
    return out.sort((a, b) => when(b) - when(a))
  })
  /**
   * VIAGGI SEGUITI A PARTE (richiesta dell'utente, 30/10/2026): un viaggio
   * seguito è di qualcun altro, tipicamente di chi parte, seguito da chi resta a
   * casa. Ha la sua sezione «Viaggi che segui» e non entra in «I miei viaggi», nel
   * sottotitolo, nel filtro né nella mappa di tutti i viaggi (se ci sono viaggi
   * propri). Paesi, Locali e Speciali lo escludono; Cerca lo segna.
   */
  const ownRows = useMemo(() => allRows?.filter((r) => r.share?.role !== 'follow'), [allRows])
  // In viaggio adesso: l'ultima foto ha meno di 48 ore. Novità: sono arrivate foto
  // nuove nelle ultime 48 ore, anche se scattate tempo fa (un viaggio vecchio
  // condiviso adesso). I seguiti vanno in ordine di novità.
  const live = (r: TripRow) => r.stops.length > 0 && Date.now() - r.stops[r.stops.length - 1].end < LIVE_MS
  const fresh = (r: TripRow) => !r.share?.ended && r.share?.news != null && Date.now() - r.share.news < LIVE_MS
  const followed = useMemo(() => {
    const when = (r: TripRow) => Math.max(r.share?.news ?? 0, r.stops.length ? r.stops[r.stops.length - 1].end : 0)
    return (allRows?.filter((r) => r.share?.role === 'follow') ?? []).sort((a, b) => when(b) - when(a))
  }, [allRows])
  const [closed, setClosed] = useState<Section[]>(readClosed)
  const toggle = (s: Section) => {
    const next = closed.includes(s) ? closed.filter((c) => c !== s) : [...closed, s]
    setClosed(next)
    try {
      sessionStorage.setItem(CLOSED_KEY, JSON.stringify(next))
    } catch {
      // Senza memoria del browser vale fino alla chiusura.
    }
  }
  const sectionTitle = (s: Section, title: string, count: number) => (
    <button className="section-toggle" onClick={() => toggle(s)} aria-expanded={!closed.includes(s)}>
      <span className={`chev${closed.includes(s) ? ' closed' : ''}`} aria-hidden="true"><IconChevron /></span>
      <h2 className="section-title">{title}</h2>
      {closed.includes(s) && count > 0 && <span className="label soft">{count}</span>}
    </button>
  )
  // Il filtro compare solo se ci sono viaggi di tutti e due i tipi; senza, vale «Tutti».
  const mixed = new Set(ownRows?.map((r) => r.trip.kind ?? 'piacere')).size > 1
  const activeKind = mixed ? kindFilter : 'tutti'
  const rows = useMemo(() => (activeKind === 'tutti' ? ownRows : ownRows?.filter((r) => (r.trip.kind ?? 'piacere') === activeKind)), [ownRows, activeKind])
  // Sezione dei seguiti in cima se uno è in corso o ha novità, o se viaggi propri non ce ne sono.
  const followFirst = followed.some((r) => live(r) || fresh(r)) || (ownRows?.length ?? 0) === 0

  /**
   * Viaggio selezionato per l'anteprima: la mappa mostra solo lui, con le sue
   * tappe, e sotto la scheda compare «Apri il viaggio». Si apre il viaggio
   * solo da lì; un altro tocco seleziona un altro viaggio.
   */
  const [selected, setSelected] = useState<string>()
  const preview = allRows?.find((r) => r.trip.id === selected)
  // Tratti con i percorsi stimati, solo per il viaggio in anteprima.
  const previewLegs = useLegs(preview?.trip.id, preview?.stops, preview?.trip.nights)

  // Una miniatura per tappa, solo per il viaggio in anteprima.
  const covers = useLiveQuery(async () => {
    if (!selected) return undefined
    const map = new Map<string, Photo>()
    for (const p of await db.photos.where('tripId').equals(selected).sortBy('time')) if (!map.has(p.stopId)) map.set(p.stopId, p)
    return map
  }, [selected])

  const { pins, lines, fitKey } = useMemo(() => {
    if (preview) {
      const pins: MapPin[] = preview.stops.map((s) => {
        const cover = covers?.get(s.id)
        return { id: preview.trip.id + '|' + s.id, lat: s.lat, lon: s.lon, color: preview.trip.color, img: cover ? thumbUrl(cover) : undefined, star: s.star }
      })
      return { pins, lines: legsToLines(previewLegs, preview.trip.color), fitKey: `anteprima:${preview.trip.id}:${preview.stops.length}` }
    }
    const pins: MapPin[] = []
    const lines: MapLine[] = []
    // Senza viaggi propri (chi resta a casa) la mappa mostra quelli seguiti.
    for (const r of rows?.length ? rows : followed) {
      for (const s of r.stops) pins.push({ id: r.trip.id + '|' + s.id, lat: s.lat, lon: s.lon, color: r.trip.color })
      lines.push({ id: r.trip.id, color: r.trip.color, points: r.stops.map((s) => [s.lat, s.lon]) })
    }
    return { pins, lines, fitKey: `tutti:${pins.length}` }
  }, [rows, followed, preview, covers, previewLegs])

  const select = (id: string) => {
    const next = id === selected ? undefined : id
    setSelected(next)
    if (!next) return
    // La scheda scelta si allinea subito sotto la mappa agganciata in alto
    // (richiesta dell'utente, 30/10/2026). Dopo il disegno: «Apri il viaggio»
    // cambia l'altezza della scheda.
    requestAnimationFrame(() => {
      const card = document.getElementById(`trip-${next}`)
      const map = document.querySelector('.home-map')
      if (!card || !map) return
      // Dove sarà il fondo della mappa a scorrimento finito: agganciata in alto,
      // sotto la barra di stato (non dov'è adesso, se la pagina è ancora in cima).
      const status = document.querySelector('.statusbar-bg')?.getBoundingClientRect().height ?? 0
      const under = status + map.getBoundingClientRect().height + 10
      window.scrollTo({ top: window.scrollY + card.getBoundingClientRect().top - under, behavior: 'smooth' })
    })
  }

  async function create() {
    const clean = name.trim()
    if (!clean) return
    const count = await db.trips.count()
    const trip: Trip = { id: newId(), name: clean, createdAt: Date.now(), color: TRIP_COLORS[count % TRIP_COLORS.length], kind }
    await db.trips.add(trip)
    setCreating(false)
    setName('')
    setKind('piacere')
    go({ name: 'trip', id: trip.id })
  }

  if (!rows || !allRows || !ownRows) return null

  // Una scheda: biglietto come quelle del sito; i viaggi seguiti hanno un bordo
  // tratteggiato, chi viaggia, «in viaggio adesso» e l'ultimo aggiornamento.
  const card = (r: TripRow) => {
    const follow = r.share?.role === 'follow' ? r.share : undefined
    return (
      <div key={r.trip.id} id={`trip-${r.trip.id}`} className={`trip-item${follow ? ' followed' : ''}${r.trip.id === selected ? ' on' : ''}`}>
        <button
          className="trip-card"
          onClick={() => (r.stops.length ? select(r.trip.id) : go({ name: 'trip', id: r.trip.id }))}
          aria-pressed={r.trip.id === selected}
          aria-label={[r.trip.name, follow ? (follow.by ? `viaggio di ${follow.by}` : 'viaggio seguito') : '', r.stops.length ? fmtRange(r.stops[0].first, r.stops[r.stops.length - 1].first) : 'ancora nessuna foto', r.stops.length ? `${r.photos} foto` : ''].filter(Boolean).join(', ')}
        >
          <div className="trip-head">
            <span className="label">
              <span className="dot" style={{ background: r.trip.color }} />
              {follow ? (follow.by ? `👁 Viaggio di ${follow.by}` : '👁 Viaggio seguito') : r.trip.kind === 'lavoro' ? '💼 Lavoro' : 'Piacere'}
              {r.stops.length ? ` · ${r.stops[0].first.slice(0, 4)}` : ''}
              {(r.share?.role === 'member' && !r.share.ended) || r.share?.team ? ' · 👥 Insieme' : r.share?.role === 'owner' ? ' · 📡 In diretta' : ''}
            </span>
            {follow && !follow.ended && live(r) ? (
              <span className="live-badge">in viaggio adesso</span>
            ) : follow && !follow.ended && fresh(r) ? (
              <span className="live-badge news">novità</span>
            ) : (
              r.countries.length > 0 && <span className="label soft">{r.countries.join(' · ')}</span>
            )}
          </div>
          <div className="trip-main">
            <h3>{r.trip.name}</h3>
            {r.cover ? (
              <img className="cover" src={thumbUrl(r.cover)} alt="" />
            ) : (
              <div className="cover" style={{ display: 'grid', placeItems: 'center', color: 'var(--muted)' }}>
                <IconPhotos />
              </div>
            )}
          </div>
          {/* La perforazione del biglietto, con le due tacche ai lati, come sul sito di Greta. */}
          <div className="perf" aria-hidden="true" />
          {r.stops.length ? (
            <div className="facts">
              <div>
                <span className="label soft">Date</span>
                <b>{fmtRange(r.stops[0].first, r.stops[r.stops.length - 1].first)}</b>
              </div>
              <div>
                <span className="label soft">Giorni</span>
                <b>{daySpan(r.stops[0].first, r.stops[r.stops.length - 1].first)}</b>
              </div>
              <div>
                <span className="label soft">Foto</span>
                <b>{r.photos}</b>
              </div>
            </div>
          ) : (
            <span className="meta">{follow ? 'Ancora nessuna foto' : 'Ancora nessuna foto. Tocca per aggiungerle.'}</span>
          )}
          {follow && (
            <span className="meta follow-meta">
              {follow.ended ? 'Non è più condiviso. Ora c\'è solo su questo telefono, tienilo nel backup.' : follow.at ? `Aggiornato ${fmtStamp(follow.at)}` : 'In attesa del primo aggiornamento'}
            </span>
          )}
        </button>
        {r.trip.id === selected && (
          <button className="btn open-trip" onClick={() => go({ name: 'trip', id: r.trip.id })}>
            Apri il viaggio →
          </button>
        )}
      </div>
    )
  }

  // Con un viaggio scelto, spazio sotto l'ultimo elenco: anche l'ultima scheda deve poter salire fin sotto la mappa.
  const followedSection = followed.length > 0 && (
    <>
      <div className="section-head">
        {sectionTitle('follow', 'Viaggi che segui', followed.length)}
        <button className="small-link" onClick={() => setFollowing('')}>+ Segui</button>
      </div>
      {!closed.includes('follow') && <div className={`trips${selected && !followFirst ? ' room' : ''}`}>{followed.map(card)}</div>}
    </>
  )

  return (
    <div className="page">
      <div className="bar">
        <h1 className="brand">MyTrip</h1>
        <button className="icon-btn" onClick={() => go({ name: 'settings' })} aria-label="Impostazioni">
          <IconGear />
        </button>
      </div>
      {ownRows.length > 0 && (
        <p className="subtitle">
          {plural(rows.length, 'viaggio', 'viaggi')} · {plural(new Set(rows.flatMap((r) => r.countries)).size, 'paese', 'paesi')} ·{' '}
          {/* Giorni di calendario di tutti i viaggi, come i «Giorni» delle schede. */}
          {plural(
            rows.reduce((n, r) => n + (r.stops.length ? daySpan(r.stops[0].first, r.stops[r.stops.length - 1].first) : 0), 0),
            'giorno in viaggio',
            'giorni in viaggio',
          )}
        </p>
      )}

      {ownRows.length > 0 && (
        <div className="shortcuts">
          <button onClick={() => go({ name: 'countries' })}>
            <IconGlobe /> Paesi
          </button>
          <button onClick={() => go({ name: 'meals' })}>
            <span aria-hidden="true">🍽️</span> Locali
          </button>
          <button onClick={() => go({ name: 'lodgings' })}>
            <span aria-hidden="true">🛏</span> Alloggi
          </button>
          <button onClick={() => go({ name: 'stars' })}>
            <IconStar /> Speciali
          </button>
          <button onClick={() => go({ name: 'search' })}>
            <IconSearch /> Cerca
          </button>
        </div>
      )}

      {due && (
        // Una riga sola, non la prima cosa che si vede (revisione, U14).
        <div className="backup-line" role="status">
          <span>{backup.at ? `Ultimo backup ${describeBackupAge(backup)}` : 'Backup mai fatto'}</span>
          <button className="small-link" disabled={backingUp} onClick={() => void doBackup()}>
            Fai il backup
          </button>
          <button className="small-link muted" onClick={snoozeBackup}>
            Più tardi
          </button>
          {endedNote && <p>{endedNote}</p>}
        </div>
      )}

      {pins.length > 0 && (
        <div className="home-map">
        <MapView
          pins={pins}
          lines={lines}
          fitKey={fitKey}
          onPin={(id) => {
            const [tripId, stopId] = id.split('|')
            // In anteprima un puntatore apre quella tappa; sulla mappa di tutti i viaggi, seleziona il viaggio.
            if (preview) go({ name: 'trip', id: tripId, stop: stopId })
            else select(tripId)
          }}
        >
          {preview && (
            <button className="map-chip" onClick={() => setSelected(undefined)}>
              <span className="dot" style={{ background: preview.trip.color }} />
              {preview.trip.name} <span className="map-chip-x">✕ tutti</span>
            </button>
          )}
        </MapView>
        </div>
      )}

      {allRows.length === 0 && (
        <div className="empty-state">
          <h2>Il primo viaggio</h2>
          <p>Crea un viaggio e aggiungi le foto dalla galleria: data e luogo di ogni scatto diventano tappe sulla mappa.</p>
          <button className="btn" onClick={() => setCreating(true)}>
            <IconPlus /> Nuovo viaggio
          </button>
          <button className="btn ghost" style={{ marginTop: 10 }} onClick={() => setFollowing('')}>
            Segui un viaggio
          </button>
        </div>
      )}

      {followFirst && followedSection}

      {allRows.length > 0 && (
        // «Nuovo viaggio» accanto al titolo e non fisso sullo schermo: copriva
        // «Apri il viaggio» dell'anteprima. Un viaggio nuovo si crea appena
        // aperta l'app, non dopo aver scorso l'elenco (scelta dell'utente, 27/10/2026).
        // Chi ha solo viaggi seguiti vede un invito più discreto.
        <div className="section-head">
          {sectionTitle('own', 'I miei viaggi', ownRows.length)}
          <button className={ownRows.length ? 'btn small-btn' : 'btn ghost small-btn'} onClick={() => setCreating(true)}>
            <IconPlus /> {ownRows.length ? 'Nuovo viaggio' : 'Crea un tuo viaggio'}
          </button>
        </div>
      )}

      {mixed && !closed.includes('own') && (
        <div className="segmented" role="radiogroup" aria-label="Quali viaggi">
          {KIND_FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              role="radio"
              aria-checked={activeKind === f.key}
              className={activeKind === f.key ? 'on' : ''}
              onClick={() => {
                chooseKind(f.key)
                setSelected(undefined)
              }}
            >
              {f.label}
            </button>
          ))}
        </div>
      )}

      {!closed.includes('own') && <div className={`trips${selected && (followFirst || !followed.length) ? ' room' : ''}`}>{rows.map(card)}</div>}

      {!followFirst && followedSection}

      {/* Solo «torna in cima», senza giorni (richiesta dell'utente). */}
      {/* Spazio per il pulsante «torna in cima», che altrimenti copre l'ultima scheda (revisione, U6). */}
      <div className="day-nav-room" aria-hidden="true" />
      <DayNav days={0} />

      {creating && (
        <Sheet onClose={() => setCreating(false)}>
          <h2>Nuovo viaggio</h2>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault()
              void create()
            }}
          >
            <input className="field" autoFocus aria-label="Nome del viaggio" placeholder="Es. Giappone 2026" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
            <KindPicker value={kind} onChange={setKind} />
            <button className="btn" type="submit" disabled={!name.trim()}>
              Crea
            </button>
          </form>
          <button
            className="small-link"
            style={{ marginTop: 14 }}
            onClick={() => {
              setCreating(false)
              setFollowing('')
            }}
          >
            Hai ricevuto un link? Segui un viaggio
          </button>
        </Sheet>
      )}

      {following !== undefined && (
        <FollowSheet
          initial={following}
          onClose={() => {
            setFollowing(undefined)
            if (follow !== undefined) go({ name: 'home' })
          }}
          onFollowed={(id) => {
            setFollowing(undefined)
            go({ name: 'trip', id })
          }}
        />
      )}
    </div>
  )
}

import { useEffect, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { db, type Trip } from './db'
import { fmtStamp } from './format'
import Sheet from './Sheet'
import { cancelInvites, canInvite, createLink, dropLink, exclude, finishTrip, followLink, handOver, invite, MAX_TEAM, setRole, startSharing, stopSharing, teamInfo, useSyncStatus, type TeamInfo } from './sync'
import { QrCode } from './Qr'

/**
 * «Condividi in diretta» (menu ⋯ del viaggio): chi riceve il link segue il
 * viaggio in sola lettura e vede le novità man mano. Vedi sync.ts.
 */
export default function ShareSheet({ trip, onClose, leaving, swap }: { trip: Trip; onClose: () => void; leaving?: boolean; swap?: boolean }) {
  const share = useLiveQuery(() => db.shares.get(trip.id), [trip.id])
  const status = useSyncStatus(trip.id)
  const [working, setWorking] = useState(false)
  const [msg, setMsg] = useState<string>()
  const [confirmStop, setConfirmStop] = useState(false)
  const [showQr, setShowQr] = useState(false)

  async function run(job: () => Promise<void>) {
    setWorking(true)
    setMsg(undefined)
    try {
      await job()
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setWorking(false)
    }
  }

  async function sendLink() {
    if (!share) return
    const url = followLink(share)
    try {
      if (navigator.share) await navigator.share({ title: trip.name, text: `Segui il mio viaggio «${trip.name}» su MyTrip`, url })
      else {
        await navigator.clipboard.writeText(url)
        setMsg('Link copiato negli appunti.')
      }
    } catch {
      // Condivisione annullata: niente da dire.
    }
  }

  async function copyLink() {
    if (!share) return
    await navigator.clipboard.writeText(followLink(share)).then(
      () => setMsg('Link copiato negli appunti.'),
      () => setMsg('Non riesco a copiare: usa «Invia il link».'),
    )
  }

  const progress = status.total ? (
    <>
      <div className="progress">
        <div style={{ width: `${((status.done ?? 0) / status.total) * 100}%` }} />
      </div>
      <p className="small">Carico le foto: {status.done} di {status.total}</p>
    </>
  ) : status.busy || working ? (
    <div className="progress">
      <div className="indeterminate" />
    </div>
  ) : null

  // Prima condivisione in corso: la riga c'è già, ma il viaggio non è ancora tutto sul server.
  const ready = share?.role === 'owner' && share.v

  // Entrato con un invito: solo chi c'è (e gli inviti, se ha la modifica).
  if (share?.role === 'member')
    return (
      <Sheet onClose={onClose} leaving={leaving} swap={swap}>
        <h2>Viaggio insieme</h2>
        {share.error && <div className="note-box warm" style={{ marginTop: 10 }}>⚠️ {share.error}</div>}
        <Team trip={trip} />
      </Sheet>
    )

  return (
    <Sheet onClose={onClose} leaving={leaving} swap={swap} locked={working}>
      <h2>Condividi in diretta</h2>
      {!ready ? (
        <>
          <p className="small">
            Chi riceve il link vede questo viaggio e le foto che aggiungi mentre sei in viaggio. Non può modificare il viaggio.
          </p>
          <p className="small">
            Tutto viene cifrato su questo telefono prima di partire. Il server conserva solo dati non leggibili, e la chiave sta nel link.
          </p>
          {progress}
          <div className="stack">
            <button className="btn" disabled={working} onClick={() => void run(() => startSharing(trip.id))}>
              {working ? 'Preparo il viaggio…' : share?.role === 'owner' ? 'Riprova' : 'Inizia a condividere'}
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="note-box" style={{ marginTop: 10 }}>
            {share.error ? (
              <>⚠️ {share.error}</>
            ) : share.finished ? (
              <>Viaggio chiuso · resta da guardare</>
            ) : status.busy ? (
              'Carico le novità…'
            ) : (
              <>📡 In diretta · aggiornato {share.at ? fmtStamp(share.at) : ''}</>
            )}
            {(() => {
              // Foto rifiutate dal server perché troppo pesanti (sync.ts).
              const n = Object.values(share.sent ?? {}).filter((size) => size < 0).length
              return n > 0 && <p className="small" style={{ margin: '6px 0 0' }}>{n === 1 ? '1 foto non si può condividere perché è troppo pesante.' : `${n} foto non si possono condividere perché sono troppo pesanti.`}</p>
            })()}
          </div>
          {progress}
          <h3>Chi segue</h3>
          <div className="stack">
            <button className="btn" onClick={() => void sendLink()}>Invia il link</button>
            <button className="btn ghost" onClick={() => void copyLink()}>Copia il link</button>
            <button className="btn ghost" onClick={() => setShowQr(!showQr)}>{showQr ? 'Nascondi il QR code' : 'Mostra il QR code'}</button>
          </div>
          {showQr && (
            <div className="qr-box">
              <QrCode text={followLink(share)} />
              <p className="small">Chi segue lo inquadra da MyTrip: «Segui un viaggio» › «Inquadra il QR code». Vale quanto il link: mostralo solo a chi vuoi.</p>
            </div>
          )}
          <p className="small">
            Le novità si aggiornano da sole con l'app aperta, qualche secondo dopo ogni modifica. Senza connessione restano in coda e partono appena torna.
          </p>
          <p className="small">
            Chi ha il link può seguire il tuo viaggio, mandalo a chi vuoi. Se finisce a qualcuno di troppo, smetti di condividere e ricomincia così il link nuovo sarà diverso.
          </p>
          <Team trip={trip} />
          {!confirmStop ? (
            <button className="btn danger" onClick={() => setConfirmStop(true)}>Smetti di condividere</button>
          ) : (
            <div className="stack">
              <p className="small" style={{ margin: 0 }}>
                {share.team
                  ? 'Il viaggio si cancella dal server. Chi viaggia con te e chi lo segue non ricevono più novità, ma tengono ciò che hanno già. Sul tuo telefono non cambia niente.'
                  : 'Il viaggio si cancella dal server e chi lo segue non riceve più novità, ma tiene ciò che ha già visto. Sul tuo telefono non cambia niente.'}
              </p>
              <button className="btn danger" disabled={working} onClick={() => void run(async () => { await stopSharing(trip.id); onClose() })}>
                Smetti di condividere
              </button>
              <button className="btn ghost" onClick={() => setConfirmStop(false)}>Annulla</button>
            </div>
          )}
        </>
      )}
      {msg && <p className="small" role="status">{msg}</p>}
    </Sheet>
  )
}

/**
 * VIAGGIA INSIEME (fase 3): chi c'è, e gli inviti. Un invito per persona, che
 * vale una volta sola e 7 giorni. Il link dell'invito porta un segreto in più
 * di quello per chi segue (sync.ts, `invite`).
 */
function Team({ trip }: { trip: Trip }) {
  const share = useLiveQuery(() => db.shares.get(trip.id), [trip.id])
  const [info, setInfo] = useState<TeamInfo>()
  const [link, setLink] = useState<string>()
  const [working, setWorking] = useState(false)
  const [msg, setMsg] = useState<string>()
  const [round, setRound] = useState(0)
  const [pick, setPick] = useState<string>()
  const [ask, setAsk] = useState<'passa' | 'escludi'>()
  const [follow, setFollow] = useState<string>()
  const [qr, setQr] = useState(false)
  const [stop, setStop] = useState<string>()
  const [end, setEnd] = useState(false)
  useEffect(() => {
    let alive = true
    teamInfo(trip.id).then(
      (x) => alive && setInfo(x),
      () => alive && setMsg("Serve la connessione per vedere chi c'è nel viaggio."),
    )
    return () => {
      alive = false
    }
  }, [trip.id, round])

  async function run(job: () => Promise<void>) {
    setWorking(true)
    setMsg(undefined)
    try {
      await job()
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setWorking(false)
      setRound((n) => n + 1)
    }
  }

  async function send() {
    if (!link) return
    try {
      if (navigator.share) await navigator.share({ title: trip.name, text: `Vieni nel viaggio «${trip.name}» su MyTrip`, url: link })
      else {
        await navigator.clipboard.writeText(link)
        setMsg('Link copiato negli appunti.')
      }
    } catch {
      // Condivisione annullata: niente da dire.
    }
  }

  const may = canInvite(share)
  const full = info && info.people.length + info.pending >= MAX_TEAM
  const mine = Object.keys(share?.invites ?? {}).length
  const nameOf = (p: TeamInfo['people'][number]) => (p.me ? `${p.name ?? 'Tu'} (tu)` : (p.name ?? 'Qualcuno senza nome'))
  // Fase 4: il creatore dà e toglie la modifica, esclude, passa il suo ruolo.
  // Fase 6: chiuso dal creatore, da qui niente comandi.
  const finished = !!share?.finished
  const boss = share?.role === 'owner' && !finished
  const together = !!info && info.people.length > 1
  const picked = info?.people.find((p) => p.mid === pick && !p.me)

  // Fase 5: chi è entrato con un invito crea i SUOI link per chi segue, e interrompe solo quelli.
  const ownLinks = share?.role === 'member' && !!info && !finished
  const followers = info?.followers ?? 0

  async function sendFollow() {
    if (!follow) return
    try {
      if (navigator.share) await navigator.share({ title: trip.name, text: `Segui il viaggio «${trip.name}» su MyTrip`, url: follow })
      else {
        await navigator.clipboard.writeText(follow)
        setMsg('Link copiato negli appunti.')
      }
    } catch {
      // Condivisione annullata: niente da dire.
    }
  }

  return (
    <>
      {ownLinks && (
        <>
          <h3>Chi segue</h3>
          <p className="small">Crea un link per chi segue il viaggio da casa. Vede il viaggio e le foto di tutti, ma non può modificare niente.</p>
          {follow ? (
            <div className="stack">
              <button className="btn" onClick={() => void sendFollow()}>Invia il link</button>
              <button className="btn ghost" onClick={() => void navigator.clipboard.writeText(follow).then(() => setMsg('Link copiato negli appunti.'), () => setMsg('Non riesco a copiare: usa «Invia il link».'))}>Copia il link</button>
              <button className="btn ghost" onClick={() => setQr(!qr)}>{qr ? 'Nascondi il QR code' : 'Mostra il QR code'}</button>
              {qr && (
                <div className="qr-box">
                  <QrCode text={follow} />
                  <p className="small">Chi segue lo inquadra da MyTrip: «Segui un viaggio» › «Inquadra il QR code». Vale quanto il link: mostralo solo a chi vuoi.</p>
                </div>
              )}
              <button className="btn ghost" onClick={() => { setFollow(undefined); setQr(false) }}>Fatto</button>
              <p className="small" style={{ margin: 0 }}>Chi ha il link può seguire il viaggio, mandalo a chi vuoi. Se finisce a qualcuno di troppo, interrompilo e creane uno nuovo.</p>
            </div>
          ) : (
            <>
              {info.links.length > 0 && (
                <div className="list" style={{ marginBottom: 10 }}>
                  {info.links.map((l) => (
                    <div key={l.a}>
                      <span>
                        Link creato {fmtStamp(l.at)}
                        <br />
                        <span className="small">{l.n === 0 ? 'Ancora nessuno lo segue' : l.n === 1 ? '1 persona lo segue' : `${l.n} persone lo seguono`}</span>
                      </span>
                      <button className="btn ghost small-btn" style={{ width: 'auto' }} onClick={() => setStop(stop === l.a ? undefined : l.a)}>
                        {stop === l.a ? 'Annulla' : 'Interrompi'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {stop ? (
                <div className="stack">
                  <p className="small" style={{ margin: 0 }}>Chi usa questo link non riceve più novità, ma tiene ciò che ha già visto. Gli altri link non cambiano.</p>
                  <button className="btn danger" disabled={working} onClick={() => void run(async () => { await dropLink(trip.id, stop); setStop(undefined) })}>Interrompi il link</button>
                </div>
              ) : (
                <div className="stack">
                  <button className="btn" disabled={working} onClick={() => void run(async () => setFollow(await createLink(trip.id)))}>
                    {working ? 'Preparo il link…' : 'Crea un link per chi segue'}
                  </button>
                </div>
              )}
            </>
          )}
        </>
      )}
      <h3>Viaggia insieme</h3>
      {finished && (
        <div className="note-box" style={{ marginBottom: 10 }}>
          Il viaggio è chiuso, da qui solo da guardare.
          {info && info.missing > 0 && (
            <p className="small" style={{ margin: '6px 0 0' }}>
              {info.missing === 1 ? '1 persona deve' : `${info.missing} persone devono`} ancora ricevere le ultime novità. Poi il viaggio si cancella dal server, al più tardi dopo 60 giorni.
            </p>
          )}
        </div>
      )}
      {may && <p className="small">Invita chi viaggia con te. Potrà aggiungere le sue foto al viaggio e vedere quelle di tutti.</p>}
      {followers > 0 && <p className="small">📡 Seguito da {followers === 1 ? '1 persona' : `${followers} persone`}</p>}
      {info && together && (
        <div className="list" style={{ marginBottom: 10 }}>
          {info.people.map((p) => (
            <div key={p.mid}>
              <span>
                {nameOf(p)}
                <br />
                <span className="small">{p.ruolo === 'creatore' ? 'Ha creato il viaggio' : p.ruolo === 'modifica' ? 'Può modificare tutto' : 'Aggiunge le sue foto'}</span>
              </span>
              {boss && !p.me && (
                <button className="btn ghost small-btn" style={{ width: 'auto' }} onClick={() => { setPick(pick === p.mid ? undefined : p.mid); setAsk(undefined) }}>
                  {pick === p.mid ? 'Chiudi' : 'Cambia'}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {info && info.pending > 0 && <p className="small">{info.pending === 1 ? '1 invito in attesa.' : `${info.pending} inviti in attesa.`}</p>}
      {boss && picked && (
        <div className="stack">
          {!ask ? (
            <>
              <button className="btn" disabled={working} onClick={() => void run(() => setRole(trip.id, picked.mid, picked.ruolo === 'modifica' ? 'base' : 'modifica'))}>
                {picked.ruolo === 'modifica' ? 'Togli la modifica' : 'Dai la modifica'}
              </button>
              <button className="btn ghost" disabled={working} onClick={() => setAsk('passa')}>Passa il ruolo di creatore</button>
              <button className="btn danger" disabled={working} onClick={() => setAsk('escludi')}>Escludi dal viaggio</button>
            </>
          ) : ask === 'passa' ? (
            <>
              <p className="small" style={{ margin: 0 }}>
                {picked.name ?? 'Questa persona'} diventa il creatore del viaggio. Tu resti nel viaggio e puoi ancora modificarlo, ma non dai più la modifica e non escludi nessuno.
              </p>
              <button className="btn" disabled={working} onClick={() => void run(async () => { await handOver(trip.id, picked.mid); setPick(undefined) })}>Passa il ruolo</button>
              <button className="btn ghost" onClick={() => setAsk(undefined)}>Annulla</button>
            </>
          ) : (
            <>
              <p className="small" style={{ margin: 0 }}>
                {picked.name ?? 'Questa persona'} non potrà più aggiungere foto né vedere le novità. Le sue foto restano nel viaggio. Sul suo telefono resta ciò che ha già.
              </p>
              <button className="btn danger" disabled={working} onClick={() => void run(async () => { await exclude(trip.id, picked.mid); setPick(undefined) })}>Escludi dal viaggio</button>
              <button className="btn ghost" onClick={() => setAsk(undefined)}>Annulla</button>
            </>
          )}
        </div>
      )}
      {boss && together && !picked && <p className="small">Chi può modificare cambia anche tappe, locali e foto degli altri, e invita altre persone.</p>}
      {together && !finished && <p className="small">Chi non apre l'app per 30 giorni esce dal viaggio, le sue foto restano.</p>}
      {may && (
        <div className="stack">
          {link ? (
            <>
              <p className="small" style={{ margin: 0 }}>Manda questo link a una persona sola. Vale 7 giorni.</p>
              <button className="btn" onClick={() => void send()}>Invia l'invito</button>
              <button className="btn ghost" onClick={() => void navigator.clipboard.writeText(link).then(() => setMsg('Link copiato negli appunti.'), () => setMsg("Non riesco a copiare: usa «Invia l'invito»."))}>Copia l'invito</button>
              <button className="btn ghost" onClick={() => setLink(undefined)}>Fatto</button>
            </>
          ) : full ? (
            <p className="small" style={{ margin: 0 }}>Nel viaggio ci sono già 10 persone.</p>
          ) : (
            <button className="btn" disabled={working} onClick={() => void run(async () => setLink(await invite(trip.id)))}>
              {working ? "Preparo l'invito…" : 'Invita una persona'}
            </button>
          )}
          {mine > 0 && !link && (
            <button className="btn ghost" disabled={working} onClick={() => void run(() => cancelInvites(trip.id))}>
              {mine === 1 ? 'Annulla il tuo invito in attesa' : 'Annulla i tuoi inviti in attesa'}
            </button>
          )}
        </div>
      )}
      {boss && together && !picked && (
        <div className="stack" style={{ marginTop: 10 }}>
          {!end ? (
            <button className="btn ghost" disabled={working} onClick={() => setEnd(true)}>Chiudi il viaggio</button>
          ) : (
            <>
              <p className="small" style={{ margin: 0 }}>
                Nessuno potrà più aggiungere o cambiare niente nel viaggio condiviso. Chi viaggia con te e chi segue ricevono le ultime novità, poi il viaggio si cancella dal server ma resta sui telefoni.
              </p>
              <button className="btn danger" disabled={working} onClick={() => void run(async () => { await finishTrip(trip.id); setEnd(false) })}>Chiudi il viaggio</button>
              <button className="btn ghost" onClick={() => setEnd(false)}>Annulla</button>
            </>
          )}
        </div>
      )}
      {msg && <p className="small" role="status">{msg}</p>}
    </>
  )
}

import { useCallback, useState } from 'react'
import Sheet from './Sheet'
import { follow, join, parseFollowCode } from './sync'
import { setProfile, useProfile } from './profile'
import { QrScanner } from './Qr'

/**
 * «Segui un viaggio»: si incolla il link ricevuto da chi viaggia. ⚠️ Sull'iPhone
 * il link toccato in WhatsApp si apre in Safari, non nell'app installata (archivi
 * separati, vedi install.ts): per questo si incolla qui. Sul computer il link
 * apre direttamente questo foglio, già compilato.
 * Un link d'invito (viaggi insieme, fase 3) ha un pezzo in più: lo stesso
 * foglio fa entrare nel viaggio. Serve il nome del viaggiatore, che vedono gli
 * altri: se manca si chiede qui.
 */
export default function FollowSheet({ initial, onClose, onFollowed }: { initial?: string; onClose: () => void; onFollowed: (tripId: string) => void }) {
  const [text, setText] = useState(initial ?? '')
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string>()
  const [scanning, setScanning] = useState(false)
  const code = parseFollowCode(text)
  const invited = !!code?.invite
  const me = useProfile().name
  const [name, setName] = useState('')
  const needName = invited && !me
  const onCode = useCallback((t: string) => {
    setScanning(false)
    setText(t)
  }, [])
  const closeScanner = useCallback(() => setScanning(false), [])

  async function start() {
    if (!code) return
    setWorking(true)
    setError(undefined)
    try {
      if (needName) setProfile({ name })
      const tripId = invited ? await join(code) : await follow(code)
      // Il link con la chiave non resta nella cronologia del browser (revisione, S8).
      history.replaceState(null, '', `${location.pathname}${location.search}#/`)
      onFollowed(tripId)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setWorking(false)
    }
  }

  return (
    <Sheet onClose={onClose} locked={working}>
      <h2>{invited ? 'Entra nel viaggio' : 'Segui un viaggio'}</h2>
      <p className="small">
        {invited
          ? 'Incolla il link che hai ricevuto. Potrai aggiungere le tue foto e vedere quelle di tutti.'
          : 'Incolla il link che hai ricevuto. Vedrai il viaggio e le foto nuove man mano che arrivano, potrai solo guardare.'}
      </p>
      <div className="stack">
        <textarea className="field" aria-label="Link del viaggio" placeholder="https://…#/segui/…" value={text} onChange={(e) => setText(e.target.value)} disabled={working} />
        {!text && navigator.clipboard?.readText && (
          <button className="btn ghost" onClick={() => void navigator.clipboard.readText().then(setText, () => {})}>
            Incolla
          </button>
        )}
        {!text && !!navigator.mediaDevices?.getUserMedia && (
          <button className="btn ghost" onClick={() => setScanning(true)}>
            Inquadra il QR code
          </button>
        )}
        {scanning && !text && <QrScanner onCode={onCode} onClose={closeScanner} />}
        {text && !code && <p className="small" style={{ margin: 0 }}>Questo non sembra un link di MyTrip.</p>}
        {needName && (
          <>
            <input className="field" aria-label="Il tuo nome" placeholder="Il tuo nome" value={name} onChange={(e) => setName(e.target.value)} disabled={working} maxLength={40} />
            <p className="small" style={{ margin: 0 }}>Gli altri vedranno le tue foto con questo nome.</p>
          </>
        )}
        {working && (
          <>
            <div className="progress">
              <div className="indeterminate" />
            </div>
            <p className="small" style={{ margin: 0 }}>Scarico il viaggio. Se contiene molte foto potrebbe volerci un po'.</p>
          </>
        )}
        <button className="btn" disabled={!code || working || (needName && !name.trim())} onClick={() => void start()}>
          {invited ? 'Entra nel viaggio' : 'Segui'}
        </button>
      </div>
      {error && <p className="note-box warm" style={{ marginTop: 12 }}>{error}</p>}
    </Sheet>
  )
}

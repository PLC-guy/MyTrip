import { registerSW } from 'virtual:pwa-register'
import { unregisterEverything } from './reloadGuard'
import { sheetsOpen } from './Sheet'

/**
 * AGGIORNAMENTO AUTOMATICO
 *
 * Obiettivo: non dover mai cancellare e reinstallare l'app (cancellarla
 * cancella i viaggi). Ogni versione pubblicata arriva da sola.
 *
 * Quando c'è una versione nuova si applica SOLO in un momento sicuro, perché
 * applicarla vuol dire ricaricare la pagina:
 *  - nei primi secondi dopo l'apertura, prima che si inizi a usare l'app;
 *  - al rientro dell'app in primo piano (sullo schermo c'era altro);
 *  - mai durante un import di foto: si aspetta che finisca;
 *  - mai con un foglio aperto (revisione di robustezza R4, 2/11/2026): diario,
 *    nota della tappa, scelta delle foto, ripristino. Si scrive il diario, si
 *    passa a Foto e si torna: la ricarica faceva sparire il testo non salvato.
 * Fuori da questi momenti compare solo un avviso da toccare, per non far
 * sparire a metà una nota che si sta scrivendo.
 *
 * ⚠️ Il browser cerca versioni nuove solo quando si naviga, e una PWA aperta
 * per giorni non naviga mai: il controllo si chiede a mano all'avvio, al
 * rientro in primo piano e ogni ora.
 */

const AVVIO_MS = 12_000
const INTERVALLO_MS = 60 * 60 * 1000
const ATTESA_MS = 4000

const startedAt = Date.now()
let pending = false
let busy = 0
let showBanner: () => void = () => {}

/**
 * Durante un import, un backup, un ripristino o un invio della condivisione
 * l'app non deve ricaricarsi. Un contatore: due lavori insieme (un invio
 * durante un import) non si annullano a vicenda. Ogni `true` vuole il suo `false`.
 */
export function setBusy(value: boolean): void {
  busy = Math.max(0, busy + (value ? 1 : -1))
  if (!busy && pending) showBanner()
}

function tryApply(momento: 'arrivo' | 'rientro'): void {
  if (busy) return
  if (sheetsOpen() > 0) {
    showBanner()
    return
  }
  if (momento === 'rientro' || Date.now() - startedAt < AVVIO_MS) void applyUpdate()
  else showBanner()
}

export function startAutoUpdate(onBanner: () => void): void {
  showBanner = onBanner
  if (!('serviceWorker' in navigator)) return
  registerSW({
    immediate: true,
    onNeedRefresh() {
      pending = true
      tryApply('arrivo')
    },
    onRegisteredSW(_url, registration) {
      if (!registration) return
      // Senza rete il controllo fallisce: si riproverà al rientro successivo.
      const check = () => void registration.update().catch(() => {})
      check()
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) return
        if (pending) tryApply('rientro')
        else check()
      })
      window.setInterval(check, INTERVALLO_MS)
    },
  })
}

/**
 * Attiva la versione in attesa e ricarica.
 *
 * Si parla direttamente col service worker: gli si chiede di prendere il posto
 * del vecchio e si ricarica quando il passaggio è avvenuto. Se entro pochi
 * secondi non succede (capita su iOS) si toglie di mezzo il worker e si
 * ricarica dalla rete. I viaggi, in IndexedDB, non si toccano in nessun caso.
 */
export async function applyUpdate(): Promise<void> {
  if (!('serviceWorker' in navigator)) {
    location.reload()
    return
  }
  const registration = await navigator.serviceWorker.getRegistration()
  const waiting = registration?.waiting
  if (!waiting) {
    // ⚠️ Niente in attesa (revisione del 15/11/2026, N1): di solito la versione
    // nuova ha già preso il posto, in ritardo rispetto ai 4 secondi qui sotto.
    // I suoi file sono già salvati: basta ricaricare, e funziona anche senza
    // rete. Prima si ripartiva dalla rete, e in aereo l'app non si apriva più.
    if (navigator.serviceWorker.controller) location.reload()
    else if (await reachable()) await forceUpdate()
    else showBanner()
    return
  }

  let done = false
  navigator.serviceWorker.addEventListener(
    'controllerchange',
    () => {
      if (!done) {
        done = true
        location.reload()
        return
      }
      // Cambio arrivato dopo l'attesa: si ricarica subito solo se sullo schermo
      // c'è altro. Altrimenti lo fa il prossimo rientro, o il tocco sull'avviso.
      if (document.hidden && !busy && sheetsOpen() === 0) location.reload()
    },
    { once: true },
  )
  waiting.postMessage({ type: 'SKIP_WAITING' })
  window.setTimeout(() => {
    if (done) return
    done = true
    // ⚠️ Senza rete NON si riparte dalla rete (revisione di robustezza R5): la
    // pagina non si caricherebbe più finché la rete non torna. Resta la
    // versione di adesso, si riprova al prossimo rientro.
    void reachable().then((ok) => (ok ? forceUpdate() : showBanner()))
  }, ATTESA_MS)
}

/**
 * C'è davvero la rete? `navigator.onLine` su iPhone è vero anche con un Wi-Fi
 * senza internet (albergo, aereo). Si chiede un file dell'app che non sta fra
 * quelli salvati: risponde solo il sito vero.
 */
async function reachable(): Promise<boolean> {
  if (!navigator.onLine) return false
  // `AbortSignal.timeout` manca sotto iOS 16: l'attesa massima si fa a mano.
  const stop = new AbortController()
  const timer = window.setTimeout(() => stop.abort(), ATTESA_MS)
  try {
    const r = await fetch(`${import.meta.env.BASE_URL}sw.js`, { method: 'HEAD', cache: 'no-store', signal: stop.signal })
    return r.ok
  } catch {
    return false
  } finally {
    window.clearTimeout(timer)
  }
}

/**
 * Riparte dalla rete con l'ultima versione pubblicata.
 * ⚠️ Prima si deregistra il worker, POI si svuotano le cache: al contrario il
 * worker resterebbe vivo su una cache vuota e potrebbe innescare un ciclo.
 */
export async function forceUpdate(): Promise<void> {
  await unregisterEverything()
  location.reload()
}

/**
 * «Cerca aggiornamenti» in Impostazioni (richiesta dell'utente, 2/11/2026: il
 * vecchio «Ricarica l'ultima versione» ripartiva sempre, senza dire niente, e
 * riscaricava tutta l'app anche quando era già aggiornata).
 * Chiede al service worker se c'è una versione nuova e aspetta che si scarichi:
 * 'nuova' → la si applica con `applyUpdate`; 'aggiornata' → niente da fare.
 */
export type UpdateCheck = 'nuova' | 'aggiornata' | 'offline' | 'errore'
const UPDATED_KEY = 'mytrip:updated-from'

export async function checkForUpdate(): Promise<UpdateCheck> {
  if (!navigator.onLine) return 'offline'
  if (!('serviceWorker' in navigator)) return 'aggiornata'
  try {
    const registration = await navigator.serviceWorker.getRegistration()
    if (!registration) return 'aggiornata'
    if (registration.waiting) return 'nuova'
    await registration.update()
    const worker = registration.installing
    if (!worker) return registration.waiting ? 'nuova' : 'aggiornata'
    // Si aspetta che la versione nuova finisca di scaricarsi (al massimo 60 s).
    const ok = await new Promise<boolean>((resolve) => {
      const timer = window.setTimeout(() => resolve(false), 60_000)
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed') { window.clearTimeout(timer); resolve(true) }
        if (worker.state === 'redundant') { window.clearTimeout(timer); resolve(false) }
      })
    })
    return ok ? 'nuova' : 'errore'
  } catch {
    return 'errore'
  }
}

/** Applica la versione trovata e ricorda da quale si partiva, per dirlo dopo il ricaricamento. */
export function installUpdate(): void {
  try {
    sessionStorage.setItem(UPDATED_KEY, __VERSION__)
  } catch {
    // Senza memoria: dopo il ricaricamento non si dirà «aggiornata».
  }
  void applyUpdate()
}

/** Dopo un aggiornamento chiesto in Impostazioni: la versione di prima, una volta sola. */
export function takeUpdatedFrom(): string | undefined {
  try {
    const from = sessionStorage.getItem(UPDATED_KEY) ?? undefined
    sessionStorage.removeItem(UPDATED_KEY)
    return from && from !== __VERSION__ ? from : undefined
  } catch {
    return undefined
  }
}

export const versionLabel = () => `${__VERSION__} · ${__COMMIT__}`

const BUILT = new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })
export const buildLabel = () => BUILT.format(new Date(__BUILD_TIME__))

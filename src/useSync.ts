import { useCallback, useRef, useState } from 'react'
import { ApiError, errorText, isUnauthorized, syncMail } from './api'

export interface Sync {
  running: boolean
  /** Correos revisados en la sincronización en curso (o en la última). */
  scanned: number
  /** Facturas nuevas guardadas en la sincronización en curso (o en la última). */
  imported: number
  error: string
  /** Aumenta cada vez que termina una sincronización: sirve para recargar datos. */
  version: number
  start: () => void
}

/** Veces que se reintenta una página cuando el correo o la red fallan. */
const RETRIES = 2

/** Fallos pasajeros: sin red, o el proveedor de correo tardó o no respondió. */
const isTemporary = (err: unknown) =>
  err instanceof ApiError && [0, 429, 502, 503, 504].includes(err.status)

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Pide una página; si el fallo es pasajero, la vuelve a pedir. */
async function syncPage(token: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await syncMail(token)
    } catch (err) {
      if (attempt >= RETRIES || !isTemporary(err)) throw err
      await wait(1500 * (attempt + 1))
    }
  }
}

/**
 * Trae los correos con DTE y los guarda en la base de datos (las facturas y
 * los correos en MongoDB, los adjuntos en el bucket). El backend revisa una
 * página por llamada; aquí se repite hasta terminar. Lo ya guardado se salta,
 * así que repetir una página o volver a empezar no duplica nada.
 */
export function useSync(onSessionLost: () => void): Sync {
  const [state, setState] = useState({
    running: false,
    scanned: 0,
    imported: 0,
    error: '',
    version: 0,
  })
  const busy = useRef(false)

  const start = useCallback(async () => {
    if (busy.current) return
    busy.current = true
    setState((s) => ({ ...s, running: true, scanned: 0, imported: 0, error: '' }))

    let error = ''
    try {
      let token = ''
      // Tope de seguridad: 1000 páginas son 10 000 correos
      for (let page = 0; page < 1000; page++) {
        const result = await syncPage(token)
        setState((s) => ({
          ...s,
          scanned: s.scanned + result.scanned,
          imported: s.imported + result.imported,
        }))
        if (result.done || !result.nextPageToken) break
        token = result.nextPageToken
      }
    } catch (err) {
      if (isUnauthorized(err)) onSessionLost()
      else error = errorText(err)
    } finally {
      busy.current = false
      setState((s) => ({ ...s, running: false, error, version: s.version + 1 }))
    }
  }, [onSessionLost])

  return { ...state, start }
}

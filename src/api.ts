// Cliente del servicio Go (SMPT-DTE). Las rutas son relativas: en desarrollo
// Vite las reenvía al backend (ver vite.config.ts).
const BASE = '/api/v1/mail'

/** Navegar aquí inicia el login con Google (el backend redirige). */
export const LOGIN_URL = `${BASE}/auth`

/**
 * `yahoo` es Yahoo con un clic (OAuth); `imap` cubre Yahoo con contraseña de
 * aplicación, iCloud, AOL, Zoho y cualquier otro correo con IMAP.
 */
export type Provider = 'gmail' | 'outlook' | 'yahoo' | 'imap'

/** Dirección que inicia el login con Google, Microsoft o Yahoo (el backend redirige). */
export const loginUrl = (provider: Provider) => `${BASE}/auth?provider=${provider}`

export interface Me {
  id: string
  email: string
  /** De dónde viene el correo de esta sesión. */
  provider?: Provider
  /** Con IMAP, el servicio de la cuenta ("Yahoo Mail", "iCloud Mail", ...). */
  service?: string
}

export interface MessageSummary {
  id: string
  threadId: string
  from: string
  subject: string
  date: string
  /** Primeras palabras del correo (solo en la lista). */
  snippet?: string
  /** El correo aún no se ha leído (solo en la lista). */
  unread?: boolean
}

export interface Attachment {
  index: number
  filename: string
  contentType: string
  size: number
}

export interface MessageDetail extends MessageSummary {
  to: string
  text: string
  /** Versión HTML del correo; vacío si el correo solo trae texto. */
  html?: string
  /** Archivos adjuntos (el .json, el .pdf, ...). */
  attachments?: Attachment[]
  /** El correo se leyó de la base de datos (ya sincronizado), no del buzón. */
  synced?: boolean
}

export interface MessagePage {
  messages: MessageSummary[]
  nextPageToken?: string
}

export type Json = Record<string, unknown>

export interface Dte {
  identificacion: {
    version: number
    ambiente: string
    tipoDte: string
    numeroControl: string
    codigoGeneracion: string
    fecEmi: string
    horEmi: string
    tipoMoneda: string
  }
  emisor: { nit: string; nrc: string; nombre: string }
  receptor: Json | null
  cuerpoDocumento: Json[] | null
  resumen: Json | null
  selloRecibido: string
}

export class ApiError extends Error {
  status: number
  code: string
  /** Texto extra del servidor de correo (por ejemplo, por qué rechazó el login). */
  detail: string

  constructor(status: number, code: string, detail = '') {
    super(code)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.detail = detail
  }
}

async function send<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
      ...init,
    })
  } catch {
    throw new ApiError(0, 'network_error')
  }

  if (res.status === 204) return undefined as T

  // El backend responde los errores como {"error": "codigo"}
  const body: unknown = await res.json().catch(() => null)
  if (!res.ok) {
    const code =
      body && typeof body === 'object' && 'error' in body
        ? String(body.error)
        : res.status >= 500
          ? 'service_unavailable'
          : `http_${res.status}`
    const detail =
      body && typeof body === 'object' && 'detail' in body ? String(body.detail) : ''
    throw new ApiError(res.status, code, detail)
  }
  if (body === null) throw new ApiError(res.status, 'service_unavailable')
  return body as T
}

const request = <T>(path: string, init?: RequestInit) => send<T>(BASE + path, init)

/** Con qué proveedores se puede iniciar sesión en este servidor. */
export const getProviders = () =>
  request<{ providers: Provider[] }>('/providers').then((data) => data.providers)

export const getMe = () => request<Me>('/me')

/**
 * Inicia sesión con correo y contraseña de aplicación (Yahoo, iCloud y otros
 * por IMAP). `server` es opcional: "imap.midominio.com" o con ":993".
 */
export const passwordLogin = (email: string, password: string, server = '') =>
  request<Me>('/imap/session', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, server }),
  })

export const logout = () => request<void>('/session', { method: 'DELETE' })

/** Los correos ya sincronizados se sirven desde la base de datos. */
const SYNCED = '/synced'
/** Marca los tokens de página de la lista sincronizada (son un desplazamiento). */
const SYNCED_TOKEN = 'db:'

const isNotFound = (err: unknown) => err instanceof ApiError && err.status === 404

/** Una página de los correos con factura guardados en la base de datos. */
async function listSynced(limit: number, offset: number): Promise<MessagePage> {
  const page = await request<{ messages: MessageSummary[] | null; total: number }>(
    `${SYNCED}?limit=${limit}&offset=${offset}`,
  )
  const messages = page.messages ?? []
  const next = offset + messages.length
  return {
    messages,
    nextPageToken: messages.length > 0 && next < page.total ? `${SYNCED_TOKEN}${next}` : '',
  }
}

/**
 * Lista correos. Con `stored` (la vista de facturas sin búsqueda ni filtros)
 * se leen de la base de datos, que no depende de que el correo responda; si
 * todavía no hay nada sincronizado, o para buscar, se consulta el buzón.
 */
export async function listMessages(opts: {
  q?: string
  limit?: number
  pageToken?: string
  stored?: boolean
}) {
  const limit = opts.limit ?? 10
  if (opts.pageToken?.startsWith(SYNCED_TOKEN)) {
    return listSynced(limit, Number(opts.pageToken.slice(SYNCED_TOKEN.length)) || 0)
  }
  if (opts.stored && !opts.pageToken) {
    // Si la base de datos falla o está vacía, se sigue con el buzón.
    const page = await listSynced(limit, 0).catch((err: unknown) => {
      if (isUnauthorized(err)) throw err
      return null
    })
    if (page && page.messages.length > 0) return page
  }

  const params = new URLSearchParams()
  if (opts.q) params.set('q', opts.q)
  if (opts.limit) params.set('limit', String(opts.limit))
  if (opts.pageToken) params.set('pageToken', opts.pageToken)
  return request<MessagePage>(`/messages?${params}`)
}

/**
 * Un correo. Si ya está sincronizado se lee de la base de datos (`synced`);
 * si no, del buzón.
 */
export const getMessage = (id: string) =>
  request<MessageDetail>(`${SYNCED}/${encodeURIComponent(id)}`)
    .then((message) => ({ ...message, synced: true }))
    .catch((err: unknown) => {
      if (!isNotFound(err)) throw err
      return request<MessageDetail>(`/messages/${encodeURIComponent(id)}`)
    })

/**
 * URL de un adjunto. Los PDF se abren en el navegador salvo que se pida
 * descarga. `synced` indica que el correo está en la base de datos.
 */
export const attachmentUrl = (id: string, index: number, download = false, synced = false) =>
  `${BASE}${synced ? SYNCED : '/messages'}/${encodeURIComponent(id)}/attachments/${index}${download ? '?download=1' : ''}`

/** El DTE de un correo: de la base de datos si está sincronizado, si no del buzón. */
export const getDte = (id: string) =>
  request<Dte>(`${SYNCED}/${encodeURIComponent(id)}/dte`).catch((err: unknown) => {
    if (!isNotFound(err) || (err as ApiError).code === 'dte_not_found') throw err
    return request<Dte>(`/messages/${encodeURIComponent(id)}/dte`)
  })

const MESSAGES: Record<string, string> = {
  network_error: 'No se pudo conectar con el servicio.',
  service_unavailable:
    'El servicio no responde. Verifica que la API de Go esté corriendo en el puerto 8080.',
  unknown_provider: 'Ese proveedor de correo no está disponible.',
  yahoo_mail_not_allowed:
    'Yahoo todavía no permite que Bookeep lea el correo. Mientras tanto, entra con una contraseña de aplicación.',
  invalid_login: 'Escribe un correo válido y la contraseña.',
  invalid_credentials:
    'El correo o la contraseña no son correctos. Revisa que sea una contraseña de aplicación.',
  use_google: 'Esa es una cuenta de Google: entra con el botón «Continuar con Google».',
  use_microsoft:
    'Esa es una cuenta de Microsoft: entra con el botón «Continuar con Microsoft».',
  invalid_server: 'Ese servidor IMAP no es válido. Ejemplo: imap.tudominio.com:993',
  imap_unreachable:
    'No se pudo conectar con el servidor de tu correo. Revisa el servidor IMAP e intenta de nuevo.',
  too_many_attempts: 'Demasiados intentos. Espera unos minutos y vuelve a intentarlo.',
  message_too_large: 'Este correo es demasiado grande para abrirlo aquí.',
  login_required: 'Tu sesión expiró. Inicia sesión de nuevo.',
  unreadable_message: 'No se pudo leer este correo.',
  storage_unavailable:
    'El almacenamiento no está disponible. Las facturas y los archivos guardados no se pueden consultar.',
  storage_error: 'No se pudo usar el almacenamiento. Intenta de nuevo.',
  database_unavailable:
    'La base de datos no está disponible. Las facturas y los archivos guardados no se pueden consultar.',
  database_error: 'No se pudo consultar la base de datos. Intenta de nuevo.',
  bucket_unavailable: 'El almacenamiento de archivos no está disponible.',
  bucket_error: 'No se pudo leer el archivo guardado. Intenta de nuevo.',
  object_not_found: 'El archivo guardado ya no existe.',
  attachment_not_synced:
    'Este correo aún no está sincronizado. Usa «Traer facturas del correo» y vuelve a intentarlo; solo se pueden guardar los adjuntos de correos con un DTE.',
  sync_unavailable: 'La sincronización no está disponible en este momento.',
  sync_failed: 'No se pudo terminar de revisar tu correo. Intenta de nuevo.',
  mail_source_unavailable: 'No se pudo leer tu correo. Inicia sesión de nuevo.',
  invalid_limit: 'El límite de la sincronización no es válido.',
  invoice_not_found: 'La factura ya no existe.',
  export_failed: 'No se pudo generar el archivo de Excel.',
  file_too_large: 'El archivo es demasiado grande para guardarlo (máximo 20 MB).',
  file_not_found: 'El archivo guardado ya no existe.',
  attachment_not_found: 'El adjunto ya no está disponible.',
  dte_not_found: 'Este correo no trae un DTE (.json) adjunto.',
  invalid_dte: 'El adjunto .json no es un DTE válido.',
  limit_must_be_1_to_25: 'El límite debe estar entre 1 y 25.',
  'Too Many Requests': 'Tu correo está limitando las consultas. Intenta en un momento.',
  'Gateway Timeout': 'Tu correo tardó demasiado en responder. Intenta de nuevo.',
  'Bad Gateway': 'Tu correo no respondió correctamente. Intenta de nuevo.',
  'Not Found': 'El correo ya no existe.',
  'Bad Request': 'La búsqueda no es válida.',
  Forbidden: 'Tu correo rechazó la consulta por falta de permisos.',
}

export function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    const text = MESSAGES[err.code] ?? `Error: ${err.code}`
    return err.detail ? `${text} Respuesta del servidor: «${err.detail}»` : text
  }
  return 'Ocurrió un error inesperado.'
}

export const isUnauthorized = (err: unknown) =>
  err instanceof ApiError && err.status === 401

/* ---------- facturas guardadas ---------- */

const INVOICES = '/api/v1/invoices'

export type InvoiceStatus = 'pendiente' | 'revisada' | 'pagada'

export interface Invoice {
  id: number
  codigoGeneracion: string
  numeroControl: string
  tipoDte: string
  ambiente: string
  fecha: string
  hora: string
  moneda: string
  emisorNit: string
  emisorNrc: string
  emisorNombre: string
  receptorDoc: string
  receptorNrc: string
  receptorNombre: string
  noSujeto: number
  exento: number
  gravado: number
  iva: number
  ivaPercibido: number
  ivaRetenido: number
  total: number
  sello: string
  messageId: string
  status: InvoiceStatus
  category: string
  notes: string
}

/** Sumas de un conjunto de facturas; las notas de crédito restan. */
export interface Totals {
  count: number
  gravado: number
  iva: number
  total: number
}

export interface InvoiceFilter {
  from?: string
  to?: string
  status?: string
  tipo?: string
  q?: string
}

export interface SyncResult {
  /** Correos revisados en esta página. */
  scanned: number
  /** Correos guardados en la base de datos (con sus adjuntos). */
  synced: number
  /** Facturas nuevas. */
  imported: number
  /** Correos que ya estaban guardados. */
  known: number
  /** Correos sin un DTE válido. */
  skipped: number
  /** Correos que ya no existen en el buzón. */
  missing: number
  nextPageToken: string
  done: boolean
}

export interface Summary {
  /** Primer mes del resumen, AAAA-MM. */
  since: string
  thisMonth: string
  months: (Totals & { month: string })[]
  issuers: (Totals & { nombre: string; nit: string })[]
  byStatus: Record<string, number>
  categories: string[]
  /** Las últimas facturas, de la más nueva a la más vieja. */
  recent: Invoice[]
  /** Sumas por tipo de documento; `name` es el código (01, 03, ...). */
  types: (Totals & { name: string })[]
  /** Lo que suman las facturas que aún no están pagadas. */
  pending: Totals
}

function filterParams(filter: InvoiceFilter) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(filter)) {
    if (value) params.set(key, value)
  }
  return params
}

/** Cuántos correos revisa el backend por llamada (máximo 25). */
const SYNC_PAGE = 10

/**
 * Revisa una página de correos y guarda en la base de datos los que traen un
 * DTE, con sus adjuntos. Los que ya estaban guardados se saltan, así que se
 * puede repetir la misma página sin duplicar nada.
 */
export function syncMail(pageToken = '') {
  const params = new URLSearchParams({ limit: String(SYNC_PAGE) })
  if (pageToken) params.set('pageToken', pageToken)
  return send<SyncResult>(`${BASE}/sync?${params}`, { method: 'POST' })
}

interface InvoicePage {
  items: Invoice[] | null
  totals: Totals
}

function invoicePage(filter: InvoiceFilter, limit: number, offset: number) {
  const params = filterParams(filter)
  params.set('limit', String(limit))
  params.set('offset', String(offset))
  return send<InvoicePage>(`${INVOICES}?${params}`)
}

/** Lo que suman las facturas de un filtro, sin traer las facturas. */
const invoiceTotals = (filter: InvoiceFilter) =>
  invoicePage(filter, 1, 0).then((page) => page.totals)

const INVOICE_STATUSES: InvoiceStatus[] = ['pendiente', 'revisada', 'pagada']

/**
 * Las facturas de un filtro. `byStatus` dice cuántas hay en cada estado sin
 * contar el filtro de estado; solo se calcula con `counts` (tres consultas
 * pequeñas más), porque el listado ya no lo trae.
 */
export async function listInvoices(
  filter: InvoiceFilter,
  limit: number,
  offset: number,
  counts = false,
) {
  const byStatus: Record<string, number> = {}
  const [page] = await Promise.all([
    invoicePage(filter, limit, offset),
    ...(counts ? INVOICE_STATUSES : []).map(async (status) => {
      byStatus[status] = (await invoiceTotals({ ...filter, status })).count
    }),
  ])
  return { items: page.items ?? [], totals: page.totals, byStatus }
}

const sumTotals = (list: Totals[]): Totals =>
  list.reduce(
    (a, b) => ({
      count: a.count + b.count,
      gravado: a.gravado + b.gravado,
      iva: a.iva + b.iva,
      total: a.total + b.total,
    }),
    { count: 0, gravado: 0, iva: 0, total: 0 },
  )

/**
 * El resumen del panel. El backend da los meses, los emisores y los estados;
 * lo demás (últimas facturas, por pagar y por tipo de documento) se arma aquí
 * con consultas al listado. `tipos` son los códigos de documento a sumar.
 */
export async function getSummary(tipos: string[]): Promise<Summary> {
  const base = await send<Omit<Summary, 'recent' | 'types' | 'pending'>>(`${INVOICES}/summary`)
  const since = `${base.since}-01`
  const [recent, pendiente, revisada, ...types] = await Promise.all([
    invoicePage({}, 6, 0).then((page) => page.items ?? []),
    invoiceTotals({ status: 'pendiente' }),
    invoiceTotals({ status: 'revisada' }),
    ...tipos.map((tipo) =>
      invoiceTotals({ from: since, tipo }).then((totals) => ({ ...totals, name: tipo })),
    ),
  ])
  return {
    ...base,
    months: base.months ?? [],
    issuers: base.issuers ?? [],
    byStatus: base.byStatus ?? {},
    categories: base.categories ?? [],
    recent,
    pending: sumTotals([pendiente, revisada]),
    types: types.filter((type) => type.count > 0).sort((a, b) => b.total - a.total),
  }
}

export const updateInvoice = (
  id: number,
  patch: Partial<Pick<Invoice, 'status' | 'category' | 'notes'>>,
) =>
  send<Invoice>(`${INVOICES}/${id}`, {
    method: 'PATCH',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  })

/**
 * Cambia el estado de varias facturas. El backend las cambia de una en una,
 * así que aquí se envían en grupos pequeños.
 */
export async function updateInvoices(ids: number[], status: InvoiceStatus) {
  for (let i = 0; i < ids.length; i += 6) {
    await Promise.all(ids.slice(i, i + 6).map((id) => updateInvoice(id, { status })))
  }
  return { updated: ids.length }
}

/** Dirección para descargar el Excel: el libro de compras, el de ventas o el detalle. */
export function exportUrl(kind: 'compras' | 'ventas' | 'detalle', filter: InvoiceFilter) {
  const params = filterParams(filter)
  params.set('kind', kind)
  return `${INVOICES}/export?${params}`
}

/* ---------- archivos guardados en la nube ---------- */

const FILES = '/api/v1/files'
const JSON_HEADERS = { Accept: 'application/json', 'Content-Type': 'application/json' }

/** Un adjunto de un correo sincronizado que el usuario guardó en su nube. */
export interface SavedFile {
  id: number
  messageId: string
  index: number
  filename: string
  contentType: string
  size: number
  mailFrom: string
  mailSubject: string
  createdAt: string
  /**
   * Dónde se muestra en el explorador: cuenta/año/mes/archivo, según la
   * fecha en que se guardó. (La llave real del bucket no es legible.)
   */
  path: string
}

export interface Cloud {
  files: SavedFile[]
  /** Nombre del bucket donde se guarda todo. */
  bucket: string
  account: string
}

/** Ordena los archivos en carpetas por año y mes de guardado. */
function shelve(cloud: Cloud): Cloud {
  const files = (cloud.files ?? []).map((file) => {
    const saved = new Date(file.createdAt)
    const folder = Number.isNaN(saved.getTime())
      ? 'sin-clasificar'
      : `${saved.getFullYear()}/${String(saved.getMonth() + 1).padStart(2, '0')}`
    return { ...file, path: `${cloud.account}/${folder}/${file.filename}` }
  })
  return { ...cloud, files }
}

/**
 * Guarda en la nube el adjunto número `index` de un correo. El correo debe
 * estar sincronizado: el archivo ya está en el bucket y aquí solo se registra.
 */
export const saveFile = (messageId: string, index: number) =>
  send<SavedFile>(FILES, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ messageId, index }),
  })

/** Todo lo guardado en la nube, ordenado por carpeta. */
export const getCloud = () => send<Cloud>(FILES).then(shelve)

/** Archivos guardados de un correo. */
export const listFiles = (messageId: string) =>
  send<Cloud>(`${FILES}?messageId=${encodeURIComponent(messageId)}`).then(
    (cloud) => shelve(cloud).files,
  )

export const deleteFile = (id: number) => send<void>(`${FILES}/${id}`, { method: 'DELETE' })

/** Los PDF se abren en el navegador salvo que se pida descarga. */
export const savedFileUrl = (id: number, download = false) =>
  `${FILES}/${id}${download ? '?download=1' : ''}`

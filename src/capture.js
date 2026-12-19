import { createRecordWithSession, listWorkspacesWithSession, requestWithSession } from './auth.js'
import { ClipperApiError, asEndedPairing, createClipperApi, forgetClipperTokens } from './clipperApi.js'
import { ClipperDisconnectedError, ClipperRetryGoneError, RETRY_MAX_AGE_DAYS, createClipperState, retryFitsPairing, sameApiUrl } from './clipperState.js'
import { captureEnvelopeVersionFor, sealCapturePayload } from './captureEnvelope.js'
import { htmlNodesToBlocks, resolveSafeHttpUrl } from './tiptapHtml.js'

// The capture service runs in the background worker, so the popup, the
// right-click menu and the shortcut all save clips the same way.

export const MAX_TAGS = 20
export const MAX_TAG_LENGTH = 40
export const MAX_IMAGE_BYTES = 64 * 1024 * 1024
export const RASTER_TYPES = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'], ['image/gif', 'gif']])
export const TAGS_NOT_SEALED_NOTICE = "Tags were left out: encrypted clips can't carry tags yet."
export const NO_ARTICLE_NOTICE = "Couldn't find the article text, so the link was saved."
export const UNUSABLE_CAPTURE_KEY_MESSAGE = "AuroraCloud sent a capture key this clipper can't use, so the clip was not sent."
export const UNSUPPORTED_PAGE_URL_MESSAGE = 'Only http and https pages can be clipped to Aurora.'
export const UNSUPPORTED_LINK_URL_MESSAGE = 'Only http and https links can be clipped to Aurora.'
const UNUSABLE_CAPTURE_KEY_ERRORS = new Set(['CAPTURE_KEM_KEY_REQUIRED', 'CAPTURE_KEM_KEY_INVALID'])
const IMAGE_MODES = new Set(['screenshot', 'image'])

// A capture key this clipper can't seal to: nothing was sent. Recognised by
// its class, never by its message, so no server text can be taken for it.
export class UnusableCaptureKeyError extends Error {
  constructor() {
    super(UNUSABLE_CAPTURE_KEY_MESSAGE)
    this.name = 'UnusableCaptureKeyError'
    this.code = 'CAPTURE_KEY_UNUSABLE'
  }
}

export class CaptureBlockedError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'CaptureBlockedError'
    this.code = code
  }
}

export function requireSafeCaptureUrl(rawUrl, mode = 'page') {
  const safeUrl = resolveSafeHttpUrl(rawUrl)
  if (!safeUrl) {
    throw new CaptureBlockedError(
      mode === 'link' ? UNSUPPORTED_LINK_URL_MESSAGE : UNSUPPORTED_PAGE_URL_MESSAGE,
      'UNSUPPORTED_URL_SCHEME',
    )
  }
  return safeUrl
}

export function objectTypeFor(mode) {
  return mode === 'page' || mode === 'link' ? 'bookmark' : 'page'
}

export function parseTags(value) {
  const raw = Array.isArray(value) ? value : String(value ?? '').split(',')
  const tags = []
  for (const item of raw) {
    const tag = String(item).trim().slice(0, MAX_TAG_LENGTH)
    if (tag && !tags.some((existing) => existing.toLowerCase() === tag.toLowerCase())) tags.push(tag)
    if (tags.length === MAX_TAGS) break
  }
  return tags
}

// Injected into the tab with chrome.scripting, so it must not use anything
// from this module's scope. The worker has no DOMParser, so the selection
// comes back as a plain node tree that htmlNodesToBlocks can read. Elements
// carry no text of their own; hydrate() rebuilds it from the text nodes.
export function readPage(options = {}) {
  const keep = ['href', 'src', 'alt', 'title']
  const snapshot = (node) => {
    if (node.nodeType === 3) return { nodeType: 3, textContent: node.textContent }
    if (node.nodeType !== 1) return null
    const attributes = {}
    for (const name of keep) if (node.hasAttribute(name)) attributes[name] = node.getAttribute(name)
    return { nodeType: 1, tagName: node.tagName, attributes, childNodes: Array.from(node.childNodes, snapshot).filter(Boolean) }
  }
  const selection = window.getSelection()
  const selectionText = selection?.toString() ?? ''
  const selectionNodes = []
  if (selection && selection.rangeCount > 0 && selectionText.trim()) {
    for (let index = 0; index < selection.rangeCount; index += 1) {
      for (const node of selection.getRangeAt(index).cloneContents().childNodes) {
        const item = snapshot(node)
        if (item) selectionNodes.push(item)
      }
    }
  }
  const description =
    document.querySelector('meta[property="og:description"]')?.getAttribute('content') ||
    document.querySelector('meta[name="description"]')?.getAttribute('content') ||
    ''
  const link = options.linkUrl ? Array.from(document.links).find((anchor) => anchor.href === options.linkUrl) : null
  return {
    title: document.title || location.hostname,
    url: location.href,
    selection: selectionText,
    selectionNodes,
    description,
    linkText: link?.textContent?.trim().replace(/\s+/g, ' ').slice(0, 300) || '',
  }
}

// Injected after src/vendor/Readability.js, which defines Readability in the
// same isolated world. Self-contained for the same reason as readPage.
export function readArticle() {
  if (typeof Readability !== 'function') return null
  const parsed = new Readability(document.cloneNode(true)).parse()
  if (!parsed?.content || (parsed.textContent || '').trim().length < 200) return null
  const keep = ['href', 'src', 'alt', 'title']
  const snapshot = (node) => {
    if (node.nodeType === 3) return { nodeType: 3, textContent: node.textContent }
    if (node.nodeType !== 1) return null
    const attributes = {}
    for (const name of keep) if (node.hasAttribute(name)) attributes[name] = node.getAttribute(name)
    return { nodeType: 1, tagName: node.tagName, attributes, childNodes: Array.from(node.childNodes, snapshot).filter(Boolean) }
  }
  const body = new DOMParser().parseFromString(parsed.content, 'text/html').body
  return { title: parsed.title || document.title, byline: (parsed.byline || '').trim(), nodes: Array.from(body.childNodes, snapshot).filter(Boolean) }
}

// Injected crop overlay. It runs in the extension's isolated world inside a
// closed shadow root, ignores synthetic events, and removes itself before it
// reports, so the screenshot taken afterwards never shows it.
export function cropOverlay() {
  if (window.__auroraCropActive) return
  window.__auroraCropActive = true
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;'
  const root = host.attachShadow({ mode: 'closed' })
  root.innerHTML = '<style>.layer{position:fixed;inset:0;cursor:crosshair;background:rgba(0,0,0,.35);touch-action:none}.box{position:fixed;display:none;border:2px solid #38b494;border-radius:2px;box-shadow:0 0 0 100vmax rgba(0,0,0,.35);pointer-events:none}.hint{position:fixed;top:12px;left:50%;transform:translateX(-50%);padding:6px 12px;border-radius:8px;background:#191919;color:#dfddd0;font:500 13px system-ui,sans-serif;pointer-events:none}</style><div class="layer"></div><div class="box"></div><div class="hint">Drag to capture · Esc to cancel</div>'
  const layer = root.querySelector('.layer')
  const box = root.querySelector('.box')
  const hint = root.querySelector('.hint')
  let start = null
  let rect = null
  const finish = (result) => {
    window.__auroraCropActive = false
    removeEventListener('keydown', onKey, true)
    host.remove()
    const message = result ? { type: 'AURORA_CROP_DONE', box: result, devicePixelRatio: window.devicePixelRatio || 1 } : { type: 'AURORA_CROP_CANCELLED' }
    requestAnimationFrame(() => requestAnimationFrame(() => chrome.runtime.sendMessage(message)))
  }
  const onKey = (event) => {
    if (!event.isTrusted || event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    finish(null)
  }
  layer.addEventListener('pointerdown', (event) => {
    if (!event.isTrusted) return
    event.preventDefault()
    start = { x: event.clientX, y: event.clientY }
    layer.setPointerCapture(event.pointerId)
  })
  layer.addEventListener('pointermove', (event) => {
    if (!event.isTrusted || !start) return
    rect = { x: Math.min(start.x, event.clientX), y: Math.min(start.y, event.clientY), width: Math.abs(event.clientX - start.x), height: Math.abs(event.clientY - start.y) }
    Object.assign(box.style, { display: 'block', left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.width}px`, height: `${rect.height}px` })
    layer.style.background = 'transparent'
    hint.style.display = 'none'
  })
  layer.addEventListener('pointerup', (event) => {
    if (!event.isTrusted || !start) return
    finish(rect && rect.width >= 8 && rect.height >= 8 ? rect : null)
  })
  addEventListener('keydown', onKey, true)
  document.documentElement.append(host)
}

// Injected for Clip image when the worker can't fetch the image itself:
// returns the visible part of the image, in CSS pixels.
export async function imageBox(srcUrl) {
  const image = Array.from(document.images).find((item) => item.currentSrc === srcUrl || item.src === srcUrl)
  if (!image) return null
  image.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  const bounds = image.getBoundingClientRect()
  const x = Math.max(0, bounds.left)
  const y = Math.max(0, bounds.top)
  const width = Math.min(innerWidth, bounds.right) - x
  const height = Math.min(innerHeight, bounds.bottom) - y
  if (width < 1 || height < 1) return null
  return { box: { x, y, width, height }, devicePixelRatio: window.devicePixelRatio || 1 }
}

function hydrate(node) {
  if (node?.nodeType === 3) return { nodeType: 3, textContent: String(node.textContent ?? '') }
  if (node?.nodeType !== 1 || typeof node.tagName !== 'string') return null
  const attributes = node.attributes && typeof node.attributes === 'object' ? node.attributes : {}
  const childNodes = (Array.isArray(node.childNodes) ? node.childNodes : []).map(hydrate).filter(Boolean)
  return {
    nodeType: 1,
    tagName: node.tagName,
    textContent: childNodes.map((child) => child.textContent).join(''),
    getAttribute: (name) => (typeof attributes[name] === 'string' ? attributes[name] : null),
    childNodes,
    children: childNodes.filter((child) => child.nodeType === 1),
  }
}

function blocksFrom(nodes, baseUrl) {
  return htmlNodesToBlocks((Array.isArray(nodes) ? nodes : []).map(hydrate).filter(Boolean), { baseUrl })
}

function noteBlocks(note) {
  return String(note ?? '')
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => ({ type: 'paragraph', content: [{ type: 'text', text: line }] }))
}

function sourceBlock(url) {
  const safeUrl = resolveSafeHttpUrl(url)
  if (!safeUrl) return null
  return {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'Source: ' },
      { type: 'text', text: safeUrl, marks: [{ type: 'link', attrs: { href: safeUrl, target: '_blank', rel: 'noopener noreferrer' } }] },
    ],
  }
}

function heading(text) {
  return { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: text || 'Web clip' }] }
}

// The TipTap document saved with a clip, or null when there is nothing to
// add beyond the properties (a page or link with no note).
export function clipContent({ mode, page, note, imageSrc }) {
  const notes = noteBlocks(note)
  const safeUrl = resolveSafeHttpUrl(page?.url)
  const source = sourceBlock(safeUrl)
  const trailingSource = source ? [source] : []
  if (mode === 'selection') {
    const blocks = blocksFrom(page.selectionNodes, safeUrl)
    const quote = blocks.length ? blocks : [{ type: 'paragraph', content: [{ type: 'text', text: page.selection.trim() }] }]
    return { type: 'doc', content: [...notes, heading(page.title), { type: 'blockquote', content: quote }, ...trailingSource] }
  }
  if (mode === 'article') {
    const byline = page.article.byline ? [{ type: 'paragraph', content: [{ type: 'text', text: page.article.byline, marks: [{ type: 'italic' }] }] }] : []
    return { type: 'doc', content: [...notes, heading(page.article.title || page.title), ...byline, ...blocksFrom(page.article.nodes, safeUrl), ...trailingSource] }
  }
  if (IMAGE_MODES.has(mode)) {
    return { type: 'doc', content: [...notes, { type: 'image', attrs: { src: imageSrc, alt: page.title || null } }, ...trailingSource] }
  }
  return notes.length ? { type: 'doc', content: [...notes, ...trailingSource] } : null
}

export function selectionContent(page, note) {
  return clipContent({ mode: 'selection', page, note })
}

export function clipTitle(mode, page) {
  const title = page.title || page.url
  if (mode === 'screenshot') return `Screenshot: ${title}`
  if (mode === 'image') return `Image from ${title}`
  if (mode === 'article') return page.article?.title || title
  return title
}

export function generateId() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  return Array.from(crypto.getRandomValues(new Uint8Array(15)), (byte) => alphabet[byte % alphabet.length]).join('')
}

// Same fragment the web app adds in uploadWorkspaceBlob, so the editor knows
// which workspace the file belongs to.
export function imageSrcFor(apiUrl, workspaceId, record) {
  const meta = encodeURIComponent(JSON.stringify({ v: 1, workspaceId, kind: 'image' }))
  return `${String(apiUrl).replace(/\/+$/, '')}/api/files/images/${record.id}/${encodeURIComponent(record.file)}#aurora-asset=${meta}`
}

export async function cropImage(blob, box, devicePixelRatio = 1) {
  const bitmap = await createImageBitmap(blob)
  const scale = Number(devicePixelRatio) > 0 ? Number(devicePixelRatio) : 1
  const x = Math.min(bitmap.width, Math.max(0, Math.round(box.x * scale)))
  const y = Math.min(bitmap.height, Math.max(0, Math.round(box.y * scale)))
  const width = Math.min(bitmap.width - x, Math.round(box.width * scale))
  const height = Math.min(bitmap.height - y, Math.round(box.height * scale))
  if (width < 1 || height < 1) throw new Error('The selected area is empty.')
  const canvas = new OffscreenCanvas(width, height)
  canvas.getContext('2d').drawImage(bitmap, x, y, width, height, 0, 0, width, height)
  bitmap.close?.()
  return canvas.convertToBlob({ type: 'image/png' })
}

// Plaintext writes happen only when the API says the workspace is not
// end-to-end encrypted. A missing answer counts as encrypted (NFR-1).
export async function checkWorkspace({ apiUrl, session, workspaceId, onSession = async () => {}, fetchImpl = fetch }) {
  let listed
  try {
    listed = await listWorkspacesWithSession({ apiUrl, session, onSession, fetchImpl })
  } catch (error) {
    if (error.status === 401) throw error
    throw new CaptureBlockedError("Couldn't check this workspace. Try again.", 'WORKSPACE_CHECK_FAILED')
  }
  const workspace = listed.workspaces.find((item) => item.id === workspaceId)
  if (workspace?.e2eeEnabled === true) {
    throw new CaptureBlockedError('This workspace is end-to-end encrypted. Use Enable encrypted capture so the clip stays sealed.', 'WORKSPACE_ENCRYPTED')
  }
  if (workspace?.e2eeEnabled !== false) {
    throw new CaptureBlockedError("Aurora didn't confirm this workspace is unencrypted. Use Enable encrypted capture for it.", 'WORKSPACE_ENCRYPTION_UNKNOWN')
  }
  return listed.session
}

export async function quickCapture({ apiUrl, session, workspaceId, mode, page, note = '', tags = [], image = null, onSession = async () => {}, fetchImpl = fetch }) {
  const safeUrl = requireSafeCaptureUrl(page?.url, mode)
  const safePage = { ...page, url: safeUrl }
  if (IMAGE_MODES.has(mode) && !image) throw new Error('No image to save.')
  let current = await checkWorkspace({ apiUrl, session, workspaceId, onSession, fetchImpl })
  const create = async (collection, body) => {
    const result = await createRecordWithSession({ apiUrl, session: current, collection, body, onSession, fetchImpl })
    current = result.session
    return result.record
  }
  const property = (objectId, key, valueType, values) => create('object_properties', { object_id: objectId, key, value_type: valueType, ...values })

  const object = await create('objects', { workspace_id: workspaceId, type: objectTypeFor(mode), title: clipTitle(mode, safePage), icon: null, is_deleted: false, is_template: false, format_version: 1 })
  await property(object.id, 'inbox', 'boolean', { value_bool: true })
  await property(object.id, 'source_url', 'url', { value_text: safeUrl })
  if (safePage.description) await property(object.id, 'description', 'text', { value_text: safePage.description })
  const tagList = parseTags(tags)
  if (tagList.length) await property(object.id, 'tags', 'text', { value_text: tagList.join(',') })

  let imageSrc = null
  if (image) {
    if (image.size > MAX_IMAGE_BYTES) throw new Error('This image is larger than 64 MB.')
    const extension = RASTER_TYPES.get(image.type) ?? 'png'
    const form = new FormData()
    form.append('workspace_id', workspaceId)
    form.append('object_id', object.id)
    form.append('folder', 'clipper')
    form.append('original_url', safeUrl)
    form.append('size_bytes', String(image.size))
    form.append('file', image, `aurora-${mode}-${Date.now()}.${extension}`)
    const uploaded = await requestWithSession({ apiUrl, session: current, path: '/api/collections/images/records', method: 'POST', form, onSession, fetchImpl })
    current = uploaded.session
    imageSrc = imageSrcFor(apiUrl, workspaceId, uploaded.payload)
  }

  const content = clipContent({ mode, page: safePage, note, imageSrc })
  if (content) await create('content', { object_id: object.id, content_json: content })
  return { objectId: object.id, session: current }
}

class NotApprovedError extends Error {
  constructor() {
    super('This clipper is no longer approved. Pair it again in Aurora.')
    this.name = 'NotApprovedError'
  }
}

// AuroraCloud could not be asked: the fetch failed or its answer couldn't be
// read (a TypeError), or a server error or rate limit answered. Any other
// answer (not approved, revoked, signed out) and a storage failure are shown
// as they are.
function refreshUnavailable(error) {
  if (error instanceof TypeError) return true
  return error instanceof ClipperApiError && (error.status >= 500 || error.status === 429)
}

// Saved only while this pairing is still the stored one (clipperState.js).
async function refreshAuthorization({ api, state, workspaceId, pairing }) {
  const list = await api.listClipperAuthorizations()
  const next = list.find((item) => item?.workspaceId === workspaceId && item.captureKey?.publicKey)
  if (!next) throw new NotApprovedError()
  await state.saveAuthorization(workspaceId, next, pairing)
  return next
}

// AuroraCloud refused the capture token (and a refresh failed, or the
// refreshed token was refused too): the pairing the request was made with
// ends, unless another one replaced it while the request was out. Its tokens
// are noted as refused first, so a refresh answered meanwhile is neither saved
// nor used, and a clip still holding them is answered as refused. If storage
// fails, the pairing stays stored, the next request is refused the same way,
// and this runs again. Returns whether the pairing ended here.
export function endRefusedPairing(state, error, workspaceId = null) {
  return state.endRefusedPairing({
    status: error?.status,
    workspaceId,
    pairing: error?.pairingUsed ?? null,
    beforeRemoving: () => forgetClipperTokens(error?.pairingUsed?.refreshToken ?? null, { refused: true }),
  })
}

function scopedApi({ storage, apiUrl, credentials, workspaceId, fetchImpl }) {
  const state = createClipperState({ storage })
  const api = createClipperApi({
    apiUrl,
    credentials,
    fetchImpl,
    onCredentials: (next) => state.saveCredentials(next),
    // In the queue, and only while the pairing this request was made with is
    // still the stored one (endRefusedPairing in clipperState.js).
    onAuthorizationStale: (error) => endRefusedPairing(state, error, workspaceId),
  })
  return { state, api }
}

// A capture is sealed to both keys whenever the capture key has an
// ML-KEM half (envelope version 2), and to X25519 alone only when it has none.
async function sealToCaptureKey(payload, captureKey, context) {
  try {
    return await sealCapturePayload(payload, captureKey, { ...context, version: captureEnvelopeVersionFor(captureKey) })
  } catch (error) {
    if (error.message === 'CAPTURE_TOO_LARGE') throw new Error('This clip is too long to encrypt in one go.')
    if (UNUSABLE_CAPTURE_KEY_ERRORS.has(error.message)) throw new UnusableCaptureKeyError()
    throw error
  }
}

// `onWaiting` hears the capture ID once this clip waits to be sent. When
// AuroraCloud refuses the capture token, the clip keeps waiting, and the popup
// suggests Retry pending capture only for a refused clip that waits.
export async function encryptedCapture({ storage, apiUrl, credentials, authorization, workspaceId, mode, page, note = '', tags = [], fetchImpl = fetch, onWaiting = () => {} }) {
  if (IMAGE_MODES.has(mode)) throw new CaptureBlockedError("Screenshots aren't available for encrypted workspaces yet.", 'IMAGE_ENCRYPTED')
  const safeUrl = requireSafeCaptureUrl(page?.url, mode)
  const safePage = { ...page, url: safeUrl }
  // The capture token goes only to the AuroraCloud this browser was paired
  // with, never to another API URL set in Connection settings since; that
  // server's refusal would also end a pairing that is still good.
  const { clipperSettings } = await storage.get({ clipperSettings: null })
  if (clipperSettings?.apiUrl && !sameApiUrl(clipperSettings.apiUrl, apiUrl)) {
    throw new CaptureBlockedError(`Encrypted capture in this browser is paired with ${clipperSettings.apiUrl}. Set that API URL again in Connection settings to clip into this workspace.`, 'PAIRED_WITH_OTHER_API')
  }
  const captureId = generateId()
  const payload = { version: 1, captureId, objectId: generateId(), objectType: objectTypeFor(mode), title: clipTitle(mode, safePage), sourceUrl: safeUrl, description: safePage.description || null, inbox: true, content: clipContent({ mode, page: safePage, note }), capturedAt: new Date().toISOString() }
  let context = { workspaceId, captureId, clientId: credentials.clientId, generation: authorization.captureKey.generation }
  const { state, api } = scopedApi({ storage, apiUrl, credentials, workspaceId, fetchImpl })
  const submit = async (current) => {
    const envelope = await sealToCaptureKey(payload, current.captureKey, context)
    await state.savePreparedCapture({ context: { ...context, apiUrl }, envelope, receipt: null, plaintext: payload, pairing: credentials })
    onWaiting(captureId)
    await api.submitEncryptedCapture({ workspaceId, captureId, generation: context.generation, envelopeVersion: envelope.version, envelope })
  }
  const send = async () => {
    try {
      await submit(authorization)
    } catch (error) {
      // After a rotation, or when the saved capture key is one this clipper
      // can't seal to (nothing was sent), the capture is sealed again to the
      // key AuroraCloud serves now. A saved key AuroraCloud has since replaced
      // then never blocks every capture until the clipper is paired again.
      const rotated = error.status === 409 && error.payload?.code === 'CAPTURE_KEY_ROTATED'
      const unusable = error instanceof UnusableCaptureKeyError
      if (!rotated && !unusable) throw error
      let next
      try {
        next = await refreshAuthorization({ api, state, workspaceId, pairing: credentials })
      } catch (refreshError) {
        // An unusable saved key kept nothing and sent nothing. If AuroraCloud
        // can't be asked for the current key (refreshUnavailable), the popup
        // says why the clip was not sent, not the network's or AuroraCloud's
        // own error.
        if (unusable && refreshUnavailable(refreshError)) throw error
        throw refreshError
      }
      context = { ...context, generation: next.captureKey.generation }
      try {
        await submit(next)
      } catch (resealError) {
        // The popup says the clip was not sent, so the first attempt's waiting
        // copy, sealed for the old key, is not kept either.
        if (resealError instanceof UnusableCaptureKeyError) await state.clearPreparedCapture(captureId)
        throw resealError
      }
    }
  }
  // A clip whose pairing ended while it was out stops as that pairing ended.
  await send().catch((error) => { throw asEndedPairing(error, api.getCredentials()) })
  await state.clearPreparedCapture(captureId)
  return { objectId: payload.objectId, captureId, notice: parseTags(tags).length ? TAGS_NOT_SEALED_NOTICE : null }
}

// Errors after which a retry is neither saved again nor sent (clipperState.js).
const stopsSend = (error) => error instanceof ClipperDisconnectedError || error instanceof ClipperRetryGoneError

const hasKemHalf = (captureKey) => captureKey?.kemPublicKey !== undefined && captureKey?.kemPublicKey !== null

// A waiting retry sealed to X25519 alone, for example by a clipper build from
// before envelope version 2, is sealed again to both keys before it is sent
// when the saved capture key of the same generation has an ML-KEM half.
// AuroraCloud would take the version 1 envelope, and it would then wait there
// sealed to X25519 alone. The capture ID stays the same, so if the first
// attempt did arrive, AuroraCloud answers the resend as a replay. Sealing
// again is an upgrade, not a condition for sending: if the stored clip can't
// be opened or the saved key can't be sealed to, the retry goes as it was
// stored, as it did before envelope version 2. If the upgraded retry can't be
// saved (storage full), it is still sent, and the stored one stays as it was;
// after Disconnect, or once the retry is gone (sent or expired), nothing is sent.
async function withBothKeys({ storage, state, prepared, credentials }) {
  if (prepared.envelope.version !== 1 || !prepared.payloadCiphertext) return prepared
  const { clipperAuthorizations } = await storage.get({ clipperAuthorizations: {} })
  const captureKey = clipperAuthorizations?.[prepared.context.workspaceId]?.captureKey
  if (captureKey?.generation !== prepared.context.generation || !hasKemHalf(captureKey)) return prepared
  let payload
  let envelope
  try {
    payload = await state.openPreparedPayload(prepared)
    envelope = await sealToCaptureKey(payload, captureKey, prepared.context)
  } catch {
    return prepared
  }
  try {
    return await state.savePreparedCapture({ context: prepared.context, envelope, receipt: prepared.receipt, plaintext: payload, resealing: true, pairing: credentials })
  } catch (error) {
    if (stopsSend(error)) throw error
    return { ...prepared, envelope }
  }
}

// `onWaiting` hears the capture ID of the retry it tries, which waits until it
// is sent (see encryptedCapture).
export async function retryPreparedCapture({ storage, credentials, fetchImpl = fetch, now, onWaiting = () => {} }) {
  const state = createClipperState({ storage, now })
  // A retry past the time limit is dropped, not sent (clipperState.js).
  await state.dropExpiredCaptures()
  const [prepared] = await state.getPreparedCaptures()
  if (!prepared) return null
  const { workspaceId, captureId } = prepared.context
  onWaiting(captureId)
  // With no pairing stored, encrypted capture is off: nothing is sent or moved.
  if (!credentials?.clientId) throw new ClipperDisconnectedError()
  // A clip saved under another pairing (another client, or another
  // AuroraCloud) is not sent or sealed again with this pairing's tokens: they
  // would go to that clip's server, and a 401 from it would end this pairing.
  // It moves behind the others and waits until it is cleared or expires.
  // Pairing this browser again with the same account keeps its client, so its
  // clips still go.
  const { clipperSettings } = await storage.get({ clipperSettings: {} })
  if (!retryFitsPairing(prepared.context, credentials, clipperSettings?.apiUrl)) {
    await state.deferPreparedCapture(captureId)
    throw new CaptureBlockedError(otherPairingMessage(), 'RETRY_OTHER_PAIRING')
  }
  const { api } = scopedApi({ storage, apiUrl: prepared.context.apiUrl, credentials, workspaceId, fetchImpl })
  // Each send first checks, in the queue, that the pairing is still stored and
  // the retry still waits: after Disconnect, or once the retry is gone, nothing
  // is sent.
  const send = async (item) => {
    await state.checkRetryCanBeSent(captureId, credentials)
    return api.submitEncryptedCapture({ workspaceId: item.context.workspaceId, captureId: item.context.captureId, generation: item.context.generation, envelopeVersion: item.envelope.version, envelope: item.envelope })
  }
  // A retry that can't be sealed again for a rotated key (its stored clip is
  // missing, from a very old build, or can't be opened; or the new key is one
  // this clipper can't use) is kept, since it may be a clip that can't be made
  // again, but it moves to the back of the list so the captures behind it can
  // still be retried.
  const deferringIfFails = async (run) => {
    try {
      return await run()
    } catch (error) {
      await state.deferPreparedCapture(captureId)
      throw error
    }
  }
  const sendWithRotation = async () => {
    try {
      await send(await withBothKeys({ storage, state, prepared, credentials }))
    } catch (error) {
      if (error.status !== 409 || error.payload?.code !== 'CAPTURE_KEY_ROTATED') throw error
      if (!prepared.payloadCiphertext) {
        await state.deferPreparedCapture(captureId)
        throw error
      }
      const authorization = await refreshAuthorization({ api, state, workspaceId, pairing: credentials })
      const payload = await deferringIfFails(() => state.openPreparedPayload(prepared))
      const context = { ...prepared.context, generation: authorization.captureKey.generation }
      const envelope = await deferringIfFails(() => sealToCaptureKey(payload, authorization.captureKey, context))
      // Not saved (storage full): sent anyway. The stored copy for the old key
      // stays until a send succeeds, and a resend is answered as a replay.
      // After Disconnect, or once the retry is gone, nothing is sent.
      const resealed = await state.savePreparedCapture({ context, envelope, receipt: null, plaintext: payload, resealing: true, pairing: credentials })
        .catch((saveError) => {
          if (stopsSend(saveError)) throw saveError
          return { ...prepared, context, envelope }
        })
      await send(resealed)
    }
  }
  // A retry whose pairing ended while it was out stops as that pairing ended.
  await sendWithRotation().catch((error) => { throw asEndedPairing(error, api.getCredentials()) })
  await state.clearPreparedCapture(captureId)
  return { captureId }
}

export function normalizeUrl(value) {
  try {
    const url = new URL(value)
    url.hash = ''
    if (url.pathname.length > 1 && url.pathname.endsWith('/')) url.pathname = url.pathname.slice(0, -1)
    return url.href
  } catch {
    return String(value ?? '')
  }
}

export const CLIP_INDEX_MAX_AGE_MS = 5 * 60 * 1000

// Finds an earlier clip of this URL in a workspace the API confirms is
// unencrypted (D-4). `index` is the cached { at, urls } map, rebuilt when stale.
export async function findExistingClip({ apiUrl, session, workspaceId, url, index = null, now = Date.now(), onSession = async () => {}, fetchImpl = fetch }) {
  let current
  try {
    current = await checkWorkspace({ apiUrl, session, workspaceId, onSession, fetchImpl })
  } catch (error) {
    if (error instanceof CaptureBlockedError) return { objectId: null, index: null }
    throw error
  }
  const get = async (path) => {
    const result = await requestWithSession({ apiUrl, session: current, path, onSession, fetchImpl })
    current = result.session
    return result.payload
  }
  let fresh = index && now - index.at < CLIP_INDEX_MAX_AGE_MS ? index : null
  if (!fresh) {
    const filter = `workspace_id="${workspaceId}" && key="source_url"`
    const payload = await get(`/api/collections/object_properties/records?filter=${encodeURIComponent(filter)}&perPage=1000`)
    const urls = {}
    for (const item of Array.isArray(payload.items) ? payload.items : []) {
      if (typeof item?.value_text === 'string' && typeof item.object_id === 'string') urls[normalizeUrl(item.value_text)] = item.object_id
    }
    fresh = { at: now, urls }
  }
  const objectId = fresh.urls[normalizeUrl(url)]
  if (!objectId) return { objectId: null, index: fresh }
  try {
    const object = await get(`/api/collections/objects/records/${encodeURIComponent(objectId)}`)
    if (object?.is_deleted) return { objectId: null, index: fresh }
  } catch (error) {
    if (error.status === 404) return { objectId: null, index: fresh }
    throw error
  }
  return { objectId, index: fresh }
}

export function otherPairingMessage(days = RETRY_MAX_AGE_DAYS) {
  return `This clip was saved under an earlier pairing of this browser, so it can't be sent with this one. It is removed once it has waited ${days} days, or when you disconnect.`
}

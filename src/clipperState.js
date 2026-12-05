const CREDENTIALS_KEY = 'clipperCredentials'
const AUTHORIZATIONS_KEY = 'clipperAuthorizations'
const SETTINGS_KEY = 'clipperSettings'
export const RETRY_KEY = 'clipperRetryCaptures'
const RETRY_PAYLOAD_KEY = 'clipperRetryPayloadKey'
const RETRY_DROPPED_KEY = 'clipperRetriesDropped'

// A clip that could not be sent waits here, with what it needs to be sealed
// again, for at most this long. AuroraCloud keeps a capture it has received for
// 30 days (AURORA_E2EE_CLIPPER_RETENTION_DAYS), so a retry inside this limit
// is still taken.
export const RETRY_MAX_AGE_DAYS = 7
export const RETRY_MAX_AGE_MS = RETRY_MAX_AGE_DAYS * 24 * 60 * 60 * 1000

// Every change to the waiting retries, and every write a clip in progress
// makes to the pairing, runs one at a time in this context (the background
// worker). A retry being saved then can't be lost to a clear or an expiry that
// read the list before it, the retry key is never removed while a retry is
// being sealed with it, and nothing a clip started before Disconnect writes
// after it (see ClipperDisconnectedError).
let retryQueue = Promise.resolve()
function serially(run) {
  const result = retryQueue.then(run)
  retryQueue = result.catch(() => {})
  return result
}

// Disconnect ran (or the pairing was replaced) while a clip or retry was in
// progress: it neither saves nor sends anything for the pairing that ended.
// The worker's token memory (clipperApi.js) throws it too, for a request that
// read a pairing which was turned off in this browser before it refreshed.
export class ClipperDisconnectedError extends Error {
  constructor() {
    super('Encrypted capture was turned off in this browser, so the clip was not sent.')
    this.name = 'ClipperDisconnectedError'
    this.code = 'CLIPPER_DISCONNECTED'
  }
}

// A retry being sealed again or sent is no longer waiting: it was sent, or the
// expiry dropped it, or it passed the time limit while it was being sent. It is
// neither saved again nor sent. Only the last case is CLIPPER_RETRY_EXPIRED:
// it is counted for the popup's expiry notice, and the popup puts it in its
// status only when that notice has nothing new to show. The others are
// CLIPPER_RETRY_GONE, which the popup always says.
export class ClipperRetryGoneError extends Error {
  constructor(expired = false) {
    super(expired
      ? `This clip waited more than ${RETRY_MAX_AGE_DAYS} days, so it was removed from this browser and not sent.`
      : 'This clip is no longer waiting to be sent.')
    this.name = 'ClipperRetryGoneError'
    this.code = expired ? 'CLIPPER_RETRY_EXPIRED' : 'CLIPPER_RETRY_GONE'
  }
}

// A pairing is its client and a random pairing ID made when it completes.
// AuroraCloud keeps the client ID when the same person pairs this browser
// again, so only the pairing ID tells the new pairing from the one a clip in
// progress started under. A token refresh keeps it. Credentials saved by an
// older build have none, and match only credentials that have none either.
function samePairing(stored, expected) {
  return Boolean(stored) && typeof stored.clientId === 'string' && stored.clientId === expected?.clientId && (stored.pairingId ?? null) === (expected?.pairingId ?? null)
}

// The same AuroraCloud, written with or without a trailing slash.
export function sameApiUrl(left, right) {
  const normalized = (value) => String(value ?? '').trim().replace(/\/+$/, '')
  return normalized(left) === normalized(right)
}

// Whether a waiting retry can be sent with this pairing's tokens: it was saved
// under the same client, and for the AuroraCloud this browser is paired with
// (`pairedApiUrl`, from clipperSettings; a pairing stored by an older build
// may not say). Pairing again as the same person keeps the client, so their
// clips still go. Another pairing's clip would send these tokens to its own
// server, and a 401 from there would end this pairing. The popup asks the same
// before it suggests Retry pending capture.
export function retryFitsPairing(context, credentials, pairedApiUrl = null) {
  if (typeof credentials?.clientId !== 'string' || context?.clientId !== credentials.clientId) return false
  return !pairedApiUrl || sameApiUrl(pairedApiUrl, context.apiUrl)
}

// Whether `stored` is exactly the pairing a request was made with: the same
// client and pairing ID, and the same refresh token (a request made without
// one is not taken for a pairing that has one).
export function isPairing(stored, pairing) {
  return samePairing(stored, pairing) && (stored.refreshToken ?? null) === (pairing?.refreshToken ?? null)
}

async function storedPairing(storage) {
  const current = await storage.get([CREDENTIALS_KEY])
  return record(current[CREDENTIALS_KEY])
}

function newPairingId() {
  return b64encode(crypto.getRandomValues(new Uint8Array(16)))
}

function b64encode(bytes) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function b64decode(value) {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0))
}

function toArrayBuffer(bytes) {
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  return buffer
}

function record(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : null
}

// Version 1 seals to X25519 only; version 2 adds an ML-KEM-768
// ciphertext, which a retry must keep or AuroraCloud refuses the envelope.
function validEnvelope(value) {
  const item = record(value)
  if (!item || typeof item.ephemeralPublicKey !== 'string' || typeof item.ciphertext !== 'string') return false
  if (item.version === 1) return true
  return item.version === 2 && typeof item.kemCiphertext === 'string' && item.kemCiphertext.length > 0
}

function storedEnvelope(envelope) {
  return envelope.version === 2
    ? { version: 2, ephemeralPublicKey: envelope.ephemeralPublicKey, kemCiphertext: envelope.kemCiphertext, ciphertext: envelope.ciphertext }
    : { version: 1, ephemeralPublicKey: envelope.ephemeralPublicKey, ciphertext: envelope.ciphertext }
}

function validContext(value) {
  const item = record(value)
  return item && typeof item.apiUrl === 'string' && typeof item.workspaceId === 'string' && typeof item.clientId === 'string' && typeof item.captureId === 'string' && Number.isSafeInteger(item.generation) && item.generation > 0
}

// A retry saved by a build from before the time limit has no savedAt; the
// expiry stamps it when it first sees it.
function validSavedAt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

function sanitize(value) {
  if (!record(value) || !validContext(value.context) || !validEnvelope(value.envelope)) return null
  return {
    context: { apiUrl: value.context.apiUrl, workspaceId: value.context.workspaceId, clientId: value.context.clientId, captureId: value.context.captureId, generation: value.context.generation },
    envelope: storedEnvelope(value.envelope),
    receipt: typeof value.receipt === 'string' ? value.receipt : null,
    payloadCiphertext: typeof value.payloadCiphertext === 'string' ? value.payloadCiphertext : undefined,
    savedAt: validSavedAt(value.savedAt),
  }
}

async function readRetries(storage) {
  const current = await storage.get([RETRY_KEY])
  return Array.isArray(current[RETRY_KEY]) ? current[RETRY_KEY].map(sanitize).filter(Boolean) : []
}

// With no retry left, the key their stored clips were encrypted with goes too.
async function writeRetries(storage, retries) {
  if (retries.length) await storage.set({ [RETRY_KEY]: retries })
  else await storage.remove([RETRY_KEY, RETRY_PAYLOAD_KEY])
}

async function storedRetryKey(storage) {
  const current = await storage.get([RETRY_PAYLOAD_KEY])
  return typeof current[RETRY_PAYLOAD_KEY] === 'string' ? crypto.subtle.importKey('raw', toArrayBuffer(b64decode(current[RETRY_PAYLOAD_KEY])), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']) : null
}

// Only sealing a retry, inside the queue, makes a key; opening one never does,
// so a retry read after its key was removed can't leave a new key behind.
async function retryKey(storage) {
  const stored = await storedRetryKey(storage)
  if (stored) return stored
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
  await storage.set({ [RETRY_PAYLOAD_KEY]: b64encode(new Uint8Array(await crypto.subtle.exportKey('raw', key))) })
  return key
}

async function encryptRetry(storage, payload, context) {
  const key = await retryKey(storage)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const aad = new TextEncoder().encode(`${context.workspaceId}|${context.captureId}`)
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) }, key, toArrayBuffer(new TextEncoder().encode(JSON.stringify(payload))))
  return `${b64encode(iv)}.${b64encode(new Uint8Array(ciphertext))}`
}

async function decryptRetry(storage, ciphertext, context) {
  const key = await storedRetryKey(storage)
  if (!key) throw new Error('CLIPPER_RETRY_PAYLOAD_UNAVAILABLE')
  const [ivValue, ciphertextValue] = String(ciphertext).split('.', 2)
  if (!ivValue || !ciphertextValue) throw new Error('CLIPPER_RETRY_PAYLOAD_INVALID')
  const aad = new TextEncoder().encode(`${context.workspaceId}|${context.captureId}`)
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: toArrayBuffer(b64decode(ivValue)), additionalData: toArrayBuffer(aad) }, key, toArrayBuffer(b64decode(ciphertextValue)))
  return JSON.parse(new TextDecoder().decode(plaintext))
}

export function createClipperState({ storage, now = () => Date.now() }) {
  return {
    async completePairing(exchange) {
      if (!exchange?.authorization?.clientId || !exchange.authorization.workspaceId) throw new Error('CLIPPER_PAIRING_INVALID')
      if (!String(exchange.accessToken).startsWith('aur_clip_a_') || !String(exchange.refreshToken).startsWith('aur_clip_r_')) throw new Error('CLIPPER_CREDENTIALS_INVALID')
      await storage.remove('session')
      const credentials = { clientId: exchange.authorization.clientId, accessToken: exchange.accessToken, refreshToken: exchange.refreshToken, pairingId: newPairingId() }
      const current = await storage.get([AUTHORIZATIONS_KEY])
      const authorizations = record(current[AUTHORIZATIONS_KEY]) || {}
      await storage.set({ [CREDENTIALS_KEY]: credentials, [SETTINGS_KEY]: { apiUrl: exchange.apiUrl, deviceId: exchange.deviceId || null, deviceLabel: exchange.deviceLabel || null }, [AUTHORIZATIONS_KEY]: { ...authorizations, [exchange.authorization.workspaceId]: { workspaceId: exchange.authorization.workspaceId, captureKey: exchange.captureKey, limits: exchange.limits } } })
      return credentials
    },
    // Refreshed capture tokens are saved only while this pairing is still
    // the one stored; after Disconnect, or a new pairing, the refresh stops
    // the request instead of bringing the old pairing back.
    saveCredentials(credentials) {
      return serially(async () => {
        if (!samePairing(await storedPairing(storage), credentials)) throw new ClipperDisconnectedError()
        await storage.set({ [CREDENTIALS_KEY]: credentials })
      })
    },
    // The same for a workspace's capture key fetched again after a rotation;
    // `pairing` is the credentials the request was made with.
    saveAuthorization(workspaceId, authorization, pairing) {
      return serially(async () => {
        if (!samePairing(await storedPairing(storage), pairing)) throw new ClipperDisconnectedError()
        const current = await storage.get([AUTHORIZATIONS_KEY])
        await storage.set({ [AUTHORIZATIONS_KEY]: { ...(record(current[AUTHORIZATIONS_KEY]) || {}), [workspaceId]: authorization } })
      })
    },
    // `pairing` is the credentials the clip was made with. `resealing` marks a
    // waiting retry sealed again before it is sent. It is saved only while it
    // still waits: once sent, dropped by the expiry, or past the time limit,
    // it is not saved or sent again (ClipperRetryGoneError).
    savePreparedCapture({ context, envelope, receipt = null, plaintext, resealing = false, pairing }) {
      if (!validContext(context) || !validEnvelope(envelope)) return Promise.reject(new Error('CLIPPER_CAPTURE_INVALID'))
      if (!pairing) return Promise.reject(new Error('CLIPPER_PAIRING_REQUIRED'))
      return serially(async () => {
        // A clip that reaches its save after Disconnect, or after another
        // pairing replaced its own, keeps nothing.
        const stored = await storedPairing(storage)
        if (!samePairing(stored, pairing) || stored.clientId !== context.clientId) throw new ClipperDisconnectedError()
        const previous = await readRetries(storage)
        const index = previous.findIndex((item) => item.context.captureId === context.captureId)
        if (resealing) await stillWaiting(storage, previous, index, now())
        // A capture saved again keeps the time it was first saved, so sealing
        // it again never makes it wait longer than the limit.
        const savedAt = previous[index]?.savedAt ?? now()
        const prepared = { context: { ...context }, envelope: storedEnvelope(envelope), receipt, ...(plaintext === undefined ? {} : { payloadCiphertext: await encryptRetry(storage, plaintext, context) }), savedAt }
        // A capture saved again (sealed again after a rotation, or to both keys)
        // keeps its place in the list; a new one goes to the back.
        const others = previous.filter((item) => item.context.captureId !== context.captureId)
        const next = index === -1 ? [...others, prepared] : [...others.slice(0, index), prepared, ...others.slice(index)]
        await writeRetries(storage, next.slice(-50))
        return prepared
      })
    },
    // Right before a waiting retry is sent: it goes only while its pairing is
    // still stored and it still waits. A request already on its way can't be
    // called back, so Disconnect clears the clips; it can't promise that one
    // being sent at that moment doesn't arrive.
    checkRetryCanBeSent(captureId, pairing) {
      return serially(async () => {
        if (!samePairing(await storedPairing(storage), pairing)) throw new ClipperDisconnectedError()
        const captures = await readRetries(storage)
        await stillWaiting(storage, captures, captures.findIndex((item) => item.context.captureId === captureId), now())
      })
    },
    // AuroraCloud refused the capture token of `pairing`, the credentials the
    // request was made with (their refresh token as it was when refused). It
    // ends only while that pairing is still the stored one: the same client
    // and pairing ID (a pairing made again meanwhile has a new pairing ID),
    // and the same refresh token (a request made without one is not taken
    // for a pairing that has one). With nothing stored there is nothing left
    // to end, and nothing is written back after Disconnect. `beforeRemoving`
    // runs first, in the queue. A 401 removes the credentials and every
    // workspace authorization made under them, in one write. A 403 removes the
    // credentials and that workspace's authorization; the others stay.
    endRefusedPairing({ status, workspaceId = null, pairing, beforeRemoving }) {
      return serially(async () => {
        const stored = await storedPairing(storage)
        if (!isPairing(stored, pairing)) return false
        beforeRemoving?.()
        if (status === 401) {
          await storage.remove([CREDENTIALS_KEY, AUTHORIZATIONS_KEY])
          return true
        }
        const current = await storage.get([AUTHORIZATIONS_KEY])
        const authorizations = { ...(record(current[AUTHORIZATIONS_KEY]) || {}) }
        delete authorizations[workspaceId]
        await storage.remove(CREDENTIALS_KEY)
        await storage.set({ [AUTHORIZATIONS_KEY]: authorizations })
        return true
      })
    },
    openPreparedPayload(prepared) {
      if (!prepared?.payloadCiphertext) throw new Error('CLIPPER_RETRY_PAYLOAD_UNAVAILABLE')
      return decryptRetry(storage, prepared.payloadCiphertext, prepared.context)
    },
    getPreparedCaptures() {
      return readRetries(storage)
    },
    clearPreparedCapture(captureId) {
      if (!captureId) return Promise.resolve()
      return serially(async () => {
        const captures = await readRetries(storage)
        await writeRetries(storage, captures.filter((item) => item.context.captureId !== captureId))
      })
    },
    // Moves a waiting capture to the back of the list, so a retry that can't
    // go through yet doesn't hold up the captures behind it.
    deferPreparedCapture(captureId) {
      return serially(async () => {
        const captures = await readRetries(storage)
        const item = captures.find((candidate) => candidate.context.captureId === captureId)
        if (!item) return
        await writeRetries(storage, [...captures.filter((candidate) => candidate !== item), item])
      })
    },
    // Drops every retry that has waited longer than RETRY_MAX_AGE_MS, with its
    // stored clip, and the retry key once none is left. A retry without a
    // savedAt (from an older build) or with one in the future (the clock went
    // back) starts its wait now. Returns how many were dropped and adds them to
    // the count the popup shows once (peekDroppedCount, acknowledgeDroppedCount).
    dropExpiredCaptures() {
      return serially(async () => {
        const current = await storage.get([RETRY_KEY])
        if (!Array.isArray(current[RETRY_KEY])) {
          // Nothing waits, so no stored clip needs the key either.
          await storage.remove(RETRY_PAYLOAD_KEY)
          return 0
        }
        const at = now()
        const stored = await readRetries(storage)
        const captures = stored.map((item) => (item.savedAt === null || item.savedAt > at ? { ...item, savedAt: at } : item))
        const kept = captures.filter((item) => at - item.savedAt < RETRY_MAX_AGE_MS)
        const dropped = captures.length - kept.length
        const stamped = captures.some((item, index) => item !== stored[index])
        // An empty list (older builds leave one after the last send) is
        // removed too, and with it the key.
        if (dropped || stamped || !kept.length || kept.length !== current[RETRY_KEY].length) await writeRetries(storage, kept)
        if (dropped) await countDropped(storage, dropped)
        return dropped
      })
    },
    // How many retries expired that the popup hasn't said yet (`count`), and
    // the running total that includes them (`through`). The popup
    // acknowledges `through` once it has shown the count, so a popup that
    // closed before it could show it leaves the count for the next one, and
    // two popups that showed the same count can't hide one counted after.
    async peekDroppedCount() {
      const { total, shown } = await droppedRecord(storage)
      return { count: total - shown, through: total }
    },
    acknowledgeDroppedCount(through) {
      return serially(async () => {
        if (!Number.isSafeInteger(through) || through < 1) return
        const { total, shown } = await droppedRecord(storage)
        const next = Math.max(shown, Math.min(through, total))
        if (next !== shown) await storage.set({ [RETRY_DROPPED_KEY]: { total, shown: next } })
      })
    },
    // Disconnect: the scoped credentials, the workspace authorizations, every
    // waiting retry with its stored clip, and the retry key. The account
    // session and the connection settings stay. When `expectedCaptureIds` is
    // given (the clips the person was told would be cleared) and other clips
    // wait now, nothing is cleared and the clips waiting now come back, so the
    // popup can ask again.
    disconnect({ expectedCaptureIds } = {}) {
      return serially(async () => {
        const waiting = (await readRetries(storage)).map((item) => item.context.captureId)
        if (Array.isArray(expectedCaptureIds) && !sameCaptures(waiting, expectedCaptureIds)) return { disconnected: false, waiting }
        await storage.remove([CREDENTIALS_KEY, AUTHORIZATIONS_KEY, RETRY_KEY, RETRY_PAYLOAD_KEY, RETRY_DROPPED_KEY])
        return { disconnected: true, cleared: waiting.length }
      })
    },
  }
}

const sameCaptures = (left, right) => left.length === right.length && [...left].sort().join('\n') === [...right].sort().join('\n')

// Runs inside the queue. A retry no longer in the list is gone; one in the
// list but past the time limit (it crossed it while being sent) is dropped
// here and counted like any other expired retry.
async function stillWaiting(storage, captures, index, at) {
  if (index === -1) throw new ClipperRetryGoneError()
  const item = captures[index]
  if (item.savedAt === null || at - item.savedAt < RETRY_MAX_AGE_MS) return
  await writeRetries(storage, captures.filter((candidate) => candidate !== item))
  await countDropped(storage, 1)
  throw new ClipperRetryGoneError(true)
}

// The retries dropped so far (`total`) and how many of them the popup has
// said (`shown`). Both only grow until Disconnect removes them.
async function droppedRecord(storage) {
  const { [RETRY_DROPPED_KEY]: stored } = await storage.get({ [RETRY_DROPPED_KEY]: null })
  const total = Number.isSafeInteger(stored?.total) && stored.total > 0 ? stored.total : 0
  const shown = Number.isSafeInteger(stored?.shown) && stored.shown > 0 ? Math.min(stored.shown, total) : 0
  return { total, shown }
}

async function countDropped(storage, dropped) {
  const { total, shown } = await droppedRecord(storage)
  await storage.set({ [RETRY_DROPPED_KEY]: { total: total + dropped, shown } })
}

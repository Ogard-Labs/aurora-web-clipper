import { CLIENT_CAPABILITIES, SessionElsewhereError, sessionServes } from './auth.js'
import { ClipperDisconnectedError } from './clipperState.js'

// `credential` says which credential the failed request was made with:
// 'clipper' for the clipper's own capture token (and its refresh), 'session'
// for the person's account session, null for neither. The popup uses it to
// tell a refused capture token, which ends only the pairing, from a refused
// account session, which signs the person out (popup.js).
export class ClipperApiError extends Error {
  constructor(message, status, payload = {}, credential = null) {
    super(message)
    this.name = 'ClipperApiError'
    this.status = status
    this.payload = payload
    this.credential = credential
  }
}

// For a refused capture token, the error also keeps (not enumerable, so it is
// never sent or stored with the error) the pairing it was made with: its
// client, pairing ID and refresh token. The cleanup then ends that pairing
// only, not one that replaced it while the request was out (endRefusedPairing
// in clipperState.js).
function madeWith(credential, error, used = null) {
  if (!(error instanceof ClipperApiError)) return error
  if (error.credential === null) error.credential = credential
  if (credential === 'clipper' && used && !('pairingUsed' in error)) {
    const pairingUsed = { clientId: used.clientId ?? null, pairingId: used.pairingId ?? null, refreshToken: typeof used.refreshToken === 'string' ? used.refreshToken : null }
    Object.defineProperty(error, 'pairingUsed', { value: pairingUsed, enumerable: false })
  }
  return error
}

// AuroraCloud rotates the clipper's refresh token on every refresh and keeps
// no grace for the old one, so a second refresh with it is refused (401). Two
// clips refreshing at once, or one still holding the old token, would then end
// a pairing that is still good. So concurrent refreshes of one token share a
// single request, and a caller still holding a rotated token gets the tokens
// that replaced it, as refreshSession in auth.js does for the account session.
const clipperRefreshesInFlight = new Map()
const rotatedClipperTokens = new Map()
const ROTATED_TOKENS_MEMORY_MS = 10 * 60 * 1000
// The refresh tokens of pairings that ended, for as long as replaced tokens
// are kept, and whether AuroraCloud refused them. A request that read the
// pairing before it ended still holds its tokens: it doesn't refresh them,
// and a refresh that was already out puts nothing back.
const endedRefreshTokens = new Map()

// Both are kept no longer than needed: an entry past the limit goes the next
// time the memory is used, and every replaced token when a pairing ends.
function pruneClipperTokens(at) {
  for (const [each, entry] of rotatedClipperTokens) if (at - entry.at >= ROTATED_TOKENS_MEMORY_MS) rotatedClipperTokens.delete(each)
  for (const [token, ended] of endedRefreshTokens) if (at - ended.at >= ROTATED_TOKENS_MEMORY_MS) endedRefreshTokens.delete(token)
}

// `replaced` is the refresh token these tokens replaced.
function rememberRotated(key, tokens, replaced) {
  const at = Date.now()
  pruneClipperTokens(at)
  rotatedClipperTokens.set(key, { tokens, at, replaced })
}

function endedPairing(refreshToken) {
  const ended = endedRefreshTokens.get(refreshToken)
  if (ended && Date.now() - ended.at < ROTATED_TOKENS_MEMORY_MS) return ended
  endedRefreshTokens.delete(refreshToken)
  return null
}

// A request of a pairing that ended stops as the pairing ended: refused by
// AuroraCloud (a capture-token 401, so the popup offers to pair again), or
// turned off in this browser. Its cleanup ends only the pairing it was made
// with, so a pairing made since is never removed (endRefusedPairing in
// clipperState.js).
function endedPairingError(ended, used) {
  if (!ended.refused) return new ClipperDisconnectedError()
  return madeWith('clipper', new ClipperApiError('Clipper authorization is no longer accepted.', 401, {}, 'clipper'), used)
}

// A clip or retry that read a pairing which has since ended stops as that
// pairing ended. Its writes find the pairing gone (ClipperDisconnectedError in
// clipperState.js); if AuroraCloud refused that pairing, the clip gets the same
// 401 as any request of it, so the popup offers to pair again rather than
// saying encrypted capture was turned off. `credentials` are the ones the clip
// holds now, a refresh included.
export function asEndedPairing(error, credentials) {
  if (!(error instanceof ClipperDisconnectedError) || typeof credentials?.refreshToken !== 'string') return error
  const ended = endedPairing(credentials.refreshToken)
  return ended?.refused ? endedPairingError(ended, credentials) : error
}

function rotatedFor(key) {
  const entry = rotatedClipperTokens.get(key)
  if (entry && Date.now() - entry.at < ROTATED_TOKENS_MEMORY_MS) return entry.tokens
  rotatedClipperTokens.delete(key)
  return null
}

// `endedRefreshToken` is the refresh token stored for the pairing that ended;
// `refused` says AuroraCloud refused it. Once said, that stays: the storage
// listener, which can't tell why a pairing was removed, doesn't undo it. A
// clip may still hold a refresh token this pairing has replaced since that
// clip read it, or one a refresh handed out just before the pairing ended;
// those tokens ended with the pairing too, the same way.
export function forgetClipperTokens(endedRefreshToken = null, { refused = false } = {}) {
  const at = Date.now()
  pruneClipperTokens(at)
  if (typeof endedRefreshToken === 'string') {
    const ended = new Set([endedRefreshToken])
    for (let grew = true; grew;) {
      grew = false
      for (const entry of rotatedClipperTokens.values()) {
        for (const [from, to] of [[entry.tokens.refreshToken, entry.replaced], [entry.replaced, entry.tokens.refreshToken]]) {
          if (ended.has(from) && !ended.has(to)) { ended.add(to); grew = true }
        }
      }
    }
    for (const token of ended) endedRefreshTokens.set(token, { at, refused: refused || Boolean(endedRefreshTokens.get(token)?.refused) })
  }
  rotatedClipperTokens.clear()
}

// For tests: starts with nothing remembered, no refresh out and no pairing ended.
export function resetClipperTokenMemory() {
  rotatedClipperTokens.clear()
  clipperRefreshesInFlight.clear()
  endedRefreshTokens.clear()
}

// For tests: how many ended pairings are kept.
export function endedClipperPairingCount() {
  return endedRefreshTokens.size
}

// For tests: how many replaced tokens are remembered.
export function rememberedClipperTokenCount() {
  return rotatedClipperTokens.size
}

export function normalizeClipperApiUrl(value) {
  const normalized = String(value || '').trim().replace(/\/+$/, '')
  if (!normalized) throw new Error('CLIPPER_API_URL_REQUIRED')
  const url = new URL(normalized)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1'))) throw new Error('CLIPPER_API_ORIGIN_INVALID')
  return normalized
}

export async function requestClipperApiOriginPermission(apiUrl, permissionsApi = globalThis.chrome?.permissions) {
  const normalized = normalizeClipperApiUrl(apiUrl)
  const url = new URL(normalized)
  const origin = `${url.protocol}//${url.host}/*`
  if (origin === 'https://api.aurora.ink/*' || origin === 'https://api.auroradocs.eu/*' || url.hostname === 'localhost' || url.hostname === '127.0.0.1') return true
  if (!permissionsApi?.request) return false
  return permissionsApi.request({ origins: [origin] })
}

export function createClipperApi({ apiUrl, credentials, fetchImpl = fetch, permissionsApi, onCredentials, onAuthorizationStale } = {}) {
  const normalizedApiUrl = normalizeClipperApiUrl(apiUrl)
  let currentCredentials = credentials

  async function request(path, init = {}, token) {
    const headers = new Headers(init.headers)
    headers.set('Content-Type', 'application/json')
    if (token) headers.set('Authorization', `Bearer ${token}`)
    const response = await fetchImpl(`${normalizedApiUrl}${path}`, { ...init, credentials: 'omit', headers })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) throw new ClipperApiError(String(payload.message || payload.error || `AuroraCloud returned HTTP ${response.status}.`), response.status, payload)
    return payload
  }

  async function refreshClipperCredential() {
    if (!currentCredentials?.refreshToken) throw new ClipperApiError('Clipper authorization is unavailable.', 401, {}, 'clipper')
    const replacing = currentCredentials.refreshToken
    // A pairing that has ended is not refreshed at all.
    const endedBefore = endedPairing(replacing)
    if (endedBefore) throw endedPairingError(endedBefore, currentCredentials)
    const key = `${normalizedApiUrl} ${replacing}`
    let tokens = rotatedFor(key)
    if (!tokens) {
      let pending = clipperRefreshesInFlight.get(key)
      if (!pending) {
        pending = request('/api/clipper/token/refresh', { method: 'POST', body: JSON.stringify({ refreshToken: currentCredentials.refreshToken }) })
          .then((response) => {
            if (typeof response.accessToken !== 'string' || typeof response.refreshToken !== 'string') throw new ClipperApiError('AuroraCloud returned invalid clipper credentials.', 500, response, 'clipper')
            const next = { accessToken: response.accessToken, refreshToken: response.refreshToken }
            if (!endedPairing(replacing)) rememberRotated(key, next, replacing)
            return next
          })
          .finally(() => clipperRefreshesInFlight.delete(key))
        clipperRefreshesInFlight.set(key, pending)
      }
      // Labelled here as well, for a caller that awaits the refresh itself.
      tokens = await pending.catch((error) => { throw madeWith('clipper', error, currentCredentials) })
    }
    // Nor is one that ended while the refresh was out (Disconnect, or the
    // cleanup after a refusal): its new tokens are neither saved nor used, so
    // the pairing isn't written back and the clip isn't sent.
    const endedMeanwhile = endedPairing(replacing)
    if (endedMeanwhile) throw endedPairingError(endedMeanwhile, currentCredentials)
    currentCredentials = { ...currentCredentials, ...tokens }
    await onCredentials?.(currentCredentials)
    return currentCredentials
  }

  // Every request made with the capture token, its refresh included. A 401 or
  // 403 is already labelled in scopedOnce, before the cleanup reads the label;
  // this also labels the 401 for a missing access token, with the pairing
  // stored beside it, so the worker can tell which pairing it was.
  async function scoped(run) {
    try {
      return await scopedOnce(run)
    } catch (error) {
      throw madeWith('clipper', error, currentCredentials)
    }
  }

  async function scopedOnce(run) {
    if (!currentCredentials?.accessToken) throw new ClipperApiError('Pair this clipper before capturing.', 401, {}, 'clipper')
    try {
      return await run(currentCredentials.accessToken)
    } catch (error) {
      if (!(error instanceof ClipperApiError)) throw error
      if (error.status === 403) {
        await onAuthorizationStale?.(madeWith('clipper', error, currentCredentials))
        throw error
      }
      if (error.status !== 401) throw error
      try {
        const next = await refreshClipperCredential()
        return await run(next.accessToken)
      } catch (retryError) {
        if (retryError instanceof ClipperApiError && (retryError.status === 401 || retryError.status === 403)) await onAuthorizationStale?.(madeWith('clipper', retryError, currentCredentials))
        throw retryError
      }
    }
  }

  return {
    // Made with the account session (`input.session`), which goes only to the
    // AuroraCloud that issued it (sessionServes in auth.js).
    async startClipperPairing(input) {
      if (input.session && !sessionServes(input.session, normalizedApiUrl)) throw new SessionElsewhereError(normalizedApiUrl)
      if (!await requestClipperApiOriginPermission(normalizedApiUrl, permissionsApi)) throw new ClipperApiError('Allow the configured AuroraCloud origin before pairing this clipper.', 403)
      const sessionToken = input.session?.accessToken
      // It says hybrid-read, as every account-session request does (auth.js).
      const headers = sessionToken ? { 'X-Aurora-Client-Capabilities': CLIENT_CAPABILITIES } : {}
      return request('/api/clipper/pairings', { method: 'POST', headers, body: JSON.stringify({ workspaceId: input.workspaceId, deviceId: input.deviceId, deviceLabel: input.deviceLabel, exchangeSecret: input.exchangeSecret }) }, sessionToken)
        .catch((error) => { throw sessionToken ? madeWith('session', error) : error })
    },
    pollPairingExchange(input) {
      return request(`/api/clipper/pairings/${encodeURIComponent(input.pairingCode)}/exchange`, { method: 'POST', body: JSON.stringify({ exchangeSecret: input.exchangeSecret }) })
    },
    refreshClipperCredential,
    async listClipperAuthorizations() {
      const result = await scoped((token) => request('/api/clipper/authorizations', {}, token))
      return Array.isArray(result.authorizations) ? result.authorizations : []
    },
    submitEncryptedCapture(input) {
      // A version 2 envelope carries its ML-KEM-768 ciphertext as well.
      const envelope = input.envelope.version === 2
        ? { version: 2, ephemeralPublicKey: input.envelope.ephemeralPublicKey, kemCiphertext: input.envelope.kemCiphertext, ciphertext: input.envelope.ciphertext }
        : { version: input.envelope.version, ephemeralPublicKey: input.envelope.ephemeralPublicKey, ciphertext: input.envelope.ciphertext }
      return scoped((token) => request(`/api/clipper/workspaces/${encodeURIComponent(input.workspaceId)}/captures`, {
        method: 'POST',
        body: JSON.stringify({ captureId: input.captureId, generation: input.generation, envelopeVersion: input.envelopeVersion, envelope }),
      }, token))
    },
    getCredentials: () => currentCredentials,
  }
}

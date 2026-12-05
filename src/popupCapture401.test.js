import assert from 'node:assert/strict'
import test from 'node:test'
import { CAPTURE_ENVELOPE_V2_VECTOR as vector } from './captureEnvelopeV2.vector.js'
import { jsonResponse, loadExtension, settle } from './popupHarness.js'
import { pairingEndedMessage } from './popupState.js'

// A 401 for the clipper's own capture token ends only its pairing and offers
// to pair again; a 401 for the account session still signs out (AUR-219).

const apiUrl = 'https://api.aurora.ink'
const encryptedId = 'wsencrypted0001'
const plainId = 'wsplain00000001'
const session = { accessToken: 'account-access', refreshToken: 'account-refresh', user: { email: 'person@example.test' } }
const paired = {
  clipperCredentials: { clientId: vector.context.clientId, accessToken: 'aur_clip_a_test', refreshToken: 'aur_clip_r_test' },
  clipperAuthorizations: {
    [encryptedId]: { workspaceId: encryptedId, captureKey: { generation: 1, envelopeVersion: 1, publicKey: vector.recipient.publicKey }, limits: {} },
    wsother00000001: { workspaceId: 'wsother00000001', captureKey: { generation: 1, envelopeVersion: 1, publicKey: vector.recipient.publicKey }, limits: {} },
  },
}
const workspaces = [{ id: encryptedId, name: 'Sealed', e2eeEnabled: true }, { id: plainId, name: 'Open', e2eeEnabled: false }]

// AuroraCloud: the workspace list works; `refuse` lists the paths that answer 401.
function aurora({ refuse = [] } = {}) {
  return async (url, init = {}) => {
    const { pathname } = new URL(url)
    if (refuse.includes(pathname)) return jsonResponse(401, { error: pathname.includes('/clipper/') ? 'Clipper authorization is invalid.' : 'Session expired.' })
    if (pathname === '/workspaces') return jsonResponse(200, { items: workspaces })
    if (pathname === '/api/clipper/pairings' && init.method === 'POST') return jsonResponse(201, { pairingCode: 'ABCD1234', expiresAt: new Date(Date.now() + 600_000).toISOString() })
    // The pairing poll stops at once, so no timer outlives the test.
    if (pathname.endsWith('/exchange')) return jsonResponse(400, { error: 'Not approved in this test.' })
    return jsonResponse(404, { error: `Not in this test: ${pathname}` })
  }
}

const capturesPath = `/api/clipper/workspaces/${encryptedId}/captures`
const capturePaths = [capturesPath, '/api/clipper/token/refresh']

test('a 401 for the capture token ends only the pairing: the account sign-in stays, and the popup offers to pair again', async () => {
  const popup = await loadExtension({ local: { session, ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora({ refuse: capturePaths }) })
  await popup.clipButton('page').click()
  await settle()

  const local = popup.chrome.storage.local.data
  assert.deepEqual(local.session, session, 'still signed in')
  assert.equal('clipperCredentials' in local, false)
  assert.equal('clipperAuthorizations' in local, false, 'every workspace authorization made under the refused token goes')
  assert.equal(popup.statusText(), pairingEndedMessage({ signedIn: true }))
  assert.equal(popup.element('status').dataset.kind, 'error')
  assert.equal(popup.element('statusAction').hidden, false)
  assert.equal(popup.element('statusAction').textContent, 'Pair again')
  assert.equal(popup.element('accountBar').hidden, false, 'the account bar still shows the person')
  assert.ok(popup.requests.some((request) => request.url.endsWith(capturesPath) && request.authorization === 'Bearer aur_clip_a_test'))
  assert.equal(popup.requests.some((request) => request.url.endsWith('/auth/refresh')), false, 'the account session is not touched')

  // Pair again starts a new pairing with the account session.
  await popup.element('statusAction').click()
  await settle()
  assert.ok(popup.requests.some((request) => request.url.endsWith('/api/clipper/pairings') && request.method === 'POST' && request.authorization === 'Bearer account-access'))
})

test('a 401 for the capture token with nobody signed in asks to sign in, then pair again', async () => {
  const popup = await loadExtension({ local: { ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora({ refuse: capturePaths }) })
  await popup.clipButton('page').click()
  await settle()

  assert.equal(popup.statusText(), pairingEndedMessage({ signedIn: false }))
  assert.equal(popup.element('statusAction').hidden, true)
  assert.equal(popup.element('stateConnect').hidden, false, 'the sign-in form shows')
  assert.equal('clipperCredentials' in popup.chrome.storage.local.data, false)
})

test('a 401 for the account session still signs out, and the pairing stays', async () => {
  const popup = await loadExtension({ local: { session, ...paired }, sync: { apiUrl, workspaceId: plainId }, fetch: aurora({ refuse: ['/api/collections/objects/records', '/auth/refresh'] }) })
  await popup.clipButton('page').click()
  await settle()

  const local = popup.chrome.storage.local.data
  assert.equal('session' in local, false, 'signed out')
  assert.deepEqual(local.clipperCredentials, paired.clipperCredentials, 'the pairing stays')
  assert.deepEqual(Object.keys(local.clipperAuthorizations).sort(), [encryptedId, 'wsother00000001'])
  assert.equal(popup.statusText(), 'Session expired.')
  assert.equal(popup.element('accountBar').hidden, true)
})

test('a 401 a worker sends without saying which credential it was for signs nobody out', async () => {
  // A worker from before this popup doesn't say; the popup no longer guesses.
  const popup = await loadExtension({
    local: { session, ...paired },
    sync: { apiUrl, workspaceId: plainId },
    fetch: aurora(),
    onMessage: async (message) => (message.type === 'AURORA_CLIP' ? { ok: false, error: 'Refused.', status: 401 } : undefined),
  })
  await popup.clipButton('page').click()
  assert.deepEqual(popup.chrome.storage.local.data.session, session)
  assert.equal(popup.statusText(), 'Refused.')
})

test('a 401 for the capture token on a shortcut clip ends only the pairing; the popup says so when it opens', async () => {
  const worker = await loadExtension({ local: { session, ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora({ refuse: capturePaths }) })
  for (const listener of worker.chrome.commands.onCommand.listeners) listener('clip-page', { id: 7, windowId: 1 })
  await settle()
  assert.deepEqual(worker.chrome.storage.local.data.session, session)
  assert.equal('clipperCredentials' in worker.chrome.storage.local.data, false)

  const popup = await loadExtension({ local: worker.chrome.storage.local.data, sync: { apiUrl, workspaceId: encryptedId }, session: worker.chrome.storage.session.data, fetch: aurora() })
  assert.equal(popup.statusText(), pairingEndedMessage({ signedIn: true }))
  assert.equal(popup.element('statusAction').textContent, 'Pair again')
})

test('a 401 for the capture token on Retry pending capture ends only the pairing and offers to pair again', async () => {
  const waiting = await loadExtension({ local: { session, ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora({ refuse: [] }) })
  // Make a clip wait: AuroraCloud can't be reached for this one.
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch') }
  await waiting.clipButton('page').click()
  await settle()
  assert.equal(waiting.chrome.storage.local.data.clipperRetryCaptures.length, 1)

  const popup = await loadExtension({ local: waiting.chrome.storage.local.data, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora({ refuse: capturePaths }) })
  assert.equal(popup.element('retryCapture').hidden, false)
  await popup.element('retryCapture').click()
  await settle()
  assert.deepEqual(popup.chrome.storage.local.data.session, session)
  assert.equal('clipperCredentials' in popup.chrome.storage.local.data, false)
  assert.equal(popup.statusText(), pairingEndedMessage({ signedIn: true }))
  assert.equal(popup.element('statusAction').textContent, 'Pair again')
})

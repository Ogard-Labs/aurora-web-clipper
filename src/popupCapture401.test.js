import assert from 'node:assert/strict'
import test, { beforeEach } from 'node:test'
import { CAPTURE_ENVELOPE_V2_VECTOR as vector } from './captureEnvelopeV2.vector.js'
import { createClipperApi, forgetClipperTokens, rememberedClipperTokenCount, resetClipperTokenMemory } from './clipperApi.js'
import { jsonResponse, loadExtension, settle, until } from './popupHarness.js'
import { pairedAgainMessage, pairingEndedMessage } from './popupState.js'

// The worker's token memory lives in clipperApi.js for the whole file, and
// the tests share refresh tokens such as aur_clip_r_test: a pairing one test
// ends would be ended for the next. Each starts with nothing remembered and
// no pairing ended.
beforeEach(() => resetClipperTokenMemory())

// A 401 for the clipper's own capture token ends only its pairing and offers
// to pair again; a 401 for the account session still signs out (AUR-219).

const apiUrl = 'https://api.aurora.ink'
const encryptedId = 'wsencrypted0001'
const plainId = 'wsplain00000001'
const session = { accessToken: 'account-access', refreshToken: 'account-refresh', user: { email: 'person@example.test' }, apiUrl }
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
    if (pathname === '/api/clipper/pairings' && init.method === 'POST') return jsonResponse(201, { pairingCode: 'ABCD1234', expiresAt: new Date(Date.now() + 1000).toISOString() })
    // Not approved yet; the pairing expires in a second, so no poll outlives the test.
    if (pathname.endsWith('/exchange')) return jsonResponse(410, { error: 'Not approved yet.' })
    return jsonResponse(404, { error: `Not in this test: ${pathname}` })
  }
}

const capturesPath = `/api/clipper/workspaces/${encryptedId}/captures`
const capturePaths = [capturesPath, '/api/clipper/token/refresh']

test('a 401 for the capture token ends only the pairing: the account sign-in stays, and the popup offers to pair again', async () => {
  const popup = await loadExtension({ local: { session, ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora({ refuse: capturePaths }) })
  // What the worker answers the popup, to check no capture token goes with it.
  const answers = []
  const send = popup.chrome.runtime.sendMessage
  popup.chrome.runtime.sendMessage = async (message) => { const answer = await send(message); answers.push(answer); return answer }
  await popup.clipButton('page').click()
  await settle()

  const local = popup.chrome.storage.local.data
  assert.equal(JSON.stringify(answers).includes('aur_clip_'), false, 'no capture token in what the popup gets')
  assert.equal(JSON.stringify(popup.chrome.storage.session.data).includes('aur_clip_'), false)
  assert.deepEqual(local.session, session, 'still signed in')
  assert.equal('clipperCredentials' in local, false)
  assert.equal('clipperAuthorizations' in local, false, 'every workspace authorization made under the refused token goes')
  assert.equal(popup.statusText(), pairingEndedMessage({ signedIn: true, waiting: true }))
  assert.equal(popup.element('status').dataset.kind, 'error')
  assert.equal(popup.visible('status'), true)
  assert.equal(popup.visible('statusAction'), true)
  assert.equal(popup.element('statusAction').textContent, 'Pair again')
  assert.equal(popup.visible('accountBar'), true, 'the account bar still shows the person')
  assert.ok(popup.requests.some((request) => request.url.endsWith(capturesPath) && request.authorization === 'Bearer aur_clip_a_test'))
  assert.equal(popup.requests.some((request) => request.url.endsWith('/auth/refresh')), false, 'the account session is not touched')

  // Pair again starts one new pairing with the account session, and the offer goes.
  const pairAgain = popup.element('statusAction')
  const handlers = pairAgain.listeners.click
  await pairAgain.click()
  await settle()
  const starts = () => popup.requests.filter((request) => request.url.endsWith('/api/clipper/pairings') && request.method === 'POST')
  assert.deepEqual(starts().map((request) => request.authorization), ['Bearer account-access'])
  assert.equal(popup.visible('statusAction'), false)
  assert.equal(popup.visible('pairingCode'), true, 'the new code shows')
  assert.equal(local.clipperSettings?.apiUrl, undefined, 'the paired server is written when the pairing completes, not when it starts')
  // While that pairing waits for approval, neither a late second press of
  // Pair again nor the Enable encrypted capture button starts another one.
  for (const handler of [...handlers, ...popup.element('pairClipper').listeners.click]) await handler()
  await settle()
  assert.equal(starts().length, 1)
})

test('a 401 for the capture token with nobody signed in asks to sign in, then pair again', async () => {
  const popup = await loadExtension({ local: { ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora({ refuse: capturePaths }) })
  await popup.clipButton('page').click()
  await settle()

  assert.equal(popup.statusText(), pairingEndedMessage({ signedIn: false, waiting: true }))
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
  // Nothing awaits a shortcut clip; wait for the worker to record its result.
  await until(() => 'lastCapture' in worker.chrome.storage.session.data)
  assert.equal(JSON.stringify(worker.chrome.storage.session.data).includes('aur_clip_'), false, 'no capture token in the recorded result')
  assert.deepEqual(worker.chrome.storage.local.data.session, session)
  assert.equal('clipperCredentials' in worker.chrome.storage.local.data, false)
  assert.equal('clipperAuthorizations' in worker.chrome.storage.local.data, false, 'every workspace authorization goes')

  const popup = await loadExtension({ local: worker.chrome.storage.local.data, sync: { apiUrl, workspaceId: encryptedId }, session: worker.chrome.storage.session.data, fetch: aurora() })
  assert.equal(popup.statusText(), pairingEndedMessage({ signedIn: true, waiting: true }))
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
  assert.equal('clipperAuthorizations' in popup.chrome.storage.local.data, false, 'every workspace authorization goes')
  assert.equal(popup.statusText(), pairingEndedMessage({ signedIn: true, waiting: true }))
  assert.equal(popup.element('statusAction').textContent, 'Pair again')
})

test('Pair again with an access token that has expired refreshes the account session once and starts the pairing with the new token', async () => {
  // The access token expires after the clip, before Pair again.
  let expired = false
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url)
    const bearer = new Headers(init.headers).get('Authorization')
    if (pathname === '/auth/refresh') return jsonResponse(200, { accessToken: 'account-access-2', refreshToken: 'account-refresh-2', user: session.user })
    if (expired && bearer === 'Bearer account-access') return jsonResponse(401, { error: 'Token expired.' })
    return aurora({ refuse: capturePaths })(url, init)
  }
  const popup = await loadExtension({ local: { session: { ...session, refreshToken: 'account-refresh-pair' }, ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch })
  await popup.clipButton('page').click()
  expired = true
  await popup.element('statusAction').click()
  await settle()
  const starts = popup.requests.filter((request) => request.url.endsWith('/api/clipper/pairings')).map((request) => request.authorization)
  assert.deepEqual(starts, ['Bearer account-access', 'Bearer account-access-2'])
  assert.equal(popup.element('stateApprove').hidden, false)
  assert.equal(popup.chrome.storage.local.data.session.accessToken, 'account-access-2')
})

test('Pair again when the account session is refused too signs out and says so', async () => {
  let workspaceLists = 0
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url)
    if (pathname === '/workspaces' && (workspaceLists += 1) > 1) return jsonResponse(401, { error: 'Token expired.' })
    if (pathname === '/auth/refresh' || pathname === '/api/clipper/pairings') return jsonResponse(401, { error: 'Session expired.' })
    return aurora({ refuse: capturePaths })(url, init)
  }
  const popup = await loadExtension({ local: { session: { ...session, refreshToken: 'account-refresh-refused' }, ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch })
  await popup.clipButton('page').click()
  await popup.element('statusAction').click()
  await settle()
  assert.equal('session' in popup.chrome.storage.local.data, false)
  assert.equal(popup.statusText(), 'Your Aurora session has ended. Sign in again.')
  assert.equal(popup.element('status').dataset.kind, 'error')
  assert.equal(popup.visible('status'), true)
  assert.equal(popup.visible('stateConnect'), true, 'the sign-in form shows')
})

test('a pairing that could not start says why where it can be seen', async () => {
  // Signed in, not paired: Enable encrypted capture, and AuroraCloud is busy.
  const busy = async (url, init = {}) => (new URL(url).pathname === '/api/clipper/pairings' ? jsonResponse(503, { error: 'AuroraCloud is busy. Try again shortly.' }) : aurora()(url, init))
  const popup = await loadExtension({ local: { session }, sync: { apiUrl, workspaceId: encryptedId }, fetch: busy })
  assert.equal(popup.visible('pairClipper'), true)
  await popup.element('pairClipper').click()
  assert.equal(popup.statusText(), 'AuroraCloud is busy. Try again shortly.')
  assert.equal(popup.visible('status'), true)
  assert.deepEqual(popup.chrome.storage.local.data.session, session, 'still signed in')
})

test('a script in a page tab cannot ask the worker to clip, retry, list workspaces or sign in', async () => {
  const popup = await loadExtension({ local: { session, ...paired }, sync: { apiUrl, workspaceId: plainId }, fetch: aurora() })
  const before = popup.requests.length
  for (const type of ['AURORA_CLIP', 'AURORA_RETRY_CAPTURE', 'AURORA_LIST_WORKSPACES', 'AURORA_FIND_CLIP', 'AURORA_CAPTURE_ACTIVE_TAB', 'AURORA_OAUTH_SIGN_IN']) {
    assert.equal(await popup.fromTab({ type, mode: 'page', url: 'https://example.com/article' }), undefined, type)
  }
  // Nor can another extension's message reach the sign-in.
  const fromOther = (message) => new Promise((resolve) => {
    let waiting = false
    for (const listener of popup.chrome.runtime.onMessage.listeners) if (listener(message, { id: 'otherextensionid' }, resolve) === true) waiting = true
    if (!waiting) resolve(undefined)
  })
  assert.equal(await fromOther({ type: 'AURORA_OAUTH_SIGN_IN' }), undefined)
  await settle()
  assert.equal(popup.requests.length, before, 'nothing was sent to AuroraCloud')
  assert.deepEqual(popup.chrome.storage.local.data.session, session)
})

test('a refused capture token on a shortcut clip leaves a pairing that replaced it while the clip was out', async () => {
  const fresh = { clientId: vector.context.clientId, accessToken: 'aur_clip_a_fresh', refreshToken: 'aur_clip_r_fresh' }
  const refusing = aurora({ refuse: capturePaths })
  const fetch = async (url, init = {}) => {
    // This browser is paired again (same client, new tokens) while the clip is out.
    if (new URL(url).pathname === capturesPath) await globalThis.chrome.storage.local.set({ clipperCredentials: fresh })
    return refusing(url, init)
  }
  const worker = await loadExtension({ local: { session, ...paired, clipperCredentials: { ...paired.clipperCredentials, refreshToken: 'aur_clip_r_replaced' } }, sync: { apiUrl, workspaceId: encryptedId }, fetch })
  for (const listener of worker.chrome.commands.onCommand.listeners) listener('clip-page', { id: 7, windowId: 1 })
  await until(() => 'lastCapture' in worker.chrome.storage.session.data)
  assert.deepEqual(worker.chrome.storage.local.data.clipperCredentials, fresh)
  assert.deepEqual(Object.keys(worker.chrome.storage.local.data.clipperAuthorizations).sort(), [encryptedId, 'wsother00000001'])

  // Encrypted capture is still on, so the popup doesn't say it was turned off or offer to pair.
  const popup = await loadExtension({ local: worker.chrome.storage.local.data, sync: { apiUrl, workspaceId: encryptedId }, session: worker.chrome.storage.session.data, fetch: aurora() })
  assert.equal(popup.statusText(), pairedAgainMessage({ waiting: true }))
  assert.equal(popup.visible('statusAction'), false)
  for (const handler of popup.element('pairClipper').listeners.click) await handler()
  await settle()
  assert.equal(popup.requests.filter((request) => request.url.endsWith('/api/clipper/pairings')).length, 0, 'no pairing starts while paired')
})

// AuroraCloud refuses the clip's token and its refresh; meanwhile this browser
// is paired again (new tokens, from the same or another client).
// `settings` is what the new pairing writes to clipperSettings, if anything.
function pairedAgainWhileOut(fresh, settings = null) {
  const refusing = aurora({ refuse: capturePaths })
  return async (url, init = {}) => {
    if (new URL(url).pathname === capturesPath) await globalThis.chrome.storage.local.set({ clipperCredentials: fresh, ...(settings ? { clipperSettings: settings } : {}) })
    return refusing(url, init)
  }
}

test('a clip from the popup refused while this browser was paired again says encrypted capture is still on', async () => {
  const fresh = { clientId: vector.context.clientId, accessToken: 'aur_clip_a_freshpop', refreshToken: 'aur_clip_r_freshpop' }
  const popup = await loadExtension({ local: { session, ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch: pairedAgainWhileOut(fresh) })
  await popup.clipButton('page').click()
  await settle()
  assert.deepEqual(popup.chrome.storage.local.data.clipperCredentials, fresh)
  assert.equal(popup.statusText(), pairedAgainMessage({ waiting: true }))
  assert.equal(popup.visible('statusAction'), false)
})

test('Retry pending capture refused while this browser was paired again says encrypted capture is still on', async () => {
  const waiting = await loadExtension({ local: { session, ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora() })
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch') }
  await waiting.clipButton('page').click()
  await settle()
  assert.equal(waiting.chrome.storage.local.data.clipperRetryCaptures.length, 1)

  const fresh = { clientId: vector.context.clientId, accessToken: 'aur_clip_a_freshretry', refreshToken: 'aur_clip_r_freshretry' }
  const popup = await loadExtension({ local: waiting.chrome.storage.local.data, sync: { apiUrl, workspaceId: encryptedId }, fetch: pairedAgainWhileOut(fresh) })
  await popup.element('retryCapture').click()
  await settle()
  assert.deepEqual(popup.chrome.storage.local.data.clipperCredentials, fresh)
  assert.equal(popup.statusText(), pairedAgainMessage({ waiting: true }))
  assert.equal(popup.visible('statusAction'), false)
})

test('when a refused capture token ends the pairing, the worker forgets the replaced tokens it remembered, and a clip still holding the old token hears it was refused', async () => {
  // The refresh works, then AuroraCloud refuses the new token too: the pairing ends.
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url)
    if (pathname === '/api/clipper/token/refresh') return jsonResponse(200, { accessToken: 'aur_clip_a_forget1', refreshToken: 'aur_clip_r_forget1' })
    if (pathname === capturesPath) return jsonResponse(401, { error: 'Invalid clipper access token.' })
    return aurora()(url, init)
  }
  const worker = await loadExtension({ local: { ...paired, clipperCredentials: { ...paired.clipperCredentials, refreshToken: 'aur_clip_r_forget0' } }, sync: { apiUrl, workspaceId: encryptedId }, fetch })
  for (const listener of worker.chrome.commands.onCommand.listeners) listener('clip-page', { id: 7, windowId: 1 })
  await until(() => 'lastCapture' in worker.chrome.storage.session.data)
  assert.equal('clipperCredentials' in worker.chrome.storage.local.data, false)

  assert.equal(rememberedClipperTokenCount(), 0, 'the replacing tokens are not handed out')

  // Whoever still holds the old refresh token gets no new tokens: it ended with the pairing, refused.
  let refreshes = 0
  const askEach = async (url) => { if (url.endsWith('/token/refresh')) refreshes += 1; return jsonResponse(401, { error: 'Invalid clipper refresh token.' }) }
  const error = await createClipperApi({ apiUrl, credentials: { clientId: vector.context.clientId, accessToken: 'aur_clip_a_stale', refreshToken: 'aur_clip_r_forget0' }, fetchImpl: askEach }).listClipperAuthorizations().catch((caught) => caught)
  assert.ok(error.status === 401 && error.credential === 'clipper', String(error))
  assert.equal(refreshes, 0)
})

// Disconnect asks first (AUR-218); this confirms it.
async function disconnect(popup) {
  await popup.element('signOutReady').click()
  await settle()
  assert.equal(popup.element('statusAction').textContent, 'Disconnect')
  await popup.element('statusAction').click()
  await settle()
}

test('Disconnect in the popup makes the worker forget the replaced tokens it remembered', async () => {
  const popup = await loadExtension({ local: { session, ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora() })
  // A refresh in this worker remembers the tokens it replaced.
  const refreshed = async () => jsonResponse(200, { accessToken: 'aur_clip_a_kept1', refreshToken: 'aur_clip_r_kept1' })
  await createClipperApi({ apiUrl, credentials: { clientId: vector.context.clientId, accessToken: 'aur_clip_a_kept0', refreshToken: 'aur_clip_r_kept0' }, fetchImpl: async (url, init) => (url.endsWith('/token/refresh') ? refreshed() : jsonResponse(401, {})) }).listClipperAuthorizations().catch(() => {})
  assert.equal(rememberedClipperTokenCount(), 1)
  await disconnect(popup)
  assert.equal('clipperCredentials' in popup.chrome.storage.local.data, false)
  assert.equal(rememberedClipperTokenCount(), 0)
})

test('saving refreshed tokens leaves the replaced tokens the worker remembered', async () => {
  const popup = await loadExtension({ local: { session, ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora() })
  const refreshed = async () => jsonResponse(200, { accessToken: 'aur_clip_a_rot1', refreshToken: 'aur_clip_r_rot1' })
  await createClipperApi({ apiUrl, credentials: { clientId: vector.context.clientId, accessToken: 'aur_clip_a_rot0', refreshToken: 'aur_clip_r_rot0' }, fetchImpl: async (url) => (url.endsWith('/token/refresh') ? refreshed() : jsonResponse(401, {})) }).listClipperAuthorizations().catch(() => {})
  assert.equal(rememberedClipperTokenCount(), 1)
  await popup.chrome.storage.local.set({ clipperCredentials: { clientId: vector.context.clientId, accessToken: 'aur_clip_a_rot1', refreshToken: 'aur_clip_r_rot1' } })
  await settle()
  assert.equal(rememberedClipperTokenCount(), 1, 'a new token saved for the same pairing is not the pairing ending')
})

test('a refresh still out when the pairing ends does not put its tokens back', async () => {
  const late = { clientId: vector.context.clientId, accessToken: 'aur_clip_a_late0', refreshToken: 'aur_clip_r_late0' }
  const popup = await loadExtension({ local: { session, ...paired, clipperCredentials: late }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora() })
  let answer
  const answered = new Promise((resolve) => { answer = resolve })
  let asked
  const refreshAsked = new Promise((resolve) => { asked = resolve })
  const fetchImpl = async (url) => {
    if (!url.endsWith('/token/refresh')) return jsonResponse(401, {})
    asked()
    await answered
    return jsonResponse(200, { accessToken: 'aur_clip_a_late1', refreshToken: 'aur_clip_r_late1' })
  }
  const out = createClipperApi({ apiUrl, credentials: late, fetchImpl }).listClipperAuthorizations().catch(() => {})
  await refreshAsked
  await disconnect(popup)
  assert.equal('clipperCredentials' in popup.chrome.storage.local.data, false)
  answer()
  await out
  assert.equal(rememberedClipperTokenCount(), 0)
})

test('a clip that read the pairing before Disconnect sends nothing', async () => {
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url)
    if (pathname === '/api/clipper/token/refresh') return jsonResponse(200, { accessToken: 'aur_clip_a_after1', refreshToken: 'aur_clip_r_after1' })
    if (pathname === capturesPath) return jsonResponse(201, { captureId: JSON.parse(init.body).captureId })
    return aurora()(url, init)
  }
  const before = { clientId: vector.context.clientId, accessToken: 'aur_clip_a_before0', refreshToken: 'aur_clip_r_before0' }
  const worker = await loadExtension({ local: { session, ...paired, clipperCredentials: before }, sync: { apiUrl, workspaceId: encryptedId }, fetch })
  // Disconnect lands while the clip reads the page: after it read the pairing, before it made its request.
  const readPage = worker.chrome.scripting.executeScript
  worker.chrome.scripting.executeScript = async (...args) => {
    await worker.chrome.storage.local.remove(['clipperCredentials', 'clipperAuthorizations'])
    await settle()
    return readPage(...args)
  }
  for (const listener of worker.chrome.commands.onCommand.listeners) listener('clip-page', { id: 7, windowId: 1 })
  await until(() => 'lastCapture' in worker.chrome.storage.session.data)
  assert.deepEqual(worker.requests.filter((request) => new URL(request.url).pathname.startsWith('/api/clipper/')), [], 'nothing is sent or refreshed')
  assert.equal('clipperCredentials' in worker.chrome.storage.local.data, false, 'Disconnect stays')
  assert.equal('clipperRetryCaptures' in worker.chrome.storage.local.data, false, 'nothing is kept to send later')
  assert.equal(worker.chrome.storage.session.data.lastCapture.message, 'Encrypted capture was turned off in this browser, so the clip was not sent.')
})

test('a clip refused as Disconnect lands neither refreshes the pairing nor puts it back', async () => {
  let worker
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url)
    if (pathname === '/api/clipper/token/refresh') return jsonResponse(200, { accessToken: 'aur_clip_a_after1', refreshToken: 'aur_clip_r_after1' })
    if (pathname === capturesPath) {
      // Disconnect lands while the clip is on its way, and AuroraCloud refuses it.
      await worker.chrome.storage.local.remove(['clipperCredentials', 'clipperAuthorizations'])
      await settle()
      return jsonResponse(401, { error: 'Invalid clipper access token.' })
    }
    return aurora()(url, init)
  }
  const before = { clientId: vector.context.clientId, accessToken: 'aur_clip_a_before0', refreshToken: 'aur_clip_r_before0' }
  worker = await loadExtension({ local: { session, ...paired, clipperCredentials: before }, sync: { apiUrl, workspaceId: encryptedId }, fetch })
  for (const listener of worker.chrome.commands.onCommand.listeners) listener('clip-page', { id: 7, windowId: 1 })
  await until(() => 'lastCapture' in worker.chrome.storage.session.data)
  assert.equal(worker.requests.filter((request) => new URL(request.url).pathname === '/api/clipper/token/refresh').length, 0, 'the ended pairing is not refreshed')
  assert.equal(rememberedClipperTokenCount(), 0)
  assert.equal('clipperCredentials' in worker.chrome.storage.local.data, false, 'Disconnect stays: the refreshed pairing is not written back')
  assert.equal(worker.chrome.storage.session.data.lastCapture.message, 'Encrypted capture was turned off in this browser, so the clip was not sent.')
  assert.equal(worker.requests.filter((request) => new URL(request.url).pathname === capturesPath).length, 1, 'not sent again with the new token')
})

test('paired again with another account: the popup does not tell the person to use Retry for a clip the new pairing cannot send', async () => {
  const fresh = { clientId: 'otherclient0001', accessToken: 'aur_clip_a_otheracct', refreshToken: 'aur_clip_r_otheracct' }
  const popup = await loadExtension({ local: { session, ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch: pairedAgainWhileOut(fresh) })
  await popup.clipButton('page').click()
  await settle()
  assert.deepEqual(popup.chrome.storage.local.data.clipperCredentials, fresh)
  assert.equal(popup.statusText(), pairedAgainMessage({ waiting: false }))
})

test('paired again with another AuroraCloud: the popup does not tell the person to use Retry for a clip saved for the first one', async () => {
  const fresh = { clientId: vector.context.clientId, accessToken: 'aur_clip_a_otherapi', refreshToken: 'aur_clip_r_otherapi', pairingId: 'pairing-other-api' }
  const popup = await loadExtension({ local: { session, ...paired, clipperSettings: { apiUrl } }, sync: { apiUrl, workspaceId: encryptedId }, fetch: pairedAgainWhileOut(fresh, { apiUrl: 'https://api.other.example' }) })
  await popup.clipButton('page').click()
  await settle()
  assert.deepEqual(popup.chrome.storage.local.data.clipperCredentials, fresh)
  assert.equal(popup.chrome.storage.local.data.clipperRetryCaptures?.length, 1, 'the clip waits, saved for the first AuroraCloud')
  assert.equal(popup.statusText(), pairedAgainMessage({ waiting: false }))
})

test('Retry with a stored pairing that has no capture token left ends that pairing in the worker, and the sign-in stays', async () => {
  const waiting = await loadExtension({ local: { session, ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora() })
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch') }
  await waiting.clipButton('page').click()
  await settle()
  assert.equal(waiting.chrome.storage.local.data.clipperRetryCaptures.length, 1)
  // The stored pairing lost its access token; such a request never reaches
  // AuroraCloud, so only the worker's own cleanup ends the pairing.
  const { accessToken: _, ...tokenless } = paired.clipperCredentials
  const popup = await loadExtension({ local: { ...waiting.chrome.storage.local.data, clipperCredentials: tokenless }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora() })
  const answer = await popup.chrome.runtime.sendMessage({ type: 'AURORA_RETRY_CAPTURE' })
  assert.equal(answer.status, 401)
  assert.equal(answer.credential, 'clipper')
  assert.equal(popup.requests.some((request) => new URL(request.url).pathname.startsWith('/api/clipper/')), false, 'nothing reached AuroraCloud')
  assert.equal('clipperCredentials' in popup.chrome.storage.local.data, false)
  assert.equal('clipperAuthorizations' in popup.chrome.storage.local.data, false)
  assert.deepEqual(popup.chrome.storage.local.data.session, session)
  assert.equal(popup.chrome.storage.local.data.clipperRetryCaptures.length, 1, 'the waiting clip stays for the next pairing')
})

for (const signedIn of [true, false]) {
  test(`a popup that opens as the worker ends the pairing says it ended and shows it ended (${signedIn ? 'signed in' : 'nobody signed in'})`, async () => {
    const account = signedIn ? { session } : {}
    const worker = await loadExtension({ local: { ...account, ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora({ refuse: capturePaths }) })
    for (const listener of worker.chrome.commands.onCommand.listeners) listener('clip-page', { id: 7, windowId: 1 })
    await until(() => 'lastCapture' in worker.chrome.storage.session.data)
    // The popup reads the pairing just before the worker removes it, and the clip's result just after.
    const popup = await loadExtension({
      local: { ...worker.chrome.storage.local.data, clipperCredentials: paired.clipperCredentials, clipperAuthorizations: paired.clipperAuthorizations },
      sync: { apiUrl, workspaceId: encryptedId },
      session: worker.chrome.storage.session.data,
      // Nothing else redraws the popup meanwhile: the workspace list never arrives.
      fetch: (url, init) => (new URL(url).pathname === '/workspaces' ? new Promise(() => {}) : aurora()(url, init)),
      beforePopup: (chrome) => {
        const get = chrome.storage.session.get
        chrome.storage.session.get = async (keys) => {
          if (keys && typeof keys === 'object' && 'lastCapture' in keys) await chrome.storage.local.remove(['clipperCredentials', 'clipperAuthorizations'])
          return get(keys)
        }
        // Nor is the page ever read.
        chrome.scripting.executeScript = () => new Promise(() => {})
      },
    })
    await settle()
    assert.equal(popup.statusText(), pairingEndedMessage({ signedIn, waiting: true }))
    assert.equal(popup.visible('signOutReady'), false, 'Disconnect no longer shows')
    if (signedIn) {
      assert.equal(popup.element('statusAction').textContent, 'Pair again')
      assert.equal(popup.visible('pairClipper'), true)
    } else {
      assert.equal(popup.visible('stateConnect'), true, 'the sign-in form shows')
      assert.equal(popup.visible('captureCard'), false)
    }
  })
}

test('a clip started while the popup reloads the pairing keeps its own status', async () => {
  const worker = await loadExtension({ local: { session, ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora({ refuse: capturePaths }) })
  for (const listener of worker.chrome.commands.onCommand.listeners) listener('clip-page', { id: 7, windowId: 1 })
  await until(() => 'lastCapture' in worker.chrome.storage.session.data)
  let release
  const reloaded = new Promise((resolve) => { release = resolve })
  const popup = await loadExtension({
    local: worker.chrome.storage.local.data,
    // The new clip goes to a workspace without end-to-end encryption and never finishes, so its status stays on screen.
    sync: { apiUrl, workspaceId: plainId },
    session: worker.chrome.storage.session.data,
    fetch: (url, init) => (new URL(url).pathname === '/workspaces' ? aurora()(url, init) : new Promise(() => {})),
    beforePopup: (chrome) => {
      let shown = false
      let held = false
      const getSession = chrome.storage.session.get
      chrome.storage.session.get = async (keys) => {
        if (keys && typeof keys === 'object' && 'lastCapture' in keys) shown = true
        return getSession(keys)
      }
      // The popup's reload after it read the clip's result waits until the test
      // lets it go. The worker reads the same keys, so only the popup's read waits.
      const getLocal = chrome.storage.local.get
      chrome.storage.local.get = async (keys) => {
        const fromPopup = /\/popup\.js\?/.test(new Error().stack)
        if (shown && !held && fromPopup && keys && typeof keys === 'object' && !Array.isArray(keys) && 'clipperCredentials' in keys) { held = true; await reloaded }
        return getLocal(keys)
      }
    },
  })
  assert.equal(popup.statusText(), '', 'the reload is waiting')
  void popup.clipButton('page').listeners.click[0]()
  await settle()
  release()
  await settle()
  assert.equal(popup.statusText(), 'Saving to Aurora...')
})

for (const pairedAgain of [false, true]) {
  test(`a clip that read a pairing another clip's refusal just ended says so in the popup (${pairedAgain ? 'paired again meanwhile' : 'not paired again'})`, async () => {
    const reading = { clientId: vector.context.clientId, accessToken: 'aur_clip_a_justrefused', refreshToken: 'aur_clip_r_justrefused' }
    // Paired again by this build, so with a pairing ID of its own.
    const fresh = { clientId: vector.context.clientId, accessToken: 'aur_clip_a_afterrefusal', refreshToken: 'aur_clip_r_afterrefusal', pairingId: 'pairing-after-refusal' }
    const fetch = async (url, init = {}) => (new URL(url).pathname === capturesPath ? jsonResponse(401, { error: 'Invalid clipper access token.' }) : aurora()(url, init))
    const worker = await loadExtension({ local: { session, ...paired, clipperCredentials: reading }, sync: { apiUrl, workspaceId: encryptedId }, fetch })
    // While this clip reads the page, another clip's refusal ends the pairing (capture.js's cleanup).
    const readPage = worker.chrome.scripting.executeScript
    worker.chrome.scripting.executeScript = async (...args) => {
      forgetClipperTokens(reading.refreshToken, { refused: true })
      await worker.chrome.storage.local.remove('clipperCredentials')
      if (pairedAgain) await worker.chrome.storage.local.set({ clipperCredentials: fresh })
      await settle()
      return readPage(...args)
    }
    for (const listener of worker.chrome.commands.onCommand.listeners) listener('clip-page', { id: 7, windowId: 1 })
    await until(() => 'lastCapture' in worker.chrome.storage.session.data)
    assert.equal(worker.requests.filter((request) => new URL(request.url).pathname.startsWith('/api/clipper/')).length, 0, 'nothing is sent with the refused pairing, and it is not refreshed')
    // Its pairing was gone before it could be kept (AUR-218), so no clip waits.
    assert.equal('clipperRetryCaptures' in worker.chrome.storage.local.data, false)

    const popup = await loadExtension({ local: worker.chrome.storage.local.data, sync: { apiUrl, workspaceId: encryptedId }, session: worker.chrome.storage.session.data, fetch: aurora() })
    if (pairedAgain) {
      assert.deepEqual(popup.chrome.storage.local.data.clipperCredentials, fresh, 'the new pairing stays')
      assert.equal(popup.statusText(), pairedAgainMessage({ waiting: false }))
    } else {
      assert.equal(popup.statusText(), pairingEndedMessage({ signedIn: true, waiting: false }))
      assert.equal(popup.element('statusAction').textContent, 'Pair again')
    }
  })
}

test('when the cleanup after a refusal could not remove the pairing, the next clip ends all of it, every workspace authorization included', async () => {
  const refusing = aurora({ refuse: capturePaths })
  const worker = await loadExtension({ local: { session, ...paired, clipperCredentials: { ...paired.clipperCredentials, refreshToken: 'aur_clip_r_twoauth' } }, sync: { apiUrl, workspaceId: encryptedId }, fetch: refusing })
  const remove = worker.chrome.storage.local.remove
  let failures = 1
  worker.chrome.storage.local.remove = async (keys) => {
    if (failures > 0 && [keys].flat().includes('clipperCredentials')) { failures -= 1; throw new Error('Storage is not available.') }
    return remove(keys)
  }
  const shortcutClip = async () => {
    await worker.chrome.storage.session.remove('lastCapture')
    for (const listener of worker.chrome.commands.onCommand.listeners) listener('clip-page', { id: 7, windowId: 1 })
    await until(() => 'lastCapture' in worker.chrome.storage.session.data)
  }
  await shortcutClip()
  assert.ok('clipperCredentials' in worker.chrome.storage.local.data, 'storage failed: the pairing is still stored')
  await shortcutClip()
  assert.equal('clipperCredentials' in worker.chrome.storage.local.data, false)
  assert.equal('clipperAuthorizations' in worker.chrome.storage.local.data, false, 'no authorization of the refused pairing is left')
  assert.deepEqual(worker.chrome.storage.local.data.session, session)
})

test('a refused clip that could not be kept does not suggest Retry, even when another clip waits', async () => {
  // Another clip already waits to be sent.
  const waiting = await loadExtension({ local: { session, ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora() })
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch') }
  await waiting.clipButton('page').click()
  await settle()
  assert.equal(waiting.chrome.storage.local.data.clipperRetryCaptures.length, 1)

  const reading = paired.clipperCredentials
  const fetch = async (url, init = {}) => (new URL(url).pathname === capturesPath ? jsonResponse(401, { error: 'Invalid clipper access token.' }) : aurora()(url, init))
  const worker = await loadExtension({ local: waiting.chrome.storage.local.data, sync: { apiUrl, workspaceId: encryptedId }, fetch })
  // While this shortcut clip reads the page, another clip's refusal ends the pairing.
  const readPage = worker.chrome.scripting.executeScript
  worker.chrome.scripting.executeScript = async (...args) => {
    forgetClipperTokens(reading.refreshToken, { refused: true })
    await worker.chrome.storage.local.remove(['clipperCredentials', 'clipperAuthorizations'])
    await settle()
    return readPage(...args)
  }
  for (const listener of worker.chrome.commands.onCommand.listeners) listener('clip-page', { id: 7, windowId: 1 })
  await until(() => 'lastCapture' in worker.chrome.storage.session.data)
  assert.equal(worker.chrome.storage.session.data.lastCapture.waitingCaptureId, null)
  assert.equal(worker.chrome.storage.local.data.clipperRetryCaptures.length, 1, 'only the earlier clip waits')

  const popup = await loadExtension({ local: worker.chrome.storage.local.data, sync: { apiUrl, workspaceId: encryptedId }, session: worker.chrome.storage.session.data, fetch: aurora() })
  assert.equal(popup.statusText(), pairingEndedMessage({ signedIn: true, waiting: false }))
  assert.equal(popup.element('statusAction').textContent, 'Pair again')
})

for (const pairedAgain of [true, false]) {
  test(`a refused clip says this browser was paired again only when the worker says so (${pairedAgain ? 'paired again' : 'the refused pairing is still stored'})`, async () => {
    // The worker answers the popup's clip; the stored pairing is valid.
    const refusal = { ok: false, error: 'Clipper authorization is invalid.', code: null, status: 401, credential: 'clipper', waitingCaptureId: null, pairedAgain }
    const popup = await loadExtension({ local: { session, ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora(), worker: false, onMessage: async (message) => (message.type === 'AURORA_CLIP' ? refusal : message.type === 'AURORA_LIST_WORKSPACES' ? { ok: true, workspaces } : undefined) })
    await popup.clipButton('page').listeners.click[0]()
    await settle()
    assert.equal(popup.statusText(), pairedAgain ? pairedAgainMessage({ waiting: false }) : 'Clipper authorization is invalid.')
    assert.equal(popup.visible('statusAction'), false, 'no Pair again while a pairing is stored')
    assert.deepEqual(popup.chrome.storage.local.data.session, session)
  })
}

test('when the worker cannot remove a refused pairing, it does not say this browser was paired again', async () => {
  const waiting = await loadExtension({ local: { session, ...paired }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora() })
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch') }
  await waiting.clipButton('page').click()
  await settle()
  // A stored pairing without its access token: only the worker's own cleanup runs, and its write fails.
  const { accessToken: _, ...tokenless } = paired.clipperCredentials
  const popup = await loadExtension({ local: { ...waiting.chrome.storage.local.data, clipperCredentials: tokenless }, sync: { apiUrl, workspaceId: encryptedId }, fetch: aurora() })
  const remove = popup.chrome.storage.local.remove
  popup.chrome.storage.local.remove = async (keys) => {
    if ([keys].flat().includes('clipperCredentials')) throw new Error('Storage is not available.')
    return remove(keys)
  }
  const answer = await popup.chrome.runtime.sendMessage({ type: 'AURORA_RETRY_CAPTURE' })
  assert.equal(answer.status, 401)
  assert.equal(answer.credential, 'clipper')
  assert.deepEqual(popup.chrome.storage.local.data.clipperCredentials, tokenless, 'storage failed: the refused pairing is still stored')
  assert.equal(answer.pairedAgain, false)
})

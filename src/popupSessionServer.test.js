import assert from 'node:assert/strict'
import test from 'node:test'
import { sessionElsewhereMessage } from './auth.js'
import { jsonResponse, loadExtension, settle, until } from './popupHarness.js'

// The account session goes only to the AuroraCloud that issued it. A changed
// address in Connection settings asks the person to sign in again there, and
// a 401 from another address signs nobody out (AUR-238).

const issuer = 'https://api.aurora.ink'
const other = 'https://aurora.example.test'
const workspaceId = 'wsplain00000001'
const session = { accessToken: 'issuer-access', refreshToken: 'issuer-refresh', user: { email: 'person@example.test' }, apiUrl: issuer }
const workspaces = [{ id: workspaceId, name: 'Open', e2eeEnabled: false }]

// Which address got which token, as "origin Authorization", each once. On
// opening, the popup lists the workspaces and looks for an earlier clip of the
// page, so one sign-in makes several requests.
const bearers = (popup, from = 0) => [...new Set(popup.requests.slice(from).filter((request) => request.authorization).map((request) => `${new URL(request.url).origin} ${request.authorization}`))].sort()

async function changeAddress(popup, apiUrl) {
  popup.element('apiUrl').value = apiUrl
  for (const listener of popup.element('apiUrl').listeners.change ?? []) listener()
  await settle()
}

// The issuer lists the workspace and saves clips; `refuseAt` answers 401 to everything.
function aurora({ refuseAt = null } = {}) {
  return async (url) => {
    const { origin, pathname } = new URL(url)
    if (origin === refuseAt) return jsonResponse(401, { error: 'Session expired.' })
    if (pathname === '/workspaces') return jsonResponse(200, { items: workspaces })
    if (pathname.endsWith('/records')) return jsonResponse(200, { id: 'object_1' })
    if (pathname.startsWith('/auth/oauth/providers')) return jsonResponse(200, { items: [] })
    return jsonResponse(404, { error: `Not in this test: ${pathname}` })
  }
}

test('with Connection settings pointing at another address, the session is never sent there, the person is asked to sign in again, and a 401 from there signs nobody out', async () => {
  const popup = await loadExtension({ local: { session }, sync: { apiUrl: other, workspaceId }, fetch: aurora({ refuseAt: other }) })
  assert.equal(popup.statusText(), sessionElsewhereMessage(other))
  assert.equal(popup.visible('stateConnect'), true, 'the sign-in form shows')
  assert.equal(popup.visible('accountBar'), false)

  // A shortcut clip, which the popup doesn't gate, gets nothing sent either.
  for (const listener of popup.chrome.commands.onCommand.listeners) listener('clip-page', { id: 7, windowId: 1 })
  await until(() => 'lastCapture' in popup.chrome.storage.session.data)
  assert.equal(popup.chrome.storage.session.data.lastCapture.message, sessionElsewhereMessage(other))

  assert.deepEqual(bearers(popup), [], 'the session went nowhere')
  assert.deepEqual(popup.chrome.storage.local.data.session, session, 'nobody was signed out')
})

test('changing the address in Connection settings asks to sign in again there; setting it back uses the session again', async () => {
  const popup = await loadExtension({ local: { session }, sync: { apiUrl: issuer, workspaceId }, fetch: aurora({ refuseAt: other }) })
  assert.equal(popup.visible('accountBar'), true)
  assert.deepEqual(bearers(popup), [`${issuer} Bearer issuer-access`])

  await changeAddress(popup, other)
  assert.equal(popup.statusText(), sessionElsewhereMessage(other))
  assert.equal(popup.visible('stateConnect'), true)
  assert.equal(popup.visible('accountBar'), false)
  // Only the Workspace ID in Connection settings is left, not the issuer's workspace list.
  assert.deepEqual(popup.element('workspaceSelect').children.map((option) => option.textContent), [workspaceId])

  const back = popup.requests.length
  await changeAddress(popup, `${issuer}/`)
  assert.equal(popup.statusText(), '')
  assert.equal(popup.visible('accountBar'), true)
  assert.deepEqual(popup.element('workspaceSelect').children.map((option) => option.textContent), ['Open'])
  assert.deepEqual(bearers(popup, back), [`${issuer} Bearer issuer-access`], 'the workspaces load again, from the issuer')
  assert.deepEqual(bearers(popup), [`${issuer} Bearer issuer-access`])
  assert.deepEqual(popup.chrome.storage.local.data.session, session)
})

test('signing in at the new address stores a session for it; the old session is never sent there', async () => {
  const fetch = async (url, init = {}) => {
    const { origin, pathname } = new URL(url)
    if (origin === other && pathname === '/auth/login') return jsonResponse(200, { accessToken: 'other-access', refreshToken: 'other-refresh', user: session.user })
    if (origin === other && pathname === '/workspaces') return jsonResponse(200, { items: workspaces })
    return aurora()(url, init)
  }
  const popup = await loadExtension({ local: { session }, sync: { apiUrl: issuer, workspaceId }, fetch })
  await changeAddress(popup, other)
  popup.element('email').value = 'person@example.test'
  popup.element('password').value = 'synthetic-password'
  await popup.element('signIn').click()
  await settle()

  assert.equal(popup.statusText(), 'Signed in to Aurora.')
  assert.equal(popup.visible('accountBar'), true)
  assert.deepEqual(popup.chrome.storage.local.data.session, { accessToken: 'other-access', refreshToken: 'other-refresh', user: session.user, apiUrl: other })
  assert.equal(popup.chrome.storage.sync.data.apiUrl, other)
  assert.deepEqual(bearers(popup), [`${other} Bearer other-access`, `${issuer} Bearer issuer-access`].sort())
})

test('a 401 for a session from an earlier address, arriving after the person signed in at a new one, signs nobody out', async () => {
  let answer
  const late = new Promise((resolve) => { answer = resolve })
  let issuerLists = 0
  const fetch = async (url, init = {}) => {
    const { origin, pathname } = new URL(url)
    // The issuer's answer to the popup's first workspace list comes late, and refuses the session.
    if (origin === issuer && pathname === '/workspaces' && (issuerLists += 1) === 1) { await late; return jsonResponse(401, { error: 'Session expired.' }) }
    if (origin === issuer && pathname === '/auth/refresh') return jsonResponse(401, { error: 'Session expired.' })
    if (origin === other && pathname === '/auth/login') return jsonResponse(200, { accessToken: 'other-access', refreshToken: 'other-refresh', user: session.user })
    if (origin === other && pathname === '/workspaces') return jsonResponse(200, { items: workspaces })
    return aurora()(url, init)
  }
  const popup = await loadExtension({ local: { session }, sync: { apiUrl: issuer, workspaceId }, fetch })
  await changeAddress(popup, other)
  popup.element('email').value = 'person@example.test'
  popup.element('password').value = 'synthetic-password'
  await popup.element('signIn').click()
  assert.equal(popup.chrome.storage.local.data.session.apiUrl, other)

  answer()
  await until(() => popup.requests.some((request) => request.url === `${issuer}/auth/refresh`))
  assert.deepEqual(popup.chrome.storage.local.data.session, { accessToken: 'other-access', refreshToken: 'other-refresh', user: session.user, apiUrl: other }, 'still signed in at the new address')
  assert.equal(popup.visible('accountBar'), true)
  assert.notEqual(popup.statusText(), 'Your Aurora session has ended. Sign in again.')
  assert.deepEqual(bearers(popup), [`${other} Bearer other-access`, `${issuer} Bearer issuer-access`].sort())
})

test('a 401 for the session from the AuroraCloud that issued it still signs out', async () => {
  const popup = await loadExtension({ local: { session }, sync: { apiUrl: issuer, workspaceId }, fetch: aurora({ refuseAt: issuer }) })
  assert.equal('session' in popup.chrome.storage.local.data, false)
  assert.equal(popup.statusText(), 'Your Aurora session has ended. Sign in again.')
  assert.equal(popup.visible('stateConnect'), true)
})

test('a session saved before the clipper recorded its address is never sent, and the person is asked to sign in again', async () => {
  const { apiUrl: _issuer, ...older } = session
  const popup = await loadExtension({ local: { session: older }, sync: { apiUrl: issuer, workspaceId }, fetch: aurora() })
  assert.equal(popup.statusText(), sessionElsewhereMessage(issuer))
  assert.equal(popup.visible('stateConnect'), true)
  for (const listener of popup.chrome.commands.onCommand.listeners) listener('clip-page', { id: 7, windowId: 1 })
  await until(() => 'lastCapture' in popup.chrome.storage.session.data)
  assert.deepEqual(bearers(popup), [])
})

// The access token has expired, so a clip refreshes the session; while that
// refresh is out, the person signs out, or signs in at another address.
for (const [what, meanwhile, after] of [
  ['a sign-out', (chrome) => chrome.storage.local.remove('session'), undefined],
  ['a sign-in at another address', (chrome) => chrome.storage.local.set({ session: { accessToken: 'other-access', refreshToken: 'other-refresh', user: null, apiUrl: other } }), { accessToken: 'other-access', refreshToken: 'other-refresh', user: null, apiUrl: other }],
]) {
  test(`a session refresh still out when the person makes ${what} doesn't undo it`, async () => {
    let expired = false
    const fetch = async (url, init = {}) => {
      const { pathname } = new URL(url)
      if (pathname === '/auth/refresh') {
        await meanwhile(globalThis.chrome)
        return jsonResponse(200, { accessToken: 'issuer-access-2', refreshToken: 'issuer-refresh-2', user: null })
      }
      if (expired && new Headers(init.headers).get('Authorization') === 'Bearer issuer-access') return jsonResponse(401, { error: 'Token expired.' })
      return aurora()(url, init)
    }
    const popup = await loadExtension({ local: { session: { ...session, refreshToken: `issuer-refresh-${what}` } }, sync: { apiUrl: issuer, workspaceId }, fetch })
    expired = true
    for (const listener of popup.chrome.commands.onCommand.listeners) listener('clip-page', { id: 7, windowId: 1 })
    await until(() => 'lastCapture' in popup.chrome.storage.session.data)
    assert.equal(popup.chrome.storage.session.data.lastCapture.ok, true)
    assert.deepEqual(popup.chrome.storage.local.data.session, after)
  })
}

test('with the saved address elsewhere, typing the issuer back saves it, so its workspaces load', async () => {
  const popup = await loadExtension({ local: { session }, sync: { apiUrl: other, workspaceId }, fetch: aurora({ refuseAt: other }) })
  assert.equal(popup.statusText(), sessionElsewhereMessage(other))
  await changeAddress(popup, issuer)
  assert.equal(popup.chrome.storage.sync.data.apiUrl, issuer)
  assert.equal(popup.visible('accountBar'), true)
  assert.deepEqual(popup.element('workspaceSelect').children.map((option) => option.textContent), ['Open'])
  assert.deepEqual(bearers(popup), [`${issuer} Bearer issuer-access`])
})

test('a sign-in stored for another address can be removed from the popup', async () => {
  const popup = await loadExtension({ local: { session }, sync: { apiUrl: other, workspaceId }, fetch: aurora() })
  assert.equal(popup.element('statusAction').textContent, 'Remove earlier sign-in')
  assert.equal(popup.visible('statusAction'), true)
  await popup.element('statusAction').click()
  assert.equal('session' in popup.chrome.storage.local.data, false)
  assert.equal(popup.statusText(), 'The earlier sign-in was removed from this browser.')
  assert.deepEqual(bearers(popup), [])
})

test('opening the popup right after a shortcut clip failed for another address still offers Remove earlier sign-in', async () => {
  const worker = await loadExtension({ local: { session }, sync: { apiUrl: other, workspaceId }, fetch: aurora({ refuseAt: other }) })
  for (const listener of worker.chrome.commands.onCommand.listeners) listener('clip-page', { id: 7, windowId: 1 })
  await until(() => 'lastCapture' in worker.chrome.storage.session.data)
  assert.equal(worker.chrome.storage.session.data.lastCapture.code, 'SESSION_ELSEWHERE')
  assert.equal(worker.chrome.storage.session.data.lastCapture.message, sessionElsewhereMessage(other))

  const popup = await loadExtension({
    local: worker.chrome.storage.local.data,
    sync: { apiUrl: other, workspaceId },
    session: worker.chrome.storage.session.data,
    fetch: aurora({ refuseAt: other }),
  })
  assert.equal('lastCapture' in popup.chrome.storage.session.data, false, 'lastCapture is consumed on first open')
  assert.equal(popup.statusText(), sessionElsewhereMessage(other))
  assert.equal(popup.element('status').dataset.kind, 'error')
  assert.equal(popup.visible('statusAction'), true)
  assert.equal(popup.element('statusAction').textContent, 'Remove earlier sign-in')

  await popup.element('statusAction').click()
  assert.equal('session' in popup.chrome.storage.local.data, false)
  assert.equal(popup.statusText(), 'The earlier sign-in was removed from this browser.')
  assert.deepEqual(bearers(popup), [])
})

test('opening the popup back at the issuer after an earlier-address shortcut clip failed does not offer Remove earlier sign-in', async () => {
  const worker = await loadExtension({ local: { session }, sync: { apiUrl: other, workspaceId }, fetch: aurora({ refuseAt: other }) })
  for (const listener of worker.chrome.commands.onCommand.listeners) listener('clip-page', { id: 7, windowId: 1 })
  await until(() => 'lastCapture' in worker.chrome.storage.session.data)

  const popup = await loadExtension({
    local: worker.chrome.storage.local.data,
    sync: { apiUrl: issuer, workspaceId },
    session: worker.chrome.storage.session.data,
    fetch: aurora({ refuseAt: other }),
  })
  assert.equal(popup.statusText(), sessionElsewhereMessage(other))
  assert.equal(popup.element('status').dataset.kind, 'error')
  assert.equal(popup.visible('statusAction'), false)
  assert.equal(popup.visible('accountBar'), true)
  assert.deepEqual(popup.chrome.storage.local.data.session, session)
})

test('opening the popup at a third non-issuer address after a shortcut clip failed still offers Remove earlier sign-in for the current address (with or without lastCapture.code)', async () => {
  const third = 'https://api-third.example'
  for (const omitCode of [false, true]) {
    const lastCapture = {
      ok: false,
      at: Date.now(),
      message: sessionElsewhereMessage(other),
      apiUrl: other,
      status: null,
      credential: null,
      ...(omitCode ? {} : { code: 'SESSION_ELSEWHERE' }),
    }
    const popup = await loadExtension({
      local: { session },
      sync: { apiUrl: third, workspaceId },
      session: { lastCapture },
      fetch: aurora({ refuseAt: third }),
    })
    assert.equal(popup.statusText(), sessionElsewhereMessage(third))
    assert.equal(popup.element('status').dataset.kind, 'error')
    assert.equal(popup.visible('statusAction'), true)
    assert.equal(popup.element('statusAction').textContent, 'Remove earlier sign-in')
  }
})

test('a server HTTP error whose body matches the session-elsewhere text does not falsely trigger the un-reloaded worker fallback', async () => {
  const lastCapture = {
    ok: false,
    at: Date.now(),
    message: sessionElsewhereMessage(other),
    apiUrl: other,
    status: 500,
    credential: 'clipper',
    code: null,
  }
  const popup = await loadExtension({
    local: { session },
    sync: { apiUrl: other, workspaceId },
    session: { lastCapture },
    fetch: aurora({ refuseAt: other }),
  })
  assert.equal(popup.statusText(), sessionElsewhereMessage(other))
  assert.equal(popup.element('status').dataset.kind, 'error')
  assert.equal(popup.visible('statusAction'), false)
})

test('Remove earlier sign-in never removes a sign-in made since for the address shown', async () => {
  const popup = await loadExtension({ local: { session }, sync: { apiUrl: other, workspaceId }, fetch: aurora() })
  assert.equal(popup.element('statusAction').textContent, 'Remove earlier sign-in')
  const here = { accessToken: 'other-access', refreshToken: 'other-refresh', user: session.user, apiUrl: other }
  await popup.chrome.storage.local.set({ session: here })
  await settle()
  await popup.element('statusAction').click()
  assert.deepEqual(popup.chrome.storage.local.data.session, here)
  assert.equal(popup.visible('accountBar'), true)
})

test('a sign-in code step from an older build, with no address recorded, sends nothing', async () => {
  const challenge = { email: 'person@example.test', mfaId: 'mfa_old', otpId: null, methods: ['totp'], preferredMethod: 'totp' }
  const popup = await loadExtension({ sync: { apiUrl: issuer, workspaceId }, session: { pendingMfa: challenge }, fetch: aurora() })
  assert.equal(popup.visible('mfaPanel'), true)
  const before = popup.requests.length
  popup.element('mfaCode').value = '000000'
  await popup.element('verifyMfa').click()
  assert.deepEqual(popup.requests.slice(before), [])
  assert.equal(popup.statusText(), `Sign in again to use ${issuer}.`)
  assert.equal('pendingMfa' in popup.chrome.storage.session.data, false)
})

for (const button of ['verifyMfa', 'requestEmailCode']) {
  test(`a sign-in code goes only to the address that asked for it (${button})`, async () => {
    const fetch = async (url, init = {}) => {
      const { origin, pathname } = new URL(url)
      if (origin === issuer && pathname === '/auth/login') return jsonResponse(401, { error: 'Multi-factor authentication required.', email: 'person@example.test', mfaId: 'mfa_1', methods: ['totp', 'email_otp'], preferredMethod: 'totp' })
      return aurora()(url, init)
    }
    const popup = await loadExtension({ sync: { apiUrl: issuer, workspaceId }, fetch })
    popup.element('email').value = 'person@example.test'
    popup.element('password').value = 'synthetic-password'
    await popup.element('signIn').click()
    assert.equal(popup.visible('mfaPanel'), true)

    await changeAddress(popup, other)
    const before = popup.requests.length
    popup.element('mfaCode').value = '000000'
    await popup.element(button).click()
    assert.deepEqual(popup.requests.slice(before), [], 'nothing was sent')
    assert.equal(popup.statusText(), `Sign in again to use ${other}. The sign-in code was asked for by another address.`)
    assert.equal(popup.visible('mfaPanel'), false)
    assert.equal(popup.visible('stateConnect'), true)
    assert.equal(popup.chrome.storage.sync.data.apiUrl, issuer, 'the other address was not saved either')
  })
}

test('a sign-in code at the address that asked for it signs in there', async () => {
  const fetch = async (url, init = {}) => {
    const { origin, pathname } = new URL(url)
    if (origin === issuer && pathname === '/auth/login') return jsonResponse(401, { error: 'Multi-factor authentication required.', email: 'person@example.test', mfaId: 'mfa_3', methods: ['totp'], preferredMethod: 'totp' })
    if (origin === issuer && pathname === '/auth/verify-mfa') return jsonResponse(200, { accessToken: 'issuer-access', refreshToken: 'issuer-refresh-code', user: session.user })
    return aurora()(url, init)
  }
  const popup = await loadExtension({ sync: { apiUrl: issuer, workspaceId }, fetch })
  popup.element('email').value = 'person@example.test'
  popup.element('password').value = 'synthetic-password'
  await popup.element('signIn').click()
  popup.element('mfaCode').value = '000000'
  await popup.element('verifyMfa').click()
  assert.equal(popup.statusText(), 'Signed in to Aurora.')
  assert.deepEqual(popup.chrome.storage.local.data.session, { accessToken: 'issuer-access', refreshToken: 'issuer-refresh-code', user: session.user, apiUrl: issuer })
})

test('a provider sign-in that asks for a code keeps the address that asked', async () => {
  const fetch = async (url) => {
    const { pathname } = new URL(url)
    if (pathname === '/auth/oauth/google/start') return jsonResponse(200, { authUrl: 'https://accounts.example.test/auth', state: 'state-1' })
    if (pathname === '/auth/oauth/google/exchange') return jsonResponse(401, { error: 'Multi-factor authentication required.', email: 'person@example.test', mfaId: 'mfa_2', methods: ['totp'] })
    return jsonResponse(404, { error: `Not in this test: ${pathname}` })
  }
  const popup = await loadExtension({ sync: { apiUrl: issuer, workspaceId }, fetch })
  popup.chrome.identity.getRedirectURL = (path) => `https://${popup.chrome.runtime.id}.chromiumapp.org/${path}`
  popup.chrome.identity.launchWebAuthFlow = async () => `https://${popup.chrome.runtime.id}.chromiumapp.org/auth/oauth/google/callback#state=state-1&code=code-1`
  const answer = await popup.chrome.runtime.sendMessage({ type: 'AURORA_OAUTH_SIGN_IN', provider: 'google', apiUrl: `${issuer}/` })
  assert.deepEqual(answer, { ok: false, mfa: true })
  assert.equal(popup.chrome.storage.session.data.pendingMfa.mfaId, 'mfa_2')
  assert.equal(popup.chrome.storage.session.data.pendingMfa.apiUrl, issuer)
})

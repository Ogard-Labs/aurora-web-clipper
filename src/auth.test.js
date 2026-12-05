import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AuroraClipperApiError,
  createRecordWithSession,
  listWorkspacesWithSession,
  normalizeApiUrl,
  refreshSession,
  requestEmailCode,
  requestWithSession,
  SessionElsewhereError,
  sessionElsewhereMessage,
  sessionServes,
  signIn,
  verifyMfa,
} from './auth.js'

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return payload
    },
  }
}

function createFetchStub(handlers) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null
    const call = { url, init, body }
    calls.push(call)
    const handler = handlers.shift()
    if (!handler) throw new Error(`Unexpected fetch call to ${url}`)
    return handler(call)
  }
  return { fetchImpl, calls }
}

test('every account-session request says hybrid-read: the password sign-in, the code, a signed-in call and the refresh', async () => {
  const session = { accessToken: 'access', refreshToken: 'refresh', user: { id: 'user1' }, apiUrl: 'https://api.aurora.test' }
  const { fetchImpl, calls } = createFetchStub([
    () => jsonResponse(200, session),
    () => jsonResponse(200, { mfaId: 'mfa1', otpId: 'otp1', methods: ['email_otp'] }),
    () => jsonResponse(200, session),
    () => jsonResponse(401, { error: 'expired' }),
    () => jsonResponse(200, { ...session, accessToken: 'fresh-access', refreshToken: 'fresh-refresh' }),
    () => jsonResponse(200, { items: [] }),
  ])
  await signIn({ apiUrl: 'https://api.aurora.test', email: 'person@example.test', password: 'synthetic-password', fetchImpl })
  await requestEmailCode({ apiUrl: 'https://api.aurora.test', email: 'person@example.test', mfaId: 'mfa1', fetchImpl })
  await verifyMfa({ apiUrl: 'https://api.aurora.test', mfaId: 'mfa1', method: 'email_otp', code: '000000', fetchImpl })
  await requestWithSession({ apiUrl: 'https://api.aurora.test', session: { ...session, refreshToken: 'refresh-hybrid-read' }, path: '/api/workspaces', fetchImpl })
  assert.deepEqual(calls.map((call) => new URL(call.url).pathname), ['/auth/login', '/auth/request-otp', '/auth/verify-mfa', '/api/workspaces', '/auth/refresh', '/api/workspaces'])
  for (const call of calls) assert.equal(call.init.headers['X-Aurora-Client-Capabilities'], 'hybrid-read', call.url)
})

test('normalizeApiUrl defaults to the Aurora API', () => {
  assert.equal(normalizeApiUrl(''), 'https://api.aurora.ink')
})

test('normalizeApiUrl trims whitespace and trailing slashes', () => {
  assert.equal(normalizeApiUrl(' https://api.auroradocs.eu/// '), 'https://api.auroradocs.eu')
})

test('signIn returns a refreshable AuroraCloud session', async () => {
  const { fetchImpl, calls } = createFetchStub([
    (call) => {
      assert.equal(call.url, 'https://api.auroradocs.eu/auth/login')
      assert.deepEqual(call.body, { email: 'henrik@example.com', password: 'password123' })
      return jsonResponse(200, {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        user: { id: 'user_1', email: 'henrik@example.com' },
      })
    },
  ])

  const result = await signIn({
    apiUrl: 'https://api.auroradocs.eu/',
    email: 'henrik@example.com',
    password: 'password123',
    fetchImpl,
  })

  assert.equal(result.status, 'signed_in')
  assert.deepEqual(result.session, {
    accessToken: 'access-token',
    refreshToken: 'refresh-token',
    user: { id: 'user_1', email: 'henrik@example.com' },
    apiUrl: 'https://api.auroradocs.eu',
  }, 'the session records the AuroraCloud that issued it')
  assert.equal(calls.length, 1)
})

test('signIn returns MFA challenge details without treating it as a bad password', async () => {
  const { fetchImpl } = createFetchStub([
    () => jsonResponse(401, {
      error: 'Multi-factor authentication required.',
      email: 'henrik@example.com',
      mfaId: 'mfa_1',
      otpId: null,
      methods: ['totp', 'email_otp'],
      preferredMethod: 'totp',
    }),
  ])

  const result = await signIn({
    apiUrl: 'https://api.auroradocs.eu',
    email: 'henrik@example.com',
    password: 'password123',
    fetchImpl,
  })

  assert.equal(result.status, 'mfa_required')
  assert.deepEqual(result.challenge, {
    email: 'henrik@example.com',
    mfaId: 'mfa_1',
    otpId: null,
    methods: ['totp', 'email_otp'],
    preferredMethod: 'totp',
  })
})

test('requestEmailCode asks AuroraCloud to attach an email OTP to the MFA challenge', async () => {
  const { fetchImpl, calls } = createFetchStub([
    () => jsonResponse(200, {
      mfaId: 'mfa_1',
      otpId: 'otp_1',
      methods: ['totp', 'email_otp'],
      preferredMethod: 'email_otp',
    }),
  ])

  const challenge = await requestEmailCode({
    apiUrl: 'https://api.auroradocs.eu',
    email: 'henrik@example.com',
    mfaId: 'mfa_1',
    fetchImpl,
  })

  assert.equal(calls[0].url, 'https://api.auroradocs.eu/auth/request-otp')
  assert.deepEqual(calls[0].body, {
    email: 'henrik@example.com',
    mfaId: 'mfa_1',
    challengeId: 'mfa_1',
  })
  assert.equal(challenge.otpId, 'otp_1')
  assert.equal(challenge.preferredMethod, 'email_otp')
})

test('signIn normalizes MFA payloads that omit available methods', async () => {
  const { fetchImpl } = createFetchStub([
    () => jsonResponse(401, {
      error: 'Multi-factor authentication required.',
      email: 'henrik@example.com',
      mfaId: 'mfa_1',
      preferredMethod: 'email_otp',
    }),
  ])

  const result = await signIn({
    apiUrl: 'https://api.auroradocs.eu',
    email: 'henrik@example.com',
    password: 'password123',
    fetchImpl,
  })

  assert.equal(result.status, 'mfa_required')
  assert.deepEqual(result.challenge.methods, ['email_otp'])
  assert.equal(result.challenge.preferredMethod, 'email_otp')
})

test('verifyMfa exchanges the challenge for a refreshable session', async () => {
  const { fetchImpl, calls } = createFetchStub([
    () => jsonResponse(200, {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      user: { id: 'user_1', email: 'henrik@example.com' },
    }),
  ])

  const session = await verifyMfa({
    apiUrl: 'https://api.auroradocs.eu',
    mfaId: 'mfa_1',
    otpId: 'otp_1',
    method: 'email_otp',
    code: '123456',
    fetchImpl,
  })

  assert.equal(calls[0].url, 'https://api.auroradocs.eu/auth/verify-mfa')
  assert.deepEqual(calls[0].body, {
    mfaId: 'mfa_1',
    challengeId: 'mfa_1',
    otpId: 'otp_1',
    method: 'email_otp',
    code: '123456',
  })
  assert.equal(session.accessToken, 'access-token')
  assert.equal(session.refreshToken, 'refresh-token')
  assert.equal(session.apiUrl, 'https://api.auroradocs.eu')
})

test('createRecordWithSession refreshes an expired access token once before retrying', async () => {
  const initialSession = {
    accessToken: 'expired-access',
    refreshToken: 'refresh-token',
    user: { id: 'user_1', email: 'henrik@example.com' },
    apiUrl: 'https://api.auroradocs.eu',
  }
  const { fetchImpl, calls } = createFetchStub([
    () => jsonResponse(401, { error: 'Invalid or expired token.' }),
    () => jsonResponse(200, {
      accessToken: 'fresh-access',
      refreshToken: 'fresh-refresh',
      user: { id: 'user_1', email: 'henrik@example.com' },
    }),
    () => jsonResponse(200, { id: 'object_1', title: 'Saved' }),
  ])

  const result = await createRecordWithSession({
    apiUrl: 'https://api.auroradocs.eu',
    session: initialSession,
    collection: 'objects',
    body: { title: 'Saved' },
    fetchImpl,
  })

  assert.equal(calls[0].init.headers.Authorization, 'Bearer expired-access')
  assert.equal(calls[1].url, 'https://api.auroradocs.eu/auth/refresh')
  assert.deepEqual(calls[1].body, { refreshToken: 'refresh-token' })
  assert.equal(calls[2].init.headers.Authorization, 'Bearer fresh-access')
  assert.deepEqual(result.record, { id: 'object_1', title: 'Saved' })
  assert.equal(result.session.accessToken, 'fresh-access')
  assert.equal(result.session.apiUrl, 'https://api.auroradocs.eu', 'a refresh keeps the address')
})

test('API errors expose status and server message', async () => {
  const { fetchImpl } = createFetchStub([
    () => jsonResponse(403, { error: 'Workspace access denied.' }),
  ])

  await assert.rejects(
    () => createRecordWithSession({
      apiUrl: 'https://api.auroradocs.eu',
      session: { accessToken: 'access-token', refreshToken: 'refresh-token', user: null, apiUrl: 'https://api.auroradocs.eu' },
      collection: 'objects',
      body: { title: 'Blocked' },
      fetchImpl,
    }),
    (error) => error instanceof AuroraClipperApiError
      && error.status === 403
      && error.message === 'Workspace access denied.',
  )
})

test('listWorkspacesWithSession lists the workspaces the signed-in user can use, in API order', async () => {
  const session = { accessToken: 'access', refreshToken: 'refresh', user: null, apiUrl: 'https://api.aurora.ink' }
  const { fetchImpl, calls } = createFetchStub([
    () => jsonResponse(200, {
      items: [
        { id: 'ws_recent', name: 'Hei', slug: 'hei', settingsJson: {}, e2eeEnabled: false },
        { id: 'ws_old', name: '', slug: 'old', e2eeEnabled: true },
        { id: 'ws_legacy', name: 'Legacy' },
        { name: 'no id' },
      ],
    }),
  ])

  const result = await listWorkspacesWithSession({ apiUrl: 'https://api.aurora.ink', session, fetchImpl })

  assert.equal(calls[0].url, 'https://api.aurora.ink/workspaces')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer access')
  assert.deepEqual(result, {
    workspaces: [
      { id: 'ws_recent', name: 'Hei', e2eeEnabled: false },
      { id: 'ws_old', name: 'ws_old', e2eeEnabled: true },
      { id: 'ws_legacy', name: 'Legacy', e2eeEnabled: null },
    ],
    session,
  })
})

test('listWorkspacesWithSession refreshes an expired access token once and returns the new session', async () => {
  const { fetchImpl, calls } = createFetchStub([
    () => jsonResponse(401, { error: 'Invalid or expired token.' }),
    () => jsonResponse(200, { accessToken: 'fresh-access', refreshToken: 'fresh-refresh', user: null }),
    () => jsonResponse(200, { items: [{ id: 'ws_1', name: 'Work' }] }),
  ])

  const result = await listWorkspacesWithSession({
    apiUrl: 'https://api.aurora.ink',
    session: { accessToken: 'expired', refreshToken: 'refresh', user: null, apiUrl: 'https://api.aurora.ink' },
    fetchImpl,
  })

  assert.equal(calls[1].url, 'https://api.aurora.ink/auth/refresh')
  assert.equal(calls[2].init.headers.Authorization, 'Bearer fresh-access')
  assert.deepEqual(result.workspaces, [{ id: 'ws_1', name: 'Work', e2eeEnabled: null }])
  assert.equal(result.session.accessToken, 'fresh-access')
})

test('concurrent refreshes of one token share a single /auth/refresh call', async () => {
  let refreshes = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const fetchImpl = async (url) => {
    if (url.endsWith('/auth/refresh')) {
      refreshes += 1
      await gate
      return jsonResponse(200, { accessToken: 'a2', refreshToken: 'r2-shared', user: null })
    }
    throw new Error(`Unexpected fetch call to ${url}`)
  }
  const first = refreshSession({ apiUrl: 'https://api.aurora.ink', refreshToken: 'r1-shared', fetchImpl })
  const second = refreshSession({ apiUrl: 'https://api.aurora.ink', refreshToken: 'r1-shared', fetchImpl })
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(refreshes, 1)
  assert.equal(a.refreshToken, 'r2-shared')
  assert.equal(b.refreshToken, 'r2-shared')
})

test('a caller still holding a rotated token gets the session that replaced it, not a second refresh', async () => {
  let refreshes = 0
  const fetchImpl = async () => {
    refreshes += 1
    return jsonResponse(200, { accessToken: 'a3', refreshToken: 'r3-later', user: null })
  }
  await refreshSession({ apiUrl: 'https://api.aurora.ink', refreshToken: 'r2-later', fetchImpl })
  const stale = await refreshSession({ apiUrl: 'https://api.aurora.ink', refreshToken: 'r2-later', fetchImpl })
  assert.equal(refreshes, 1)
  assert.equal(stale.refreshToken, 'r3-later')
})

test('a refreshed session is saved even when the retried request then fails', async () => {
  const saved = []
  const { fetchImpl } = createFetchStub([
    () => jsonResponse(401, { error: 'expired' }),
    () => jsonResponse(200, { accessToken: 'a5', refreshToken: 'r5-saved', user: null }),
    () => jsonResponse(404, { error: 'Not found.' }),
  ])
  await assert.rejects(
    requestWithSession({ apiUrl: 'https://api.aurora.ink', session: { accessToken: 'old', refreshToken: 'r4-saved', user: null, apiUrl: 'https://api.aurora.ink' }, path: '/api/collections/objects/records/x', onSession: async (session) => saved.push(session.refreshToken), fetchImpl }),
    (error) => error.status === 404,
  )
  assert.deepEqual(saved, ['r5-saved'])
})

test('API requests never send or store browser cookies', async () => {
  const { fetchImpl, calls } = createFetchStub([() => jsonResponse(200, { accessToken: 'a', refreshToken: 'r-cookie', user: null })])
  await refreshSession({ apiUrl: 'https://api.aurora.ink', refreshToken: 'r-cookie-old', fetchImpl })
  assert.equal(calls[0].init.credentials, 'omit')
})

test('a request made with the account session says so when it fails, its refresh included; a sign-in does not (AUR-219)', async () => {
  const refused = createFetchStub([
    () => jsonResponse(401, { error: 'Token expired.' }),
    () => jsonResponse(401, { error: 'Session expired.' }),
  ])
  await assert.rejects(
    () => requestWithSession({ apiUrl: 'https://api.auroradocs.eu', session: { accessToken: 'expired-access', refreshToken: 'expired-refresh', user: null, apiUrl: 'https://api.auroradocs.eu' }, path: '/workspaces', fetchImpl: refused.fetchImpl }),
    (error) => error instanceof AuroraClipperApiError && error.status === 401 && error.credential === 'session',
  )
  assert.deepEqual(refused.calls.map((call) => new URL(call.url).pathname), ['/workspaces', '/auth/refresh'])

  await assert.rejects(
    () => listWorkspacesWithSession({ apiUrl: 'https://api.auroradocs.eu', session: null }),
    (error) => error.status === 401 && error.credential === 'session',
  )

  const badPassword = createFetchStub([() => jsonResponse(401, { error: 'Wrong email or password.' })])
  await assert.rejects(
    () => signIn({ apiUrl: 'https://api.auroradocs.eu', email: 'person@example.test', password: 'not-it', fetchImpl: badPassword.fetchImpl }),
    (error) => error.status === 401 && error.credential === null,
  )
})

test('a session goes only to the AuroraCloud that issued it: one from another address, or with no address recorded, is never sent (AUR-238)', async () => {
  const issued = { accessToken: 'access', refreshToken: 'refresh', user: null, apiUrl: 'https://api.aurora.ink' }
  const { apiUrl: _apiUrl, ...older } = issued
  for (const session of [issued, older]) {
    const { fetchImpl, calls } = createFetchStub([])
    const elsewhere = (error) => error instanceof SessionElsewhereError && error.code === 'SESSION_ELSEWHERE' && error.message === sessionElsewhereMessage('https://aurora.example.test')
    await assert.rejects(requestWithSession({ apiUrl: 'https://aurora.example.test', session, path: '/workspaces', fetchImpl }), elsewhere)
    await assert.rejects(listWorkspacesWithSession({ apiUrl: 'https://aurora.example.test/', session, fetchImpl }), elsewhere)
    await assert.rejects(createRecordWithSession({ apiUrl: 'https://aurora.example.test', session, collection: 'objects', body: {}, fetchImpl }), elsewhere)
    assert.deepEqual(calls, [], 'nothing was sent')
  }
  assert.equal(sessionServes(issued, 'https://api.aurora.ink/'), true, 'the same address, written with a trailing slash')
  assert.equal(sessionServes(issued, 'https://api.aurora.ink.example.test'), false)
  assert.equal(sessionServes(older, 'https://api.aurora.ink'), false)
  assert.equal(sessionServes(null, 'https://api.aurora.ink'), false)
})

test('a refused account-session request keeps the session it last sent, out of sight, and the refresh hands over the session it replaced (AUR-238)', async () => {
  const issued = { accessToken: 'expired', refreshToken: 'r-used-1', user: null, apiUrl: 'https://api.aurora.ink' }
  const retryRefused = createFetchStub([
    () => jsonResponse(401, { error: 'Token expired.' }),
    () => jsonResponse(200, { accessToken: 'a-used-2', refreshToken: 'r-used-2', user: null }),
    () => jsonResponse(401, { error: 'Session expired.' }),
  ])
  const saved = []
  const error = await requestWithSession({ apiUrl: 'https://api.aurora.ink', session: issued, path: '/workspaces', onSession: async (session, replaced) => saved.push([session.refreshToken, replaced.refreshToken]), fetchImpl: retryRefused.fetchImpl }).catch((caught) => caught)
  assert.deepEqual(saved, [['r-used-2', 'r-used-1']])
  assert.deepEqual(error.sessionUsed, { apiUrl: 'https://api.aurora.ink', refreshToken: 'r-used-2' })
  assert.equal(Object.keys(error).includes('sessionUsed'), false)
  assert.equal(JSON.stringify(error).includes('r-used'), false)

  const refreshRefused = createFetchStub([
    () => jsonResponse(401, { error: 'Token expired.' }),
    () => jsonResponse(401, { error: 'Session expired.' }),
  ])
  const refused = await requestWithSession({ apiUrl: 'https://api.aurora.ink', session: { ...issued, refreshToken: 'r-used-3' }, path: '/workspaces', fetchImpl: refreshRefused.fetchImpl }).catch((caught) => caught)
  assert.deepEqual(refused.sessionUsed, { apiUrl: 'https://api.aurora.ink', refreshToken: 'r-used-3' })
})

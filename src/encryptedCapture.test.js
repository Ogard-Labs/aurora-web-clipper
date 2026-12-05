import assert from 'node:assert/strict'
import test, { beforeEach } from 'node:test'
import { UNUSABLE_CAPTURE_KEY_MESSAGE, UnusableCaptureKeyError, encryptedCapture, endRefusedPairing, retryPreparedCapture } from './capture.js'
import { asEndedPairing, createClipperApi, endedClipperPairingCount, forgetClipperTokens, rememberedClipperTokenCount, resetClipperTokenMemory } from './clipperApi.js'
import { openCaptureEnvelope, sealCapturePayload } from './captureEnvelope.js'
import { CAPTURE_ENVELOPE_V2_VECTOR as vector } from './captureEnvelopeV2.vector.js'
import { ClipperDisconnectedError, ClipperRetryGoneError, RETRY_MAX_AGE_MS, createClipperState } from './clipperState.js'
import { ml_kem768 } from './vendor/noble/post-quantum/ml-kem.js'
import { SessionElsewhereError } from './auth.js'

// The worker's token memory lives in clipperApi.js for the whole file, and
// the tests share refresh tokens such as aur_clip_r_test: a pairing one test
// ends would be ended for the next. Each starts with nothing remembered and
// no pairing ended.
beforeEach(() => resetClipperTokenMemory())

// The clipper seals to both keys (envelope version 2) whenever the
// workspace capture key has an ML-KEM half, and to X25519 alone (version 1)
// only when it has none.

const apiUrl = 'https://api.aurora.ink'
const workspaceId = vector.context.workspaceId
// A pairing made by this build: it has a pairing ID (clipperState.js).
const credentials = { clientId: vector.context.clientId, accessToken: 'aur_clip_a_test', refreshToken: 'aur_clip_r_test', pairingId: 'pairing-test-0001' }
const page = { title: 'Example', url: 'https://example.com/a', description: 'About it', selection: '', selectionNodes: [] }
const kemSecretKey = Buffer.from(ml_kem768.keygen(Buffer.from(vector.kemSeed, 'base64')).secretKey).toString('base64')

const bothKeys = (generation) => ({ generation, envelopeVersion: 2, publicKey: vector.recipient.publicKey, kemPublicKey: vector.recipient.kemPublicKey })
const x25519Only = (generation) => ({ generation, envelopeVersion: 1, publicKey: vector.recipient.publicKey })
const authorizationWith = (captureKey) => ({ workspaceId, captureKey, limits: {} })
// A key that says it is both-keys but comes without its ML-KEM half.
const halfKey = (generation) => ({ ...x25519Only(generation), envelopeVersion: 2 })
// 1184 bytes of 0xFF: the right length, but every coefficient (4095) is above
// ML-KEM's modulus (3329), so FIPS 203's modulus check refuses it.
const outOfRangeKem = (generation) => ({ ...bothKeys(generation), kemPublicKey: Buffer.alloc(1184, 0xff).toString('base64') })

// A paired browser: the clipper only keeps a retry while its pairing is stored.
function memoryStorage(initial = {}) {
  const data = structuredClone({ clipperCredentials: credentials, ...initial })
  return {
    data,
    async get(keys) {
      if (Array.isArray(keys)) return Object.fromEntries(keys.filter((key) => key in data).map((key) => [key, structuredClone(data[key])]))
      if (typeof keys === 'string') return keys in data ? { [keys]: structuredClone(data[keys]) } : {}
      return Object.fromEntries(Object.entries(keys).map(([key, fallback]) => [key, key in data ? structuredClone(data[key]) : fallback]))
    },
    async set(values) {
      Object.assign(data, structuredClone(values))
    },
    async remove(keys) {
      for (const key of [keys].flat()) delete data[key]
    },
  }
}

function jsonResponse(status, payload) {
  return { ok: status >= 200 && status < 300, status, async json() { return payload } }
}

// AuroraCloud's clipper routes: each capture submit takes the next answer, and
// the authorization list serves `currentKey`.
function stubClipperApi({ submits, currentKey, authorizations = null, refresh = null }) {
  const answers = [...submits]
  const captures = []
  const headers = []
  const fetchImpl = async (url, init = {}) => {
    headers.push(new Headers(init.headers))
    if (url === `${apiUrl}/api/clipper/workspaces/${workspaceId}/captures` && init.method === 'POST') {
      captures.push(JSON.parse(init.body))
      const answer = answers.shift()
      if (answer instanceof Error) throw answer
      if (answer === 'rotated') return jsonResponse(409, { code: 'CAPTURE_KEY_ROTATED', captureKey: currentKey })
      if (answer === 'replay') return jsonResponse(200, { accepted: true, captureId: captures.at(-1).captureId, replay: true })
      if (answer === 'unusable-text') return jsonResponse(400, { error: UNUSABLE_CAPTURE_KEY_MESSAGE })
      if (answer === 'unauthorized') return jsonResponse(401, { error: 'Invalid clipper access token.' })
      return jsonResponse(201, { captureId: captures.at(-1).captureId })
    }
    if (url === `${apiUrl}/api/clipper/authorizations`) {
      if (authorizations instanceof Error) throw authorizations
      if (typeof authorizations === 'number') return jsonResponse(authorizations, { error: authorizations === 403 ? 'Clipper authorization was revoked.' : `HTTP ${authorizations}` })
      return jsonResponse(200, { authorizations: authorizations ?? [authorizationWith(currentKey)] })
    }
    if (url === `${apiUrl}/api/clipper/token/refresh` && typeof refresh === 'number') return jsonResponse(refresh, { error: 'Clipper authorization is invalid.' })
    if (url === `${apiUrl}/api/clipper/token/refresh` && refresh) return jsonResponse(200, refresh)
    throw new Error(`Unexpected fetch call to ${url}`)
  }
  return { fetchImpl, captures, headers }
}

function openSubmitted(body) {
  const context = { workspaceId, captureId: body.captureId, clientId: credentials.clientId, generation: body.generation, version: body.envelope.version }
  return openCaptureEnvelope(body.envelope, vector.x25519PrivateKey, context, kemSecretKey)
}

test('a both-keys capture key gets a version 2 envelope that both halves of the key open', async () => {
  const storage = memoryStorage()
  const api = stubClipperApi({ submits: ['stored'], currentKey: bothKeys(3) })
  await encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(bothKeys(3)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl })

  assert.equal(api.captures.length, 1)
  const [body] = api.captures
  assert.equal(body.generation, 3)
  assert.equal(body.envelopeVersion, 2)
  assert.deepEqual(Object.keys(body.envelope).sort(), ['ciphertext', 'ephemeralPublicKey', 'kemCiphertext', 'version'])
  assert.equal(body.envelope.version, 2)
  assert.equal(Buffer.from(body.envelope.kemCiphertext, 'base64').length, 1088)
  const opened = await openSubmitted(body)
  assert.equal(opened.sourceUrl, page.url)
  assert.equal(opened.captureId, body.captureId)
  assert.deepEqual(await createClipperState({ storage }).getPreparedCaptures(), [])
  // Capture-token requests are not an account session: they never say hybrid-read.
  assert.ok(api.headers.length > 0)
  for (const sent of api.headers) assert.equal(sent.get('X-Aurora-Client-Capabilities'), null)
})

test('a capture key without an ML-KEM half still gets the version 1 envelope', async () => {
  const storage = memoryStorage()
  const api = stubClipperApi({ submits: ['stored'], currentKey: x25519Only(1) })
  await encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl })

  const [body] = api.captures
  assert.equal(body.envelopeVersion, 1)
  assert.deepEqual(Object.keys(body.envelope).sort(), ['ciphertext', 'ephemeralPublicKey', 'version'])
  assert.equal((await openSubmitted(body)).sourceUrl, page.url)
})

test('after the workspace rotates to a both-keys capture key, the capture is sealed again to both keys', async () => {
  const storage = memoryStorage()
  const api = stubClipperApi({ submits: ['rotated', 'stored'], currentKey: bothKeys(2) })
  await encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl })

  assert.deepEqual(api.captures.map((body) => [body.generation, body.envelopeVersion, body.envelope.version]), [[1, 1, 1], [2, 2, 2]])
  assert.equal(api.captures[0].captureId, api.captures[1].captureId)
  assert.equal((await openSubmitted(api.captures[1])).sourceUrl, page.url)
  assert.deepEqual((await storage.get({ clipperAuthorizations: {} })).clipperAuthorizations[workspaceId].captureKey, bothKeys(2))
})

test('after an older Aurora build rotates the key back to X25519 only, the capture falls back to version 1', async () => {
  const storage = memoryStorage()
  const api = stubClipperApi({ submits: ['rotated', 'stored'], currentKey: x25519Only(4) })
  await encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(bothKeys(3)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl })

  assert.deepEqual(api.captures.map((body) => [body.generation, body.envelopeVersion, body.envelope.version]), [[3, 2, 2], [4, 1, 1]])
  assert.equal('kemCiphertext' in api.captures[1].envelope, false)
  assert.equal((await openSubmitted(api.captures[1])).sourceUrl, page.url)
})

test('a capture key that says version 2 without its ML-KEM half is refused, and nothing is sent or kept', async () => {
  const storage = memoryStorage()
  const { kemPublicKey: _kemPublicKey, ...withoutKem } = bothKeys(3)
  // AuroraCloud still serves the same key when the clipper asks again.
  const api = stubClipperApi({ submits: [], currentKey: withoutKem })
  await assert.rejects(
    encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(withoutKem), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }),
    (error) => error.message === UNUSABLE_CAPTURE_KEY_MESSAGE,
  )
  assert.deepEqual(api.captures, [])
  assert.deepEqual(await createClipperState({ storage }).getPreparedCaptures(), [])
})

test('a version 2 capture that could not be sent is retried with the same envelope, ML-KEM ciphertext included', async () => {
  const storage = memoryStorage()
  const api = stubClipperApi({ submits: [new TypeError('Failed to fetch'), 'stored'], currentKey: bothKeys(3) })
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(bothKeys(3)), workspaceId, mode: 'selection', page: { ...page, selection: 'Kept for later' }, fetchImpl: api.fetchImpl }), /Failed to fetch/)

  const [waiting] = await createClipperState({ storage }).getPreparedCaptures()
  assert.equal(waiting.envelope.version, 2)
  assert.equal(waiting.envelope.kemCiphertext, api.captures[0].envelope.kemCiphertext)

  const result = await retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl })
  assert.equal(result.captureId, api.captures[0].captureId)
  assert.equal(api.captures.length, 2)
  assert.deepEqual(api.captures[1], api.captures[0])
  assert.equal(api.captures[1].envelopeVersion, 2)
  assert.deepEqual(await createClipperState({ storage }).getPreparedCaptures(), [])
})

test('a waiting capture is sealed again to both keys when the retry meets a both-keys rotation', async () => {
  const storage = memoryStorage()
  const api = stubClipperApi({ submits: [new TypeError('Failed to fetch'), 'rotated', 'stored'], currentKey: bothKeys(2) })
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }), /Failed to fetch/)

  await retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl })
  assert.deepEqual(api.captures.map((body) => [body.generation, body.envelopeVersion, body.envelope.version]), [[1, 1, 1], [1, 1, 1], [2, 2, 2]])
  assert.equal((await openSubmitted(api.captures[2])).sourceUrl, page.url)
})

test('a stored version 2 envelope without its ML-KEM ciphertext is not kept', async () => {
  const storage = memoryStorage()
  const state = createClipperState({ storage })
  const context = { apiUrl, workspaceId, clientId: credentials.clientId, captureId: vector.context.captureId, generation: 3 }
  const { kemCiphertext: _kemCiphertext, ...withoutKem } = vector.envelope
  await assert.rejects(state.savePreparedCapture({ context, envelope: withoutKem, pairing: credentials }), /CLIPPER_CAPTURE_INVALID/)
  await state.savePreparedCapture({ context, envelope: vector.envelope, pairing: credentials })
  assert.deepEqual((await state.getPreparedCaptures()).map((item) => item.envelope), [vector.envelope])
})

test('an ML-KEM key that fails the FIPS 203 modulus check gets the unusable-key message, and nothing is sent or kept', async () => {
  const storage = memoryStorage()
  // AuroraCloud still serves the same key when the clipper asks again.
  const api = stubClipperApi({ submits: [], currentKey: outOfRangeKem(3) })
  await assert.rejects(
    encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(outOfRangeKem(3)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }),
    (error) => error.message === UNUSABLE_CAPTURE_KEY_MESSAGE,
  )
  assert.deepEqual(api.captures, [])
  assert.deepEqual(await createClipperState({ storage }).getPreparedCaptures(), [])
})

test('a saved capture key this clipper cannot seal to is replaced by the key AuroraCloud serves now, and the capture goes', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(outOfRangeKem(3)) } })
  const api = stubClipperApi({ submits: ['stored'], currentKey: bothKeys(4) })
  await encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(outOfRangeKem(3)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl })

  assert.deepEqual(api.captures.map((body) => [body.generation, body.envelopeVersion, body.envelope.version]), [[4, 2, 2]])
  assert.equal((await openSubmitted(api.captures[0])).sourceUrl, page.url)
  assert.deepEqual((await storage.get({ clipperAuthorizations: {} })).clipperAuthorizations[workspaceId].captureKey, bothKeys(4))
  assert.deepEqual(await createClipperState({ storage }).getPreparedCaptures(), [])
})

test('a saved unusable key when AuroraCloud cannot be asked for the current one: the unusable-key message, nothing sent or kept', async () => {
  const storage = memoryStorage()
  const api = stubClipperApi({ submits: [], currentKey: null, authorizations: new TypeError('Failed to fetch') })
  await assert.rejects(
    encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(outOfRangeKem(3)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }),
    (error) => error instanceof UnusableCaptureKeyError && error.message === UNUSABLE_CAPTURE_KEY_MESSAGE,
  )
  assert.deepEqual(api.captures, [])
  assert.deepEqual(await createClipperState({ storage }).getPreparedCaptures(), [])
})

test('a saved unusable key for a clipper that is no longer approved says so', async () => {
  const storage = memoryStorage()
  const api = stubClipperApi({ submits: [], currentKey: null, authorizations: [] })
  await assert.rejects(
    encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(outOfRangeKem(3)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }),
    /no longer approved/,
  )
  assert.deepEqual(api.captures, [])
})

test('a saved unusable key for a clipper AuroraCloud refuses (revoked) shows that answer, not the unusable-key message', async () => {
  const storage = memoryStorage({ clipperCredentials: credentials })
  const api = stubClipperApi({ submits: [], currentKey: null, authorizations: 403 })
  await assert.rejects(
    encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(outOfRangeKem(3)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }),
    (error) => !(error instanceof UnusableCaptureKeyError) && error.status === 403,
  )
  assert.deepEqual(api.captures, [])
})

test('a saved unusable key when AuroraCloud answers the key request with a server error or a rate limit: the unusable-key message', async () => {
  for (const status of [503, 429]) {
    const storage = memoryStorage()
    const api = stubClipperApi({ submits: [], currentKey: null, authorizations: status })
    await assert.rejects(
      encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(outOfRangeKem(3)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }),
      (error) => error instanceof UnusableCaptureKeyError && error.message === UNUSABLE_CAPTURE_KEY_MESSAGE,
      `HTTP ${status}`,
    )
    assert.deepEqual(api.captures, [])
    assert.deepEqual(await createClipperState({ storage }).getPreparedCaptures(), [])
  }
})

test('after a rotation, a key request that cannot reach AuroraCloud shows the network error and keeps the waiting copy', async () => {
  const storage = memoryStorage()
  const api = stubClipperApi({ submits: ['rotated'], currentKey: bothKeys(4), authorizations: new TypeError('Failed to fetch') })
  await assert.rejects(
    encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(bothKeys(3)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }),
    (error) => error instanceof TypeError && error.message === 'Failed to fetch',
  )
  assert.equal(api.captures.length, 1)
  const waiting = await createClipperState({ storage }).getPreparedCaptures()
  assert.equal(waiting.length, 1)
  assert.equal(waiting[0].context.generation, 3)
})

test('a saved unusable key for a clipper whose token AuroraCloud no longer takes (401): the pairing ends, that answer shown', async () => {
  const storage = memoryStorage({ clipperCredentials: credentials })
  const api = stubClipperApi({ submits: [], currentKey: null, authorizations: 401, refresh: 401 })
  await assert.rejects(
    encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(outOfRangeKem(3)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }),
    (error) => !(error instanceof UnusableCaptureKeyError) && error.status === 401 && error.credential === 'clipper',
  )
  assert.equal('clipperCredentials' in storage.data, false)
  assert.deepEqual(api.captures, [])
  assert.deepEqual(await createClipperState({ storage }).getPreparedCaptures(), [])
})

test('a saved unusable key when the new key cannot be saved here shows that failure, not the unusable-key message', async () => {
  const storage = memoryStorage()
  storage.set = async (values) => {
    if ('clipperAuthorizations' in values) throw new Error('QUOTA_BYTES quota exceeded')
  }
  const api = stubClipperApi({ submits: [], currentKey: bothKeys(4) })
  await assert.rejects(
    encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(outOfRangeKem(3)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }),
    (error) => !(error instanceof UnusableCaptureKeyError) && /QUOTA_BYTES/.test(error.message),
  )
  assert.deepEqual(api.captures, [])
})

test('a server error on the send after a rotation that reads like the unusable-key message keeps the waiting copy', async () => {
  const storage = memoryStorage()
  const api = stubClipperApi({ submits: ['rotated', 'unusable-text'], currentKey: bothKeys(4) })
  await assert.rejects(
    encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(bothKeys(3)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }),
    (error) => !(error instanceof UnusableCaptureKeyError) && error.status === 400,
  )
  const left = await createClipperState({ storage }).getPreparedCaptures()
  assert.deepEqual(left.map((item) => [item.context.captureId, item.context.generation, item.envelope.version]), [[api.captures[1].captureId, 4, 2]])
})

test('a server error that reads like the unusable-key message is not taken for it: the capture waits for a retry', async () => {
  const storage = memoryStorage()
  const api = stubClipperApi({ submits: ['unusable-text'], currentKey: bothKeys(3) })
  await assert.rejects(
    encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(bothKeys(3)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }),
    (error) => !(error instanceof UnusableCaptureKeyError) && error.status === 400,
  )
  assert.equal(api.captures.length, 1, 'no authorization refresh and no second send')
  assert.deepEqual((await createClipperState({ storage }).getPreparedCaptures()).map((item) => item.context.captureId), [api.captures[0].captureId])
})

test('a capture that meets a rotation to an unusable key keeps no waiting copy for the old key', async () => {
  const storage = memoryStorage()
  const api = stubClipperApi({ submits: ['rotated'], currentKey: halfKey(4) })
  await assert.rejects(
    encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(bothKeys(3)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }),
    (error) => error.message === UNUSABLE_CAPTURE_KEY_MESSAGE,
  )
  assert.equal(api.captures.length, 1)
  assert.deepEqual(await createClipperState({ storage }).getPreparedCaptures(), [])
})

test('a retry that meets a rotation to an unusable key is kept but no longer blocks the retries behind it', async () => {
  const storage = memoryStorage()
  const api = stubClipperApi({ submits: [new TypeError('Failed to fetch'), new TypeError('Failed to fetch'), 'rotated', 'stored'], currentKey: halfKey(4) })
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }), /Failed to fetch/)
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(bothKeys(3)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }), /Failed to fetch/)
  const [first, second] = api.captures.map((body) => body.captureId)
  const state = createClipperState({ storage })
  assert.deepEqual((await state.getPreparedCaptures()).map((item) => item.context.captureId), [first, second])

  await assert.rejects(retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl }), (error) => error.message === UNUSABLE_CAPTURE_KEY_MESSAGE)
  assert.deepEqual((await state.getPreparedCaptures()).map((item) => item.context.captureId), [second, first])

  const result = await retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl })
  assert.equal(result.captureId, second)
  assert.deepEqual(api.captures.at(-1), api.captures[1])
  const left = await state.getPreparedCaptures()
  assert.deepEqual(left.map((item) => [item.context.captureId, item.context.generation, item.envelope.version]), [[first, 1, 1]])
})

test('the pairing start, made with the account session, says hybrid-read; the capture-token exchange does not', async () => {
  const headers = []
  const fetchImpl = async (url, init = {}) => {
    headers.push([new URL(url).pathname, new Headers(init.headers).get('X-Aurora-Client-Capabilities')])
    return jsonResponse(200, { pairingCode: 'ABCD1234' })
  }
  const api = createClipperApi({ apiUrl, fetchImpl })
  await api.startClipperPairing({ workspaceId, deviceId: 'device', deviceLabel: 'Clipper', exchangeSecret: 'secret', session: { accessToken: 'account-access', refreshToken: 'account-refresh', apiUrl } })
  await api.pollPairingExchange({ pairingCode: 'ABCD1234', exchangeSecret: 'secret' })
  assert.deepEqual(headers, [['/api/clipper/pairings', 'hybrid-read'], ['/api/clipper/pairings/ABCD1234/exchange', null]])
})

test('the pairing start never sends a session issued by another AuroraCloud, nor one with no address recorded (AUR-238)', async () => {
  const sent = []
  const api = createClipperApi({ apiUrl, fetchImpl: async (url) => { sent.push(url); return jsonResponse(200, { pairingCode: 'ABCD1234' }) } })
  const input = { workspaceId, deviceId: 'device', deviceLabel: 'Clipper', exchangeSecret: 'secret' }
  for (const session of [{ accessToken: 'account-access', refreshToken: 'account-refresh', apiUrl: 'https://aurora.example.test' }, { accessToken: 'account-access', refreshToken: 'account-refresh' }]) {
    await assert.rejects(api.startClipperPairing({ ...input, session }), (error) => error instanceof SessionElsewhereError)
  }
  assert.deepEqual(sent, [])
})

// A waiting retry sealed to X25519 alone, as a clipper build from before
// envelope version 2 sealed it even for a both-keys capture key.
async function olderBuildRetry(storage, generation, captureId = vector.context.captureId) {
  const context = { apiUrl, workspaceId, clientId: credentials.clientId, captureId, generation }
  const payload = { ...vector.payload, captureId }
  const envelope = await sealCapturePayload(payload, vector.recipient.publicKey, { ...vector.context, captureId, generation, version: 1 })
  const { clipperCredentials } = await storage.get({ clipperCredentials: null })
  return createClipperState({ storage }).savePreparedCapture({ context, envelope, receipt: null, plaintext: payload, pairing: clipperCredentials })
}

test('a waiting version 1 retry is sealed again to both keys when its capture key has an ML-KEM half', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(bothKeys(3)) } })
  await olderBuildRetry(storage, 3)
  // The first attempt did arrive, so AuroraCloud answers the resend as a replay.
  const api = stubClipperApi({ submits: ['replay'], currentKey: bothKeys(3) })

  const result = await retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl })
  assert.equal(result.captureId, vector.context.captureId)
  assert.equal(api.captures.length, 1)
  const [body] = api.captures
  assert.equal(body.captureId, vector.context.captureId)
  assert.deepEqual([body.generation, body.envelopeVersion, body.envelope.version], [3, 2, 2])
  assert.deepEqual(await openSubmitted(body), vector.payload)
  assert.deepEqual(await createClipperState({ storage }).getPreparedCaptures(), [])
})

test('a waiting version 1 retry sealed again to both keys that could not be sent keeps its place, sealed to both keys', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(bothKeys(3)) } })
  const first = await olderBuildRetry(storage, 3, 'capture00000011')
  await olderBuildRetry(storage, 3, 'capture00000012')
  const api = stubClipperApi({ submits: [new TypeError('Failed to fetch')], currentKey: bothKeys(3) })

  await assert.rejects(retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl }), /Failed to fetch/)
  assert.deepEqual([api.captures[0].captureId, api.captures[0].envelope.version], [first.context.captureId, 2])
  const left = await createClipperState({ storage }).getPreparedCaptures()
  assert.deepEqual(left.map((item) => [item.context.captureId, item.envelope.version]), [['capture00000011', 2], ['capture00000012', 1]])
  assert.deepEqual(left[0].envelope, api.captures[0].envelope, 'the next retry sends the same version 2 envelope')
})

test('a waiting version 1 retry goes as it was stored when its saved ML-KEM key cannot be sealed to', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(outOfRangeKem(3)) } })
  const waiting = await olderBuildRetry(storage, 3)
  const api = stubClipperApi({ submits: ['stored'], currentKey: outOfRangeKem(3) })

  await retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl })
  assert.equal(api.captures.length, 1)
  assert.deepEqual([api.captures[0].envelopeVersion, api.captures[0].envelope], [1, waiting.envelope])
  assert.deepEqual(await createClipperState({ storage }).getPreparedCaptures(), [])
})

test('a waiting version 1 retry goes as it was stored when its stored clip cannot be opened', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(bothKeys(3)) } })
  const waiting = await olderBuildRetry(storage, 3)
  // The key the stored clip was encrypted under is gone: it cannot be sealed again.
  await storage.remove('clipperRetryPayloadKey')
  const api = stubClipperApi({ submits: ['stored'], currentKey: bothKeys(3) })

  await retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl })
  assert.equal(api.captures.length, 1)
  assert.deepEqual([api.captures[0].envelopeVersion, api.captures[0].envelope], [1, waiting.envelope])
  assert.deepEqual(await createClipperState({ storage }).getPreparedCaptures(), [])
})

test('a waiting version 1 retry sealed again to both keys is still sent when the upgrade cannot be saved', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(bothKeys(3)) } })
  await olderBuildRetry(storage, 3)
  const api = stubClipperApi({ submits: ['stored'], currentKey: bothKeys(3) })
  // The retry list write fails (storage full): the upgraded envelope goes anyway.
  const set = storage.set.bind(storage)
  storage.set = async (values) => {
    if ('clipperRetryCaptures' in values && values.clipperRetryCaptures.some((item) => item.envelope.version === 2)) throw new Error('QUOTA_BYTES quota exceeded')
    return set(values)
  }

  await retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl })
  assert.equal(api.captures.length, 1)
  assert.deepEqual([api.captures[0].envelopeVersion, api.captures[0].envelope.version], [2, 2])
  assert.deepEqual(await openSubmitted(api.captures[0]), vector.payload)
  assert.deepEqual(await createClipperState({ storage }).getPreparedCaptures(), [])
})

test('a retry sealed again after a rotation is still sent when it cannot be saved', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(3)) } })
  await olderBuildRetry(storage, 3, 'capture00000031')
  await olderBuildRetry(storage, 3, 'capture00000032')
  const api = stubClipperApi({ submits: ['rotated', 'stored'], currentKey: bothKeys(4) })
  // Saving the retry sealed for generation 4 fails (storage full): it goes anyway.
  const set = storage.set.bind(storage)
  storage.set = async (values) => {
    if ('clipperRetryCaptures' in values && values.clipperRetryCaptures.some((item) => item.context.generation === 4)) throw new Error('QUOTA_BYTES quota exceeded')
    return set(values)
  }

  const result = await retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl })
  assert.equal(result.captureId, 'capture00000031')
  assert.deepEqual(api.captures.map((body) => [body.captureId, body.generation, body.envelope.version]), [['capture00000031', 3, 1], ['capture00000031', 4, 2]])
  assert.deepEqual((await openSubmitted(api.captures[1])).captureId, 'capture00000031')
  assert.deepEqual((await createClipperState({ storage }).getPreparedCaptures()).map((item) => item.context.captureId), ['capture00000032'])
})

test('a retry that cannot be sealed again after a rotation (no stored clip, or one that cannot be opened) moves behind the others', async () => {
  for (const unopenable of [
    async (storage) => {
      // A very old build kept only the envelope, not the clip.
      const payload = { ...vector.payload, captureId: 'capture00000021' }
      const envelope = await sealCapturePayload(payload, vector.recipient.publicKey, { ...vector.context, captureId: 'capture00000021', generation: 3, version: 1 })
      await createClipperState({ storage }).savePreparedCapture({ context: { apiUrl, workspaceId, clientId: credentials.clientId, captureId: 'capture00000021', generation: 3 }, envelope, receipt: null, pairing: (await storage.get({ clipperCredentials: null })).clipperCredentials })
    },
    async (storage) => {
      await olderBuildRetry(storage, 3, 'capture00000021')
      const [item] = await createClipperState({ storage }).getPreparedCaptures()
      item.payloadCiphertext = 'AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
      await storage.set({ clipperRetryCaptures: [item] })
    },
  ]) {
    const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(3)) } })
    await unopenable(storage)
    await olderBuildRetry(storage, 3, 'capture00000022')
    const api = stubClipperApi({ submits: ['rotated', 'stored'], currentKey: x25519Only(4) })
    const state = createClipperState({ storage })

    await assert.rejects(retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl }))
    assert.deepEqual((await state.getPreparedCaptures()).map((item) => item.context.captureId), ['capture00000022', 'capture00000021'])
  }
})

test('a waiting version 1 retry is resent as it is when its capture key has no ML-KEM half', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(3)) } })
  const waiting = await olderBuildRetry(storage, 3)
  const api = stubClipperApi({ submits: ['stored'], currentKey: x25519Only(3) })

  await retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl })
  assert.equal(api.captures.length, 1)
  assert.equal(api.captures[0].envelopeVersion, 1)
  assert.deepEqual(api.captures[0].envelope, waiting.envelope)
})

test('a waiting version 1 retry for an older generation is left to the rotation answer', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(bothKeys(4)) } })
  const waiting = await olderBuildRetry(storage, 3)
  const api = stubClipperApi({ submits: ['rotated', 'stored'], currentKey: bothKeys(4) })

  await retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl })
  assert.deepEqual(api.captures.map((body) => [body.generation, body.envelopeVersion, body.envelope.version]), [[3, 1, 1], [4, 2, 2]])
  assert.deepEqual(api.captures[0].envelope, waiting.envelope)
  assert.deepEqual(await openSubmitted(api.captures[1]), vector.payload)
})

test('a request made with the capture token says so when it fails, its refresh included; the pairing start says it used the account session (AUR-219)', async () => {
  const api = stubClipperApi({ submits: [], currentKey: x25519Only(1), refresh: 401 })
  const refused = async (url, init) => (url.endsWith('/captures') ? jsonResponse(401, { error: 'Token expired.' }) : api.fetchImpl(url, init))
  const client = createClipperApi({ apiUrl, credentials, fetchImpl: refused })
  const envelope = { version: 1, ephemeralPublicKey: 'ephemeral', ciphertext: 'sealed' }
  await assert.rejects(
    client.submitEncryptedCapture({ workspaceId, captureId: 'capture00000051', generation: 1, envelopeVersion: 1, envelope }),
    (error) => error.status === 401 && error.credential === 'clipper',
  )
  await assert.rejects(
    createClipperApi({ apiUrl, credentials: null, fetchImpl: refused }).listClipperAuthorizations(),
    (error) => error.status === 401 && error.credential === 'clipper',
  )
  const pairing = createClipperApi({ apiUrl, fetchImpl: async () => jsonResponse(401, { error: 'Session expired.' }) })
  await assert.rejects(
    pairing.startClipperPairing({ workspaceId, deviceId: 'device', deviceLabel: 'Clipper', exchangeSecret: 'secret', session: { accessToken: 'account-access', refreshToken: 'account-refresh', apiUrl } }),
    (error) => error.status === 401 && error.credential === 'session',
  )
})

// AuroraCloud rotates the capture token's refresh token with no grace: a
// second refresh with the old one is refused (AUR-219).
function rotatingClipperApi(refreshToken) {
  const calls = { refreshes: 0, sends: [] }
  // The stored access token has expired: only a refreshed one is taken.
  let current = { accessToken: null, refreshToken }
  const fetchImpl = async (url, init = {}) => {
    const bearer = new Headers(init.headers).get('Authorization')
    if (url.endsWith('/token/refresh')) {
      calls.refreshes += 1
      if (JSON.parse(init.body).refreshToken !== current.refreshToken) return jsonResponse(401, { error: 'Invalid clipper refresh token.' })
      current = { accessToken: `aur_clip_a_${calls.refreshes}`, refreshToken: `${refreshToken}_${calls.refreshes}` }
      // Answer after a moment, so a second clip can ask while this one waits.
      await new Promise((resolve) => setTimeout(resolve, 5))
      return jsonResponse(200, current)
    }
    if (url.endsWith('/captures')) {
      calls.sends.push(bearer)
      return bearer === `Bearer ${current.accessToken}` ? jsonResponse(201, { captureId: JSON.parse(init.body).captureId }) : jsonResponse(401, { error: 'Invalid clipper access token.' })
    }
    throw new Error(`Unexpected fetch call to ${url}`)
  }
  return { fetchImpl, calls }
}

test('two clips that both find the capture token expired share one refresh, and neither ends the pairing (AUR-219)', async () => {
  const expired = { ...credentials, accessToken: 'aur_clip_a_old', refreshToken: 'aur_clip_r_concurrent' }
  const storage = memoryStorage({ clipperCredentials: expired })
  const api = rotatingClipperApi(expired.refreshToken)
  const clip = () => encryptedCapture({ storage, apiUrl, credentials: expired, authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl })
  await Promise.all([clip(), clip()])
  assert.equal(api.calls.refreshes, 1)
  assert.equal(storage.data.clipperCredentials.refreshToken, 'aur_clip_r_concurrent_1')
})

test('a clip still holding the capture token another clip already refreshed uses the new one, with no second refresh (AUR-219)', async () => {
  const expired = { ...credentials, accessToken: 'aur_clip_a_old', refreshToken: 'aur_clip_r_sequential' }
  const storage = memoryStorage({ clipperCredentials: expired })
  const api = rotatingClipperApi(expired.refreshToken)
  const clip = () => encryptedCapture({ storage, apiUrl, credentials: expired, authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl })
  await clip()
  await clip()
  assert.equal(api.calls.refreshes, 1)
  assert.ok(storage.data.clipperCredentials)
})

test('a retry saved under another pairing is not sent with this pairing\'s tokens and moves behind the others (AUR-219)', async () => {
  for (const [label, other] of [['another client', { clientId: 'otherclient0001' }], ['another AuroraCloud', { apiUrl: 'https://api.example.test' }]]) {
    const storage = memoryStorage({ clipperSettings: { apiUrl }, clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(3)) } })
    const state = createClipperState({ storage })
    const envelope = await sealCapturePayload({ ...vector.payload, captureId: 'capture00000061' }, vector.recipient.publicKey, { ...vector.context, captureId: 'capture00000061', generation: 3, version: 1 })
    // Saved while that clip's pairing was stored; this browser is paired differently now.
    const storedThen = { ...credentials, clientId: other.clientId ?? credentials.clientId }
    storage.data.clipperCredentials = storedThen
    await state.savePreparedCapture({ context: { apiUrl, workspaceId, clientId: storedThen.clientId, captureId: 'capture00000061', generation: 3, ...other }, envelope, receipt: null, pairing: storedThen })
    storage.data.clipperCredentials = credentials
    await olderBuildRetry(storage, 3, 'capture00000062')
    const api = stubClipperApi({ submits: [], currentKey: x25519Only(3) })
    await assert.rejects(retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl }), (error) => error.code === 'RETRY_OTHER_PAIRING', label)
    assert.deepEqual(api.captures, [], label)
    assert.deepEqual((await state.getPreparedCaptures()).map((item) => item.context.captureId), ['capture00000062', 'capture00000061'], label)
  }
})

// One AuroraCloud's token endpoint: a refresh with anything but the newest
// refresh token is refused (no grace), and only the newest access token is
// taken. `failFirst` makes the first refresh fail with that status.
function tokenServer(base, refreshToken, { failFirst = null } = {}) {
  const calls = { refreshes: 0 }
  let current = { accessToken: null, refreshToken }
  const fetchImpl = async (url, init = {}) => {
    assert.ok(url.startsWith(base), `${url} went to ${base}`)
    if (url.endsWith('/api/clipper/token/refresh')) {
      calls.refreshes += 1
      if (failFirst && calls.refreshes === 1) return jsonResponse(failFirst, { error: 'Try again later.' })
      if (JSON.parse(init.body).refreshToken !== current.refreshToken) return jsonResponse(401, { error: 'Invalid clipper refresh token.' })
      current = { accessToken: `aur_clip_a_${refreshToken}_${calls.refreshes}`, refreshToken: `${refreshToken}_${calls.refreshes}` }
      return jsonResponse(200, current)
    }
    if (url.endsWith('/api/clipper/authorizations')) {
      return new Headers(init.headers).get('Authorization') === `Bearer ${current.accessToken}` ? jsonResponse(200, { authorizations: [] }) : jsonResponse(401, { error: 'Invalid clipper access token.' })
    }
    throw new Error(`Unexpected fetch call to ${url}`)
  }
  return { fetchImpl, calls }
}

const holding = (refreshToken) => ({ clientId: credentials.clientId, accessToken: 'aur_clip_a_expired', refreshToken })

test('tokens one AuroraCloud handed out are never used for another, even for the same refresh token (AUR-219)', async () => {
  const first = tokenServer(apiUrl, 'aur_clip_r_twoapis')
  const second = tokenServer('https://api.second.example', 'aur_clip_r_twoapis')
  await createClipperApi({ apiUrl, credentials: holding('aur_clip_r_twoapis'), fetchImpl: first.fetchImpl }).listClipperAuthorizations()
  await createClipperApi({ apiUrl: 'https://api.second.example', credentials: holding('aur_clip_r_twoapis'), fetchImpl: second.fetchImpl }).listClipperAuthorizations()
  assert.equal(first.calls.refreshes, 1)
  assert.equal(second.calls.refreshes, 1, 'its own refresh, at its own server')
})

test('the replacing tokens are remembered for 10 minutes only (AUR-219)', async () => {
  const server = tokenServer(apiUrl, 'aur_clip_r_tenminutes')
  await createClipperApi({ apiUrl, credentials: holding('aur_clip_r_tenminutes'), fetchImpl: server.fetchImpl }).listClipperAuthorizations()
  const realNow = Date.now
  Date.now = () => realNow() + 10 * 60 * 1000 + 1
  try {
    // A clip still holding the old token after that asks AuroraCloud, which refuses it.
    await assert.rejects(createClipperApi({ apiUrl, credentials: holding('aur_clip_r_tenminutes'), fetchImpl: server.fetchImpl }).listClipperAuthorizations(), (error) => error.status === 401)
  } finally {
    Date.now = realNow
  }
  assert.equal(server.calls.refreshes, 2)
})

test('after a refresh fails, the next clip asks again instead of getting the same failure (AUR-219)', async () => {
  const server = tokenServer(apiUrl, 'aur_clip_r_failsonce', { failFirst: 503 })
  await assert.rejects(createClipperApi({ apiUrl, credentials: holding('aur_clip_r_failsonce'), fetchImpl: server.fetchImpl }).listClipperAuthorizations(), (error) => error.status === 503)
  await createClipperApi({ apiUrl, credentials: holding('aur_clip_r_failsonce'), fetchImpl: server.fetchImpl }).listClipperAuthorizations()
  assert.equal(server.calls.refreshes, 2)
})

test('when a pairing ends, the replaced tokens it remembered are forgotten (AUR-219)', async () => {
  const server = tokenServer(apiUrl, 'aur_clip_r_forgotten')
  await createClipperApi({ apiUrl, credentials: holding('aur_clip_r_forgotten'), fetchImpl: server.fetchImpl }).listClipperAuthorizations()
  forgetClipperTokens()
  await assert.rejects(createClipperApi({ apiUrl, credentials: holding('aur_clip_r_forgotten'), fetchImpl: server.fetchImpl }).listClipperAuthorizations(), (error) => error.status === 401)
  assert.equal(server.calls.refreshes, 2)
})

test('a capture refused again after a good refresh says clipper, and which tokens it was made with, kept out of the error\'s fields (AUR-219)', async () => {
  const storage = memoryStorage({ clipperCredentials: holding('aur_clip_r_resendrefused') })
  const fetchImpl = async (url) => {
    if (url.endsWith('/api/clipper/token/refresh')) return jsonResponse(200, { accessToken: 'aur_clip_a_resend', refreshToken: 'aur_clip_r_resendrefused_1' })
    if (url.endsWith('/captures')) return jsonResponse(401, { error: 'Invalid clipper access token.' })
    throw new Error(`Unexpected fetch call to ${url}`)
  }
  const error = await encryptedCapture({ storage, apiUrl, credentials: holding('aur_clip_r_resendrefused'), authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl }).catch((caught) => caught)
  assert.equal(error.status, 401)
  assert.equal(error.credential, 'clipper')
  assert.deepEqual(error.pairingUsed, { clientId: credentials.clientId, pairingId: null, refreshToken: 'aur_clip_r_resendrefused_1' })
  assert.equal(Object.keys(error).includes('pairingUsed'), false)
  assert.equal(JSON.stringify({ ...error }).includes('aur_clip_r_'), false)
})

test('a refused capture token leaves a pairing that replaced it while the request was out (AUR-219)', async () => {
  const fresh = { clientId: credentials.clientId, accessToken: 'aur_clip_a_fresh', refreshToken: 'aur_clip_r_fresh' }
  const storage = memoryStorage({ clipperCredentials: holding('aur_clip_r_replaced'), clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(1)) } })
  const fetchImpl = async (url) => {
    if (url.endsWith('/captures')) {
      // This browser is paired again while the clip is out.
      await storage.set({ clipperCredentials: fresh })
      return jsonResponse(401, { error: 'Invalid clipper access token.' })
    }
    if (url.endsWith('/api/clipper/token/refresh')) return jsonResponse(401, { error: 'Invalid clipper refresh token.' })
    throw new Error(`Unexpected fetch call to ${url}`)
  }
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials: holding('aur_clip_r_replaced'), authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl }), (error) => error.status === 401)
  assert.deepEqual(storage.data.clipperCredentials, fresh)
  assert.deepEqual(Object.keys(storage.data.clipperAuthorizations), [workspaceId])
})

test('a new encrypted clip sends nothing to an API URL other than the one this browser was paired with (AUR-219)', async () => {
  const storage = memoryStorage({ clipperCredentials: credentials, clipperSettings: { apiUrl: 'https://api.paired.example' } })
  const requests = []
  const fetchImpl = async (url) => { requests.push(url); throw new Error(`Unexpected fetch call to ${url}`) }
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl }), (error) => error.code === 'PAIRED_WITH_OTHER_API' && error.message === 'Encrypted capture in this browser is paired with https://api.paired.example. Set that API URL again in Connection settings to clip into this workspace.')
  assert.deepEqual(requests, [])
  assert.ok(storage.data.clipperCredentials, 'the pairing stays')
})

test('a 403 for a pairing replaced while the request was out leaves the new pairing (AUR-219)', async () => {
  const fresh = { clientId: credentials.clientId, accessToken: 'aur_clip_a_fresh403', refreshToken: 'aur_clip_r_fresh403' }
  const storage = memoryStorage({ clipperCredentials: holding('aur_clip_r_replaced403'), clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(1)) } })
  const fetchImpl = async (url) => {
    if (url.endsWith('/captures')) {
      await storage.set({ clipperCredentials: fresh })
      return jsonResponse(403, { error: 'Clipper authorization was revoked.' })
    }
    throw new Error(`Unexpected fetch call to ${url}`)
  }
  const old = { ...holding('aur_clip_r_replaced403'), accessToken: 'aur_clip_a_replaced403' }
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials: old, authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl }), (error) => error.status === 403 && error.pairingUsed.refreshToken === 'aur_clip_r_replaced403')
  assert.deepEqual(storage.data.clipperCredentials, fresh)
  assert.deepEqual(Object.keys(storage.data.clipperAuthorizations), [workspaceId])
})

test('a refused request ends the stored pairing only when it was made with that pairing: its client, pairing ID and refresh token (AUR-219)', async () => {
  const other = { ...authorizationWith(x25519Only(1)), workspaceId: 'wsother00000001' }
  const authorizations = { [workspaceId]: authorizationWith(x25519Only(1)), wsother00000001: other }
  const used = (pairing) => ({ clientId: pairing.clientId ?? null, pairingId: pairing.pairingId ?? null, refreshToken: pairing.refreshToken ?? null })
  const end = async (stored, pairing, status = 401) => {
    const storage = memoryStorage(stored ? { clipperCredentials: stored, clipperAuthorizations: authorizations } : {})
    if (!stored) delete storage.data.clipperCredentials
    const noted = []
    const ended = await createClipperState({ storage }).endRefusedPairing({ status, workspaceId, pairing, beforeRemoving: () => noted.push(Object.keys(storage.data).sort()) })
    return { ended, noted, data: storage.data }
  }
  const same = await end(credentials, used(credentials))
  assert.equal(same.ended, true)
  assert.deepEqual(same.noted, [['clipperAuthorizations', 'clipperCredentials']], 'noted as refused before anything is removed')
  assert.deepEqual(Object.keys(same.data), [], 'a 401 removes the pairing and every authorization')
  const forbidden = await end(credentials, used(credentials), 403)
  assert.deepEqual(forbidden.data, { clipperAuthorizations: { wsother00000001: other } }, "a 403 keeps the other workspaces' authorizations")
  const keeps = async (stored, pairing, label) => {
    const result = await end(stored, pairing)
    assert.equal(result.ended, false, label)
    assert.deepEqual(result.noted, [], label)
    assert.deepEqual(result.data, stored ? { clipperCredentials: stored, clipperAuthorizations: authorizations } : {}, label)
  }
  await keeps({ ...credentials, refreshToken: 'aur_clip_r_new' }, used(credentials), 'paired again meanwhile: other tokens')
  await keeps({ ...credentials, pairingId: 'pairing-after' }, used(credentials), 'paired again meanwhile: another pairing ID')
  await keeps({ ...credentials, clientId: 'clipper_client_other' }, used(credentials), 'another client')
  await keeps(credentials, { ...used(credentials), refreshToken: null }, 'made without a refresh token: not this pairing')
  await keeps(null, used(credentials), 'nothing stored: nothing is written back')
  await keeps(credentials, null, 'no pairing given')
  const neither = { clientId: credentials.clientId, accessToken: 'aur_clip_a_only', pairingId: credentials.pairingId }
  assert.equal((await end(neither, used(neither))).ended, true, 'neither has a refresh token')
})

test('remembered tokens past 10 minutes are dropped when new ones are remembered (AUR-219)', async () => {
  const first = tokenServer(apiUrl, 'aur_clip_r_pruneone')
  await createClipperApi({ apiUrl, credentials: holding('aur_clip_r_pruneone'), fetchImpl: first.fetchImpl }).listClipperAuthorizations()
  assert.equal(rememberedClipperTokenCount(), 1)
  const realNow = Date.now
  Date.now = () => realNow() + 10 * 60 * 1000 + 1
  try {
    const second = tokenServer(apiUrl, 'aur_clip_r_prunetwo')
    await createClipperApi({ apiUrl, credentials: holding('aur_clip_r_prunetwo'), fetchImpl: second.fetchImpl }).listClipperAuthorizations()
  } finally {
    Date.now = realNow
  }
  assert.equal(rememberedClipperTokenCount(), 1, 'only the new one is left')
})

// AuroraCloud refusing the capture with a 403.
const revoked = async (url) => {
  if (url.endsWith('/captures')) return jsonResponse(403, { error: 'Clipper authorization was revoked.' })
  throw new Error(`Unexpected fetch call to ${url}`)
}

test('a 403 ends the pairing but keeps the other workspaces\' authorizations (AUR-219)', async () => {
  const other = { ...authorizationWith(x25519Only(1)), workspaceId: 'wsother00000001' }
  const storage = memoryStorage({ clipperCredentials: holding('aur_clip_r_onews403'), clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(1)), wsother00000001: other } })
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials: holding('aur_clip_r_onews403'), authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl: revoked }), (error) => error.status === 403)
  assert.equal('clipperCredentials' in storage.data, false)
  assert.deepEqual(storage.data.clipperAuthorizations, { wsother00000001: other })
})

test('the 403 cleanup forgets the replaced tokens it remembered (AUR-219)', async () => {
  const remembered = tokenServer(apiUrl, 'aur_clip_r_forget403')
  await createClipperApi({ apiUrl, credentials: holding('aur_clip_r_forget403'), fetchImpl: remembered.fetchImpl }).listClipperAuthorizations()
  assert.equal(rememberedClipperTokenCount(), 1)
  const storage = memoryStorage({ clipperCredentials: holding('aur_clip_r_gone403'), clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(1)) } })
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials: holding('aur_clip_r_gone403'), authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl: revoked }), (error) => error.status === 403)
  assert.equal('clipperCredentials' in storage.data, false)
  assert.equal(rememberedClipperTokenCount(), 0)
})

test('a refused refresh says which refresh token it was made with (AUR-219)', async () => {
  const fetchImpl = async () => jsonResponse(401, { error: 'Invalid clipper refresh token.' })
  const api = createClipperApi({ apiUrl, credentials: holding('aur_clip_r_direct'), fetchImpl })
  await assert.rejects(api.refreshClipperCredential(), (error) => error.status === 401 && error.credential === 'clipper' && error.pairingUsed.refreshToken === 'aur_clip_r_direct')
})

test('after the 403 cleanup, a refresh still out for that pairing puts no tokens back and says the pairing was refused (AUR-219)', async () => {
  let answer
  const answered = new Promise((resolve) => { answer = resolve })
  let asked
  const refreshAsked = new Promise((resolve) => { asked = resolve })
  // Another request of the same pairing is refreshing its token.
  const slowRefresh = async (url) => {
    if (!url.endsWith('/token/refresh')) return jsonResponse(401, {})
    asked()
    await answered
    return jsonResponse(200, { accessToken: 'aur_clip_a_ended1', refreshToken: 'aur_clip_r_ended1' })
  }
  const out = createClipperApi({ apiUrl, credentials: holding('aur_clip_r_ended0'), fetchImpl: slowRefresh }).listClipperAuthorizations().then(() => null, (error) => error)
  await refreshAsked
  const storage = memoryStorage({ clipperCredentials: holding('aur_clip_r_ended0'), clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(1)) } })
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials: holding('aur_clip_r_ended0'), authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl: revoked }), (error) => error.status === 403)
  assert.equal('clipperCredentials' in storage.data, false)
  answer()
  const refused = await out
  assert.equal(rememberedClipperTokenCount(), 0)
  assert.ok(refused?.status === 401 && refused.credential === 'clipper', 'the popup offers to pair again, not "turned off"')
})

test('an ended pairing\'s refresh token no longer stops a refresh from being remembered after 10 minutes (AUR-219)', async () => {
  forgetClipperTokens('aur_clip_r_endedprune')
  const realNow = Date.now
  Date.now = () => realNow() + 10 * 60 * 1000 + 1
  try {
    // Past the limit, the ended pairing's entry no longer stops a refresh from being remembered.
    const server = tokenServer(apiUrl, 'aur_clip_r_endedprune')
    await createClipperApi({ apiUrl, credentials: holding('aur_clip_r_endedprune'), fetchImpl: server.fetchImpl }).listClipperAuthorizations()
  } finally {
    Date.now = realNow
  }
  assert.equal(rememberedClipperTokenCount(), 1)
})

test('an ended pairing past 10 minutes is dropped the next time the memory is used, without being looked up (AUR-219)', async () => {
  forgetClipperTokens('aur_clip_r_endedgone')
  assert.equal(endedClipperPairingCount(), 1)
  const realNow = Date.now
  Date.now = () => realNow() + 10 * 60 * 1000 + 1
  try {
    forgetClipperTokens('aur_clip_r_endednext')
  } finally {
    Date.now = realNow
  }
  assert.equal(endedClipperPairingCount(), 1, 'only the pairing that ended now is kept')
})

for (const refused of [false, true]) {
test(`a refresh whose pairing ended while it was out is not saved or used (${refused ? 'refused by AuroraCloud' : 'turned off in this browser'}) (AUR-219)`, async () => {
  let answer
  const answered = new Promise((resolve) => { answer = resolve })
  let asked
  const refreshAsked = new Promise((resolve) => { asked = resolve })
  const sent = []
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith('/token/refresh')) { asked(); await answered; return jsonResponse(200, { accessToken: 'aur_clip_a_gone1', refreshToken: 'aur_clip_r_gone1' }) }
    sent.push(init.headers ? new Headers(init.headers).get('Authorization') : null)
    return jsonResponse(401, { error: 'Invalid clipper access token.' })
  }
  const saved = []
  const out = createClipperApi({ apiUrl, credentials: holding('aur_clip_r_gone0'), fetchImpl, onCredentials: (next) => { saved.push(next) } }).listClipperAuthorizations()
  await refreshAsked
  forgetClipperTokens('aur_clip_r_gone0', { refused })
  answer()
  await assert.rejects(out, refused
    ? (error) => error.status === 401 && error.credential === 'clipper' && error.pairingUsed.refreshToken === 'aur_clip_r_gone0'
    : (error) => error.code === 'CLIPPER_DISCONNECTED' && error.message === 'Encrypted capture was turned off in this browser, so the clip was not sent.')
  assert.deepEqual(saved, [], 'the pairing is not written back')
  assert.equal(sent.length, 1, 'nothing is sent with the new token')
})
}

test('a clip that read a pairing AuroraCloud refused says it was refused, without refreshing it (AUR-219)', async () => {
  // The storage listener, which can't tell why the pairing went, may note it before or after the cleanup.
  for (const [first, second] of [[{ refused: true }, {}], [{}, { refused: true }]]) {
    resetClipperTokenMemory()
    forgetClipperTokens('aur_clip_r_refusedbefore', first)
    forgetClipperTokens('aur_clip_r_refusedbefore', second)
    const paths = []
    const fetchImpl = async (url) => { paths.push(new URL(url).pathname); return jsonResponse(401, { error: 'Invalid clipper access token.' }) }
    const api = createClipperApi({ apiUrl, credentials: holding('aur_clip_r_refusedbefore'), fetchImpl })
    await assert.rejects(api.listClipperAuthorizations(), (error) => error.status === 401 && error.credential === 'clipper' && error.pairingUsed.refreshToken === 'aur_clip_r_refusedbefore')
    assert.deepEqual(paths, ['/api/clipper/authorizations'], 'no refresh is sent')
    // Called directly, the refresh says which pairing it was for too.
    await assert.rejects(api.refreshClipperCredential(), (error) => error.status === 401 && error.pairingUsed.refreshToken === 'aur_clip_r_refusedbefore')
  }
})

test('when the cleanup after a refusal could not remove the pairing, the next clip is refused the same way and the cleanup runs again (AUR-219)', async () => {
  const storage = memoryStorage({ clipperCredentials: holding('aur_clip_r_cleanupretry'), clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(1)), wsother00000001: { ...authorizationWith(x25519Only(1)), workspaceId: 'wsother00000001' } } })
  const remove = storage.remove
  let failures = 1
  const removed = []
  storage.remove = async (keys) => {
    if (failures > 0) { failures -= 1; throw new Error('Storage is not available.') }
    removed.push(keys)
    return remove(keys)
  }
  const paths = []
  const fetchImpl = async (url) => {
    paths.push(new URL(url).pathname)
    return jsonResponse(401, { error: url.endsWith('/token/refresh') ? 'Invalid clipper refresh token.' : 'Invalid clipper access token.' })
  }
  const clip = () => encryptedCapture({ storage, apiUrl, credentials: holding('aur_clip_r_cleanupretry'), authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl })
  await assert.rejects(clip(), /Storage is not available/)
  assert.ok('clipperCredentials' in storage.data, 'the pairing is still stored')
  await assert.rejects(clip(), (error) => error.status === 401 && error.credential === 'clipper')
  assert.deepEqual(paths.map((path) => (path.endsWith('/captures') ? 'captures' : path)), ['captures', '/api/clipper/token/refresh', 'captures'], 'refused the same way, without asking for a refresh again')
  assert.equal('clipperCredentials' in storage.data, false, 'the cleanup ran again')
  assert.equal('clipperAuthorizations' in storage.data, false, 'no authorization of the refused pairing is left')
  assert.deepEqual(removed, [['clipperCredentials', 'clipperAuthorizations']], 'in one write')
})

// Another clip of the same pairing is refreshing; it saves what it gets, as scopedApi does.
function otherClipRefreshing(storage, refreshToken, next) {
  let answer
  const answered = new Promise((resolve) => { answer = resolve })
  let asked
  const refreshAsked = new Promise((resolve) => { asked = resolve })
  const slowRefresh = async (url) => {
    if (!url.endsWith('/token/refresh')) return jsonResponse(401, {})
    asked()
    await answered
    return jsonResponse(200, next)
  }
  const outcome = createClipperApi({ apiUrl, credentials: holding(refreshToken), fetchImpl: slowRefresh, onCredentials: (saved) => storage.set({ clipperCredentials: saved }) }).listClipperAuthorizations().then(() => 'used', (error) => error)
  return { answer, refreshAsked, outcome }
}

test('a refresh of a refused pairing answered while the cleanup removes it is not written back (AUR-219)', async () => {
  const storage = memoryStorage({ clipperCredentials: holding('aur_clip_r_race0'), clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(1)) } })
  const other = otherClipRefreshing(storage, 'aur_clip_r_race0', { accessToken: 'aur_clip_a_race1', refreshToken: 'aur_clip_r_race1' })
  await other.refreshAsked
  const remove = storage.remove
  storage.remove = async (keys) => {
    await remove(keys)
    // The refresh answers while the removal is still out.
    other.answer()
    await settleTurns()
  }
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials: holding('aur_clip_r_race0'), authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl: revoked }), (error) => error.status === 403)
  const outcome = await other.outcome
  assert.ok(outcome?.status === 401 && outcome.credential === 'clipper', 'the other clip is refused too')
  assert.equal('clipperCredentials' in storage.data, false, 'the refused pairing is not written back')
})

test('when the storage listener notes the removal before the cleanup goes on, a clip that read the pairing still hears it was refused (AUR-219)', async () => {
  const storage = memoryStorage({ clipperCredentials: holding('aur_clip_r_lsn0'), clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(1)) } })
  const other = otherClipRefreshing(storage, 'aur_clip_r_lsn0', { accessToken: 'aur_clip_a_lsn1', refreshToken: 'aur_clip_r_lsn1' })
  await other.refreshAsked
  const remove = storage.remove
  storage.remove = async (keys) => {
    const old = storage.data.clipperCredentials
    await remove(keys)
    // background.js's listener, as chrome.storage.onChanged delivers it.
    forgetClipperTokens(old?.refreshToken ?? null)
    other.answer()
    await settleTurns()
  }
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials: holding('aur_clip_r_lsn0'), authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl: revoked }), (error) => error.status === 403)
  const outcome = await other.outcome
  assert.ok(outcome?.status === 401 && outcome.credential === 'clipper', 'pair again, not turned off')
})

test('a clip that read a refused pairing never removes a pairing completed meanwhile (AUR-219)', async () => {
  forgetClipperTokens('aur_clip_r_oldpairing', { refused: true })
  const storage = memoryStorage({ clipperAuthorizations: {} })
  delete storage.data.clipperCredentials
  const fresh = { clientId: credentials.clientId, accessToken: 'aur_clip_a_newpairing', refreshToken: 'aur_clip_r_newpairing', pairingId: 'pairing-new' }
  const get = storage.get
  let paired = false
  storage.get = async (keys) => {
    const result = await get(keys)
    // The new pairing completes just after the clip looked at what is stored.
    if (!paired && [keys].flat().some((key) => key === 'clipperCredentials' || (typeof key === 'object' && key && 'clipperCredentials' in key))) {
      paired = true
      await storage.set({ clipperCredentials: fresh, clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(2)) } })
    }
    return result
  }
  const requests = []
  const fetchImpl = async (url) => { requests.push(url); return jsonResponse(401, { error: 'Invalid clipper access token.' }) }
  const error = await encryptedCapture({ storage, apiUrl, credentials: holding('aur_clip_r_oldpairing'), authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl }).catch((caught) => caught)
  assert.equal(paired, true)
  // Refused, not "turned off": the popup offers to pair again.
  assert.ok(error.status === 401 && error.credential === 'clipper', String(error))
  assert.deepEqual(requests, [], 'nothing is sent with the refused pairing')
  // The worker's cleanup for that 401 (background.js) leaves the new pairing.
  assert.equal(await endRefusedPairing(createClipperState({ storage }), error), false)
  assert.deepEqual(storage.data.clipperCredentials, fresh)
  assert.deepEqual(Object.keys(storage.data.clipperAuthorizations), [workspaceId])
})

async function settleTurns(rounds = 20) {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setImmediate(resolve))
}

test('a retry past the time limit is dropped, not sent, and the one behind it inside the limit goes (AUR-218)', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(3)) } })
  await olderBuildRetry(storage, 3, 'capture00000041')
  const fresh = await olderBuildRetry(storage, 3, 'capture00000042')
  const savedAt = Date.now()
  storage.data.clipperRetryCaptures[0].savedAt = savedAt - RETRY_MAX_AGE_MS - 1
  const api = stubClipperApi({ submits: ['stored'], currentKey: x25519Only(3) })

  const result = await retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl, now: () => savedAt })
  assert.equal(result.captureId, fresh.context.captureId)
  assert.deepEqual(api.captures.map((body) => body.captureId), [fresh.context.captureId])
  assert.deepEqual(await createClipperState({ storage }).getPreparedCaptures(), [])
  assert.equal((await createClipperState({ storage }).peekDroppedCount()).count, 1)
})

test('with only retries past the time limit, nothing is sent and nothing is left (AUR-218)', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(3)) } })
  await olderBuildRetry(storage, 3)
  const api = stubClipperApi({ submits: [], currentKey: x25519Only(3) })

  assert.equal(await retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl, now: () => Date.now() + RETRY_MAX_AGE_MS }), null)
  assert.equal(api.captures.length, 0)
  assert.equal('clipperRetryCaptures' in storage.data, false)
  assert.equal('clipperRetryPayloadKey' in storage.data, false)
})

// AuroraCloud's answer to the first capture POST arrives after the person
// confirmed Disconnect (AUR-218).
function disconnectDuringFirstSend({ storage, firstAnswer, currentKey }) {
  const api = stubClipperApi({ submits: ['stored'], currentKey })
  let sends = 0
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith('/captures') && init.method === 'POST') {
      sends += 1
      if (sends === 1) {
        await createClipperState({ storage }).disconnect()
        return firstAnswer
      }
    }
    if (url.endsWith('/token/refresh')) return jsonResponse(200, { accessToken: 'aur_clip_a_new', refreshToken: 'aur_clip_r_new' })
    return api.fetchImpl(url, init)
  }
  return { fetchImpl, sends: () => sends }
}

const pairingLeft = (storage) => ['clipperCredentials', 'clipperAuthorizations', 'clipperRetryCaptures', 'clipperRetryPayloadKey'].filter((key) => key in storage.data)

test('a clip whose first send meets a rotation after Disconnect is neither sealed again, saved nor sent again (AUR-218)', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(1)) } })
  const api = disconnectDuringFirstSend({ storage, firstAnswer: jsonResponse(409, { code: 'CAPTURE_KEY_ROTATED' }), currentKey: x25519Only(2) })
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }), ClipperDisconnectedError)
  assert.equal(api.sends(), 1)
  assert.deepEqual(pairingLeft(storage), [])
})

test('a clip whose capture token is refreshed after Disconnect is not sent again, and the token is not saved (AUR-218)', async () => {
  const storage = memoryStorage()
  const api = disconnectDuringFirstSend({ storage, firstAnswer: jsonResponse(401, { error: 'Token expired.' }), currentKey: x25519Only(1) })
  // A refresh token of its own, so no other test meets the tokens this refresh hands out.
  const ownCredentials = { ...credentials, refreshToken: 'aur_clip_r_disconnect' }
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials: ownCredentials, authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }), ClipperDisconnectedError)
  assert.equal(api.sends(), 1)
  assert.deepEqual(pairingLeft(storage), [])
})

test('a retry whose send meets a rotation after Disconnect is not sealed again or sent again (AUR-218)', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(3)) } })
  await olderBuildRetry(storage, 3)
  const api = disconnectDuringFirstSend({ storage, firstAnswer: jsonResponse(409, { code: 'CAPTURE_KEY_ROTATED' }), currentKey: x25519Only(4) })
  await assert.rejects(retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl }), ClipperDisconnectedError)
  assert.equal(api.sends(), 1)
  assert.deepEqual(pairingLeft(storage), [])
})

// Disconnect runs right after a retry's stored clip is opened, before it is
// saved again: the next read of the retry key starts it.
function disconnectWhenOpened(storage) {
  const get = storage.get.bind(storage)
  storage.get = async (keys) => {
    const result = await get(keys)
    if (Array.isArray(keys) && keys.includes('clipperRetryPayloadKey')) {
      storage.get = get
      void createClipperState({ storage }).disconnect()
    }
    return result
  }
}

test('a retry upgraded to both keys is not sent when Disconnect ran before it could be saved (AUR-218)', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(bothKeys(3)) } })
  await olderBuildRetry(storage, 3)
  const api = stubClipperApi({ submits: ['stored'], currentKey: bothKeys(3) })
  disconnectWhenOpened(storage)
  await assert.rejects(retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl }), ClipperDisconnectedError)
  assert.deepEqual(api.captures, [])
  assert.deepEqual(pairingLeft(storage), [])
})

test('a retry sealed again after a rotation is not sent when Disconnect ran before it could be saved (AUR-218)', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(3)) } })
  await olderBuildRetry(storage, 3)
  const api = stubClipperApi({ submits: ['rotated', 'stored'], currentKey: x25519Only(4) })
  disconnectWhenOpened(storage)
  await assert.rejects(retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl }), ClipperDisconnectedError)
  assert.equal(api.captures.length, 1, 'only the first send, before the rotation')
  assert.deepEqual(pairingLeft(storage), [])
})

// Runs `run`, and waits for it, right after the first read of `key` returns
// from storage, before the code that read it goes on.
function afterFirstRead(storage, key, run) {
  const get = storage.get.bind(storage)
  storage.get = async (keys) => {
    const result = await get(keys)
    const asked = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys ?? {})
    if (asked.includes(key)) {
      storage.get = get
      await run()
    }
    return result
  }
}

test('a retry already read when Disconnect clears it is not sent (AUR-218)', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(3)) } })
  await olderBuildRetry(storage, 3)
  const api = stubClipperApi({ submits: ['stored'], currentKey: x25519Only(3) })
  // The retry has been read; its capture key is looked up; Disconnect runs.
  afterFirstRead(storage, 'clipperAuthorizations', () => createClipperState({ storage }).disconnect())
  await assert.rejects(retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl }), ClipperDisconnectedError)
  assert.deepEqual(api.captures, [])
  assert.deepEqual(pairingLeft(storage), [])
})

test('a retry another retry sent after it was read is not sent again (AUR-218)', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(3)) } })
  await olderBuildRetry(storage, 3)
  const api = stubClipperApi({ submits: ['stored'], currentKey: x25519Only(3) })
  afterFirstRead(storage, 'clipperAuthorizations', () => createClipperState({ storage }).clearPreparedCapture(vector.context.captureId))
  await assert.rejects(retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl }), (error) => error instanceof ClipperRetryGoneError && error.code === 'CLIPPER_RETRY_GONE')
  assert.deepEqual(api.captures, [])
})

test('a retry that passes the time limit while it is being retried is dropped and not sent (AUR-218)', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(3)) } })
  await olderBuildRetry(storage, 3)
  const savedAt = storage.data.clipperRetryCaptures[0].savedAt
  // Inside the limit when the retry starts, past it when it would be sent.
  let reads = 0
  const now = () => (reads++ === 0 ? savedAt : savedAt + RETRY_MAX_AGE_MS)
  const api = stubClipperApi({ submits: ['stored'], currentKey: x25519Only(3) })
  await assert.rejects(retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl, now }), (error) => error.code === 'CLIPPER_RETRY_EXPIRED' && /waited more than 7 days, so it was removed from this browser and not sent/.test(error.message))
  assert.deepEqual(api.captures, [])
  assert.equal('clipperRetryCaptures' in storage.data, false)
  assert.equal('clipperRetryPayloadKey' in storage.data, false)
  assert.deepEqual(storage.data.clipperRetriesDropped, { total: 1, shown: 0 })
})

test('a retry gone by the time it is sealed again after a rotation is not saved or sent again (AUR-218)', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(3)) } })
  await olderBuildRetry(storage, 3)
  await olderBuildRetry(storage, 3, 'capturebehind01')
  const api = stubClipperApi({ submits: ['rotated', 'stored'], currentKey: x25519Only(4) })
  let first = true
  const fetchImpl = async (url, init = {}) => {
    // While the first send is out, the expiry (or another retry) takes the retry off the list.
    if (first && url.endsWith('/captures') && init.method === 'POST') {
      first = false
      await createClipperState({ storage }).clearPreparedCapture(vector.context.captureId)
    }
    return api.fetchImpl(url, init)
  }
  await assert.rejects(retryPreparedCapture({ storage, credentials, fetchImpl }), (error) => error instanceof ClipperRetryGoneError && error.code === 'CLIPPER_RETRY_GONE')
  assert.equal(api.captures.length, 1, 'sent once, not again after sealing it again')
  assert.deepEqual(storage.data.clipperRetryCaptures.map((item) => item.context.captureId), ['capturebehind01'])
})

test('a retry gone by the time its upgrade to both keys is saved is not saved or sent (AUR-218)', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(bothKeys(3)) } })
  await olderBuildRetry(storage, 3)
  await olderBuildRetry(storage, 3, 'capturebehind01')
  const api = stubClipperApi({ submits: ['stored'], currentKey: bothKeys(3) })
  afterFirstRead(storage, 'clipperRetryPayloadKey', () => createClipperState({ storage }).clearPreparedCapture(vector.context.captureId))
  await assert.rejects(retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl }), (error) => error instanceof ClipperRetryGoneError && error.code === 'CLIPPER_RETRY_GONE')
  assert.deepEqual(api.captures, [])
  assert.deepEqual(storage.data.clipperRetryCaptures.map((item) => item.context.captureId), ['capturebehind01'])
})

test('a 403 that answers after Disconnect writes no workspace authorization back (AUR-218)', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(1)), wsother00000001: { workspaceId: 'wsother00000001', captureKey: x25519Only(1), limits: {} } } })
  const api = disconnectDuringFirstSend({ storage, firstAnswer: jsonResponse(403, { error: 'Clipper authorization was revoked.' }), currentKey: x25519Only(1) })
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl }), /revoked/)
  assert.deepEqual(pairingLeft(storage), [])
})

test("a 403 for a pairing another one has replaced leaves the new pairing alone (AUR-218)", async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(1)) } })
  const api = stubClipperApi({ submits: ['stored'], currentKey: x25519Only(1) })
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith('/captures') && init.method === 'POST') {
      // Paired again (another client) while this clip was out.
      await storage.set({ clipperCredentials: { ...credentials, clientId: 'clipper_client_new' } })
      return jsonResponse(403, { error: 'Clipper authorization was revoked.' })
    }
    return api.fetchImpl(url, init)
  }
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials, authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl }), /revoked/)
  assert.equal(storage.data.clipperCredentials.clientId, 'clipper_client_new')
  assert.deepEqual(Object.keys(storage.data.clipperAuthorizations), [workspaceId])
})

test('a retry that passes the time limit while it is sealed again after a rotation says it expired, and is not sent again (AUR-218)', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(3)) } })
  await olderBuildRetry(storage, 3)
  await olderBuildRetry(storage, 3, 'capturebehind01')
  const savedAt = storage.data.clipperRetryCaptures[0].savedAt
  // Inside the limit for the expiry and the first send, past it when sealed again.
  let reads = 0
  const now = () => (reads++ < 2 ? savedAt : savedAt + RETRY_MAX_AGE_MS)
  const api = stubClipperApi({ submits: ['rotated', 'stored'], currentKey: x25519Only(4) })
  await assert.rejects(retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl, now }), (error) => error.code === 'CLIPPER_RETRY_EXPIRED' && /waited more than 7 days, so it was removed from this browser and not sent/.test(error.message))
  assert.equal(api.captures.length, 1)
  assert.deepEqual(storage.data.clipperRetriesDropped, { total: 1, shown: 0 })
})

test('a retry that passes the time limit while its upgrade to both keys is saved says it expired, and is not sent (AUR-218)', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(bothKeys(3)) } })
  await olderBuildRetry(storage, 3)
  await olderBuildRetry(storage, 3, 'capturebehind01')
  const savedAt = storage.data.clipperRetryCaptures[0].savedAt
  let reads = 0
  const now = () => (reads++ < 1 ? savedAt : savedAt + RETRY_MAX_AGE_MS)
  const api = stubClipperApi({ submits: ['stored'], currentKey: bothKeys(3) })
  await assert.rejects(retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl, now }), (error) => error.code === 'CLIPPER_RETRY_EXPIRED' && /waited more than 7 days, so it was removed from this browser and not sent/.test(error.message))
  assert.deepEqual(api.captures, [])
})

test('a retry saved under another client is not sent or sealed again with this pairing, and moves behind the others (AUR-218)', async () => {
  const storage = memoryStorage({ clipperCredentials: { ...credentials, clientId: 'otherclient0001' }, clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(3)) } })
  const state = createClipperState({ storage })
  const envelope = await sealCapturePayload({ ...vector.payload, captureId: 'capture00000071' }, vector.recipient.publicKey, { ...vector.context, clientId: 'otherclient0001', captureId: 'capture00000071', generation: 3, version: 1 })
  await state.savePreparedCapture({ context: { apiUrl, workspaceId, clientId: 'otherclient0001', captureId: 'capture00000071', generation: 3 }, envelope, receipt: null, plaintext: { ...vector.payload, captureId: 'capture00000071' }, pairing: { ...credentials, clientId: 'otherclient0001' } })
  // Another Aurora account paired this browser since.
  await storage.set({ clipperCredentials: credentials })
  await olderBuildRetry(storage, 3, 'capture00000072')
  const api = stubClipperApi({ submits: ['rotated'], currentKey: x25519Only(4) })
  await assert.rejects(retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl }), (error) => error.code === 'RETRY_OTHER_PAIRING' && error.message === "This clip was saved under an earlier pairing of this browser, so it can't be sent with this one. It is removed once it has waited 7 days, or when you disconnect.")
  assert.deepEqual(api.captures, [])
  assert.deepEqual((await state.getPreparedCaptures()).map((item) => item.context.captureId), ['capture00000072', 'capture00000071'])
})

test('a clip whose first send is out while the same person pairs again saves nothing and sends nothing more (AUR-218)', async () => {
  const before = { ...credentials, pairingId: 'pairing-before' }
  const after = { ...credentials, accessToken: 'aur_clip_a_after', refreshToken: 'aur_clip_r_after', pairingId: 'pairing-after' }
  const storage = memoryStorage({ clipperCredentials: before, clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(1)) } })
  const api = stubClipperApi({ submits: ['stored'], currentKey: x25519Only(2) })
  let sends = 0
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith('/captures') && init.method === 'POST' && (sends += 1) === 1) {
      // Disconnect, then the same person pairs again: same client, new pairing.
      await createClipperState({ storage }).disconnect()
      await storage.set({ clipperCredentials: after, clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(2)) } })
      return jsonResponse(409, { code: 'CAPTURE_KEY_ROTATED' })
    }
    return api.fetchImpl(url, init)
  }
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials: before, authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl }), ClipperDisconnectedError)
  assert.equal(sends, 1)
  assert.equal('clipperRetryCaptures' in storage.data, false)
  assert.equal('clipperRetryPayloadKey' in storage.data, false)
  assert.deepEqual(storage.data.clipperCredentials, after)
})

test('a 403 for the pairing the same person replaced leaves the new pairing alone (AUR-218)', async () => {
  const before = { ...credentials, pairingId: 'pairing-before' }
  const after = { ...credentials, accessToken: 'aur_clip_a_after', refreshToken: 'aur_clip_r_after', pairingId: 'pairing-after' }
  const storage = memoryStorage({ clipperCredentials: before, clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(1)) } })
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith('/captures') && init.method === 'POST') {
      await storage.set({ clipperCredentials: after })
      return jsonResponse(403, { error: 'Clipper authorization was revoked.' })
    }
    throw new Error(`Unexpected fetch call to ${url}`)
  }
  await assert.rejects(encryptedCapture({ storage, apiUrl, credentials: before, authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl }), /revoked/)
  assert.deepEqual(storage.data.clipperCredentials, after)
  assert.deepEqual(Object.keys(storage.data.clipperAuthorizations), [workspaceId])
})

test('a pairing made by this build keeps its pairing ID through a token refresh, and the clip is sent (AUR-218)', async () => {
  const holding = { ...credentials, accessToken: 'aur_clip_a_keepid', refreshToken: 'aur_clip_r_keepid' }
  const storage = memoryStorage({ clipperCredentials: holding, clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(1)) } })
  const api = stubClipperApi({ submits: ['unauthorized', 'stored'], currentKey: x25519Only(1), refresh: { accessToken: 'aur_clip_a_keepid2', refreshToken: 'aur_clip_r_keepid2' } })
  await encryptedCapture({ storage, apiUrl, credentials: holding, authorization: authorizationWith(x25519Only(1)), workspaceId, mode: 'page', page, fetchImpl: api.fetchImpl })
  assert.equal(api.captures.length, 2, 'sent again after the refresh')
  assert.deepEqual(storage.data.clipperCredentials, { ...holding, accessToken: 'aur_clip_a_keepid2', refreshToken: 'aur_clip_r_keepid2' })
  assert.deepEqual(await createClipperState({ storage }).getPreparedCaptures(), [], 'nothing left waiting')
})

test('Retry with no pairing stored says encrypted capture is off and leaves the waiting clips in order (AUR-218)', async () => {
  const storage = memoryStorage()
  await olderBuildRetry(storage, 3, 'capture00000081')
  await olderBuildRetry(storage, 3, 'capture00000082')
  await storage.remove('clipperCredentials')
  const api = stubClipperApi({ submits: ['stored'], currentKey: x25519Only(3) })
  await assert.rejects(retryPreparedCapture({ storage, credentials: null, fetchImpl: api.fetchImpl }), ClipperDisconnectedError)
  assert.deepEqual(api.captures, [])
  assert.deepEqual((await createClipperState({ storage }).getPreparedCaptures()).map((item) => item.context.captureId), ['capture00000081', 'capture00000082'])
})

test('a retry whose pairing AuroraCloud refused while it was out says it was refused, and sends nothing (AUR-219)', async () => {
  const storage = memoryStorage({ clipperAuthorizations: { [workspaceId]: authorizationWith(x25519Only(3)) } })
  await olderBuildRetry(storage, 3)
  const api = stubClipperApi({ submits: ['stored'], currentKey: x25519Only(3) })
  // The retry has been read; another clip's refusal ends the pairing.
  afterFirstRead(storage, 'clipperAuthorizations', async () => {
    forgetClipperTokens(credentials.refreshToken, { refused: true })
    await storage.remove(['clipperCredentials', 'clipperAuthorizations'])
  })
  let waiting = null
  const error = await retryPreparedCapture({ storage, credentials, fetchImpl: api.fetchImpl, onWaiting: (captureId) => { waiting = captureId } }).catch((caught) => caught)
  assert.ok(error.status === 401 && error.credential === 'clipper', String(error))
  assert.deepEqual(api.captures, [])
  assert.equal(waiting, vector.context.captureId, 'the refused retry still waits')
  assert.equal(storage.data.clipperRetryCaptures.length, 1)
})

for (const refused of [true, false]) {
  for (const [held, ended] of [['aur_clip_r_chain1', 'aur_clip_r_chain1_1'], ['aur_clip_r_chain1_1', 'aur_clip_r_chain1']]) {
    const which = held === 'aur_clip_r_chain1' ? 'its pairing has replaced since' : 'a refresh handed out just before its pairing ended'
    test(`a clip holding a token ${which} hears how the pairing ended (${refused ? 'refused' : 'turned off'}) (AUR-219)`, async () => {
      // One clip refreshed r1 to r1_1 (remembered); then the pairing ended, stored with `ended`.
      const server = tokenServer(apiUrl, 'aur_clip_r_chain1')
      await createClipperApi({ apiUrl, credentials: holding('aur_clip_r_chain1'), fetchImpl: server.fetchImpl }).listClipperAuthorizations()
      assert.equal(server.calls.refreshes, 1)
      forgetClipperTokens(ended, { refused })
      const holdingOther = holding(held)
      // Its pre-send check finds the pairing gone ...
      const stopped = asEndedPairing(new ClipperDisconnectedError(), holdingOther)
      // ... and a refresh with the token it holds is not sent.
      const refreshed = await createClipperApi({ apiUrl, credentials: holdingOther, fetchImpl: server.fetchImpl }).refreshClipperCredential().catch((caught) => caught)
      for (const error of [stopped, refreshed]) {
        if (refused) assert.ok(error.status === 401 && error.credential === 'clipper' && error.pairingUsed.refreshToken === held, String(error))
        else assert.ok(error instanceof ClipperDisconnectedError, String(error))
      }
      assert.equal(server.calls.refreshes, 1, 'no refresh is sent with a token of the ended pairing')
    })
  }
}

test('a pairing ending marks only its own chain of tokens, not another pairing\'s (AUR-219)', async () => {
  const ours = tokenServer(apiUrl, 'aur_clip_r_ownchain')
  const theirs = tokenServer(apiUrl, 'aur_clip_r_otherchain')
  await createClipperApi({ apiUrl, credentials: holding('aur_clip_r_ownchain'), fetchImpl: ours.fetchImpl }).listClipperAuthorizations()
  await createClipperApi({ apiUrl, credentials: holding('aur_clip_r_otherchain'), fetchImpl: theirs.fetchImpl }).listClipperAuthorizations()
  forgetClipperTokens('aur_clip_r_ownchain_1', { refused: true })
  assert.equal(endedClipperPairingCount(), 2, 'the ended token and the one it replaced')
  const error = new ClipperDisconnectedError()
  assert.equal(asEndedPairing(error, holding('aur_clip_r_otherchain')), error)
  assert.equal(asEndedPairing(error, holding('aur_clip_r_otherchain_1')), error)
})

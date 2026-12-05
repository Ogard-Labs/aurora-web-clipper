import assert from 'node:assert/strict'
import test from 'node:test'
import { UNUSABLE_CAPTURE_KEY_MESSAGE, encryptedCapture, retryPreparedCapture } from './capture.js'
import { openCaptureEnvelope } from './captureEnvelope.js'
import { CAPTURE_ENVELOPE_V2_VECTOR as vector } from './captureEnvelopeV2.vector.js'
import { createClipperState } from './clipperState.js'
import { ml_kem768 } from './vendor/noble/post-quantum/ml-kem.js'

// The clipper seals to both keys (envelope version 2) whenever the
// workspace capture key has an ML-KEM half, and to X25519 alone (version 1)
// only when it has none.

const apiUrl = 'https://api.aurora.ink'
const workspaceId = vector.context.workspaceId
const credentials = { clientId: vector.context.clientId, accessToken: 'aur_clip_a_test', refreshToken: 'aur_clip_r_test' }
const page = { title: 'Example', url: 'https://example.com/a', description: 'About it', selection: '', selectionNodes: [] }
const kemSecretKey = Buffer.from(ml_kem768.keygen(Buffer.from(vector.kemSeed, 'base64')).secretKey).toString('base64')

const bothKeys = (generation) => ({ generation, envelopeVersion: 2, publicKey: vector.recipient.publicKey, kemPublicKey: vector.recipient.kemPublicKey })
const x25519Only = (generation) => ({ generation, envelopeVersion: 1, publicKey: vector.recipient.publicKey })
const authorizationWith = (captureKey) => ({ workspaceId, captureKey, limits: {} })

function memoryStorage(initial = {}) {
  const data = structuredClone(initial)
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
function stubClipperApi({ submits, currentKey }) {
  const answers = [...submits]
  const captures = []
  const fetchImpl = async (url, init = {}) => {
    if (url === `${apiUrl}/api/clipper/workspaces/${workspaceId}/captures` && init.method === 'POST') {
      captures.push(JSON.parse(init.body))
      const answer = answers.shift()
      if (answer instanceof Error) throw answer
      if (answer === 'rotated') return jsonResponse(409, { code: 'CAPTURE_KEY_ROTATED', captureKey: currentKey })
      return jsonResponse(201, { captureId: captures.at(-1).captureId })
    }
    if (url === `${apiUrl}/api/clipper/authorizations`) return jsonResponse(200, { authorizations: [authorizationWith(currentKey)] })
    throw new Error(`Unexpected fetch call to ${url}`)
  }
  return { fetchImpl, captures }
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
  const api = stubClipperApi({ submits: [], currentKey: null })
  const { kemPublicKey: _kemPublicKey, ...withoutKem } = bothKeys(3)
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
  await assert.rejects(state.savePreparedCapture({ context, envelope: withoutKem }), /CLIPPER_CAPTURE_INVALID/)
  await state.savePreparedCapture({ context, envelope: vector.envelope })
  assert.deepEqual((await state.getPreparedCaptures()).map((item) => item.envelope), [vector.envelope])
})

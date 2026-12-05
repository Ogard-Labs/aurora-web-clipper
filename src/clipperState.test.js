import assert from 'node:assert/strict'
import test from 'node:test'
import { ClipperDisconnectedError, RETRY_MAX_AGE_MS, createClipperState } from './clipperState.js'

// Waiting retries and the key their stored clips are encrypted with are
// dropped after RETRY_MAX_AGE_MS and on Disconnect (AUR-218).

const DAY = 24 * 60 * 60 * 1000
const start = Date.parse('2026-12-01T09:00:00.000Z')
const workspaceId = 'ws_retry_test'
const envelope = { version: 1, ephemeralPublicKey: 'ephemeral-public-key', ciphertext: 'sealed-clip' }
const contextFor = (captureId) => ({ apiUrl: 'https://api.aurora.ink', workspaceId, clientId: 'clipper_client_1', captureId, generation: 1 })
const payloadFor = (captureId) => ({ version: 1, captureId, title: `Clip ${captureId}` })

const pairing = { clientId: 'clipper_client_1', accessToken: 'aur_clip_a_test', refreshToken: 'aur_clip_r_test' }

// A paired browser: the clipper only keeps a retry while its pairing is stored.
function memoryStorage(initial = {}) {
  const data = structuredClone({ clipperCredentials: pairing, ...initial })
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

// A clock the test moves by hand.
function clock(at = start) {
  const time = { at }
  return { time, now: () => time.at }
}

async function saveRetry(state, captureId) {
  return state.savePreparedCapture({ context: contextFor(captureId), envelope, receipt: null, plaintext: payloadFor(captureId) })
}

const waitingIds = async (state) => (await state.getPreparedCaptures()).map((item) => item.context.captureId)

test('a retry inside the time limit stays, with its stored clip and the key that opens it', async () => {
  const storage = memoryStorage()
  const { time, now } = clock()
  const state = createClipperState({ storage, now })
  await saveRetry(state, 'capture_fresh')
  time.at = start + RETRY_MAX_AGE_MS - 1
  assert.equal(await state.dropExpiredCaptures(), 0)
  const [kept] = await state.getPreparedCaptures()
  assert.equal(kept.context.captureId, 'capture_fresh')
  assert.equal(kept.savedAt, start)
  assert.deepEqual(await state.openPreparedPayload(kept), payloadFor('capture_fresh'))
  assert.equal(await state.takeDroppedCount(), 0)
})

test('a retry past the time limit is dropped with its stored clip, and the retry key goes when none is left', async () => {
  const storage = memoryStorage()
  const { time, now } = clock()
  const state = createClipperState({ storage, now })
  await saveRetry(state, 'capture_old')
  assert.equal(typeof storage.data.clipperRetryPayloadKey, 'string')
  time.at = start + RETRY_MAX_AGE_MS
  assert.equal(await state.dropExpiredCaptures(), 1)
  assert.deepEqual(await state.getPreparedCaptures(), [])
  assert.equal('clipperRetryCaptures' in storage.data, false)
  assert.equal('clipperRetryPayloadKey' in storage.data, false)
})

test('only the expired retries go; the key stays for the one still waiting, which still opens', async () => {
  const storage = memoryStorage()
  const { time, now } = clock()
  const state = createClipperState({ storage, now })
  await saveRetry(state, 'capture_old')
  time.at = start + 5 * DAY
  await saveRetry(state, 'capture_new')
  time.at = start + 8 * DAY
  assert.equal(await state.dropExpiredCaptures(), 1)
  assert.deepEqual(await waitingIds(state), ['capture_new'])
  const [kept] = await state.getPreparedCaptures()
  assert.deepEqual(await state.openPreparedPayload(kept), payloadFor('capture_new'))
})

test('the popup is told how many retries expired once, added up across expiries', async () => {
  const storage = memoryStorage()
  const { time, now } = clock()
  const state = createClipperState({ storage, now })
  await saveRetry(state, 'capture_a')
  await saveRetry(state, 'capture_b')
  time.at = start + 2 * DAY
  await saveRetry(state, 'capture_c')
  time.at = start + 7 * DAY
  assert.equal(await state.dropExpiredCaptures(), 2)
  time.at = start + 9 * DAY
  assert.equal(await state.dropExpiredCaptures(), 1)
  assert.equal(await state.takeDroppedCount(), 3)
  assert.equal(await state.takeDroppedCount(), 0)
  assert.equal(await state.dropExpiredCaptures(), 0)
  assert.equal(await state.takeDroppedCount(), 0)
})

test('a retry from an older build, saved without a time, starts its wait when the expiry first sees it', async () => {
  const storage = memoryStorage()
  const { time, now } = clock()
  const state = createClipperState({ storage, now })
  await saveRetry(state, 'capture_legacy')
  delete storage.data.clipperRetryCaptures[0].savedAt
  time.at = start + 30 * DAY
  assert.equal(await state.dropExpiredCaptures(), 0)
  assert.equal((await state.getPreparedCaptures())[0].savedAt, start + 30 * DAY)
  time.at = start + 37 * DAY
  assert.equal(await state.dropExpiredCaptures(), 1)
  assert.deepEqual(await state.getPreparedCaptures(), [])
})

test('a retry saved with a time in the future (the clock went back) starts its wait now', async () => {
  const storage = memoryStorage()
  const { time, now } = clock(start + 365 * DAY)
  const state = createClipperState({ storage, now })
  await saveRetry(state, 'capture_skewed')
  time.at = start
  assert.equal(await state.dropExpiredCaptures(), 0)
  assert.equal((await state.getPreparedCaptures())[0].savedAt, start)
  time.at = start + RETRY_MAX_AGE_MS
  assert.equal(await state.dropExpiredCaptures(), 1)
})

test('a retry sealed again keeps the time it was first saved, so it never waits longer than the limit', async () => {
  const storage = memoryStorage()
  const { time, now } = clock()
  const state = createClipperState({ storage, now })
  await saveRetry(state, 'capture_resealed')
  time.at = start + 6 * DAY
  await state.savePreparedCapture({ context: { ...contextFor('capture_resealed'), generation: 2 }, envelope, receipt: null, plaintext: payloadFor('capture_resealed') })
  assert.equal((await state.getPreparedCaptures())[0].savedAt, start)
  time.at = start + RETRY_MAX_AGE_MS
  assert.equal(await state.dropExpiredCaptures(), 1)
})

test('a retry sealed again after the expiry dropped it mid-send comes back with its first time, not a new one', async () => {
  const storage = memoryStorage()
  const { time, now } = clock()
  const state = createClipperState({ storage, now })
  const prepared = await saveRetry(state, 'capture_mid_send')
  time.at = start + RETRY_MAX_AGE_MS
  assert.equal(await state.dropExpiredCaptures(), 1)
  await state.savePreparedCapture({ context: prepared.context, envelope, receipt: null, plaintext: payloadFor('capture_mid_send'), savedAt: prepared.savedAt })
  assert.equal((await state.getPreparedCaptures())[0].savedAt, start)
  assert.equal(await state.dropExpiredCaptures(), 1)
})

test('the last retry sent takes the retry key with it; one still waiting keeps it', async () => {
  const storage = memoryStorage()
  const state = createClipperState({ storage })
  await saveRetry(state, 'capture_a')
  await saveRetry(state, 'capture_b')
  await state.clearPreparedCapture('capture_a')
  assert.equal(typeof storage.data.clipperRetryPayloadKey, 'string')
  await state.clearPreparedCapture('capture_b')
  assert.equal('clipperRetryPayloadKey' in storage.data, false)
  assert.equal('clipperRetryCaptures' in storage.data, false)
})

test('a retry key left with no retry is removed by the expiry', async () => {
  const storage = memoryStorage({ clipperRetryPayloadKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' })
  assert.equal(await createClipperState({ storage }).dropExpiredCaptures(), 0)
  assert.equal('clipperRetryPayloadKey' in storage.data, false)
})

test('Disconnect clears the pairing, every waiting retry and the retry key, and keeps the account session', async () => {
  const session = { accessToken: 'session-access', refreshToken: 'session-refresh' }
  const storage = memoryStorage({
    session,
    clipperSettings: { apiUrl: 'https://api.aurora.ink', deviceId: 'clipper_device', deviceLabel: 'Aurora Web Clipper' },
    clipperAuthorizations: { [workspaceId]: { workspaceId, captureKey: { generation: 1, publicKey: 'public-key' } } },
    clipperRetriesDropped: 2,
  })
  const state = createClipperState({ storage })
  await saveRetry(state, 'capture_a')
  await saveRetry(state, 'capture_b')
  assert.deepEqual(await state.disconnect(), { disconnected: true, cleared: 2 })
  assert.deepEqual(Object.keys(storage.data).sort(), ['clipperSettings', 'session'])
  assert.deepEqual(storage.data.session, session)
  assert.deepEqual(await state.getPreparedCaptures(), [])
  assert.equal(await state.takeDroppedCount(), 0)
})

test('an expiry that runs while a clip is being saved never loses that clip or its key; a Disconnect queued behind a save clears it', async () => {
  // Without the queue, the expiry reads the list before the save writes it,
  // then removes the key the new clip was just encrypted with.
  const storage = memoryStorage()
  const { time, now } = clock()
  const state = createClipperState({ storage, now })
  await saveRetry(state, 'capture_old')
  time.at = start + 8 * DAY
  const [, dropped] = await Promise.all([saveRetry(state, 'capture_new'), state.dropExpiredCaptures()])
  assert.equal(dropped, 1)
  const [kept, ...rest] = await state.getPreparedCaptures()
  assert.deepEqual(rest, [])
  assert.equal(kept.context.captureId, 'capture_new')
  assert.deepEqual(await state.openPreparedPayload(kept), payloadFor('capture_new'))

  // A Disconnect pressed while a clip is being saved clears that clip too.
  const [, result] = await Promise.all([saveRetry(state, 'capture_racing'), state.disconnect()])
  assert.deepEqual(result, { disconnected: true, cleared: 2 })
  assert.deepEqual(await state.getPreparedCaptures(), [])
  assert.equal('clipperRetryPayloadKey' in storage.data, false)
})

test('the empty list and key an older build left after its last send are removed by the expiry', async () => {
  const storage = memoryStorage({ clipperRetryCaptures: [], clipperRetryPayloadKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' })
  assert.equal(await createClipperState({ storage }).dropExpiredCaptures(), 0)
  assert.equal('clipperRetryCaptures' in storage.data, false)
  assert.equal('clipperRetryPayloadKey' in storage.data, false)
})

test('opening a stored clip whose key is gone fails and makes no new key', async () => {
  const storage = memoryStorage()
  const state = createClipperState({ storage })
  const prepared = await saveRetry(state, 'capture_keyless')
  await storage.remove('clipperRetryPayloadKey')
  await assert.rejects(state.openPreparedPayload(prepared), /CLIPPER_RETRY_PAYLOAD_UNAVAILABLE/)
  assert.equal('clipperRetryPayloadKey' in storage.data, false)
})

test('after Disconnect, a clip that reaches its save keeps nothing', async () => {
  const storage = memoryStorage()
  const state = createClipperState({ storage })
  await state.disconnect()
  await assert.rejects(saveRetry(state, 'capture_late'), ClipperDisconnectedError)
  assert.equal('clipperRetryCaptures' in storage.data, false)
  assert.equal('clipperRetryPayloadKey' in storage.data, false)
})

test('a refreshed capture token or capture key is saved only while that pairing is stored', async () => {
  const storage = memoryStorage()
  const state = createClipperState({ storage })
  const refreshed = { ...pairing, accessToken: 'aur_clip_a_new', refreshToken: 'aur_clip_r_new' }
  const authorization = { workspaceId, captureKey: { generation: 2, publicKey: 'public-key' } }
  await state.saveCredentials(refreshed)
  await state.saveAuthorization(workspaceId, authorization, pairing.clientId)
  assert.deepEqual(storage.data.clipperCredentials, refreshed)
  assert.deepEqual(storage.data.clipperAuthorizations, { [workspaceId]: authorization })

  // Paired again since: the old pairing's refresh doesn't replace the new one.
  await storage.set({ clipperCredentials: { ...pairing, clientId: 'clipper_client_2' } })
  await assert.rejects(state.saveCredentials(refreshed), ClipperDisconnectedError)
  assert.equal(storage.data.clipperCredentials.clientId, 'clipper_client_2')

  // Disconnected since: nothing comes back.
  await state.disconnect()
  await assert.rejects(state.saveCredentials(refreshed), ClipperDisconnectedError)
  await assert.rejects(state.saveAuthorization(workspaceId, authorization, pairing.clientId), ClipperDisconnectedError)
  assert.deepEqual(Object.keys(storage.data), [])
})

test('Disconnect clears nothing when more or fewer clips wait than the person confirmed, and says how many wait now', async () => {
  const storage = memoryStorage()
  const state = createClipperState({ storage })
  await saveRetry(state, 'capture_a')
  await saveRetry(state, 'capture_b')
  assert.deepEqual(await state.disconnect({ expectedWaiting: 1 }), { disconnected: false, waiting: 2 })
  assert.equal(storage.data.clipperRetryCaptures.length, 2)
  assert.ok(storage.data.clipperCredentials)
  assert.deepEqual(await state.disconnect({ expectedWaiting: 2 }), { disconnected: true, cleared: 2 })
  assert.equal('clipperCredentials' in storage.data, false)
})

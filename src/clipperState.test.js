import assert from 'node:assert/strict'
import test from 'node:test'
import { ClipperDisconnectedError, ClipperRetryGoneError, RETRY_MAX_AGE_MS, createClipperState, retryFitsPairing, sameApiUrl } from './clipperState.js'

// Waiting retries and the key their stored clips are encrypted with are
// dropped after RETRY_MAX_AGE_MS and on Disconnect (AUR-218).

const DAY = 24 * 60 * 60 * 1000
const start = Date.parse('2026-12-01T09:00:00.000Z')
const workspaceId = 'ws_retry_test'
const envelope = { version: 1, ephemeralPublicKey: 'ephemeral-public-key', ciphertext: 'sealed-clip' }
const contextFor = (captureId) => ({ apiUrl: 'https://api.aurora.ink', workspaceId, clientId: 'clipper_client_1', captureId, generation: 1 })
const payloadFor = (captureId) => ({ version: 1, captureId, title: `Clip ${captureId}` })

const pairing = { clientId: 'clipper_client_1', accessToken: 'aur_clip_a_test', refreshToken: 'aur_clip_r_test', pairingId: 'pairing-test-0001' }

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

// What the popup does: read the count, show it, acknowledge it.
async function takeCount(state) {
  const { count, through } = await state.peekDroppedCount()
  await state.acknowledgeDroppedCount(through)
  return count
}

async function saveRetry(state, captureId) {
  return state.savePreparedCapture({ context: contextFor(captureId), envelope, receipt: null, plaintext: payloadFor(captureId), pairing })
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
  assert.equal(await takeCount(state), 0)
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
  assert.equal(await takeCount(state), 3)
  assert.equal(await takeCount(state), 0)
  assert.equal(await state.dropExpiredCaptures(), 0)
  assert.equal(await takeCount(state), 0)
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
  await state.savePreparedCapture({ context: { ...contextFor('capture_resealed'), generation: 2 }, envelope, receipt: null, plaintext: payloadFor('capture_resealed'), pairing })
  assert.equal((await state.getPreparedCaptures())[0].savedAt, start)
  time.at = start + RETRY_MAX_AGE_MS
  assert.equal(await state.dropExpiredCaptures(), 1)
})

test('a retry the expiry dropped while it was being sealed again is not saved again, and is counted once', async () => {
  const storage = memoryStorage()
  const { time, now } = clock()
  const state = createClipperState({ storage, now })
  const prepared = await saveRetry(state, 'capture_mid_send')
  time.at = start + RETRY_MAX_AGE_MS
  assert.equal(await state.dropExpiredCaptures(), 1)
  const resealing = state.savePreparedCapture({ context: prepared.context, envelope, receipt: null, plaintext: payloadFor('capture_mid_send'), resealing: true, pairing })
  await assert.rejects(resealing, (error) => error instanceof ClipperRetryGoneError && error.code === 'CLIPPER_RETRY_GONE' && error.message === 'This clip is no longer waiting to be sent.')
  assert.equal('clipperRetryCaptures' in storage.data, false)
  assert.equal('clipperRetryPayloadKey' in storage.data, false)
  assert.equal(await takeCount(state), 1)
})

test('a retry that passes the time limit while it is being sealed again is dropped then, counted, and not saved again', async () => {
  const storage = memoryStorage()
  const { time, now } = clock()
  const state = createClipperState({ storage, now })
  const prepared = await saveRetry(state, 'capture_crossing')
  time.at = start + RETRY_MAX_AGE_MS
  const resealing = state.savePreparedCapture({ context: prepared.context, envelope, receipt: null, plaintext: payloadFor('capture_crossing'), resealing: true, pairing })
  await assert.rejects(resealing, (error) => error instanceof ClipperRetryGoneError && error.message === "This clip waited more than 7 days, so it was removed from this browser and not sent.")
  assert.equal('clipperRetryCaptures' in storage.data, false)
  assert.equal(await takeCount(state), 1)
})

test('a retry still waiting keeps its first time when it is sealed again', async () => {
  const storage = memoryStorage()
  const { time, now } = clock()
  const state = createClipperState({ storage, now })
  const prepared = await saveRetry(state, 'capture_resealed')
  time.at = start + DAY
  await state.savePreparedCapture({ context: prepared.context, envelope, receipt: null, plaintext: payloadFor('capture_resealed'), resealing: true, pairing })
  assert.equal((await state.getPreparedCaptures())[0].savedAt, start)
})

test('right before a retry is sent, it must still wait and its pairing must still be stored', async () => {
  const storage = memoryStorage()
  const { time, now } = clock()
  const state = createClipperState({ storage, now })
  await saveRetry(state, 'capture_a')
  await saveRetry(state, 'capture_b')
  await state.checkRetryCanBeSent('capture_a', pairing)
  await assert.rejects(state.checkRetryCanBeSent('capture_a', { ...pairing, clientId: 'clipper_client_2' }), ClipperDisconnectedError)
  await state.clearPreparedCapture('capture_a')
  await assert.rejects(state.checkRetryCanBeSent('capture_a', pairing), (error) => error instanceof ClipperRetryGoneError && error.code === 'CLIPPER_RETRY_GONE')
  time.at = start + RETRY_MAX_AGE_MS
  await assert.rejects(state.checkRetryCanBeSent('capture_b', pairing), /waited more than 7 days/)
  assert.equal('clipperRetryCaptures' in storage.data, false, 'dropped then')
  assert.equal(await takeCount(state), 1)
  await state.disconnect()
  await assert.rejects(state.checkRetryCanBeSent('capture_b', pairing), ClipperDisconnectedError)
})

test("a retry is saved only under its own pairing, not one that replaced it", async () => {
  const storage = memoryStorage({ clipperCredentials: { ...pairing, clientId: 'clipper_client_2' } })
  const state = createClipperState({ storage })
  await assert.rejects(saveRetry(state, 'capture_old_pairing'), ClipperDisconnectedError)
  assert.equal('clipperRetryCaptures' in storage.data, false)
  assert.equal('clipperRetryPayloadKey' in storage.data, false)
})

test("a workspace AuroraCloud refused is dropped only for the pairing the request was made with", async () => {
  const authorizations = { [workspaceId]: { workspaceId, captureKey: { generation: 1, publicKey: 'public-key' } }, ws_other_test: { workspaceId: 'ws_other_test', captureKey: { generation: 1, publicKey: 'public-key' } } }
  const storage = memoryStorage({ clipperAuthorizations: authorizations })
  const state = createClipperState({ storage })
  // A refusal for a pairing that is gone (Disconnect, or a new pairing) changes nothing.
  assert.equal(await state.endRefusedPairing({ status: 403, workspaceId, pairing: { ...pairing, clientId: 'clipper_client_old' } }), false)
  // Nor does one made with tokens this pairing has since replaced.
  assert.equal(await state.endRefusedPairing({ status: 403, workspaceId, pairing: { ...pairing, refreshToken: 'aur_clip_r_replaced' } }), false)
  assert.deepEqual(storage.data.clipperAuthorizations, authorizations)
  assert.ok(storage.data.clipperCredentials)
  assert.equal(await state.endRefusedPairing({ status: 403, workspaceId, pairing }), true)
  assert.equal('clipperCredentials' in storage.data, false)
  assert.deepEqual(Object.keys(storage.data.clipperAuthorizations), ['ws_other_test'])
  // After Disconnect nothing is written back.
  await state.disconnect()
  assert.equal(await state.endRefusedPairing({ status: 403, workspaceId: 'ws_other_test', pairing }), false)
  assert.equal(await state.endRefusedPairing({ status: 401, pairing }), false)
  assert.deepEqual(Object.keys(storage.data), [])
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
    clipperRetriesDropped: { total: 2, shown: 0 },
  })
  const state = createClipperState({ storage })
  await saveRetry(state, 'capture_a')
  await saveRetry(state, 'capture_b')
  assert.deepEqual(await state.disconnect(), { disconnected: true, cleared: 2 })
  assert.deepEqual(Object.keys(storage.data).sort(), ['clipperSettings', 'session'])
  assert.deepEqual(storage.data.session, session)
  assert.deepEqual(await state.getPreparedCaptures(), [])
  assert.equal(await takeCount(state), 0)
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
  await state.saveAuthorization(workspaceId, authorization, pairing)
  assert.deepEqual(storage.data.clipperCredentials, refreshed)
  assert.deepEqual(storage.data.clipperAuthorizations, { [workspaceId]: authorization })

  // Paired again since: the old pairing's refresh doesn't replace the new one.
  await storage.set({ clipperCredentials: { ...pairing, clientId: 'clipper_client_2' } })
  await assert.rejects(state.saveCredentials(refreshed), ClipperDisconnectedError)
  assert.equal(storage.data.clipperCredentials.clientId, 'clipper_client_2')

  // Disconnected since: nothing comes back.
  await state.disconnect()
  await assert.rejects(state.saveCredentials(refreshed), ClipperDisconnectedError)
  await assert.rejects(state.saveAuthorization(workspaceId, authorization, pairing), ClipperDisconnectedError)
  assert.deepEqual(Object.keys(storage.data), [])
})

test('Disconnect clears nothing when other clips wait than the ones the person was told about, and says which wait now', async () => {
  const storage = memoryStorage()
  const state = createClipperState({ storage })
  await saveRetry(state, 'capture_a')
  await saveRetry(state, 'capture_b')
  assert.deepEqual(await state.disconnect({ expectedCaptureIds: ['capture_a'] }), { disconnected: false, waiting: ['capture_a', 'capture_b'] })
  // As many clips, but not the same ones.
  assert.deepEqual(await state.disconnect({ expectedCaptureIds: ['capture_a', 'capture_c'] }), { disconnected: false, waiting: ['capture_a', 'capture_b'] })
  assert.equal(storage.data.clipperRetryCaptures.length, 2)
  assert.ok(storage.data.clipperCredentials)
  assert.deepEqual(await state.disconnect({ expectedCaptureIds: ['capture_b', 'capture_a'] }), { disconnected: true, cleared: 2 })
  assert.equal('clipperCredentials' in storage.data, false)
})

test('the dropped count stays until the popup acknowledges what it showed; a newer drop is kept', async () => {
  const storage = memoryStorage()
  const { time, now } = clock()
  const state = createClipperState({ storage, now })
  await saveRetry(state, 'capture_a')
  time.at = start + RETRY_MAX_AGE_MS
  await state.dropExpiredCaptures()
  const first = await state.peekDroppedCount()
  assert.deepEqual(first, { count: 1, through: 1 })
  assert.deepEqual(await state.peekDroppedCount(), first, 'reading it does not clear it')
  // Another clip expires before the popup acknowledges the first.
  time.at = start
  await saveRetry(state, 'capture_b')
  time.at = start + 2 * RETRY_MAX_AGE_MS
  await state.dropExpiredCaptures()
  await state.acknowledgeDroppedCount(first.through)
  const second = await state.peekDroppedCount()
  assert.equal(second.count, 1)
  await state.acknowledgeDroppedCount(second.through)
  assert.equal((await state.peekDroppedCount()).count, 0)
})

test('two popups that showed the same count cannot hide one counted after (AUR-218)', async () => {
  const storage = memoryStorage()
  const { time, now } = clock()
  const state = createClipperState({ storage, now })
  await saveRetry(state, 'capture_a')
  await saveRetry(state, 'capture_b')
  time.at = start + RETRY_MAX_AGE_MS
  await state.dropExpiredCaptures()
  // Two popups, in two windows, read the same count.
  const seenByOne = await state.peekDroppedCount()
  const seenByOther = await state.peekDroppedCount()
  assert.equal(seenByOne.count, 2)
  await state.acknowledgeDroppedCount(seenByOne.through)
  // Another clip expires before the second popup acknowledges.
  time.at = start
  await saveRetry(state, 'capture_c')
  time.at = start + 2 * RETRY_MAX_AGE_MS
  await state.dropExpiredCaptures()
  await state.acknowledgeDroppedCount(seenByOther.through)
  assert.equal((await state.peekDroppedCount()).count, 1, 'the clip counted after is still said')
})

test('a clip is saved only with the pairing it was made with', async () => {
  const state = createClipperState({ storage: memoryStorage() })
  await assert.rejects(state.savePreparedCapture({ context: contextFor('capture_a'), envelope, receipt: null, plaintext: payloadFor('capture_a') }), /CLIPPER_PAIRING_REQUIRED/)
  assert.deepEqual(await state.getPreparedCaptures(), [])
})

test('a completed pairing gets a pairing ID of its own, which a refresh keeps', async () => {
  const storage = memoryStorage({ clipperCredentials: undefined })
  delete storage.data.clipperCredentials
  const state = createClipperState({ storage })
  const exchange = { apiUrl: 'https://api.aurora.ink', accessToken: 'aur_clip_a_one', refreshToken: 'aur_clip_r_one', authorization: { clientId: 'clipper_client_1', workspaceId }, captureKey: { generation: 1, publicKey: 'public-key' }, limits: {} }
  const first = await state.completePairing(exchange)
  assert.match(first.pairingId, /^[A-Za-z0-9+/]{22}==$/)
  await state.saveCredentials({ ...first, accessToken: 'aur_clip_a_two', refreshToken: 'aur_clip_r_two' })
  assert.equal(storage.data.clipperCredentials.pairingId, first.pairingId)
  // The same person pairs again: AuroraCloud keeps the client ID, the pairing ID is new.
  const second = await state.completePairing(exchange)
  assert.equal(second.clientId, first.clientId)
  assert.notEqual(second.pairingId, first.pairingId)
})

test('a clip from before the same person paired again saves, refreshes and cleans up nothing for the new pairing', async () => {
  const before = { ...pairing, pairingId: 'pairing-before' }
  const after = { ...pairing, accessToken: 'aur_clip_a_after', refreshToken: 'aur_clip_r_after', pairingId: 'pairing-after' }
  const authorization = { workspaceId, captureKey: { generation: 1, publicKey: 'public-key' } }
  const storage = memoryStorage({ clipperCredentials: after, clipperAuthorizations: { [workspaceId]: authorization } })
  const state = createClipperState({ storage })
  await assert.rejects(state.savePreparedCapture({ context: contextFor('capture_old'), envelope, receipt: null, plaintext: payloadFor('capture_old'), pairing: before }), ClipperDisconnectedError)
  await assert.rejects(state.saveCredentials({ ...before, accessToken: 'aur_clip_a_x', refreshToken: 'aur_clip_r_x' }), ClipperDisconnectedError)
  await assert.rejects(state.saveAuthorization(workspaceId, authorization, before), ClipperDisconnectedError)
  await assert.rejects(state.checkRetryCanBeSent('capture_old', before), ClipperDisconnectedError)
  assert.equal(await state.endRefusedPairing({ status: 403, workspaceId, pairing: before }), false)
  assert.equal(await state.endRefusedPairing({ status: 401, pairing: before }), false)
  assert.deepEqual(storage.data.clipperCredentials, after)
  assert.deepEqual(storage.data.clipperAuthorizations, { [workspaceId]: authorization })
  assert.equal('clipperRetryCaptures' in storage.data, false)
  assert.equal('clipperRetryPayloadKey' in storage.data, false)
})

test('a late acknowledgement of an older count does not bring back what was said since (AUR-218)', async () => {
  const storage = memoryStorage()
  const { time, now } = clock()
  const state = createClipperState({ storage, now })
  await saveRetry(state, 'capture_a')
  await saveRetry(state, 'capture_b')
  time.at = start + RETRY_MAX_AGE_MS - 1
  await saveRetry(state, 'capture_c')
  time.at = start + RETRY_MAX_AGE_MS
  await state.dropExpiredCaptures()
  const older = await state.peekDroppedCount()
  time.at = start + 2 * RETRY_MAX_AGE_MS
  await state.dropExpiredCaptures()
  const newer = await state.peekDroppedCount()
  assert.deepEqual([older.through, newer.through], [2, 3])
  await state.acknowledgeDroppedCount(newer.through)
  await state.acknowledgeDroppedCount(older.through)
  assert.equal((await state.peekDroppedCount()).count, 0)
})

test('a waiting clip is sent only with a pairing of the same client and AuroraCloud (AUR-219)', () => {
  const context = contextFor('capture_fits')
  assert.equal(retryFitsPairing(context, pairing, 'https://api.aurora.ink'), true)
  assert.equal(retryFitsPairing(context, { ...pairing, pairingId: 'pairing-again' }, 'https://api.aurora.ink/'), true, 'the same person paired again, URL written with a slash')
  assert.equal(retryFitsPairing(context, pairing, null), true, 'a pairing from an older build that names no server')
  assert.equal(retryFitsPairing(context, { ...pairing, clientId: 'clipper_client_2' }, 'https://api.aurora.ink'), false, 'another client')
  assert.equal(retryFitsPairing(context, pairing, 'https://api.other.example'), false, 'another AuroraCloud')
  assert.equal(retryFitsPairing(context, null, 'https://api.aurora.ink'), false, 'no pairing')
  assert.equal(sameApiUrl(' https://api.aurora.ink// ', 'https://api.aurora.ink'), true)
  assert.equal(sameApiUrl('https://api.aurora.ink', 'https://api.aurora.ink.example'), false)
})

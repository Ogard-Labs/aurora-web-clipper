import assert from 'node:assert/strict'
import test from 'node:test'
import { CAPTURE_ENVELOPE_V2_VECTOR as vector } from './captureEnvelopeV2.vector.js'
import { RETRY_MAX_AGE_MS, createClipperState } from './clipperState.js'
import { jsonResponse, loadExtension, settle, until } from './popupHarness.js'

// The popup and the worker together: expired retries are said once, and
// Disconnect asks first, then clears the retries and their key (AUR-218).

const workspaceId = 'ws_encrypted'
const paired = {
  clipperCredentials: { clientId: 'clipper_client_1', accessToken: 'aur_clip_a_test', refreshToken: 'aur_clip_r_test', pairingId: 'pairing-test-0001' },
  clipperAuthorizations: { [workspaceId]: { workspaceId, captureKey: { generation: 1, envelopeVersion: 1, publicKey: 'public-key' }, limits: {} } },
}
const sync = { apiUrl: 'https://api.aurora.ink', workspaceId }
const envelope = { version: 1, ephemeralPublicKey: 'ephemeral-public-key', ciphertext: 'sealed-clip' }

// Waiting retries in a storage area, saved `ageMs` ago.
async function withRetries(ageMs, ...captureIds) {
  const data = { clipperCredentials: paired.clipperCredentials }
  const storage = {
    async get(keys) { return Object.fromEntries([keys].flat().filter((key) => key in data).map((key) => [key, structuredClone(data[key])])) },
    async set(values) { Object.assign(data, structuredClone(values)) },
    async remove(keys) { for (const key of [keys].flat()) delete data[key] },
  }
  const state = createClipperState({ storage, now: () => Date.now() - ageMs })
  for (const captureId of captureIds) {
    await state.savePreparedCapture({ context: { apiUrl: sync.apiUrl, workspaceId, clientId: 'clipper_client_1', captureId, generation: 1 }, envelope, receipt: null, plaintext: { captureId }, pairing: paired.clipperCredentials })
  }
  return data
}

test('the popup says how many waiting clips expired, once', async () => {
  const retries = await withRetries(RETRY_MAX_AGE_MS + 1000, 'capture_a', 'capture_b')
  const first = await loadExtension({ local: { ...paired, ...retries }, sync })
  const notice = first.element('retryNotice')
  assert.equal(notice.hidden, false)
  assert.equal(notice.textContent, "2 clips that couldn't be sent waited more than 7 days, so they were removed from this browser.")
  assert.equal(first.element('retryCapture').hidden, true)
  assert.equal('clipperRetryCaptures' in first.chrome.storage.local.data, false)
  assert.equal('clipperRetryPayloadKey' in first.chrome.storage.local.data, false)

  const again = await loadExtension({ local: first.chrome.storage.local.data, sync })
  assert.equal(again.element('retryNotice').hidden, true)
  assert.equal(again.element('retryNotice').textContent, '')
})

test('a waiting clip inside the time limit stays and can still be retried; nothing is said', async () => {
  const retries = await withRetries(RETRY_MAX_AGE_MS - 60_000, 'capture_a')
  const popup = await loadExtension({ local: { ...paired, ...retries }, sync })
  assert.equal(popup.element('retryNotice').hidden, true)
  assert.equal(popup.element('retryCapture').hidden, false)
  assert.equal(popup.chrome.storage.local.data.clipperRetryCaptures.length, 1)
})

test("Disconnect asks first, saying the waiting clips will be cleared, and clears them only when confirmed", async () => {
  const session = { accessToken: 'session-access', refreshToken: 'session-refresh', user: { email: 'person@example.test' }, apiUrl: sync.apiUrl }
  const retries = await withRetries(60_000, 'capture_a', 'capture_b')
  const popup = await loadExtension({ local: { ...paired, ...retries, session }, sync })
  const local = popup.chrome.storage.local.data

  assert.equal(popup.visible('signOutReady'), true)
  assert.equal(popup.visible('clearRetries'), false, 'paired: Disconnect is the way to clear them')
  await popup.element('signOutReady').click()
  assert.equal(popup.statusText(), 'Turn off encrypted capture in this browser? 2 clips waiting to be sent will be cleared.')
  const confirm = popup.element('statusAction')
  assert.equal(popup.visible('statusAction'), true)
  assert.equal(confirm.textContent, 'Disconnect and clear')
  assert.equal(local.clipperRetryCaptures.length, 2, 'nothing is cleared before the person confirms')
  assert.ok(local.clipperCredentials)

  await confirm.click()
  await settle()
  assert.equal(popup.statusText(), 'Encrypted capture is off in this browser. 2 clips waiting to be sent were cleared.')
  for (const key of ['clipperCredentials', 'clipperAuthorizations', 'clipperRetryCaptures', 'clipperRetryPayloadKey']) assert.equal(key in local, false, key)
  assert.deepEqual(local.session, session, 'the account sign-in stays')
  assert.equal(popup.element('retryCapture').hidden, true)
  assert.equal(popup.element('signOutReady').hidden, true)
})

test('Disconnect with no clip waiting says so', async () => {
  const popup = await loadExtension({ local: { ...paired }, sync })
  await popup.element('signOutReady').click()
  assert.equal(popup.statusText(), 'Turn off encrypted capture in this browser? No clips are waiting to be sent.')
  assert.equal(popup.element('statusAction').textContent, 'Disconnect')
  await popup.element('statusAction').click()
  assert.equal(popup.statusText(), 'Encrypted capture is off in this browser.')
  assert.equal('clipperCredentials' in popup.chrome.storage.local.data, false)
})

test('with a worker from before this popup, Disconnect still clears the waiting clips and their key', async () => {
  const retries = await withRetries(60_000, 'capture_a')
  const popup = await loadExtension({ local: { ...paired, ...retries }, sync, worker: false })
  await popup.element('signOutReady').click()
  await popup.element('statusAction').click()
  const local = popup.chrome.storage.local.data
  for (const key of ['clipperCredentials', 'clipperAuthorizations', 'clipperRetryCaptures', 'clipperRetryPayloadKey']) assert.equal(key in local, false, key)
  assert.equal(popup.statusText(), 'Encrypted capture is off in this browser. 1 clip waiting to be sent was cleared.')
})

const ageRetries = (local, ms) => { for (const item of local.clipperRetryCaptures) item.savedAt = Date.now() - ms }

test('a waiting clip that expires while the popup is open is said too, after Retry pending capture', async () => {
  const retries = await withRetries(60_000, 'capture_a')
  const popup = await loadExtension({ local: { ...paired, ...retries }, sync })
  assert.equal(popup.element('retryNotice').hidden, true)
  ageRetries(popup.chrome.storage.local.data, RETRY_MAX_AGE_MS + 1000)

  await popup.element('retryCapture').click()
  assert.equal(popup.element('retryNotice').hidden, false)
  assert.equal(popup.element('retryNotice').textContent, "1 clip that couldn't be sent waited more than 7 days, so it was removed from this browser.")
  assert.equal(popup.statusText(), 'No clip is waiting to be sent.')
  assert.equal(popup.requests.filter((request) => request.url.includes('/api/clipper/')).length, 0, 'nothing was sent')
})

test('Disconnect asks again when another clip started waiting after it asked', async () => {
  const retries = await withRetries(60_000, 'capture_a')
  const popup = await loadExtension({ local: { ...paired, ...retries }, sync })
  await popup.element('signOutReady').click()
  assert.equal(popup.statusText(), 'Turn off encrypted capture in this browser? 1 clip waiting to be sent will be cleared.')

  // A shortcut clip fails and waits while the question is open.
  const more = await withRetries(1000, 'capture_b')
  const local = popup.chrome.storage.local.data
  local.clipperRetryCaptures.push(...more.clipperRetryCaptures)

  await popup.element('statusAction').click()
  assert.equal(popup.statusText(), 'Turn off encrypted capture in this browser? 2 clips waiting to be sent will be cleared.')
  assert.equal(local.clipperRetryCaptures.length, 2, 'nothing was cleared')
  assert.ok(local.clipperCredentials)

  await popup.element('statusAction').click()
  assert.equal(popup.statusText(), 'Encrypted capture is off in this browser. 2 clips waiting to be sent were cleared.')
  assert.equal('clipperRetryCaptures' in local, false)
})

// After pairing, the account sign-in is gone; after a revoke, the pairing is
// too. Clips that still wait must then be clearable from what is on screen.
for (const signedIn of [false, true]) {
  test(`with the pairing gone and clips still waiting, Clear waiting clips shows and clears them (${signedIn ? 'signed in' : 'not signed in'})`, async () => {
    const session = { accessToken: 'session-access', refreshToken: 'session-refresh', user: { email: 'person@example.test' }, apiUrl: sync.apiUrl }
    const { clipperCredentials: _pairing, ...retries } = await withRetries(60_000, 'capture_a')
    const popup = await loadExtension({ local: { ...retries, ...(signedIn ? { session } : {}) }, sync })
    assert.equal(popup.visible('clearRetries'), true)
    assert.equal(popup.visible('signOutReady'), false, 'nothing is paired to disconnect')

    await popup.element('clearRetries').click()
    assert.equal(popup.statusText(), 'Clear 1 clip waiting to be sent? It will be removed from this browser.')
    assert.equal(popup.element('statusAction').textContent, 'Clear')
    assert.equal(popup.chrome.storage.local.data.clipperRetryCaptures.length, 1, 'nothing is cleared before the person confirms')
    await popup.element('statusAction').click()
    assert.equal(popup.statusText(), '1 clip waiting to be sent was cleared.')
    assert.equal('clipperRetryCaptures' in popup.chrome.storage.local.data, false)
    assert.equal('clipperRetryPayloadKey' in popup.chrome.storage.local.data, false)
    assert.equal(popup.visible('clearRetries'), false)
    assert.equal(popup.visible('retryCapture'), false)
  })
}

test('Disconnect asks again when other clips wait than the ones it named, even as many', async () => {
  const retries = await withRetries(60_000, 'capture_a')
  const popup = await loadExtension({ local: { ...paired, ...retries }, sync })
  await popup.element('signOutReady').click()
  // capture_a is sent by a retry and capture_b starts waiting while the question is open.
  const more = await withRetries(1000, 'capture_b')
  const local = popup.chrome.storage.local.data
  local.clipperRetryCaptures = more.clipperRetryCaptures
  await popup.element('statusAction').click()
  assert.equal(popup.statusText(), 'Turn off encrypted capture in this browser? 1 clip waiting to be sent will be cleared.')
  assert.equal(local.clipperRetryCaptures.length, 1, 'nothing was cleared')
  assert.ok(local.clipperCredentials)
})

test('while a clip waits an hourly alarm drops it once it expires, even if nobody opens the clipper; then the alarm goes', async () => {
  const retries = await withRetries(60_000, 'capture_a')
  const popup = await loadExtension({ local: { ...paired, ...retries }, sync })
  const { alarms } = popup.chrome
  assert.deepEqual(alarms.set.get('aurora-retry-expiry'), { name: 'aurora-retry-expiry', periodInMinutes: 60 })

  ageRetries(popup.chrome.storage.local.data, RETRY_MAX_AGE_MS + 1000)
  for (const listener of alarms.onAlarm.listeners) listener({ name: 'aurora-retry-expiry' })
  await until(() => !alarms.set.has('aurora-retry-expiry'))
  assert.equal('clipperRetryCaptures' in popup.chrome.storage.local.data, false)
  assert.equal('clipperRetryPayloadKey' in popup.chrome.storage.local.data, false)
  assert.equal(alarms.set.has('aurora-retry-expiry'), false)
  assert.deepEqual(popup.chrome.storage.local.data.clipperRetriesDropped, { total: 1, shown: 0 }, 'the popup says it the next time it opens')
})

test('a script in a page tab cannot ask the worker to disconnect or expire', async () => {
  const retries = await withRetries(60_000, 'capture_a')
  const popup = await loadExtension({ local: { ...paired, ...retries }, sync })
  assert.equal(await popup.fromTab({ type: 'AURORA_DISCONNECT' }), undefined)
  assert.equal(await popup.fromTab({ type: 'AURORA_EXPIRE_RETRIES' }), undefined)
  assert.ok(popup.chrome.storage.local.data.clipperCredentials)
  assert.equal(popup.chrome.storage.local.data.clipperRetryCaptures.length, 1)
})

// A paired encrypted workspace a shortcut clip can seal to.
const encryptedId = 'wsencrypted0001'
const sealing = {
  clipperCredentials: { clientId: vector.context.clientId, accessToken: 'aur_clip_a_test', refreshToken: 'aur_clip_r_test', pairingId: 'pairing-test-0001' },
  clipperAuthorizations: { [encryptedId]: { workspaceId: encryptedId, captureKey: { generation: 1, envelopeVersion: 1, publicKey: vector.recipient.publicKey }, limits: {} } },
}
const shortcut = (popup) => { for (const listener of popup.chrome.commands.onCommand.listeners) listener('clip-page', { id: 7, windowId: 1 }) }

test('a shortcut clip that starts waiting sets the alarm at once, even while its send never ends', async () => {
  // The network stalls: the send never answers, and Chrome would stop the worker.
  const popup = await loadExtension({ local: { ...sealing }, sync: { apiUrl: sync.apiUrl, workspaceId: encryptedId }, fetch: () => new Promise(() => {}) })
  const { alarms } = popup.chrome
  assert.equal(alarms.set.has('aurora-retry-expiry'), false)
  shortcut(popup)
  await until(() => popup.chrome.storage.local.data.clipperRetryCaptures?.length === 1)
  await until(() => alarms.set.has('aurora-retry-expiry'), { timeoutMs: 2000 })
})

test('the worker sets the alarm again when it starts and a clip waits, without the popup asking', async () => {
  const retries = await withRetries(60_000, 'capture_a')
  // The popup's own expiry request is answered here, so only the worker's start can set the alarm.
  const popup = await loadExtension({ local: { ...paired, ...retries }, sync, onMessage: async (message) => (message.type === 'AURORA_EXPIRE_RETRIES' ? { ok: true, dropped: 0 } : undefined) })
  await until(() => popup.chrome.alarms.set.has('aurora-retry-expiry'), { timeoutMs: 2000 })
})

for (const event of ['onStartup', 'onInstalled']) {
  test(`when the browser starts or the clipper is installed or updated (${event}), an expired clip is dropped`, async () => {
    const retries = await withRetries(60_000, 'capture_a')
    const popup = await loadExtension({ local: { ...paired, ...retries }, sync })
    ageRetries(popup.chrome.storage.local.data, RETRY_MAX_AGE_MS + 1000)
    for (const listener of popup.chrome.runtime[event].listeners) listener({ reason: 'update' })
    await until(() => !('clipperRetryCaptures' in popup.chrome.storage.local.data))
    assert.deepEqual(popup.chrome.storage.local.data.clipperRetriesDropped, { total: 1, shown: 0 })
  })
}

test('a clip drops an expired waiting clip before it starts', async () => {
  const retries = await withRetries(60_000, 'capture_old')
  const popup = await loadExtension({ local: { ...sealing, ...retries, clipperCredentials: sealing.clipperCredentials }, sync: { apiUrl: sync.apiUrl, workspaceId: encryptedId } })
  ageRetries(popup.chrome.storage.local.data, RETRY_MAX_AGE_MS + 1000)
  shortcut(popup)
  await until(() => 'lastCapture' in popup.chrome.storage.session.data)
  assert.deepEqual(popup.chrome.storage.local.data.clipperRetriesDropped, { total: 1, shown: 0 })
  assert.deepEqual(popup.chrome.storage.local.data.clipperRetryCaptures.map((item) => item.context.captureId).includes('capture_old'), false)
})

test('the expiry notice shows again if the popup could not say it; once said, it is not said again', async () => {
  const retries = await withRetries(RETRY_MAX_AGE_MS + 1000, 'capture_a')
  // This popup closes before it can tell the worker it showed the notice.
  const closing = await loadExtension({ local: { ...paired, ...retries }, sync, onMessage: async (message) => (message.type === 'AURORA_RETRIES_NOTICE_SHOWN' ? { ok: true } : undefined) })
  assert.equal(closing.visible('retryNotice'), true)
  const next = await loadExtension({ local: closing.chrome.storage.local.data, sync })
  assert.equal(next.element('retryNotice').textContent, "1 clip that couldn't be sent waited more than 7 days, so it was removed from this browser.")
  await settle()
  const after = await loadExtension({ local: next.chrome.storage.local.data, sync })
  assert.equal(after.visible('retryNotice'), false)
})

test('Retry pending capture for a clip that expired while it was being sent says it once, through the notice', async () => {
  const retries = await withRetries(60_000, 'capture_a')
  const popup = await loadExtension({ local: { ...paired, ...retries }, sync, onMessage: async (message) => (message.type === 'AURORA_RETRY_CAPTURE' ? { ok: false, error: "This clip waited more than 7 days, so it was removed from this browser and not sent.", code: 'CLIPPER_RETRY_EXPIRED' } : undefined) })
  // What the worker did meanwhile: the clip crossed the limit mid-send and was dropped and counted.
  const local = popup.chrome.storage.local.data
  delete local.clipperRetryCaptures
  delete local.clipperRetryPayloadKey
  local.clipperRetriesDropped = { total: 1, shown: 0 }
  await popup.element('retryCapture').click()
  assert.equal(popup.element('retryNotice').textContent, "1 clip that couldn't be sent waited more than 7 days, so it was removed from this browser.")
  assert.equal(popup.statusText(), '', 'not said a second time as an error')
})

test('when Disconnect asks again, Retry pending capture shows only if a clip still waits', async () => {
  const retries = await withRetries(60_000, 'capture_a')
  const popup = await loadExtension({ local: { ...paired, ...retries }, sync })
  await popup.element('signOutReady').click()
  // The clip was sent while the question was open.
  delete popup.chrome.storage.local.data.clipperRetryCaptures
  await popup.element('statusAction').click()
  assert.equal(popup.statusText(), 'Turn off encrypted capture in this browser? No clips are waiting to be sent.')
  assert.equal(popup.visible('retryCapture'), false)
})

test('Retry pending capture for a clip that is gone for another reason says so, even after an earlier notice', async () => {
  const local = { ...paired, ...(await withRetries(60_000, 'capture_old', 'capture_new')) }
  local.clipperRetryCaptures[0].savedAt = Date.now() - RETRY_MAX_AGE_MS - 1000
  // The clip was sent another way (a shortcut clip's retry) while this popup was open.
  const popup = await loadExtension({ local, sync, onMessage: async (message) => (message.type === 'AURORA_RETRY_CAPTURE' ? { ok: false, error: 'This clip is no longer waiting to be sent.', code: 'CLIPPER_RETRY_GONE' } : undefined) })
  assert.equal(popup.visible('retryNotice'), true, 'the earlier notice shows')
  await popup.element('retryCapture').click()
  assert.equal(popup.statusText(), 'This clip is no longer waiting to be sent.')
})

test('when the waiting clips cannot be read, Disconnect and Clear waiting clips say why', async () => {
  const failing = (popup) => {
    const get = popup.chrome.storage.local.get
    popup.chrome.storage.local.get = async (keys) => {
      if ([keys].flat().includes('clipperRetryCaptures')) throw new Error('Storage is not available.')
      return get(keys)
    }
  }
  const retries = await withRetries(60_000, 'capture_a')
  const pairedPopup = await loadExtension({ local: { ...paired, ...retries }, sync })
  failing(pairedPopup)
  await pairedPopup.element('signOutReady').click()
  assert.equal(pairedPopup.statusText(), 'Storage is not available.')
  assert.equal(pairedPopup.element('status').dataset.kind, 'error')

  const { clipperCredentials: _credentials, ...unpaired } = retries
  const unpairedPopup = await loadExtension({ local: unpaired, sync })
  assert.equal(unpairedPopup.visible('clearRetries'), true)
  failing(unpairedPopup)
  await unpairedPopup.element('clearRetries').click()
  assert.equal(unpairedPopup.statusText(), 'Storage is not available.')
})

test('a clip that expires after an earlier notice was said is said on its own, once', async () => {
  const local = { ...paired, ...(await withRetries(60_000, 'capture_a', 'capture_b')) }
  local.clipperRetryCaptures[0].savedAt = Date.now() - RETRY_MAX_AGE_MS - 1000
  const first = await loadExtension({ local, sync })
  assert.equal(first.element('retryNotice').textContent, "1 clip that couldn't be sent waited more than 7 days, so it was removed from this browser.")
  await settle()
  ageRetries(first.chrome.storage.local.data, RETRY_MAX_AGE_MS + 1000)
  const second = await loadExtension({ local: first.chrome.storage.local.data, sync })
  assert.equal(second.element('retryNotice').textContent, "1 clip that couldn't be sent waited more than 7 days, so it was removed from this browser.")
  await settle()
  const third = await loadExtension({ local: second.chrome.storage.local.data, sync })
  assert.equal(third.visible('retryNotice'), false)
})

test('Retry for a clip sent another way says so even when another clip expired at the same moment', async () => {
  const retries = await withRetries(60_000, 'capture_a')
  const popup = await loadExtension({ local: { ...paired, ...retries }, sync, onMessage: async (message) => (message.type === 'AURORA_RETRY_CAPTURE' ? { ok: false, error: 'This clip is no longer waiting to be sent.', code: 'CLIPPER_RETRY_GONE' } : undefined) })
  // Meanwhile another waiting clip expired and was counted.
  popup.chrome.storage.local.data.clipperRetriesDropped = { total: 1, shown: 0 }
  await popup.element('retryCapture').click()
  assert.equal(popup.visible('retryNotice'), true)
  assert.equal(popup.statusText(), 'This clip is no longer waiting to be sent.')
})

// AuroraCloud takes encrypted clips while `net.online`; otherwise the network fails.
function capturesWhile(net) {
  return async (url, init = {}) => {
    if (url === `${sync.apiUrl}/api/clipper/workspaces/${encryptedId}/captures` && init.method === 'POST' && net.online) {
      const { captureId } = JSON.parse(init.body)
      net.sent.push(captureId)
      return jsonResponse(201, { captureId })
    }
    throw new TypeError('Failed to fetch')
  }
}

const { pairingId: _pairingId, ...releasedBuildCredentials } = sealing.clipperCredentials
for (const [made, clipperCredentials] of [['by this build', sealing.clipperCredentials], ['by a released build (no pairing ID)', releasedBuildCredentials]]) {
  test(`a pairing made ${made} keeps a clip that could not be sent, and Retry in the popup sends it`, async () => {
    const net = { online: false, sent: [] }
    const worker = await loadExtension({ local: { ...sealing, clipperCredentials }, sync: { apiUrl: sync.apiUrl, workspaceId: encryptedId }, fetch: capturesWhile(net) })
    shortcut(worker)
    await until(() => 'lastCapture' in worker.chrome.storage.session.data)
    assert.equal(worker.chrome.storage.local.data.clipperRetryCaptures?.length, 1, 'the clip waits')

    net.online = true
    const popup = await loadExtension({ local: worker.chrome.storage.local.data, sync: { apiUrl: sync.apiUrl, workspaceId: encryptedId }, fetch: capturesWhile(net) })
    assert.equal(popup.visible('retryCapture'), true)
    await popup.element('retryCapture').click()
    assert.equal(net.sent.length, 1, 'sent once')
    assert.equal('clipperRetryCaptures' in popup.chrome.storage.local.data, false)
    assert.deepEqual(popup.chrome.storage.local.data.clipperCredentials, clipperCredentials)
  })
}

test('Retry for a clip that expired mid-send says so when the popup has no notice to show for it', async () => {
  const retries = await withRetries(60_000, 'capture_a')
  const popup = await loadExtension({ local: { ...paired, ...retries }, sync, onMessage: async (message) => (message.type === 'AURORA_RETRY_CAPTURE' ? { ok: false, error: 'This clip waited more than 7 days, so it was removed from this browser and not sent.', code: 'CLIPPER_RETRY_EXPIRED' } : undefined) })
  // What the worker did meanwhile: the clip crossed the limit mid-send and was
  // dropped and counted, and another popup has already said the count.
  const local = popup.chrome.storage.local.data
  delete local.clipperRetryCaptures
  delete local.clipperRetryPayloadKey
  local.clipperRetriesDropped = { total: 1, shown: 1 }
  await popup.element('retryCapture').click()
  assert.equal(popup.visible('retryNotice'), false)
  assert.equal(popup.visible('retryCapture'), false)
  assert.equal(popup.statusText(), 'This clip waited more than 7 days, so it was removed from this browser and not sent.')
})

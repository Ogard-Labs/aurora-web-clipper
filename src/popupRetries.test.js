import assert from 'node:assert/strict'
import test from 'node:test'
import { RETRY_MAX_AGE_MS, createClipperState } from './clipperState.js'
import { loadExtension, settle, until } from './popupHarness.js'

// The popup and the worker together: expired retries are said once, and
// Disconnect asks first, then clears the retries and their key (AUR-218).

const workspaceId = 'ws_encrypted'
const paired = {
  clipperCredentials: { clientId: 'clipper_client_1', accessToken: 'aur_clip_a_test', refreshToken: 'aur_clip_r_test' },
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
    await state.savePreparedCapture({ context: { apiUrl: sync.apiUrl, workspaceId, clientId: 'clipper_client_1', captureId, generation: 1 }, envelope, receipt: null, plaintext: { captureId } })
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
  const session = { accessToken: 'session-access', refreshToken: 'session-refresh', user: { email: 'person@example.test' } }
  const retries = await withRetries(60_000, 'capture_a', 'capture_b')
  const popup = await loadExtension({ local: { ...paired, ...retries, session }, sync })
  const local = popup.chrome.storage.local.data

  await popup.element('signOutReady').click()
  assert.equal(popup.statusText(), 'Turn off encrypted capture in this browser? 2 clips waiting to be sent will be cleared and never sent.')
  const confirm = popup.element('statusAction')
  assert.equal(confirm.hidden, false)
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
  assert.equal(popup.statusText(), 'Turn off encrypted capture in this browser? 1 clip waiting to be sent will be cleared and never sent.')

  // A shortcut clip fails and waits while the question is open.
  const more = await withRetries(1000, 'capture_b')
  const local = popup.chrome.storage.local.data
  local.clipperRetryCaptures.push(...more.clipperRetryCaptures)

  await popup.element('statusAction').click()
  assert.equal(popup.statusText(), 'Turn off encrypted capture in this browser? 2 clips waiting to be sent will be cleared and never sent.')
  assert.equal(local.clipperRetryCaptures.length, 2, 'nothing was cleared')
  assert.ok(local.clipperCredentials)

  await popup.element('statusAction').click()
  assert.equal(popup.statusText(), 'Encrypted capture is off in this browser. 2 clips waiting to be sent were cleared.')
  assert.equal('clipperRetryCaptures' in local, false)
})

test('with the pairing gone but clips still waiting, Disconnect shows so they can be cleared', async () => {
  const session = { accessToken: 'session-access', refreshToken: 'session-refresh', user: { email: 'person@example.test' } }
  const retries = await withRetries(60_000, 'capture_a')
  const popup = await loadExtension({ local: { ...retries, session }, sync })
  assert.equal(popup.element('signOutReady').hidden, false)
  await popup.element('signOutReady').click()
  await popup.element('statusAction').click()
  assert.equal('clipperRetryCaptures' in popup.chrome.storage.local.data, false)
  assert.equal('clipperRetryPayloadKey' in popup.chrome.storage.local.data, false)
  assert.equal(popup.element('signOutReady').hidden, true)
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
  assert.equal(popup.chrome.storage.local.data.clipperRetriesDropped, 1, 'the popup says it the next time it opens')
})

test('a script in a page tab cannot ask the worker to disconnect or expire', async () => {
  const retries = await withRetries(60_000, 'capture_a')
  const popup = await loadExtension({ local: { ...paired, ...retries }, sync })
  assert.equal(await popup.fromTab({ type: 'AURORA_DISCONNECT' }), undefined)
  assert.equal(await popup.fromTab({ type: 'AURORA_EXPIRE_RETRIES' }), undefined)
  assert.ok(popup.chrome.storage.local.data.clipperCredentials)
  assert.equal(popup.chrome.storage.local.data.clipperRetryCaptures.length, 1)
})

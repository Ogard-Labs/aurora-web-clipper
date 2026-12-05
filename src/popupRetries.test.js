import assert from 'node:assert/strict'
import test from 'node:test'
import { RETRY_MAX_AGE_MS, createClipperState } from './clipperState.js'
import { loadExtension, settle } from './popupHarness.js'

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
  const data = {}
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

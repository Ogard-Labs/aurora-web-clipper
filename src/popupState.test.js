import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { capturePath, chooseWorkspaceId, disconnectActionLabel, disconnectConfirmMessage, disconnectedMessage, expiredRetriesMessage, objectUrl, pairedAgainMessage, providerMarks, shouldStopPairingPoll, workspaceChoices, workspaceLoadProblem, workspaceOptionLabel } from './popupState.js'

const futureExpiry = '2026-07-18T15:00:00.000Z'
const now = Date.parse('2026-07-18T14:00:00.000Z')

test('keeps polling when AuroraCloud reports an unapproved pairing as unavailable', () => {
  assert.equal(shouldStopPairingPoll({ status: 410 }, futureExpiry, now), false)
})

test('stops polling for malformed or unauthorized pairing requests', () => {
  assert.equal(shouldStopPairingPoll({ status: 400 }, futureExpiry, now), true)
  assert.equal(shouldStopPairingPoll({ status: 403 }, futureExpiry, now), true)
})

test('stops polling once the local pairing expiry has passed', () => {
  assert.equal(shouldStopPairingPoll({ status: 410 }, futureExpiry, Date.parse(futureExpiry)), true)
})

test('the workspace you chose before stays chosen while you can still use it', () => {
  const workspaces = [{ id: 'ws_recent', name: 'Hei' }, { id: 'ws_saved', name: 'Work' }]
  assert.equal(chooseWorkspaceId(workspaces, 'ws_saved'), 'ws_saved')
})

test('without a usable saved workspace, the most recently updated one is chosen', () => {
  const workspaces = [{ id: 'ws_recent', name: 'Hei' }, { id: 'ws_old', name: 'Old' }]
  assert.equal(chooseWorkspaceId(workspaces, ''), 'ws_recent')
  assert.equal(chooseWorkspaceId(workspaces, 'ws_removed'), 'ws_recent')
})

test('with no workspaces, the typed workspace ID is kept', () => {
  assert.equal(chooseWorkspaceId([], 'ws_typed'), 'ws_typed')
})

test('objectUrl opens the saved item in the web app', () => {
  assert.equal(objectUrl('https://api.aurora.ink', 'abc123'), 'https://app.aurora.ink/object/abc123')
  assert.equal(objectUrl('http://localhost:8787', 'abc123'), 'http://localhost:8787/object/abc123')
})

test('workspaceOptionLabel marks encrypted workspaces only', () => {
  assert.equal(workspaceOptionLabel({ name: 'Secret', e2eeEnabled: true }), 'Secret · encrypted')
  assert.equal(workspaceOptionLabel({ name: 'Notes', e2eeEnabled: false }), 'Notes')
  assert.equal(workspaceOptionLabel({ name: 'Old', e2eeEnabled: null }), 'Old')
})

test('workspaceChoices merges named workspaces, paired ones and a typed ID', () => {
  const choices = workspaceChoices({
    sessionWorkspaces: [{ id: 'ws_a', name: 'Notes', e2eeEnabled: false }, { id: 'ws_b', name: 'Secret', e2eeEnabled: true }],
    authorizations: { ws_b: { captureKey: { publicKey: 'k' } }, ws_c: { captureKey: { publicKey: 'k' } } },
    typedId: 'ws_typed',
  })
  assert.deepEqual(choices.map((choice) => [choice.id, choice.paired]), [['ws_a', false], ['ws_b', true], ['ws_c', true], ['ws_typed', false]])
})

test('capturePath seals paired workspaces and allows quick capture only when confirmed unencrypted', () => {
  assert.equal(capturePath({ choice: { paired: true, e2eeEnabled: true }, hasCredentials: true, signedIn: false }), 'encrypted')
  assert.equal(capturePath({ choice: { paired: false, e2eeEnabled: false }, hasCredentials: false, signedIn: true }), 'quick')
  assert.equal(capturePath({ choice: { paired: false, e2eeEnabled: true }, hasCredentials: false, signedIn: true }), 'blocked')
  assert.equal(capturePath({ choice: { paired: false, e2eeEnabled: null }, hasCredentials: false, signedIn: true }), 'blocked')
  assert.equal(capturePath({ choice: null, hasCredentials: false, signedIn: true }), 'none')
})

test('every sign-in provider has a logo file, and Apple and GitHub follow the theme', () => {
  for (const provider of ['apple', 'github', 'google', 'microsoft']) {
    const marks = providerMarks(provider)
    assert.ok(marks.length > 0, provider)
    for (const { file } of marks) assert.ok(existsSync(new URL(`../icons/providers/${file}`, import.meta.url)), file)
  }
  assert.deepEqual(providerMarks('apple').map((mark) => mark.theme), ['light', 'dark'])
  assert.equal(providerMarks('github')[0].theme, 'invert')
  assert.deepEqual(providerMarks('unknown'), [])
})

test('a worker that gives no answer asks for a reload, a real failure shows its reason', () => {
  assert.deepEqual(workspaceLoadProblem(undefined), { message: 'The clipper was updated. Press Reload on its card in Chrome to finish.', reload: true })
  assert.deepEqual(workspaceLoadProblem({ ok: false, error: 'AuroraCloud returned HTTP 500.' }), { message: "Couldn't load your workspaces: AuroraCloud returned HTTP 500.", reload: false })
})

test('a clip refused after this browser was paired again says encrypted capture is still on', () => {
  assert.equal(pairedAgainMessage({ waiting: true }), "The clip wasn't sent: this browser was paired again while the clip was on its way. Encrypted capture is still on; use Retry pending capture.")
  assert.equal(pairedAgainMessage(), "The clip wasn't sent: this browser was paired again while the clip was on its way. Encrypted capture is still on. Clip it again.")
})

test('the popup says how many waiting clips expired, and nothing when none did (AUR-218)', () => {
  assert.equal(expiredRetriesMessage(0), '')
  assert.equal(expiredRetriesMessage(undefined), '')
  assert.equal(expiredRetriesMessage(1), "1 clip that couldn't be sent waited more than 7 days, so it was removed from this browser.")
  assert.equal(expiredRetriesMessage(3), "3 clips that couldn't be sent waited more than 7 days, so they were removed from this browser.")
})

test("Disconnect's confirm says the waiting clips will be cleared (AUR-218)", () => {
  assert.equal(disconnectConfirmMessage(2), 'Turn off encrypted capture in this browser? 2 clips waiting to be sent will be cleared.')
  assert.equal(disconnectConfirmMessage(1), 'Turn off encrypted capture in this browser? 1 clip waiting to be sent will be cleared.')
  assert.equal(disconnectConfirmMessage(0), 'Turn off encrypted capture in this browser? No clips are waiting to be sent.')
  assert.equal(disconnectActionLabel(2), 'Disconnect and clear')
  assert.equal(disconnectActionLabel(0), 'Disconnect')
  assert.equal(disconnectedMessage(2), 'Encrypted capture is off in this browser. 2 clips waiting to be sent were cleared.')
  assert.equal(disconnectedMessage(0), 'Encrypted capture is off in this browser.')
  // With the pairing already gone, encrypted capture is off: it only clears.
  const unpaired = { paired: false }
  assert.equal(disconnectConfirmMessage(2, unpaired), 'Clear 2 clips waiting to be sent? They will be removed from this browser.')
  assert.equal(disconnectConfirmMessage(1, unpaired), 'Clear 1 clip waiting to be sent? It will be removed from this browser.')
  assert.equal(disconnectActionLabel(1, unpaired), 'Clear')
  assert.equal(disconnectedMessage(1, unpaired), '1 clip waiting to be sent was cleared.')
})

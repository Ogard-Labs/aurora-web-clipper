import { RETRY_MAX_AGE_DAYS } from './clipperState.js'

export function derivePopupState({ session, scopedCredentials, pairing, authorization, busy = false }) {
  if (busy) return { kind: 'busy', encrypted: Boolean(authorization?.captureKey) }
  if (pairing) return { kind: 'approve', encrypted: false }
  if (scopedCredentials?.accessToken && authorization?.captureKey?.publicKey) return { kind: 'ready', encrypted: true }
  if (session?.accessToken && session?.refreshToken) return { kind: 'connect', encrypted: false }
  return { kind: 'connect', encrypted: false }
}

export function encryptedCaptureSuccessMessage() {
  return 'Encrypted clip queued. It will appear after Aurora unlocks this workspace.'
}

// A clip, menu clip or retry answered 401 for the clipper's own capture
// token: only the pairing has ended. Told apart from the account session's
// 401 by the credential the request was made with, never by its message.
export function capturePairingRefused(response) {
  return response?.status === 401 && response?.credential === 'clipper'
}

// A 401 for the person's account session: they are signed out, as before.
export function accountSessionRefused(response) {
  return response?.status === 401 && response?.credential === 'session'
}

// `waiting`: a clip that wasn't sent waits in this browser, and pairing again
// with the same account lets Retry pending capture send it.
export function pairingEndedMessage({ signedIn, waiting = false }) {
  const ended = "The clip wasn't sent: Aurora no longer accepts this browser's encrypted capture, so it was turned off here."
  const retry = waiting ? ', then use Retry pending capture' : ''
  return signedIn ? `${ended} You're still signed in. Pair this browser again${retry}.` : `${ended} Sign in and pair this browser again${retry}.`
}

// The worker kept the pairing: this browser was paired again while the
// refused request was out, so encrypted capture is still on. `waiting` is
// whether a clip waits that the new pairing can send.
export function pairedAgainMessage({ waiting = false } = {}) {
  const sent = "The clip wasn't sent: this browser was paired again while the clip was on its way. Encrypted capture is still on"
  return waiting ? `${sent}; use Retry pending capture.` : `${sent}. Clip it again.`
}

const clips = (count) => (count === 1 ? '1 clip' : `${count} clips`)

// Said once, the first time the popup opens after waiting retries expired.
export function expiredRetriesMessage(count, days = RETRY_MAX_AGE_DAYS) {
  if (!Number.isSafeInteger(count) || count < 1) return ''
  return `${clips(count)} that couldn't be sent waited more than ${days} days, so ${count === 1 ? 'it was' : 'they were'} removed from this browser.`
}

const some = (count) => Number.isSafeInteger(count) && count > 0

// Disconnect asks first, and says what happens to the clips waiting to be
// sent. With the pairing already gone, encrypted capture is off, so it only
// offers to clear them.
export function disconnectConfirmMessage(waiting, { paired = true } = {}) {
  if (!paired) return some(waiting) ? `Clear ${clips(waiting)} waiting to be sent? ${waiting === 1 ? 'It' : 'They'} will be removed from this browser.` : 'No clips are waiting to be sent.'
  const ask = 'Turn off encrypted capture in this browser?'
  return some(waiting) ? `${ask} ${clips(waiting)} waiting to be sent will be cleared.` : `${ask} No clips are waiting to be sent.`
}

export function disconnectActionLabel(waiting, { paired = true } = {}) {
  if (!paired) return 'Clear'
  return some(waiting) ? 'Disconnect and clear' : 'Disconnect'
}

// A sign-in code step started at another address than the one in Connection
// settings now (`known`), or one from an older build that recorded none: the
// code is not sent there.
export function codeElsewhereMessage(apiUrl, { known = true } = {}) {
  return known ? `Sign in again to use ${apiUrl}. The sign-in code was asked for by another address.` : `Sign in again to use ${apiUrl}.`
}

export function disconnectedMessage(cleared, { paired = true } = {}) {
  const what = some(cleared) ? `${clips(cleared)} waiting to be sent ${cleared === 1 ? 'was' : 'were'} cleared.` : ''
  if (!paired) return what || 'No clips are waiting to be sent.'
  return what ? `Encrypted capture is off in this browser. ${what}` : 'Encrypted capture is off in this browser.'
}

export function shouldStopPairingPoll(error, expiresAt, now = Date.now()) {
  if (Date.parse(expiresAt) <= now) return true
  return error?.status === 400 || error?.status === 403
}

export function chooseWorkspaceId(workspaces, savedId) {
  if (workspaces.some((workspace) => workspace.id === savedId)) return savedId
  return workspaces[0]?.id ?? savedId
}

// The web app lives on the API host with `api.` swapped for `app.`.
export function appUrl(apiUrl) {
  const url = new URL(apiUrl)
  if (url.hostname.startsWith('api.')) url.hostname = `app.${url.hostname.slice(4)}`
  url.pathname = '/'
  url.search = ''
  url.hash = ''
  return url.toString()
}

export function objectUrl(apiUrl, objectId) {
  return new URL(`object/${encodeURIComponent(objectId)}`, appUrl(apiUrl)).toString()
}

export function workspaceOptionLabel(workspace) {
  return workspace.e2eeEnabled === true ? `${workspace.name} · encrypted` : workspace.name
}

// One workspace picker for both paths: the signed-in user's workspaces by
// name, plus workspaces this browser is paired with for encrypted capture.
export function workspaceChoices({ sessionWorkspaces = [], authorizations = {}, typedId = '' }) {
  const choices = sessionWorkspaces.map((workspace) => ({ ...workspace, paired: Boolean(authorizations[workspace.id]?.captureKey) }))
  for (const id of Object.keys(authorizations)) {
    if (!choices.some((choice) => choice.id === id)) choices.push({ id, name: id, e2eeEnabled: true, paired: true })
  }
  if (typedId && !choices.some((choice) => choice.id === typedId)) choices.push({ id: typedId, name: typedId, e2eeEnabled: null, paired: false })
  return choices
}

// Which way a clip into this workspace goes. Mirrors the worker's choice in
// src/background.js: paired means sealed, otherwise quick only when the API
// confirmed the workspace is unencrypted.
export function capturePath({ choice, hasCredentials, signedIn }) {
  if (!choice) return 'none'
  if (choice.paired && hasCredentials) return 'encrypted'
  if (!signedIn) return 'none'
  return choice.e2eeEnabled === false ? 'quick' : 'blocked'
}

export function workspaceHint(path, choice) {
  if (path === 'encrypted') return 'End-to-end encrypted · trusted browser'
  if (path === 'blocked' && choice?.e2eeEnabled === true) return 'Encrypted workspace. Enable encrypted capture below to clip here.'
  if (path === 'blocked') return "Aurora didn't say whether this workspace is encrypted, so quick capture is off."
  return ''
}

// Published sign-in artwork, the same files the web app uses. Google and
// Microsoft keep their brand colours; Apple has black and white versions and
// GitHub is inverted, so those two follow the light or dark theme.
const PROVIDER_MARKS = {
  apple: [{ file: 'apple-sign-in-logo-black.png', theme: 'light' }, { file: 'apple-sign-in-logo-white.png', theme: 'dark' }],
  github: [{ file: 'github-invertocat.svg', theme: 'invert' }],
  google: [{ file: 'google-g-logo.png', theme: null }],
  microsoft: [{ file: 'microsoft-symbol.svg', theme: null }],
}

export function providerMarks(providerId) {
  return PROVIDER_MARKS[providerId] ?? []
}

// A worker that answers nothing at all predates this popup: Chrome re-reads an
// unpacked extension's popup from disk but keeps the old worker until Reload.
export function workspaceLoadProblem(response) {
  if (response === undefined) return { message: 'The clipper was updated. Press Reload on its card in Chrome to finish.', reload: true }
  return { message: `Couldn't load your workspaces: ${response?.error || 'unknown error'}`, reload: false }
}

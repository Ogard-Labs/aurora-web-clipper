import { DEFAULT_API_URL, normalizeApiUrl, requestEmailCode, sessionElsewhereMessage, sessionServes, signIn, verifyMfa } from './auth.js'
import { createClipperApi } from './clipperApi.js'
import { createClipperState, retryFitsPairing } from './clipperState.js'
import { listOAuthProviders, requestOAuthLinkEmail } from './oauth.js'
import { ensureHostPermission } from './permissions.js'
import { freshLastCapture } from './menus.js'
import { accountSessionRefused, appUrl as appUrlFor, capturePairingRefused, capturePath, chooseWorkspaceId, codeElsewhereMessage, disconnectActionLabel, disconnectConfirmMessage, disconnectedMessage, encryptedCaptureSuccessMessage, expiredRetriesMessage, objectUrl, pairedAgainMessage, pairingEndedMessage, providerMarks, shouldStopPairingPoll, workspaceChoices, workspaceHint, workspaceLoadProblem, workspaceOptionLabel } from './popupState.js'

const form = Object.fromEntries(['apiUrl','workspaceId','stateConnect','stateApprove','pairingCode','pairingExpiry','openAurora','cancelPairing','previewTitle','previewUrl','signedOutPanel','webSignIn','signedInAs','sessionAvatar','pairClipper','pairingStatus','email','password','signIn','signOut','signOutReady','mfaPanel','mfaHint','mfaMethod','mfaCode','verifyMfa','requestEmailCode','cancelMfa','status','retryNotice','clearRetries','retryCapture','oauthProviders','statusAction','intro','accountBar','pairCard','captureCard','workspaceSelect','workspaceHint','note','tags','duplicate','duplicateOpen'].map((id) => [id, document.querySelector(`#${id}`)]))

// The stored account session, only if it was issued by the AuroraCloud in
// Connection settings (takeSession below).
let currentSession = null
// A session is stored for another address: the person signs in again here.
let sessionElsewhere = false
let currentCredentials = null
// The AuroraCloud this browser is paired with (clipperSettings).
let pairedApiUrl = null
let authorizations = {}
let pendingMfa = null
let pendingPairing = null
let pendingRetries = []
let pairingTimer = null
let busy = false
let busyMessage = null
let oauthProviders = []
let statusActionHandler = null
let sessionWorkspaces = []
let workspacesLoaded = false
let currentPage = null
let duplicateId = null
const clipButtons = [...document.querySelectorAll('[data-mode]')]

function setStatus(message, kind = 'info') { busyMessage = null; form.status.replaceChildren(message); form.status.dataset.kind = kind; setStatusAction(null) }
function setBusyStatus(message, kind = 'info') { busyMessage = message; form.status.replaceChildren(spinner(), message); form.status.dataset.kind = kind; setStatusAction(null) }
function setStatusAction(label, handler) { statusActionHandler = label ? handler : null; form.statusAction.textContent = label || ''; setVisible(form.statusAction, Boolean(label)) }
function setPairingStatus(message, kind = 'info') { form.pairingStatus.textContent = message; form.pairingStatus.dataset.kind = kind }
function setVisible(element, visible) { element.classList.toggle('hidden', !visible) }
function setBusy(value) { busy = value; if (!value) busyMessage = null; render() }
function spinner() { const el = document.createElement('span'); el.className = 'spinner'; el.setAttribute('aria-hidden', 'true'); return el }
function avatarInitials(user) { const name = user?.displayName || user?.name || user?.email || ''; const match = name.match(/[A-Za-z0-9]/); return match ? match[0].toUpperCase() : 'A' }
function displayUser(user) { return user?.email || user?.displayName || user?.name || 'Aurora' }
function validSession(value) { return value && typeof value.accessToken === 'string' && typeof value.refreshToken === 'string' ? value : null }
// The session goes only to the AuroraCloud that issued it (sessionServes in
// auth.js), so a stored session counts here only if Connection settings point
// there. One for another address is kept, unused, until the person signs in
// again or sets that address back.
function takeSession(value) { const session = validSession(value); currentSession = session && sessionServes(session, form.apiUrl.value) ? session : null; sessionElsewhere = Boolean(session) && !currentSession; return currentSession }
function validCredentials(value) { return value && typeof value.clientId === 'string' && value.accessToken?.startsWith('aur_clip_a_') && value.refreshToken?.startsWith('aur_clip_r_') ? value : null }
function validAuthorizations(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {} }
function validPairing(value) { return value && typeof value.pairingCode === 'string' && typeof value.exchangeSecret === 'string' && typeof value.workspaceId === 'string' && Date.parse(value.expiresAt) > Date.now() ? value : null }
function generateId() { const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'; return Array.from(crypto.getRandomValues(new Uint8Array(15)), (byte) => alphabet[byte % alphabet.length]).join('') }
function randomSecret() { let binary = ''; for (const byte of crypto.getRandomValues(new Uint8Array(32))) binary += String.fromCharCode(byte); return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '') }

function currentChoice() { const id = form.workspaceId.value.trim(); return workspaceChoices({ sessionWorkspaces, authorizations, typedId: id }).find((choice) => choice.id === id) ?? null }
function currentPath() { return capturePath({ choice: currentChoice(), hasCredentials: Boolean(currentCredentials), signedIn: Boolean(currentSession?.accessToken && currentSession?.refreshToken) }) }

function render() {
  const signedIn = Boolean(currentSession?.accessToken && currentSession?.refreshToken)
  const paired = isPaired()
  const mfa = Boolean(pendingMfa?.mfaId)
  const path = currentPath()
  setVisible(form.intro, !signedIn && !paired)
  setVisible(form.accountBar, signedIn && !mfa)
  setVisible(form.stateConnect, (!signedIn && !paired && !pendingPairing) || mfa)
  setVisible(form.stateApprove, Boolean(pendingPairing) && !mfa)
  setVisible(form.captureCard, (signedIn || paired) && !mfa && !pendingPairing)
  setVisible(form.pairCard, signedIn && !mfa && !pendingPairing && !currentCredentials)
  setVisible(form.signedOutPanel, !signedIn && !mfa)
  setVisible(form.webSignIn, !busy && !sessionElsewhere && normalizeApiUrl(form.apiUrl.value) === DEFAULT_API_URL)
  setVisible(form.mfaPanel, mfa)
  setVisible(form.signOutReady, paired)
  // With the pairing gone (revoked, or the token refused) and nobody signed
  // in, the capture card is hidden; waiting clips can still be cleared here.
  setVisible(form.clearRetries, !paired && pendingRetries.length > 0 && !busy); form.clearRetries.disabled = busy
  form.signedInAs.textContent = displayUser(currentSession?.user)
  if (form.sessionAvatar) form.sessionAvatar.textContent = avatarInitials(currentSession?.user)
  if (busy && busyMessage) { form.status.replaceChildren(spinner(), busyMessage) }
  const canClip = !busy && !mfa && (path === 'quick' || path === 'encrypted')
  for (const button of clipButtons) button.disabled = !canClip || (button.dataset.mode === 'screenshot' && path !== 'quick')
  // Until the list arrives nothing is known about the workspace, so say nothing.
  form.workspaceHint.textContent = path === 'encrypted' || workspacesLoaded ? workspaceHint(path, currentChoice()) : ''; setVisible(form.workspaceHint, Boolean(form.workspaceHint.textContent))
  form.tags.disabled = busy || path === 'encrypted'; form.tags.placeholder = path === 'encrypted' ? "Tags aren't sealed yet" : 'Tags, comma separated'; form.note.disabled = busy
  setVisible(form.duplicate, Boolean(duplicateId) && path === 'quick')
  form.signIn.disabled = busy; form.oauthProviders.querySelectorAll('button').forEach((button) => { button.disabled = busy }); form.statusAction.disabled = busy; form.signOut.disabled = busy; form.signOutReady.disabled = busy
  form.pairClipper.disabled = busy || !signedIn || Boolean(currentCredentials)
  form.retryCapture.classList.toggle('hidden', !pendingRetries.length || busy); form.retryCapture.disabled = busy || !currentCredentials
  form.pairingCode.textContent = pendingPairing?.pairingCode || ''
  form.pairingExpiry.textContent = pendingPairing ? `Expires ${new Date(pendingPairing.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''
  form.openAurora.disabled = busy || !pendingPairing; form.cancelPairing.disabled = busy || !pendingPairing
  renderMfa()
}

function renderMfa() {
  if (!pendingMfa?.mfaId) return
  const methods = pendingMfa.methods?.length ? pendingMfa.methods : ['email_otp']
  form.mfaMethod.replaceChildren(...methods.map((method) => { const option = document.createElement('option'); option.value = method; option.textContent = method === 'totp' ? 'Authenticator app' : 'Email code'; return option }))
  form.mfaHint.textContent = methods.includes('totp') ? 'Enter your authenticator code, or request an email code.' : 'Enter the Aurora sign-in code sent to your email.'
  form.verifyMfa.disabled = busy; form.requestEmailCode.disabled = busy || !methods.includes('email_otp'); form.cancelMfa.disabled = busy
}

async function loadSettings() {
  const sync = await chrome.storage.sync.get({ apiUrl: DEFAULT_API_URL, workspaceId: '' })
  form.apiUrl.value = normalizeApiUrl(sync.apiUrl); form.workspaceId.value = sync.workspaceId
  const local = await chrome.storage.local.get({ session: null, clipperCredentials: null, clipperAuthorizations: {}, pendingClipperPairing: null, clipperSettings: null })
  takeSession(local.session); currentCredentials = validCredentials(local.clipperCredentials); authorizations = validAuthorizations(local.clipperAuthorizations); pendingPairing = validPairing(local.pendingClipperPairing); pairedApiUrl = local.clipperSettings?.apiUrl ?? null
  if (sessionElsewhere) showSessionElsewhere()
  // Shown at once from storage; the worker's expiry follows without holding up the popup.
  pendingRetries = await createClipperState({ storage: chrome.storage.local }).getPreparedCaptures()
  const stored = (await chrome.storage.session.get({ pendingMfa: null })).pendingMfa; if (stored?.mfaId && !currentSession) pendingMfa = stored
  populateWorkspacePicker(); render(); void loadRetries().then(render).catch(() => {}); void showLastCapture(); void previewPage().then(() => findDuplicate()); void loadOAuthProviders(); void loadWorkspaces(); if (pendingPairing) void pollPairing()
}

// A clip from the menu, the shortcut or a screenshot finished while the popup was closed.
async function showLastCapture() {
  const { lastCapture } = await chrome.storage.session.get({ lastCapture: null }); await chrome.storage.session.remove('lastCapture')
  try { const tab = await activeTabId(); if (tab) await chrome.action.setBadgeText({ tabId: tab, text: '' }) } catch { /* no tab */ }
  const last = freshLastCapture(lastCapture); if (!last || busy) return
  if (last.ok) showSaved(last.notice ? `${last.message} ${last.notice}` : last.message, last.objectId, last.apiUrl)
  else if (capturePairingRefused(last)) { await reloadCaptureState(); if (busy) return; render(); showPairingEnded(last, last.message) }
  else if (sessionElsewhere && isSessionElsewhereResult(last)) showSessionElsewhere('error')
  else setStatus(last.message, 'error')
}
async function activeTabId() { const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }); return tab?.id ?? null }

async function findDuplicate() {
  duplicateId = null; render(); if (!currentPage?.url || currentPath() !== 'quick') return
  try { const response = await chrome.runtime.sendMessage({ type: 'AURORA_FIND_CLIP', url: currentPage.url }); duplicateId = response?.ok ? response.objectId : null } catch { duplicateId = null }
  render()
}

// One button per provider this AuroraCloud server allows for this extension.
async function loadOAuthProviders() {
  try { oauthProviders = await listOAuthProviders({ apiUrl: normalizeApiUrl(form.apiUrl.value), extensionId: chrome.runtime.id }) } catch { oauthProviders = [] }
  form.oauthProviders.replaceChildren(...oauthProviders.map((provider) => { const button = document.createElement('button'); button.type = 'button'; button.className = 'secondary provider-btn'; button.dataset.provider = provider.id; const mark = document.createElement('span'); mark.className = 'provider-mark'; mark.setAttribute('aria-hidden', 'true'); mark.append(...providerMarks(provider.id).map(({ file, theme }) => { const image = document.createElement('img'); image.src = `../icons/providers/${file}`; image.alt = ''; if (theme) image.dataset.theme = theme; return image })); const label = `Continue with ${provider.name}`; button.setAttribute('aria-label', label); button.title = label; button.append(mark); button.disabled = busy; button.addEventListener('click', () => handleOAuthSignIn(provider.id)); return button }))
  setVisible(form.oauthProviders, oauthProviders.length > 0)
}

function providerName(id) { return oauthProviders.find((provider) => provider.id === id)?.name || id }

function showHandoff(handoff) {
  if (handoff.kind === 'no_account') { setStatus('There is no Aurora account for this email yet. Create one in Aurora, then sign in here.'); setStatusAction('Open Aurora', () => chrome.tabs.create({ url: appUrl() })); return }
  if (handoff.kind === 'verify_email') { setStatus(`Confirm your email first. Check ${handoff.email || 'your inbox'} for the Aurora message, then try again.`); setStatusAction('Open Aurora', () => chrome.tabs.create({ url: appUrl() })); return }
  setStatus(`This ${providerName(handoff.provider)} account is not linked to your Aurora account yet.`)
  setStatusAction('Email me a link', async () => { try { setBusy(true); setBusyStatus('Sending the link...'); await requestOAuthLinkEmail({ apiUrl: normalizeApiUrl(form.apiUrl.value), linkToken: handoff.linkToken }); setStatus(`Check ${handoff.email || 'your email'} for the link, then sign in again.`, 'success') } catch (error) { setStatus(error.message || String(error), 'error') } finally { setBusy(false) } })
}

async function handleOAuthSignIn(provider) {
  try { setBusy(true); setBusyStatus('Finish signing in in the new window...'); const settings = await readSettings(); const response = await chrome.runtime.sendMessage({ type: 'AURORA_OAUTH_SIGN_IN', provider, apiUrl: settings.apiUrl }); if (response?.ok) { takeSession((await chrome.storage.local.get({ session: null })).session); setStatus('Signed in to Aurora.', 'success'); void loadWorkspaces(); return } if (response?.cancelled) { setStatus(''); return } if (response?.mfa) { pendingMfa = (await chrome.storage.session.get({ pendingMfa: null })).pendingMfa; setStatus(''); render(); form.mfaCode.focus(); return } if (response?.handoff) { showHandoff(response.handoff); return } throw new Error(response?.error || 'Sign-in failed.') } catch (error) { setStatus(error.message || String(error), 'error') } finally { setBusy(false) }
}

// The worker lists the workspaces with the signed-in session, so the user needs no Workspace ID.
async function loadWorkspaces() {
  if (!currentSession) return
  const response = await chrome.runtime.sendMessage({ type: 'AURORA_LIST_WORKSPACES' }).catch((error) => ({ ok: false, error: error.message }))
  if (!response?.ok) {
    // The worker signed out if the refused session was still the one stored
    // (background.js); a sign-in made since stays.
    if (response?.status === 401) { if (!takeSession((await chrome.storage.local.get({ session: null })).session)) { forgetSession(); if (sessionElsewhere) showSessionElsewhere(); else setStatus(SESSION_ENDED, 'error') } return }
    const problem = workspaceLoadProblem(response); setStatus(problem.message, 'error'); if (problem.reload) setStatusAction('Open extensions page', () => chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` })); return
  }
  sessionWorkspaces = response.workspaces; workspacesLoaded = true
  const chosen = chooseWorkspaceId(sessionWorkspaces, form.workspaceId.value.trim())
  if (chosen !== form.workspaceId.value) { form.workspaceId.value = chosen; await chrome.storage.sync.set({ workspaceId: chosen }) }
  populateWorkspacePicker(); render(); void findDuplicate()
}

function populateWorkspacePicker() {
  const current = form.workspaceId.value.trim(); const choices = workspaceChoices({ sessionWorkspaces, authorizations, typedId: current })
  form.workspaceSelect.replaceChildren(...choices.map((choice) => { const option = document.createElement('option'); option.value = choice.id; option.textContent = choice.paired ? `${choice.name} · encrypted capture` : workspaceOptionLabel(choice); option.selected = choice.id === current; return option }))
  if (!current && choices[0]) form.workspaceId.value = choices[0].id
  form.workspaceSelect.disabled = choices.length < 2
}

async function readSettings(requireWorkspace = false) {
  const settings = { apiUrl: normalizeApiUrl(form.apiUrl.value), workspaceId: form.workspaceId.value.trim() }
  form.apiUrl.value = settings.apiUrl; form.workspaceId.value = settings.workspaceId
  const permissionGranted = await ensureHostPermission(settings.apiUrl, chrome.permissions)
  if (!permissionGranted) throw new Error(`Permission denied for ${settings.apiUrl}.`)
  await chrome.storage.sync.set(settings)
  if (requireWorkspace && !settings.workspaceId) throw new Error('Workspace ID is required.')
  return settings
}

async function previewPage() { try { const page = await captureActivePage(); currentPage = page; form.previewTitle.textContent = page.title || 'Current browser tab'; form.previewUrl.textContent = page.url || 'Ready to capture' } catch { form.previewUrl.textContent = 'Open a page to preview it here' } }
async function captureActivePage() { const response = await chrome.runtime.sendMessage({ type: 'AURORA_CAPTURE_ACTIVE_TAB' }); if (!response?.ok) throw new Error(response?.error || 'Could not inspect the current tab.'); return response.page }
async function saveSession(session) { takeSession(session); pendingMfa = null; await chrome.storage.session.remove('pendingMfa'); await chrome.storage.local.set({ session }); render(); void loadWorkspaces() }
const SESSION_ENDED = 'Your Aurora session has ended. Sign in again.'
function resetWorkspaces() { sessionWorkspaces = []; workspacesLoaded = false; duplicateId = null; populateWorkspacePicker() }
// Shows the person signed out here; what is stored is left as it is.
function forgetSession() { currentSession = null; resetWorkspaces(); render() }
async function clearSession() { forgetSession(); sessionElsewhere = false; pendingMfa = null; await chrome.storage.session.remove('pendingMfa'); await chrome.storage.local.remove('session'); render() }
// The sign-in stored for another address isn't shown as signed in, so it has
// its own way out here, as Sign out is for a sign-in in use.
// It removes only a sign-in that is still for another address, never one made
// since for the address shown.
function isSessionElsewhereResult(result) {
  if (result?.code === 'SESSION_ELSEWHERE') return true
  if (result?.code != null || result?.status != null || result?.credential != null) return false
  const text = result?.message ?? result?.error
  return text === sessionElsewhereMessage(form.apiUrl.value) || (typeof result?.apiUrl === 'string' && result.apiUrl.trim() !== '' && text === sessionElsewhereMessage(result.apiUrl))
}
function showSessionElsewhere(kind = 'info') { setStatus(sessionElsewhereMessage(form.apiUrl.value), kind); setStatusAction('Remove earlier sign-in', async () => { if (takeSession((await chrome.storage.local.get({ session: null })).session)) { setStatus(''); render(); return } await clearSession(); setStatus('The earlier sign-in was removed from this browser.', 'success') }) }

async function handleSignIn() {
  try { setBusy(true); setBusyStatus('Signing in...'); const settings = await readSettings(); const email = form.email.value.trim(); const password = form.password.value; if (!email || !password) throw new Error('Email and password are required.'); const result = await signIn({ apiUrl: settings.apiUrl, email, password }); form.password.value = ''; if (result.status === 'mfa_required') { pendingMfa = { ...result.challenge, apiUrl: settings.apiUrl }; render(); form.mfaCode.focus(); return } await saveSession(result.session); setStatus('Signed in to Aurora.', 'success') } catch (error) { setStatus(error.message || String(error), 'error') } finally { setBusy(false) }
}

// A code step goes only to the address that asked for it (`pendingMfa.apiUrl`).
// With another address in Connection settings, it ends here, before anything
// is saved or sent, and the person signs in again there.
function codeStepElsewhere() {
  const apiUrl = normalizeApiUrl(form.apiUrl.value)
  if (typeof pendingMfa?.apiUrl === 'string' && normalizeApiUrl(pendingMfa.apiUrl) === apiUrl) return false
  const known = typeof pendingMfa?.apiUrl === 'string'
  pendingMfa = null; form.mfaCode.value = ''; void chrome.storage.session.remove('pendingMfa').catch(() => {}); setStatus(codeElsewhereMessage(apiUrl, { known }), 'error'); render()
  return true
}

async function handleMfaEmail() { if (!pendingMfa?.mfaId || codeStepElsewhere()) return; try { setBusy(true); setBusyStatus('Sending email code...'); const settings = await readSettings(); pendingMfa = { ...pendingMfa, ...await requestEmailCode({ apiUrl: settings.apiUrl, email: pendingMfa.email || form.email.value.trim(), mfaId: pendingMfa.mfaId }) }; setStatus('Email code sent.', 'success') } catch (error) { setStatus(error.message || String(error), 'error') } finally { setBusy(false) } }
async function handleMfaVerify() { if (!pendingMfa?.mfaId || codeStepElsewhere()) return; try { setBusy(true); setBusyStatus('Verifying code...'); const settings = await readSettings(); const method = form.mfaMethod.value || pendingMfa.preferredMethod; if (method === 'email_otp' && !pendingMfa.otpId) pendingMfa = { ...pendingMfa, ...await requestEmailCode({ apiUrl: settings.apiUrl, email: pendingMfa.email || form.email.value.trim(), mfaId: pendingMfa.mfaId }) }; const session = await verifyMfa({ apiUrl: settings.apiUrl, mfaId: pendingMfa.mfaId, otpId: pendingMfa.otpId, method, code: form.mfaCode.value.trim() }); pendingMfa = null; form.mfaCode.value = ''; await saveSession(session); setStatus('Signed in to Aurora.', 'success') } catch (error) { setStatus(error.message || String(error), 'error') } finally { setBusy(false) } }

function appUrl() { return appUrlFor(form.apiUrl.value) }
// The pairing start uses the account session, which goes only to the
// AuroraCloud that issued it (startClipperPairing in clipperApi.js). If
// AuroraCloud refuses it, the worker refreshes the session once (and signs out
// if that is refused too, as the workspace list does), and the start is tried
// again.
async function startPairing(api, input) {
  const used = currentSession
  try { return await api.startClipperPairing({ ...input, session: used }) } catch (error) {
    if (!accountSessionRefused(error)) throw error
    const listed = await chrome.runtime.sendMessage({ type: 'AURORA_LIST_WORKSPACES' }).catch(() => null)
    const now = takeSession((await chrome.storage.local.get({ session: null })).session)
    if (accountSessionRefused(listed) && !now) { forgetSession(); throw new Error(SESSION_ENDED) }
    if (!now?.accessToken || now.accessToken === used.accessToken) throw error
    return api.startClipperPairing({ ...input, session: now })
  }
}

async function handlePair() {
  // One pairing at a time, and none while this browser is paired.
  if (pendingPairing || currentCredentials) return
  try { setBusy(true); const settings = await readSettings(true); if (!currentSession?.accessToken) throw new Error('Sign in before pairing this clipper.'); const saved = (await chrome.storage.local.get({ clipperSettings: {} })).clipperSettings || {}; const device = { deviceId: saved.deviceId || `clipper_${generateId()}`, deviceLabel: saved.deviceLabel || 'Aurora Web Clipper' }; const exchangeSecret = randomSecret(); const api = createClipperApi({ apiUrl: settings.apiUrl }); const pairing = await startPairing(api, { ...device, ...settings, exchangeSecret }); pendingPairing = { ...pairing, ...settings, ...device, exchangeSecret }; await chrome.storage.local.set({ pendingClipperPairing: pendingPairing, clipperSettings: { ...saved, ...device } }); setPairingStatus('Approve this browser in Aurora. Recovery phrases never enter the extension.'); render(); void pollPairing() } catch (error) { showPairingError(error) } finally { setBusy(false) }
}

// The pairing status line sits with the pairing code, which shows only while a
// pairing waits; a start that failed says why in the main status line.
function showPairingError(error) { const message = error.message || String(error); if (pendingPairing) setPairingStatus(message, 'error'); else setStatus(message, 'error') }

async function pollPairing() {
  if (!pendingPairing || pairingTimer) return
  const pairing = pendingPairing; const api = createClipperApi({ apiUrl: pairing.apiUrl })
  const poll = async () => { if (!pendingPairing || pairing.pairingCode !== pendingPairing.pairingCode) return; if (Date.parse(pairing.expiresAt) <= Date.now()) { pendingPairing = null; await chrome.storage.local.remove('pendingClipperPairing'); setPairingStatus('Pairing expired. Start again.', 'error'); render(); return } try { const exchange = await api.pollPairingExchange({ pairingCode: pairing.pairingCode, exchangeSecret: pairing.exchangeSecret }); if (exchange?.accessToken && exchange?.refreshToken && exchange.authorization && exchange.captureKey) { const state = createClipperState({ storage: chrome.storage.local }); currentCredentials = await state.completePairing({ apiUrl: pairing.apiUrl, deviceId: pairing.deviceId, deviceLabel: pairing.deviceLabel, ...exchange }); authorizations = { ...authorizations, [exchange.authorization.workspaceId]: { workspaceId: exchange.authorization.workspaceId, captureKey: exchange.captureKey, limits: exchange.limits } }; currentSession = null; pendingPairing = null; await chrome.storage.local.remove(['pendingClipperPairing', 'session']); populateWorkspacePicker(); setPairingStatus('Encrypted capture enabled.', 'success'); setStatus('Encrypted capture enabled.', 'success'); render(); return } } catch (error) { if (shouldStopPairingPoll(error, pairing.expiresAt)) { pendingPairing = null; await chrome.storage.local.remove('pendingClipperPairing'); setPairingStatus(error.message || 'Pairing was rejected.', 'error'); render(); return } } pairingTimer = setTimeout(() => { pairingTimer = null; void poll() }, 1000) }
  await poll()
}

// Capture runs in the background worker (src/capture.js). It may refresh the
// session or credentials in storage, so the popup reloads them afterwards.
async function reloadCaptureState() {
  const local = await chrome.storage.local.get({ session: null, clipperCredentials: null, clipperAuthorizations: {}, clipperSettings: null })
  takeSession(local.session); currentCredentials = validCredentials(local.clipperCredentials); authorizations = validAuthorizations(local.clipperAuthorizations); pairedApiUrl = local.clipperSettings?.apiUrl ?? null
  const expired = await loadRetries(); populateWorkspacePicker()
  return expired
}

// The worker drops retries past their time limit first and says how many it
// dropped since the popup last asked, so the popup says it once. A worker
// from before this popup (not reloaded yet) doesn't answer; then nothing is said.
async function loadRetries() {
  const response = await chrome.runtime.sendMessage({ type: 'AURORA_EXPIRE_RETRIES' }).catch(() => null)
  pendingRetries = await createClipperState({ storage: chrome.storage.local }).getPreparedCaptures()
  const dropped = response?.ok ? response.dropped : 0
  const message = expiredRetriesMessage(dropped)
  if (!message) return 0
  form.retryNotice.textContent = message; setVisible(form.retryNotice, true); void chrome.runtime.sendMessage({ type: 'AURORA_RETRIES_NOTICE_SHOWN', through: response.through }).catch(() => {})
  return dropped
}

function hideRetryNotice() { form.retryNotice.textContent = ''; setVisible(form.retryNotice, false) }

function isPaired() { return Boolean(currentCredentials && Object.keys(authorizations).length) }

// Disconnect (or, with no pairing, Clear waiting clips) asks first, saying how
// many waiting clips it will clear.
async function confirmDisconnect() {
  askToDisconnect((await createClipperState({ storage: chrome.storage.local }).getPreparedCaptures()).map((item) => item.context.captureId))
}

function askToDisconnect(captureIds) {
  const paired = isPaired()
  if (!paired && !captureIds.length) { setStatus(disconnectConfirmMessage(0, { paired })); pendingRetries = []; render(); return }
  setStatus(disconnectConfirmMessage(captureIds.length, { paired })); setStatusAction(disconnectActionLabel(captureIds.length, { paired }), () => disconnect(captureIds))
}

// The worker clears the credentials, the authorizations and every waiting
// retry with its key, one at a time with any clip it is saving, but only if
// as many clips wait as the person confirmed; otherwise it asks again. A
// worker from before this popup doesn't answer, so the popup clears them itself.
async function disconnect(expectedCaptureIds) {
  try {
    const paired = isPaired()
    setBusy(true); setBusyStatus(paired ? 'Disconnecting...' : 'Clearing...')
    let response = await chrome.runtime.sendMessage({ type: 'AURORA_DISCONNECT', expectedCaptureIds }).catch(() => undefined)
    if (response === undefined) response = { ok: true, ...await createClipperState({ storage: chrome.storage.local }).disconnect({ expectedCaptureIds }) }
    if (!response?.ok) throw new Error(response?.error || "Couldn't disconnect this browser.")
    if (!response.disconnected) { pendingRetries = await createClipperState({ storage: chrome.storage.local }).getPreparedCaptures(); setBusy(false); askToDisconnect(response.waiting); return }
    currentCredentials = null; authorizations = {}; pendingRetries = []; hideRetryNotice(); populateWorkspacePicker()
    setStatus(disconnectedMessage(response.cleared, { paired }), 'success')
  } catch (error) { setStatus(error.message || String(error), 'error') } finally { setBusy(false) }
}

// The worker has already removed the pairing (background.js); the account
// sign-in, if any, stays, and the popup offers to pair again. If the worker
// kept the pairing instead (this browser was paired again while the refused
// request was out), encrypted capture is still on, and the popup says so
// rather than AuroraCloud's refusal, which reads as if it were turned off.
// `refusal` is the worker's answer: `pairedAgain` when another pairing is
// stored now, and `waitingCaptureId`, the refused clip if it waits to be sent.
// Retry is suggested only for that clip, and only if the pairing now stored
// can send it (retryFitsPairing in clipperState.js); otherwise the person
// clips again. If the refused pairing is still stored (storage failed when
// the worker removed it), the popup shows the refusal (`message`); the next
// request is refused the same way and removes it then.
function showPairingEnded({ waitingCaptureId = null, pairedAgain = false } = {}, message = '') {
  const refused = waitingCaptureId ? pendingRetries.find((item) => item.context.captureId === waitingCaptureId) : null
  if (currentCredentials && pairedAgain) { setStatus(pairedAgainMessage({ waiting: Boolean(refused) && retryFitsPairing(refused.context, currentCredentials, pairedApiUrl) }), 'error'); return }
  if (currentCredentials) { setStatus(message || 'Capture failed.', 'error'); return }
  const waiting = Boolean(refused)
  const signedIn = Boolean(currentSession?.accessToken && currentSession?.refreshToken)
  setStatus(pairingEndedMessage({ signedIn, waiting }), 'error'); if (signedIn) setStatusAction('Pair again', () => { setStatus(''); return handlePair() })
}

// A new address in Connection settings. A session issued by another address
// is not used there, so the person is asked to sign in again; setting its
// address back uses it again. Any other address is saved with the next
// sign-in, clip or pairing (readSettings).
async function addressChanged() {
  const before = currentSession?.refreshToken ?? null
  takeSession((await chrome.storage.local.get({ session: null })).session)
  if ((currentSession?.refreshToken ?? null) === before) { if (sessionElsewhere) showSessionElsewhere(); render(); return }
  resetWorkspaces(); if (sessionElsewhere) showSessionElsewhere(); else setStatus(''); render()
  if (!currentSession) return
  // Back at the address that issued the session. The worker lists workspaces
  // for the saved address, so it is saved now (the person signed in there,
  // so this browser already allows it).
  form.apiUrl.value = normalizeApiUrl(form.apiUrl.value); await chrome.storage.sync.set({ apiUrl: form.apiUrl.value })
  void loadWorkspaces()
}

function showSaved(message, objectId, apiUrl = form.apiUrl.value) { setStatus(message, 'success'); if (objectId) setStatusAction('Open in Aurora', () => chrome.tabs.create({ url: objectUrl(apiUrl, objectId) })) }

async function retryCapture() {
  try { setBusy(true); setBusyStatus('Retrying encrypted capture...'); const response = await chrome.runtime.sendMessage({ type: 'AURORA_RETRY_CAPTURE' }); const expired = await reloadCaptureState(); if (capturePairingRefused(response)) { showPairingEnded(response, response.error); return } if (response?.code === 'CLIPPER_RETRY_EXPIRED' || response?.code === 'CLIPPER_RETRY_GONE') { setStatus(response.code === 'CLIPPER_RETRY_EXPIRED' && expired > 0 ? '' : response.error); return } if (!response?.ok) throw new Error(response?.error || 'Retry failed.'); if (!response.captureId) { setStatus('No clip is waiting to be sent.'); return } setStatus(encryptedCaptureSuccessMessage(), 'success') } catch (error) { setStatus(error.message || String(error), 'error') } finally { setBusy(false) }
}

async function clip(mode) {
  try {
    setBusy(true); setBusyStatus(mode === 'screenshot' ? 'Starting the screenshot...' : 'Saving to Aurora...'); await readSettings(true)
    const response = await chrome.runtime.sendMessage({ type: 'AURORA_CLIP', mode, note: form.note.value, tags: form.tags.value })
    if (response?.pending) { window.close(); return }
    await chrome.storage.session.remove('lastCapture'); await reloadCaptureState()
    // A 401 for the clipper's own capture token ends only its pairing; a 401
    // for the account session signs the person out. The worker says which
    // credential the refused request was made with, and has signed out if the
    // refused session was still the one stored (background.js).
    if (capturePairingRefused(response)) { showPairingEnded(response, response.error); return }
    if (!response?.ok) { if (accountSessionRefused(response) && !currentSession) forgetSession(); if (sessionElsewhere && isSessionElsewhereResult(response)) { forgetSession(); showSessionElsewhere('error'); return } throw new Error(response?.error || 'Capture failed.') }
    form.note.value = ''; form.tags.value = ''; if (response.path === 'quick') duplicateId = response.objectId
    const message = response.path === 'encrypted' ? encryptedCaptureSuccessMessage() : 'Saved to Aurora Inbox.'
    showSaved(response.notice ? `${message} ${response.notice}` : message, response.objectId)
  } catch (error) { setStatus(error.message || String(error), 'error') } finally { setBusy(false) }
}

form.signIn.addEventListener('click', handleSignIn); form.statusAction.addEventListener('click', () => statusActionHandler?.()); form.signOut.addEventListener('click', () => clearSession()); form.pairClipper.addEventListener('click', handlePair); form.requestEmailCode.addEventListener('click', handleMfaEmail); form.verifyMfa.addEventListener('click', handleMfaVerify); form.cancelMfa.addEventListener('click', () => { pendingMfa = null; form.mfaCode.value = ''; void chrome.storage.session.remove('pendingMfa'); render() }); for (const button of clipButtons) button.addEventListener('click', () => clip(button.dataset.mode)); form.duplicateOpen.addEventListener('click', () => chrome.tabs.create({ url: objectUrl(form.apiUrl.value, duplicateId) })); form.retryCapture.addEventListener('click', retryCapture); form.openAurora.addEventListener('click', () => chrome.tabs.create({ url: appUrl() })); form.cancelPairing.addEventListener('click', async () => { pendingPairing = null; if (pairingTimer) clearTimeout(pairingTimer); pairingTimer = null; await chrome.storage.local.remove('pendingClipperPairing'); render() }); form.signOutReady.addEventListener('click', () => { void confirmDisconnect().catch((error) => setStatus(error.message || String(error), 'error')) }); form.clearRetries.addEventListener('click', () => { void confirmDisconnect().catch((error) => setStatus(error.message || String(error), 'error')) }); form.workspaceSelect.addEventListener('change', () => { form.workspaceId.value = form.workspaceSelect.value; void chrome.storage.sync.set({ workspaceId: form.workspaceId.value }); render(); void findDuplicate() });
// A provider sign-in finishes in the background; pick up its session if the popup is still open.
form.apiUrl.addEventListener('change', () => { void addressChanged().catch((error) => setStatus(error.message || String(error), 'error')) })
chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && changes.session) { takeSession(changes.session.newValue); render() } if (area === 'session' && changes.pendingMfa) { pendingMfa = changes.pendingMfa.newValue?.mfaId ? changes.pendingMfa.newValue : null; render() } })
loadSettings().catch((error) => setStatus(error.message || String(error), 'error'))

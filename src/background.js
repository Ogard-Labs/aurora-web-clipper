import { DEFAULT_API_URL, SessionElsewhereError, listWorkspacesWithSession, normalizeApiUrl, sessionServes } from './auth.js'
import { CaptureBlockedError, NO_ARTICLE_NOTICE, RASTER_TYPES, checkWorkspace, cropImage, cropOverlay, encryptedCapture, endRefusedPairing, findExistingClip, imageBox, normalizeUrl, quickCapture, readArticle, readPage, requireSafeCaptureUrl, retryPreparedCapture } from './capture.js'
import { CLIP_PAGE_COMMAND, MENU_ITEMS, SUCCESS_BADGE_MS, badgeFor, requestFromMenu } from './menus.js'
import { OAuthCancelledError, runOAuthSignIn } from './oauth.js'
import { forgetClipperTokens } from './clipperApi.js'
import { RETRY_KEY, createClipperState, isPairing } from './clipperState.js'
import { accountSessionRefused, capturePairingRefused } from './popupState.js'
import { registerWebConnect } from './webConnect.js'

registerWebConnect()
const welcomeUrl = chrome.runtime.getURL('src/welcome.html')

// Every capture, from the popup, the right-click menu or the shortcut, runs
// through clip() below and reports with report().

// However a pairing ends (refused, Disconnect, the 403 cleanup),
// the replaced capture tokens this worker remembered go with it.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && 'clipperCredentials' in changes && !changes.clipperCredentials.newValue) forgetClipperTokens(changes.clipperCredentials.oldValue?.refreshToken ?? null)
})

// Waiting retries past their time limit are dropped by an hourly alarm that
// exists only while a clip waits, and also when the browser starts, after an
// install or update, before each clip and retry, and when the popup opens.
// Every change to them runs here, in this one worker, so they can't race each
// other (clipperState.js).
const EXPIRY_ALARM = 'aurora-retry-expiry'
const retryState = () => createClipperState({ storage: chrome.storage.local })

// Sets the alarm while a clip waits and clears it when none does. Runs one at
// a time, after every change to the waiting retries (below), so the last run
// always sees the list as it is now.
let expirySchedule = Promise.resolve()
function scheduleExpiry() {
  const run = expirySchedule.then(async () => {
    const waiting = (await retryState().getPreparedCaptures()).length
    if (!waiting) {
      await chrome.alarms.clear(EXPIRY_ALARM)
      return
    }
    if (!(await chrome.alarms.get(EXPIRY_ALARM))) await chrome.alarms.create(EXPIRY_ALARM, { periodInMinutes: 60 })
  })
  expirySchedule = run.catch(() => {})
  return run
}

// A clip that starts waiting has the alarm at once, before its send ends: a
// send on a stalled network can outlast this worker, which Chrome stops.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && RETRY_KEY in changes) void scheduleExpiry().catch(() => {})
})

// Chrome can lose an alarm (for example when the extension is turned off and
// on again), so each start of this worker sets it again if a clip waits.
void scheduleExpiry().catch(() => {})

async function expireRetries() {
  const dropped = await retryState().dropExpiredCaptures()
  await scheduleExpiry()
  return dropped
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === EXPIRY_ALARM) void expireRetries().catch(() => {})
})

chrome.runtime.onStartup.addListener(() => {
  void expireRetries().catch(() => {})
})

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') void chrome.tabs.create({ url: welcomeUrl }).catch(() => {})
  chrome.contextMenus.removeAll(() => {
    for (const item of MENU_ITEMS) chrome.contextMenus.create(item)
  })
  void expireRetries().catch(() => {})
})

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const request = requestFromMenu(info, tab)
  if (request) void runAndReport(request)
})

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === CLIP_PAGE_COMMAND && typeof tab?.id === 'number') void runAndReport({ mode: 'page', tabId: tab.id, windowId: tab.windowId })
})

// `credential` says which credential a refused request was made with (see
// ClipperApiError in clipperApi.js), so the popup never takes a refused
// capture token for a refused account session.
function errorResponse(error) {
  return { ok: false, error: error instanceof Error ? error.message : String(error), code: error?.code ?? null, status: error?.status ?? null, credential: error?.credential ?? null }
}

// AuroraCloud refused the clipper's own capture token (and a refresh failed,
// or the refreshed token was refused too), so the pairing has ended: its
// credentials and every workspace authorization made under them go. The
// refused request's own cleanup in capture.js has usually done this already.
// A request that had no access token at all never reached AuroraCloud, but it
// still ends the pairing here. The account session stays. A pairing that
// replaced the refused one while the request was out (paired again) stays
// too. It runs in the same queue as Disconnect and every other write of the
// pairing (clipperState.js). The answer says whether another pairing is stored
// now (`pairedAgain`), so the popup never takes a refused pairing it couldn't
// remove for a new one.
async function endPairingIfRefused(error) {
  if (!capturePairingRefused(error)) return {}
  try {
    await endRefusedPairing(retryState(), error)
  } catch {
    // Storage failed; the next request is refused the same way.
  }
  try {
    const { clipperCredentials } = await chrome.storage.local.get({ clipperCredentials: null })
    return { pairedAgain: Boolean(clipperCredentials) && !isPairing(clipperCredentials, error.pairingUsed) }
  } catch {
    return { pairedAgain: false }
  }
}

// AuroraCloud refused the account session, and refreshing it failed or gave a
// session refused too: the person is signed out, but only if that session is
// still the one stored. A sign-in made since, at this address or another,
// stays. The session goes only to the AuroraCloud that issued it (auth.js), so
// a 401 from any other address never reaches here with it. The answer says
// whether it signed out (`signedOut`).
async function endSessionIfRefused(error) {
  const used = error?.sessionUsed
  if (!accountSessionRefused(error) || !used?.refreshToken) return {}
  try {
    const { session } = await chrome.storage.local.get({ session: null })
    if (session?.refreshToken !== used.refreshToken || !sessionServes(session, used.apiUrl)) return {}
    await chrome.storage.local.remove('session')
    return { signedOut: true }
  } catch {
    // Storage failed; the next request is refused the same way.
    return {}
  }
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab?.id) throw new Error('No active tab found.')
  return tab
}

function target(tabId, frameId) {
  return frameId ? { tabId, frameIds: [frameId] } : { tabId }
}

async function readTab(tabId, frameId, options = {}) {
  const [result] = await chrome.scripting.executeScript({ target: target(tabId, frameId), func: readPage, args: [options] })
  return result?.result
}

async function readTabArticle(tabId, frameId) {
  await chrome.scripting.executeScript({ target: target(tabId, frameId), files: ['src/vendor/Readability.js'] })
  const [result] = await chrome.scripting.executeScript({ target: target(tabId, frameId), func: readArticle })
  return result?.result ?? null
}

async function screenshotBlob(windowId) {
  return (await fetch(await chrome.tabs.captureVisibleTab(windowId, { format: 'png' }))).blob()
}

// Clip image: the original file when the worker may fetch it, else the
// image's visible box from a screenshot of the tab.
async function grabImage({ tabId, frameId, windowId, srcUrl }) {
  try {
    const response = await fetch(srcUrl, { credentials: 'omit' })
    if (response.ok) {
      const blob = await response.blob()
      if (RASTER_TYPES.has(blob.type)) return blob
    }
  } catch { /* fall back to the visible box */ }
  const [result] = await chrome.scripting.executeScript({ target: target(tabId, frameId), func: imageBox, args: [srcUrl] })
  const found = result?.result
  if (!found) throw new Error("Couldn't find that image on the page.")
  return cropImage(await screenshotBlob(windowId), found.box, found.devicePixelRatio)
}

// The account session is used only where Connection settings point to the
// AuroraCloud that issued it (sessionServes in auth.js). Otherwise there is
// no session here, and `sessionElsewhere` says one is stored for another
// address, so the person is asked to sign in again.
async function loadContext() {
  const sync = await chrome.storage.sync.get({ apiUrl: DEFAULT_API_URL, workspaceId: '' })
  const apiUrl = normalizeApiUrl(sync.apiUrl)
  const { workspaceId } = sync
  const local = await chrome.storage.local.get({ session: null, clipperCredentials: null, clipperAuthorizations: {} })
  const credentials = local.clipperCredentials?.accessToken?.startsWith('aur_clip_a_') ? local.clipperCredentials : null
  const authorization = local.clipperAuthorizations?.[workspaceId]
  const stored = local.session?.accessToken ? local.session : null
  return {
    apiUrl,
    workspaceId,
    session: sessionServes(stored, apiUrl) ? stored : null,
    sessionElsewhere: Boolean(stored) && !sessionServes(stored, apiUrl),
    credentials,
    authorization: credentials && authorization?.captureKey ? authorization : null,
  }
}

// A refreshed session replaces only the session it was refreshed from
// (`replaced`), never a sign-in made since, at this address or another, nor a
// sign-out.
async function saveSession(session, replaced = null) {
  if (replaced) {
    const { session: stored } = await chrome.storage.local.get({ session: null })
    if (stored?.refreshToken !== replaced.refreshToken) return
  }
  await chrome.storage.local.set({ session })
}
const indexKey = (workspaceId) => `clipIndex:${workspaceId}`

async function rememberClip(workspaceId, url, objectId) {
  const key = indexKey(workspaceId)
  const { [key]: index } = await chrome.storage.session.get({ [key]: null })
  if (index) await chrome.storage.session.set({ [key]: { ...index, urls: { ...index.urls, [normalizeUrl(url)]: objectId } } })
}

async function save(context, request, page, image = null) {
  const { mode } = request
  const safeUrl = requireSafeCaptureUrl(page?.url, mode)
  const safePage = { ...page, url: safeUrl }
  if (context.authorization) {
    const result = await encryptedCapture({ storage: chrome.storage.local, apiUrl: context.apiUrl, credentials: context.credentials, authorization: context.authorization, workspaceId: context.workspaceId, mode, page: safePage, note: request.note, tags: request.tags, onWaiting: request.onWaiting })
    return { objectId: result.objectId, path: 'encrypted', notice: result.notice }
  }
  const result = await quickCapture({ apiUrl: context.apiUrl, session: context.session, workspaceId: context.workspaceId, mode, page: safePage, note: request.note, tags: request.tags, image, onSession: saveSession })
  await rememberClip(context.workspaceId, safeUrl, result.objectId)
  return { objectId: result.objectId, path: 'quick' }
}

async function clip(request) {
  await expireRetries().catch(() => {})
  const context = await loadContext()
  if (!context.workspaceId) throw new Error('Choose a workspace in the clipper first.')
  if (!context.authorization && !context.session) {
    if (context.credentials) throw new Error('Clipper authorization is stale. Pair this browser again in Aurora.')
    if (context.sessionElsewhere) throw new SessionElsewhereError(context.apiUrl)
    throw new Error('Sign in to the clipper first.')
  }
  if (request.mode === 'link') {
    if (!request.linkUrl) throw new Error('No link to clip.')
    requireSafeCaptureUrl(request.linkUrl, 'link')
  }
  const tab = typeof request.tabId === 'number' ? await chrome.tabs.get(request.tabId) : await activeTab()
  const frameId = request.frameId ?? 0
  const imageMode = request.mode === 'screenshot' || request.mode === 'image'
  if (imageMode && context.authorization) throw new CaptureBlockedError("Screenshots aren't available for encrypted workspaces yet.", 'IMAGE_ENCRYPTED')

  if (request.mode === 'screenshot') {
    const currentPage = await readTab(tab.id, 0)
    requireSafeCaptureUrl(currentPage?.url, 'screenshot')
    // Check before the user drags, then wait for the overlay's message.
    await checkWorkspace({ apiUrl: context.apiUrl, session: context.session, workspaceId: context.workspaceId, onSession: saveSession })
    await chrome.storage.session.set({ cropJob: { note: request.note ?? '', tags: request.tags ?? [], tabId: tab.id, windowId: tab.windowId, workspaceId: context.workspaceId, at: Date.now() } })
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: cropOverlay })
    return { pending: true }
  }

  let page = await readTab(tab.id, frameId, { linkUrl: request.linkUrl })
  let mode = request.mode
  let notice = null
  if (mode === 'link') {
    const safeLinkUrl = requireSafeCaptureUrl(request.linkUrl, 'link')
    page = { ...page, title: page.linkText || safeLinkUrl, url: safeLinkUrl, description: `Linked from ${page.title}`, selection: '', selectionNodes: [] }
  } else {
    const safePageUrl = requireSafeCaptureUrl(page?.url, mode)
    page = { ...page, url: safePageUrl }
  }
  if (mode === 'selection' && !page.selection?.trim()) {
    if (!request.selectionText?.trim()) throw new Error('Select text on the page before using Clip selection.')
    page = { ...page, selection: request.selectionText, selectionNodes: [] }
  }
  if (mode === 'article') {
    const article = await readTabArticle(tab.id, frameId)
    if (article) page = { ...page, article }
    else { mode = 'page'; notice = NO_ARTICLE_NOTICE }
  }
  const image = mode === 'image' ? await grabImage({ tabId: tab.id, frameId, windowId: tab.windowId, srcUrl: request.srcUrl }) : null
  const result = await save(context, { ...request, mode }, page, image)
  return { ...result, notice: result.notice ?? notice, tabId: tab.id }
}

async function finishCrop(message, sender) {
  const { cropJob } = await chrome.storage.session.get({ cropJob: null })
  if (!cropJob || sender.tab?.id !== cropJob.tabId) return
  await chrome.storage.session.remove('cropJob')
  if (message.type === 'AURORA_CROP_CANCELLED') return
  try {
    const context = await loadContext()
    if (context.workspaceId !== cropJob.workspaceId) throw new Error('The workspace changed during the screenshot. Try again.')
    if (!context.authorization && !context.session && context.sessionElsewhere) throw new SessionElsewhereError(context.apiUrl)
    if (context.authorization || !context.session) throw new CaptureBlockedError("Screenshots aren't available for encrypted workspaces yet.", 'IMAGE_ENCRYPTED')
    const image = await cropImage(await screenshotBlob(cropJob.windowId), message.box, message.devicePixelRatio)
    const page = await readTab(cropJob.tabId, 0)
    const result = await save(context, { mode: 'screenshot', note: cropJob.note, tags: cropJob.tags }, page, image)
    await report({ ok: true, ...result }, cropJob.tabId)
  } catch (error) {
    await report({ ...errorResponse(error), ...(await endSessionIfRefused(error)) }, cropJob.tabId)
  }
}

async function report(result, tabId) {
  const { apiUrl } = await chrome.storage.sync.get({ apiUrl: DEFAULT_API_URL })
  const message = result.ok ? (result.path === 'encrypted' ? 'Encrypted clip queued. It will appear after Aurora unlocks this workspace.' : 'Saved to Aurora Inbox.') : result.error
  await chrome.storage.session.set({ lastCapture: { ok: result.ok, message, notice: result.notice ?? null, objectId: result.objectId ?? null, apiUrl: normalizeApiUrl(apiUrl), code: result.code ?? null, status: result.status ?? null, credential: result.credential ?? null, waitingCaptureId: result.waitingCaptureId ?? null, pairedAgain: result.pairedAgain === true, at: Date.now() } })
  if (typeof tabId !== 'number') return
  const badge = badgeFor(result)
  await chrome.action.setBadgeBackgroundColor({ tabId, color: badge.color })
  await chrome.action.setBadgeText({ tabId, text: badge.text })
  if (result.ok) setTimeout(() => { void chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {}) }, SUCCESS_BADGE_MS)
}

// A failed clip says whether it waits to be sent (`waitingCaptureId`), so
// the popup suggests Retry pending capture only for a clip that does, and,
// when AuroraCloud refused the capture token, whether this browser was paired
// again meanwhile (`pairedAgain`).
async function runAndReport(request) {
  let response
  let waitingCaptureId = null
  try {
    response = { ok: true, ...(await clip({ ...request, onWaiting: (captureId) => { waitingCaptureId = captureId } })) }
  } catch (error) {
    response = { ...errorResponse(error), waitingCaptureId, ...(await endPairingIfRefused(error)), ...(await endSessionIfRefused(error)) }
  }
  if (!response.pending) await report(response, response.tabId ?? request.tabId).catch(() => {})
  return response
}

// The popup lists workspaces through here, so only the worker ever refreshes
// the session (see refreshSession in src/auth.js).
async function listWorkspaces() {
  const context = await loadContext()
  if (!context.session) return { workspaces: [] }
  const { workspaces } = await listWorkspacesWithSession({ apiUrl: context.apiUrl, session: context.session, onSession: saveSession })
  return { workspaces }
}

async function findClip(url) {
  const context = await loadContext()
  if (!context.session || context.authorization || !context.workspaceId || !url) return { objectId: null }
  const key = indexKey(context.workspaceId)
  const { [key]: index } = await chrome.storage.session.get({ [key]: null })
  const result = await findExistingClip({ apiUrl: context.apiUrl, session: context.session, workspaceId: context.workspaceId, url, index, onSession: saveSession })
  if (result.index && result.index !== index) await chrome.storage.session.set({ [key]: result.index })
  return { objectId: result.objectId, apiUrl: context.apiUrl }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false
  if (message?.type === 'AURORA_CROP_DONE' || message?.type === 'AURORA_CROP_CANCELLED') {
    void finishCrop(message, sender)
    return false
  }
  // The packaged welcome tab can list workspaces, like the popup. No
  // other tab (including an injected script) may use the account session.
  if (message?.type === 'AURORA_LIST_WORKSPACES' && (sender.tab === undefined || sender.url === welcomeUrl)) {
    listWorkspaces().then((result) => sendResponse({ ok: true, ...result }), async (error) => sendResponse({ ...errorResponse(error), ...(await endSessionIfRefused(error)) }))
    return true
  }
  // Everything else comes from the popup. The crop overlay above is the only
  // script the clipper puts into a page that sends messages, and a page's tab
  // may not ask the worker to clip, retry, clear waiting clips, or use the
  // account session.
  if (sender.tab !== undefined) return false
  if (message?.type === 'AURORA_CAPTURE_ACTIVE_TAB') {
    activeTab().then((tab) => readTab(tab.id, 0)).then((page) => sendResponse({ ok: true, page }), (error) => sendResponse(errorResponse(error)))
    return true
  }
  if (message?.type === 'AURORA_CLIP') {
    runAndReport({ mode: message.mode, note: message.note ?? '', tags: message.tags ?? [], tabId: message.tabId }).then(sendResponse)
    return true
  }
  if (message?.type === 'AURORA_FIND_CLIP') {
    findClip(message.url).then((result) => sendResponse({ ok: true, ...result }), (error) => sendResponse(errorResponse(error)))
    return true
  }
  // The popup asks when it opens and after each clip or retry: retries past
  // their time limit are dropped, and it says how many, once.
  if (message?.type === 'AURORA_EXPIRE_RETRIES') {
    expireRetries().then(() => retryState().peekDroppedCount())
      .then(({ count, through }) => sendResponse({ ok: true, dropped: count, through }), (error) => sendResponse(errorResponse(error)))
    return true
  }
  // The popup has shown that many; the next opening says only newer ones.
  if (message?.type === 'AURORA_RETRIES_NOTICE_SHOWN') {
    retryState().acknowledgeDroppedCount(message.through)
      .then(() => sendResponse({ ok: true }), (error) => sendResponse(errorResponse(error)))
    return true
  }
  // Clears only if the clips waiting are still the ones the person was told
  // about; otherwise the popup gets the clips waiting now and asks again.
  if (message?.type === 'AURORA_DISCONNECT') {
    retryState().disconnect({ expectedCaptureIds: message.expectedCaptureIds })
      .then((result) => sendResponse({ ok: true, ...result }), (error) => sendResponse(errorResponse(error)))
    return true
  }
  if (message?.type === 'AURORA_RETRY_CAPTURE') {
    let waitingCaptureId = null
    chrome.storage.local.get({ clipperCredentials: null })
      .then(({ clipperCredentials }) => retryPreparedCapture({ storage: chrome.storage.local, credentials: clipperCredentials, onWaiting: (captureId) => { waitingCaptureId = captureId } }))
      .then((result) => sendResponse({ ok: true, captureId: result?.captureId ?? null }), async (error) => {
        sendResponse({ ...errorResponse(error), waitingCaptureId, ...(await endPairingIfRefused(error)) })
      })
    return true
  }
  return false
})

let oauthSignInRunning = false

// The sign-in runs here, not in the popup: Chrome closes the popup as soon as
// the provider window takes focus. The popup reads the stored session when it
// opens again.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'AURORA_OAUTH_SIGN_IN' || sender.id !== chrome.runtime.id || sender.tab !== undefined) return false
  if (oauthSignInRunning) {
    sendResponse({ ok: false, error: 'A sign-in window is already open.' })
    return false
  }

  oauthSignInRunning = true
  runOAuthSignIn({ apiUrl: message.apiUrl, provider: message.provider, identity: chrome.identity })
    .then(async (result) => {
      if (result.status === 'mfa_required') {
        // Session storage is memory-only and cleared when the browser closes.
        // The code goes only to the address that asked for it (popup.js).
        await chrome.storage.session.set({ pendingMfa: { ...result.challenge, apiUrl: normalizeApiUrl(message.apiUrl) } })
        sendResponse({ ok: false, mfa: true })
        return
      }
      if (result.status === 'handoff') {
        sendResponse({ ok: false, handoff: result })
        return
      }
      await chrome.storage.local.set({ session: result.session })
      sendResponse({ ok: true })
    })
    .catch((error) => {
      sendResponse({
        ok: false,
        cancelled: error instanceof OAuthCancelledError,
        error: error instanceof Error ? error.message : String(error),
      })
    })
    .finally(() => {
      oauthSignInRunning = false
    })

  return true
})

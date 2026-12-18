import { DEFAULT_API_URL, normalizeApiUrl, sessionServes } from './auth.js'
import { workspaceOptionLabel } from './popupState.js'
import { connectWithAurora } from './webSignIn.js'

// A welcome tab can stay open while someone signs in, starts pairing or
// switches servers in the popup. Never replace that connection on return.
async function connection() {
  const { apiUrl, workspaceId } = await chrome.storage.sync.get({ apiUrl: DEFAULT_API_URL, workspaceId: '' })
  const { session, clipperCredentials, pendingClipperPairing } = await chrome.storage.local.get(['session', 'clipperCredentials', 'pendingClipperPairing'])
  const { pendingMfa } = await chrome.storage.session.get('pendingMfa')
  if (normalizeApiUrl(apiUrl) !== DEFAULT_API_URL || (session && !sessionServes(session, DEFAULT_API_URL))) {
    return { message: 'Your server is managed in the clipper’s Connection settings.' }
  }
  if (clipperCredentials) return { message: 'This browser is paired for encrypted capture.' }
  if (Date.parse(pendingClipperPairing?.expiresAt) > Date.now() || pendingMfa) {
    return { message: 'Finish the pending approval in the clipper.' }
  }
  return { session, workspaceId }
}

function nextStep(workspace) {
  if (!workspace) return 'Select an Inbox for your clips. You can change it later in the clipper.'
  if (workspace.e2eeEnabled === false) return 'Clips will go to this workspace’s Inbox.'
  if (workspace.e2eeEnabled !== true) return 'Aurora could not confirm encryption settings. Quick capture is off. Refresh the list or check the workspace in Aurora.'
  return 'In the clipper, select Enable encrypted capture. Unlock this workspace in Aurora, check the code and approve this browser. Reopen the clipper to finish. Never enter a recovery phrase in the clipper.'
}

export function startWelcome(signIn = connectWithAurora) {
  const { account, connect, alternative, workspace, guidance, error, refresh } = Object.fromEntries(
    ['account', 'connect', 'alternative', 'workspace', 'guidance', 'error', 'refresh'].map((id) => [id, document.querySelector(`#${id}`)]),
  )
  let revision = 0
  let options = []
  let waiting = false

  function showSelection(id) {
    const selected = options.find((item) => item.id === id)
    workspace.value = selected?.id ?? ''
    guidance.textContent = nextStep(selected)
    refresh.hidden = !selected || selected.e2eeEnabled !== null
  }

  async function render() {
    const current = ++revision
    workspace.hidden = refresh.hidden = connect.hidden = alternative.hidden = true
    options = []
    workspace.replaceChildren()
    guidance.textContent = 'After you sign in, pick the Inbox where you want to save clips.'
    const state = await connection()
    if (current !== revision) return
    if (state.message) {
      account.textContent = state.message
      guidance.textContent = 'Open Aurora Web Clipper from the Extensions menu to manage your workspace.'
      return
    }
    if (!state.session) {
      account.textContent = waiting ? 'Confirm in Aurora, then return to this tab.' : 'Use your account in this browser. Aurora will ask you to confirm access.'
      connect.hidden = alternative.hidden = false
      connect.disabled = waiting
      return
    }
    account.textContent = state.session.user?.email ? `Signed in as ${state.session.user.email}` : 'Signed in to Aurora.'
    guidance.textContent = 'Loading workspaces…'
    const result = await chrome.runtime.sendMessage({ type: 'AURORA_LIST_WORKSPACES' }).catch(() => null)
    if (current !== revision) return
    if (!result?.ok || !result.workspaces?.length) {
      guidance.textContent = result?.ok ? 'Create a cloud workspace in Aurora, then refresh this list.' : 'Could not load your workspaces. Check your connection and try again.'
      refresh.hidden = false
      return
    }
    options = result.workspaces
    for (const item of [{ id: '', name: 'Select a workspace' }, ...options]) {
      const option = document.createElement('option')
      option.value = item.id
      option.textContent = workspaceOptionLabel(item)
      option.disabled = !item.id
      workspace.append(option)
    }
    showSelection(state.workspaceId)
    workspace.hidden = false
  }

  function update() {
    error.textContent = ''
    return render().catch(() => { error.textContent = 'Could not read clipper settings. Reload this tab to try again.' })
  }

  connect.addEventListener('click', async () => {
    if (waiting || connect.hidden) return
    waiting = true
    connect.disabled = true
    error.textContent = ''
    account.textContent = 'Confirm in Aurora, then return to this tab.'
    try {
      await signIn({
        async saveSession(session) {
          const state = await connection()
          if (state.session || state.message) throw new Error('The clipper connection changed. Check it before trying again.')
          if (!session?.accessToken || !session.refreshToken || !sessionServes(session, DEFAULT_API_URL)) {
            throw new Error('Aurora could not confirm this sign-in. Try signing in from the clipper.')
          }
          await chrome.storage.local.set({ session })
        },
      })
    } catch (problem) {
      error.textContent = problem?.message || 'Sign-in failed. Try again or sign in from the clipper.'
    } finally {
      waiting = false
      if (!connect.hidden) {
        connect.disabled = false
        account.textContent = 'Confirm access in Aurora to continue.'
      }
    }
  })

  workspace.addEventListener('change', async () => {
    const selected = options.find((item) => item.id === workspace.value)
    if (!selected) return
    workspace.disabled = true
    try {
      await chrome.storage.sync.set({ workspaceId: selected.id })
    } catch {
      await update()
      error.textContent = 'Could not save this workspace. Please try again.'
    } finally {
      workspace.disabled = false
    }
  })

  refresh.addEventListener('click', update)
  chrome.storage.onChanged.addListener((changes, area) => {
    if ((area === 'local' && (changes.session || changes.clipperCredentials || changes.pendingClipperPairing))
      || (area === 'session' && changes.pendingMfa)
      || (area === 'sync' && (changes.apiUrl || (changes.workspaceId && !options.length)))) void update()
    else if (area === 'sync' && changes.workspaceId) showSelection(changes.workspaceId.newValue)
  })
  return update()
}

if (typeof document !== 'undefined') void startWelcome()

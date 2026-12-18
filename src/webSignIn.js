import { createVerifier, hashVerifier, OAuthCancelledError } from './oauth.js'
import { exchangeWebApproval } from './auth.js'

const origin = 'https://app.aurora.ink'

// Keep the verifier in this welcome page only. Accept approvals solely from
// the top frame of the tab we opened, never from a different Aurora tab.
export async function connectWithAurora({ runtime = chrome.runtime, tabs = chrome.tabs, fetchImpl = fetch, saveSession }) {
  const verifier = createVerifier()
  const challenge = await hashVerifier(verifier)
  const extensionId = runtime.id
  const tab = await tabs.create({ url: origin + '/?clipperConnect=' + extensionId })
  if (!Number.isInteger(tab?.id)) throw new OAuthCancelledError()
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(cancel, 5 * 60_000)
    function cleanup() {
      clearTimeout(timeout)
      tabs.onRemoved.removeListener(onRemoved)
      runtime.onMessageExternal.removeListener(onMessage)
    }
    function cancel() {
      cleanup()
      reject(new OAuthCancelledError())
    }
    function onRemoved(id) {
      if (id === tab.id) cancel()
    }
    function onMessage(message, sender, respond) {
      if (sender.origin !== origin || sender.frameId !== 0 || sender.tab?.id !== tab.id) return
      if (message?.type === 'aurora.clipper.challenge') {
        respond({ challenge })
        return
      }
      if (message?.challenge !== challenge) return
      if (message.type === 'aurora.clipper.cancel') {
        cancel()
        respond({ ok: true })
        return
      }
      if (message.type !== 'aurora.clipper.approve' || typeof message.code !== 'string' || !/^[\w-]{43}$/.test(message.code)) return
      cleanup()
      // Only confirm success in Aurora once the welcome tab has persisted the
      // session and checked that the connection did not change while waiting.
      exchangeWebApproval({ extensionId, verifier, code: message.code, fetchImpl }).then(saveSession).then(() => {
        resolve()
        respond({ ok: true })
      }, () => {
        reject(new Error('Aurora could not confirm this sign-in. Try again or sign in from the clipper.'))
        respond({ ok: false })
      })
      return true
    }
    runtime.onMessageExternal.addListener(onMessage)
    tabs.onRemoved.addListener(onRemoved)
  })
}

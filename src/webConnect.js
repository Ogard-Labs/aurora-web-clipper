const sites = new Set(['https://app.aurora.ink', 'https://app.auroradocs.eu', 'https://aurora.ink', 'https://auroradocs.eu'])

// The install hint is deliberately independent of sign-in and storage.
// Leave all other messages to the welcome tab with an active request.
export function registerWebConnect(runtime = chrome.runtime) {
  runtime.onMessageExternal.addListener((message, sender, respond) => {
    if (message?.type === 'aurora.clipper.status' && sender.frameId === 0 && sites.has(sender.origin)) {
      respond({ installed: true, version: runtime.getManifest().version })
    }
  })
}

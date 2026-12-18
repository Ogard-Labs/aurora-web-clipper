# Troubleshooting

## The extension will not load

- Extract the release archive before selecting **Load unpacked**.
- Select the folder that directly contains `manifest.json`.
- Confirm Developer mode is enabled at `chrome://extensions`.
- If the browser reports a manifest error, download a fresh release archive and
  extract it to a new folder.

## Sign-in fails

- Confirm the API URL is correct. The production service is
  `https://api.aurora.ink`.
- Confirm the email and password belong to an Aurora account, not an MCP
  integration. MCP tokens cannot sign in to the Web Clipper.
- If MFA is required, enter the current authenticator code or request an email
  code and check the account's inbox.
- For a self-hosted service, confirm the service is reachable from the browser
  and permits the extension's requests.
- If the clipper says to sign in again to use an API URL, the API URL in
  Connection settings is not the one you signed in at. The clipper sends your
  sign-in only to the address that issued it. Sign in again at the new address,
  or set the earlier address back. **Remove earlier sign-in** deletes the
  earlier sign-in from this browser. A sign-in saved by a clipper version from
  before it recorded the address is treated the same way, once.
- If the clipper says the sign-in code was asked for by another address, the
  API URL changed while it waited for your code. The code is sent only to the
  address that asked for it: sign in again.
- **Continue with Aurora** is for the default hosted service. If you closed
  the confirmation or the request expired, return to the welcome tab and
  try again. For a self-hosted account, sign in from the popup.
- If the provider buttons are missing, check that the administrator has
  enabled the provider and [allowed this build’s extension ID](../README.md#self-hosted-servers).
  Email and password sign-in still works.
- The provider window closed and nothing happened: the sign-in was cancelled.
  Select the button again.
- "Not linked to your Aurora account yet": select **Email me a link**, open the
  link from the email, then sign in with the provider again.

## Pairing or encrypted capture fails

- Sign in, choose **Enable encrypted capture**, and approve the displayed code
  in a trusted Aurora tab while the destination workspace is unlocked.
- Pairing codes expire after a short window. Cancel the old request and start a
  new pairing if approval is delayed.
- If the clipper says authorization is stale, disconnect it and pair again. A
  workspace administrator may have revoked this browser or rotated its capture
  key.
- If the clipper says Aurora no longer accepts this browser's encrypted
  capture, its own capture token was refused (revoked, or expired after a long
  time unused). Encrypted capture is turned off in this browser. If you are
  signed in to the clipper, that sign-in stays: select **Pair again**.
  Otherwise sign in and select **Enable encrypted capture**. Approve the new
  code in Aurora, then select **Retry pending capture** if a clip is waiting.
- If the clipper says this browser was paired again while a clip was on its
  way, the new pairing is in place and encrypted capture is still on. There is
  no need to disconnect: select **Retry pending capture** if the message says
  to; otherwise clip again.
- If the clipper says encrypted capture is paired with another API URL, the API
  URL in Connection settings was changed after pairing. The clipper sends its
  capture token only to the server it was paired with: set that URL again, or
  disconnect and pair with the new server. Disconnecting clears clips still
  waiting to be sent.
- If **Retry pending capture** says a clip was saved under an earlier pairing
  of this browser, it was saved for another Aurora account or another server.
  This pairing can't send it; it moves behind the other waiting clips and is
  removed after 7 days, or when you disconnect or clear waiting clips.
- A successful encrypted clip may briefly show as pending. It appears in Inbox
  after a trusted Aurora client unlocks and materializes the workspace.
- An encrypted clip that could not be sent waits for **Retry pending capture**
  for 7 days. After that the clipper removes it and says so once; clip the
  page again. Disconnecting also clears waiting clips. If this browser is no
  longer paired, **Clear waiting clips** clears them.

## A clip is not saved

- Confirm the Workspace ID belongs to an AuroraCloud or compatible self-hosted
  workspace that the signed-in account can access. Browser-only and Local
  folders workspaces are unsupported.
- Re-pair the clipper if its scoped authorization is no longer valid. Direct
  session capture remains available for non-E2EE workspaces.
- Keep the source page active until the success or error message appears.
- Browser settings pages, extension pages, web-store pages, and other protected
  URLs may block extension scripts. Try a normal `https://` page.
- To clip a selection, highlight the content before opening the extension.

## Settings or sign-in state changed

The API URL and Workspace ID use `chrome.storage.sync`, while the Aurora
session uses `chrome.storage.local`. Browser profile changes, extension sync
settings, clearing site/extension data, or reinstalling the extension can
therefore affect them differently.

## Request support

For reproducible non-sensitive defects, open a GitHub issue and include the Web
Clipper version, browser version, expected result, observed result, and sanitized
reproduction steps. Never include credentials, MFA codes, session values,
workspace contents, or production user data.

Report suspected security vulnerabilities privately according to
[SECURITY.md](../SECURITY.md).

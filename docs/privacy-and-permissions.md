# Privacy and permissions

Aurora Web Clipper captures content only when you choose a capture action: in
the popup, in the right-click menu, or with the keyboard shortcut
(Alt+Shift+S by default). It does not run continuous page collection and does
not include telemetry or analytics.

## Browser permissions

| Permission | Why it is required |
| --- | --- |
| `alarms` | While an encrypted clip waits to be retried, checks once an hour whether it has waited 7 days, so it is removed even if nobody uses the clipper. There is no alarm when nothing waits. |
| `activeTab` | Gives temporary access to the active page after you open the popup, choose a right-click menu item, or press the shortcut. Screenshots use the same access. |
| `contextMenus` | Adds Clip page, Clip selection, Clip link and Clip image to the right-click menu. |
| `scripting` | Runs the clipper's scripts in that page: the page reader (title, URL, description, selection, link text), the screenshot crop overlay, and, for Clip article, the bundled Mozilla Readability. |
| `identity` | Opens the Google sign-in window when you choose **Continue with Google**. The provider returns to AuroraCloud, which hands a one-time code back to this extension; the extension never sees your provider password. |
| `storage` | Stores connection settings and the signed-in extension session in browser-managed extension storage. |
| `host_permissions` | Allows network requests to the default AuroraCloud API (`https://api.aurora.ink`), the coexisting legacy host (`https://api.auroradocs.eu`), and local development servers (`http://localhost`, `http://127.0.0.1`). Page capture uses `activeTab` and `scripting`, not broad host access. |
| `optional_host_permissions` | Declares that the extension may request access to a user-configured HTTPS self-hosted API origin at runtime. The user must grant this access before the clipper can talk to that origin. Non-localhost HTTP origins are not supported — use HTTPS for any self-hosted API. |

The `activeTab` and `scripting` permissions inspect only the active page in
response to a user-invoked clip action. The extension does not inspect other
tabs in the background. Browser-protected pages may reject capture even when
the active tab permission is granted.

## Connecting from Aurora

The hosted Aurora sites and web apps (`aurora.ink`, `auroradocs.eu` and the
`app.` subdomains of those two domains) can ask whether the clipper is
installed and read its version. The installation check does not disclose an
account or workspace.
Choosing **Continue with Aurora** opens Aurora for confirmation and creates a
separate sign-in for the clipper. The web app keeps its own sign-in. Opening
the welcome tab alone does not grant access or capture a page.

## Data stored in the browser

- `chrome.storage.sync` stores the API URL and Workspace ID so those connection
  settings can follow the browser profile where extension sync is enabled.
- `chrome.storage.local` stores the interactive session while you are signed in
  to the clipper (completing a pairing removes it), with the API URL that
  issued it. The session is sent only to that API URL. If the API URL in
  Connection settings changes, the clipper asks you to sign in again there and
  never sends the earlier session to the new address; it stays unused in the
  browser until you sign in again, set the earlier address back, or select
  **Remove earlier sign-in**. A 401 from any other address signs nobody out. A
  sign-in code is sent only to the address that asked for it. The storage also holds the scoped clipper
  credentials, authorization metadata, and encrypted retry envelopes of
  encrypted capture. The capture token is sent only to the AuroraCloud this
  browser was paired with, even if the API URL in Connection settings changes.
  A clip waiting to be sent is also kept as a copy encrypted with a key stored
  beside it in this browser, so anyone who can read this browser profile's
  extension storage could open it. A waiting clip and its copy are removed
  once it is sent or cleared, or within an hour after it has waited 7 days (or
  when the browser next starts, if it was closed then); the key is removed when
  no clip is left waiting. The popup says how many clips were removed because
  they waited too long, once.
- The email and password entered during sign-in are sent to the configured API
  for authentication; they are not saved in extension storage.

The clipper's interactive browser session is separate from Aurora MCP
authentication. MCP tokens are not used by the Web Clipper.

## Data sent when clipping

When you clip, the extension reads the active page's title, URL, description
and current selection, and, depending on the action, the article text, the
link you right-clicked, the image you right-clicked, or the part of the
visible page you dragged a box around. A note and tags you type are sent too.

Quick capture (a signed-in session without encrypted capture) writes the clip
as ordinary Aurora data. It runs only when AuroraCloud confirms that the chosen
workspace is not end-to-end encrypted; otherwise the clipper sends nothing and
asks you to enable encrypted capture. Screenshots, images and tags are only
sent to such unencrypted workspaces. When the popup opens on an unencrypted
workspace, it asks AuroraCloud for the source links already saved there, so it
can say **Already in Aurora**; that list stays in browser session memory for
five minutes.
 For an encrypted
workspace it seals the capture with the workspace capture public key and sends
only the capture ID, generation, and opaque envelope to the configured API.
When the workspace capture key has an ML-KEM-768 half, the clipper seals to
both that key and the X25519 key (envelope version 2). When the capture key
has no ML-KEM-768 half, it seals to the X25519 key alone (version 1). A
waiting retry sealed to the X25519 key alone, for example by an older clipper
build, is sealed again to both keys before it is sent when the capture key it
was sealed for has an ML-KEM-768 half; if that fails, it is sent as it was
stored.
The API cannot decrypt or materialize the clip until a trusted unlocked
Aurora client does so. Selection capture may include basic HTML formatting
and resolved links from the selected content.

Review the active page and selection before clipping confidential information.
A self-hosted API URL is controlled by its operator, whose privacy and retention
terms apply to data sent there.

## Sign-out, uninstall, and server data

- **Sign out** deletes the interactive Aurora session from
  `chrome.storage.local`; it does not revoke an existing scoped pairing.
  **Remove earlier sign-in** does the same for a session stored for an earlier
  API URL.
- When AuroraCloud refuses the clipper's own capture token, and refreshing it
  fails, isn't possible, or gives a token that is refused too, the clipper
  removes its scoped credentials and workspace authorizations from this
  browser and offers to pair again. A refused capture token never signs the
  clipper out of Aurora; a refused account session does, but only the session
  that was refused, and only by the API URL that issued it. The interactive
  Aurora session, if there is one, stays. Clips still waiting to be sent stay
  too, so Retry pending capture can send them after pairing again with the
  same account; **Clear waiting clips** removes them.
- **Disconnect** removes scoped clipper credentials, workspace authorizations,
  every clip still waiting to be sent, and the browser-local key those clips
  were encrypted with. It asks first and says how many waiting clips it will
  clear. A cleared clip is not sent again, but one whose upload had already
  started when you confirmed can still arrive, since a request on its way
  can't be called back. The interactive session, if any, stays, and so do the
  connection settings and this browser's random device ID and label
  (`clipperSettings`), which a later pairing reuses. An administrator can also
  revoke the clipper in Aurora.
- **Clear waiting clips** shows instead when clips wait but this browser is no
  longer paired (for example after the pairing was revoked). It clears those
  clips and their key the same way.
- **Uninstall** removes the extension and clears its `chrome.storage.local`
  data from that browser profile, including the session. Because connection
  settings use browser sync, they may already exist in another synced browser
  profile; remove the extension there as well if needed.
- Neither action deletes clips already stored in Aurora. Manage those
  records and account data through Aurora or the relevant workspace
  administrator.

Aurora Web Clipper contains no telemetry, analytics, advertising SDK, or
background browsing-history collection.

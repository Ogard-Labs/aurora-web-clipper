# Aurora Web Clipper

Aurora Web Clipper is a Manifest V3 browser extension that saves the active
page or selected content to the Inbox of an AuroraCloud workspace.

For an end-to-end installation walkthrough, use the dedicated
[Setup guide](docs/setup.md).

## Requirements

- A Chromium-based browser that supports Manifest V3 extensions
- An AuroraCloud or compatible self-hosted workspace
- An Aurora account with access to that workspace

Browser-only workspaces and Local folders workspaces are not supported because
the extension must send clips to an AuroraCloud-compatible API.

## Install from a release

1. Download the latest published Aurora Web Clipper ZIP from the
   [Aurora download page](https://aurora.ink/download.html) or the
   [public releases page](https://github.com/Ogard-Labs/aurora-web-clipper/releases),
   then extract it to a folder you will keep on your computer.
2. Open `chrome://extensions`.
3. Enable **Developer mode**.
4. Select **Load unpacked** and choose the extracted extension folder (the
   folder containing `manifest.json`).
5. Pin Aurora Web Clipper from the browser's Extensions menu if you want it
   visible in the toolbar.

Do not delete or move the extracted folder while the extension is installed.

Release artifacts are published to GitHub Releases first, then mirrored to the
Aurora downloads host. See [release mirror operations](docs/release-mirror.md)
for the protected workflow and required deployment setup.

## Connect Aurora

A new install opens **Save your first clip**. For the default AuroraCloud,
select **Continue with Aurora** and confirm access in Aurora. Return to the
welcome tab, select your workspace and follow the instructions for your
first clip. To reopen the guide while signed out, select **Continue with Aurora
in this browser** in the popup. Updating the extension skips this guide.

For email, a provider or a self-hosted server, use the popup directly.

1. Open the extension popup.
2. Keep the production API URL, `https://api.aurora.ink`, or enter the URL
   supplied by your self-hosted administrator. Self-hosted APIs must use HTTPS;
   `http://localhost` and `http://127.0.0.1` are allowed for local development.
3. Enter your Aurora email and password, then select **Sign in securely**. Or
   select **Continue with Google**, **GitHub**, **Apple** or **Microsoft** if
   you sign in to Aurora that way. The provider opens in its own window and
   returns to AuroraCloud, which hands a one-time code back to this extension.
   The buttons appear only when the server allows this extension (see
   [Self-hosted servers](#self-hosted-servers)).
4. If prompted for MFA, use your authenticator code or request and enter an
   email code. Apple, and Microsoft when it reports MFA, may skip this step.
5. After you sign in, the popup lists your workspaces and picks one. To use a
   workspace you can't see there, enter its **Workspace ID** under
   **Connection settings** (Aurora shows it in **Settings → Workspace**).
6. For an encrypted workspace, select **Enable encrypted capture**, open Aurora
   in a trusted tab, and approve the one-time pairing code for the unlocked
   workspace.

Pairing exchanges the interactive session for a scoped clipper credential. The
extension then encrypts captures locally and sends only opaque envelopes to the
API. After pairing, clipping continues while Aurora and the desktop app are
closed. The interactive session is removed after the exchange; scoped
credentials and the selected workspace key metadata stay in
`chrome.storage.local`.
MCP tokens are not used by the Web Clipper and should not be pasted into it.

If a provider sign-in cannot finish in the extension, the popup says why: no
Aurora account exists for that email yet, the provider is not linked to the
Aurora account (choose **Email me a link**), or the email address is not
confirmed yet.

See [Privacy and permissions](docs/privacy-and-permissions.md) for the complete
storage, page-access, and deletion behavior.

### Self-hosted servers

Provider sign-in requires the server to allow the installed extension in
`AURORA_AUTH_CLIPPER_EXTENSION_IDS`. The unpacked ZIP uses
`aknfkfnafcppbgknjbibgpcgfhlpgcme`, and the Chrome Web Store build uses
`agfidojlkkmgmkfecfbbdnhjebbnnbjb`. The providers need no extra redirect URI.
Email and password sign-in also works without this configuration.

## Capture content

Open the page you want to save, select the extension, pick the workspace, add a
note or tags if you like, and choose:

- **Clip page** to create an Inbox bookmark with the page title, URL, and
  description.
- **Clip selection** to create an Inbox page containing the selected text as a
  quote. Basic formatting, links, and ordered or unordered lists are
  preserved; relative links are resolved against the source page.
- **Clip article** to save the readable text of an article, found by the
  bundled Mozilla Readability. If no article is found, the link is saved.
- **Screenshot** to drag a box on the page and save that part as an image.
  Press Esc to cancel.

After a save, **Open in Aurora** opens the new item. If the page is already in
the workspace, the popup says **Already in Aurora**.

Without opening the popup, right-click a page, a selection, a link or an image
and choose **Clip … to Aurora**, or press **Alt+Shift+S** to clip the page.
Change the shortcut in `chrome://extensions/shortcuts`. The toolbar icon shows
✓ when the clip is saved and ! when it is not; open the popup to see why.

Screenshots, images and tags work only in workspaces that are not end-to-end
encrypted. For an encrypted workspace, select **Enable encrypted capture**: the
clipper then seals page, selection, article and link clips on this device.
Quick capture never writes readable data to an encrypted workspace.

Encrypted captures are held in a server-side opaque pending inbox until a
trusted Aurora client unlocks the workspace. When the workspace capture key
has an ML-KEM-768 half, each capture is sealed to both that key and the
X25519 key (envelope version 2). A capture key without an ML-KEM-768 half
gets the X25519-only envelope (version 1). A retry uses the same capture ID,
so a timeout cannot create duplicate clips. If the workspace capture key
rotates, the locally sealed retry is re-encrypted after the client refreshes
its authorization. A waiting retry sealed to the X25519 key alone, for
example by an older clipper build, is re-encrypted to both keys before it is
sent when the capture key it was sealed for has an ML-KEM-768 half; if that
fails, it is sent as it was stored.

A clip that could not be sent waits in this browser for 7 days. Within an
hour after that (or when the browser next starts, if it was closed), it is
removed together with its locally encrypted copy, and the popup says how many
clips were removed the next time it opens. **Disconnect** asks first and says
how many waiting clips it will clear. With no pairing left, **Clear waiting
clips** clears them.

The `activeTab` and `scripting` permissions allow inspection only after you
invoke the clipper on the active page. Some browser-managed pages, extension
pages, and protected store pages cannot be captured.

## Update

1. Download and extract the new release to a stable folder.
2. Open `chrome://extensions`.
3. To preserve the existing local session, replace the files in the currently
   loaded folder and select **Reload** on the extension card.
4. Alternatively, remove the existing entry and use **Load unpacked** with the
   new folder. Removal deletes the local session, so sign in again and complete
   MFA again if prompted.
5. Open the popup and confirm the API URL, Workspace ID, and sign-in state.

**Updating from 0.2.x:** the first release with provider sign-in adds a
manifest `key`, which gives the extension a fixed ID. The browser treats it as
a new extension once, so sign in and pair again. The old entry under
**Authorized clippers** in Aurora is no longer used and can be revoked. Later
updates keep the session as before, except the first release that records
which API URL issued the sign-in: it asks you to sign in once more, because
the clipper sends a sign-in only to the address that issued it.

## Sign out or uninstall

Select **Sign out** in the popup to delete the locally stored Aurora session.
If the popup asks you to sign in again because the API URL changed, select
**Remove earlier sign-in** to delete the session stored for the earlier
address.
The API URL and Workspace ID remain so the extension can be reconnected easily.
Removing the extension deletes its local session from that browser profile.
Connection settings use browser sync and may exist in another synced profile;
remove the extension there as well if needed. Clips already saved in Aurora
are not deleted.

## Support and security

For setup and capture failures, see [Troubleshooting](docs/troubleshooting.md).
For reproducible non-sensitive defects, open a GitHub issue. Do not put account
details, credentials, session values, workspace contents, or production user
data in an issue.

Report suspected vulnerabilities privately as described in
[SECURITY.md](SECURITY.md). Please do not open a public issue for a security
report.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md) before submitting a change.

## License

Licensed under the Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

The default API is `https://api.aurora.ink`. The previous
`https://api.auroradocs.eu` hostname remains supported, including existing saved
connection settings. This rebrand keeps the extension identity, archive names,
local sessions, and encrypted capture protocol unchanged.

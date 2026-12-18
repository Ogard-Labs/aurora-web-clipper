import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

test('release workflow publishes both unpacked and store ZIPs and guards legacy SSH mirror', async () => {
  const workflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')

  assert.match(workflow, /workflow_dispatch:/)
  assert.match(workflow, /ASSET_NAME="auroradocs-web-clipper-\$\{PACKAGE_VERSION\}\.zip"/)
  assert.match(workflow, /STORE_ASSET_NAME="auroradocs-web-clipper-\$\{PACKAGE_VERSION\}-chrome-web-store\.zip"/)
  assert.match(workflow, /pnpm package:store/)
  assert.match(workflow, /Store ZIP manifest\.json must not include key/)
  assert.match(workflow, /gh release create "\$TAG_NAME" "\$ASSET_PATH" "\$STORE_ASSET_PATH" --generate-notes/)
  assert.match(workflow, /mirror-downloads:/)
  assert.match(workflow, /LEGACY_SSH_MIRROR_ENABLED == 'true'/)
  assert.match(workflow, /environment:\s*\n\s+name: production/)
  assert.match(workflow, /AURORA_DOWNLOADS_SSH_PRIVATE_KEY/)
  assert.match(workflow, /AURORA_DOWNLOADS_KNOWN_HOSTS/)
  assert.match(workflow, /gh release download "\$TAG_NAME" --repo "\$GITHUB_REPOSITORY" --pattern "\$ASSET_NAME"/)
  assert.match(workflow, /sha256sum --check/)
  assert.match(workflow, /\/var\/www\/auroradocs-downloads\/web-clipper/)
  assert.match(workflow, /tr -d '\\r'/)
  assert.match(workflow, /if \[ -e "\$release_dir" \]; then/)
  assert.match(workflow, /sha256sum "\$release_dir\/\$asset"/)
})

test('release workflow publishes to Chrome Web Store via OIDC and API v2 and dispatches mirror updates', async () => {
  const workflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')

  assert.match(workflow, /publish-chrome-web-store:/)
  assert.match(workflow, /environment:\s*\n\s+name: chrome-web-store/)
  assert.match(workflow, /id-token: write/)
  assert.match(workflow, /CWS_ENABLED: \$\{\{ vars\.CWS_ENABLED \}\}/)
  assert.match(workflow, /google-github-actions\/auth@[0-9a-f]{40}/)
  assert.match(workflow, /https:\/\/www\.googleapis\.com\/auth\/chromewebstore/)
  assert.match(workflow, /node scripts\/publish-chrome-web-store\.mjs "release\/\$\{STORE_ASSET_NAME\}"/)
  assert.match(workflow, /notify-mirror:/)
  assert.match(workflow, /repos\/Ogard-Labs\/auroradocs\/dispatches/)
  assert.match(workflow, /event_type=public-integration-released/)
})

test('release workflow writes and verifies aurora.ink download links', async () => {
  const workflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')

  assert.match(workflow, /url: https:\/\/downloads\.aurora\.ink\/web-clipper\/latest\.json/)
  assert.match(workflow, /url: `https:\/\/downloads\.aurora\.ink\/web-clipper\/releases\/v\$\{process\.env\.RELEASE_VERSION\}\//)
  assert.match(workflow, /LATEST_URL=https:\/\/downloads\.aurora\.ink\/web-clipper\/latest\.json/)
  assert.doesNotMatch(workflow, /downloads\.auroradocs\.eu/)
})

test('CI packages the Chrome Web Store ZIP alongside the unpacked release ZIP', async () => {
  const ci = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')

  assert.match(ci, /pnpm check && pnpm package:store/)
  assert.match(ci, /STORE_ASSET_NAME="auroradocs-web-clipper-\$\{PACKAGE_VERSION\}-chrome-web-store\.zip"/)
})

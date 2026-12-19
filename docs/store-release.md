# Chrome Web Store deployment & auto-update pipeline

Browser auto-updates for Chromium browsers (Chrome, Edge, Brave, Arc, Vivaldi)
require publishing the extension on the **Chrome Web Store**. Once a user
installs it from the store, the browser fetches updates after publication.

Tagging a release (`vX.Y.Z`) runs [`.github/workflows/release.yml`](../.github/workflows/release.yml):

1. **`release`** — verifies `v<package.json version>` matches the tag, runs
   `pnpm check` and `pnpm package:store`, confirms the store ZIP omits
   `manifest.key`, and creates (or completes) the GitHub Release with both:
   - `auroradocs-web-clipper-X.Y.Z.zip` (unpacked ZIP with fixed `key`)
   - `auroradocs-web-clipper-X.Y.Z-chrome-web-store.zip` (store ZIP without `key`)
2. **`publish-chrome-web-store`** — downloads the verified store ZIP from the
   GitHub Release, exchanges a short-lived GitHub OIDC token for a Google Cloud
   access token (no stored JSON keys), uploads via Chrome Web Store API v2,
   polls `:fetchStatus` while `IN_PROGRESS`, and submits for staged review via
   [`scripts/publish-chrome-web-store.mjs`](../scripts/publish-chrome-web-store.mjs).
   Skipped cleanly until `vars.CWS_ENABLED` is `true` in the `chrome-web-store`
   environment.
3. **`notify-mirror`** — sends `public-integration-released` to
   `Ogard-Labs/auroradocs` when `AURORA_DISPATCH_TOKEN` is configured so
   `downloads.aurora.ink/web-clipper/latest.json` updates immediately via
   Aurora's Tailscale mirror workflow (otherwise its daily schedule picks it up).

> The legacy `mirror-downloads` direct-SSH job is disabled by default unless the
> repository variable `LEGACY_SSH_MIRROR_ENABLED` is set to `true`.

## One-time setup

### 1. Publish the initial listing manually

Chrome Web Store API v2 cannot create a brand-new item; it only updates an
existing one.

1. Build the store ZIP on the release you want to publish (or download it from
   the GitHub Release):
   ```bash
   pnpm package:store
   # -> dist/auroradocs-web-clipper-<version>-chrome-web-store.zip
   ```
2. Open the Chrome Web Store Developer Dashboard and click **New item**.
3. Upload `auroradocs-web-clipper-<version>-chrome-web-store.zip`.
4. Copy the listing text, privacy-practice answers, and permission
   justifications from [`store/listing.md`](../store/listing.md), upload the
   `1280 × 800` screenshots from `store/screenshots/`, and upload
   `icons/icon-128.png` (optional: add a `440 × 280` small promo tile).
5. Note the **Extension ID** assigned by the store and your **Publisher ID**
   (shown on the dashboard **Account** page).
6. Submit the first version for review.

### 2. Allowlist the store extension ID on AuroraCloud

OAuth provider sign-in (Google, GitHub, Apple, Microsoft) only relays to IDs in
`AURORA_AUTH_CLIPPER_EXTENSION_IDS` on the AuroraCloud API. Add the new store
ID beside the unpacked ID `aknfkfnafcppbgknjbibgpcgfhlpgcme` (comma-separated)
in staging/production before announcing the store listing.

### 3. Configure Google Cloud Workload Identity Federation (OIDC)

Chrome Web Store API v2 accepts a Google Cloud service account linked in the
developer dashboard. GitHub issues a short-lived identity for each job.

This repository uses GitHub's [immutable OIDC subject](https://docs.github.com/en/actions/reference/security/oidc).
Before configuring a new publisher, verify both numeric IDs and the subject mode.

```bash
gh api repos/Ogard-Labs/aurora-web-clipper --jq '[.owner.login, .owner.id, .name, .id]'
gh api repos/Ogard-Labs/aurora-web-clipper/actions/oidc/customization/sub \
  --jq '{use_default, use_immutable_subject}'
```

The commands below assume owner ID `313358242`, repository ID `1299436012`
and both flags set to `true`. Stop if those values differ. Check the repository
identity and subject format before granting access. The provider checks the
repository name and environment. The service account binding must match the
full subject including both IDs. A name-only binding fails at token issuance.

```bash
export PROJECT_ID="<your-gcp-project-id>"
export PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
export SA_NAME="aurora-web-clipper-cws"
export SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
export POOL_ID="github-actions"
export PROVIDER_ID="ogard-labs"

gcloud config set project "$PROJECT_ID"
gcloud services enable chromewebstore.googleapis.com iamcredentials.googleapis.com

# No broad project IAM roles are required for this service account.
gcloud iam service-accounts create "$SA_NAME" \
  --display-name="Aurora Web Clipper CWS publisher"

# Create the pool/provider once if this project does not already have one.
gcloud iam workload-identity-pools create "$POOL_ID" \
  --location="global" \
  --display-name="GitHub Actions"

gcloud iam workload-identity-pools providers create-oidc "$PROVIDER_ID" \
  --location="global" \
  --workload-identity-pool="$POOL_ID" \
  --display-name="Ogard Labs GitHub" \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.environment=assertion.environment" \
  --attribute-condition="assertion.repository == 'Ogard-Labs/aurora-web-clipper' && assertion.environment == 'chrome-web-store'"

# Use the exact subject of jobs in the protected chrome-web-store environment.
SUBJECT="repo:Ogard-Labs@313358242/aurora-web-clipper@1299436012:environment:chrome-web-store"
gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" \
  --role="roles/iam.workloadIdentityUser" \
  --member="principal://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL_ID}/subject/${SUBJECT}"

echo "CWS_WIF_PROVIDER=projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL_ID}/providers/${PROVIDER_ID}"
echo "CWS_SERVICE_ACCOUNT=${SA_EMAIL}"
```

Then open **Chrome Web Store Developer Dashboard → Account → Service account**
and link `SA_EMAIL` (one service account is allowed per publisher account).
Allow time for [IAM propagation](https://cloud.google.com/iam/docs/access-change-propagation)
before running the read-only status check below. If token issuance is denied,
compare the service account's workload identity binding with the subject above.
Keep the repository and environment restrictions in place.

### 4. Configure the GitHub `chrome-web-store` environment

In `Ogard-Labs/aurora-web-clipper` → **Settings → Environments**, create an
environment named `chrome-web-store`:

- Leave required reviewers **off** (or do **not** enable `prevent_self_review`)
  so tagging a release submits automatically without stalling.
- Restrict **Deployment branches and tags** to tag pattern `v*` for releases
  and branch `main` for scheduled and manual status checks.
- Add these **environment variables** (none are secret keys):

| Variable | Value |
| --- | --- |
| `CWS_ENABLED` | `true` |
| `CWS_WIF_PROVIDER` | `projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>` |
| `CWS_SERVICE_ACCOUNT` | `aurora-web-clipper-cws@<project>.iam.gserviceaccount.com` |
| `CWS_PUBLISHER_ID` | Publisher ID from the Chrome Web Store **Account** page |
| `CWS_EXTENSION_ID` | 32-letter extension ID assigned by the store |

### 5. Optional: trigger immediate mirror refresh

To refresh `https://downloads.aurora.ink/web-clipper/latest.json` right after a
tag push instead of waiting for the daily schedule in `Ogard-Labs/auroradocs`,
create a fine-grained PAT with **Contents: Read and write** on
`Ogard-Labs/auroradocs` (required by GitHub for `repository_dispatch`) and store
it as the repository secret `AURORA_DISPATCH_TOKEN`.

## Check store access and review status

After the [Chrome Web Store status workflow](../.github/workflows/chrome-web-store-status.yml)
lands on `main`, select it under Actions and choose **Run workflow** on `main`.
The equivalent CLI command is `gh workflow run chrome-web-store-status.yml --ref main`.
This verifies OIDC, the linked service account and read access even before
`CWS_ENABLED` is set. It requests the
[read-only scope](https://developer.chrome.com/docs/webstore/using-api#authorization)
and calls only [GET fetchStatus](https://developer.chrome.com/docs/webstore/api/reference/rest/v2/publishers.items/fetchStatus)
on the store. It never uploads, submits or publishes. A successful check
does not establish that the separate write path works.

The workflow requests a check on `main` at minute 23 of every even UTC hour.
This gives each six-hour monitoring window three opportunities to get a result.
[GitHub can delay or drop scheduled events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule).
Use the latest completed check's timestamp and result to judge freshness.
If the last successful result is six hours old, check for review decisions
by email and use the manual check above if you need a fresh result.

Each run summarizes the submitted and published revisions separately. The report job
name is `Store status · <state> · vX.Y.Z · <alignment>`. Use
`gh run view <run-id> --json jobs --jq '.jobs[].name'` to read it. The tag
comes from the latest stable GitHub release. The state describes the most
recent submission if present, otherwise the published revision. A takedown
overrides both. For example, `STAGED` means approved and held for publication,
and `REJECTED` requires reading the dashboard before resubmission.

- `MATCH` means the reported active public version matches the GitHub tag.
- `ROLLOUT` means Google reports that version in a partial or mixed rollout.
- `AWAITING_PUBLICATION` means that tag is in review or staged.
- `MISMATCH`, `NOT_PUBLIC` and `UNKNOWN_VERSION` flag discrepancies, no public
  listing or incomplete version information respectively.

The first scheduled observation and subsequent changes produce a GitHub
Actions notice or warning. Manual checks always annotate their own result.
The comparison uses the previous successful scheduled run, so a manual check
cannot consume an alert. The same read-only workflow runs after release and
promotion. Its separate verification job fails on a failed upstream run,
rejection, cancellation, takedown, unknown version or mismatch. It retries a
lagging download mirror, compares the latest tag, asset and SHA-256 with the
GitHub release, and hashes the actual unpacked-install ZIP. The status job
remains readable even if verification fails. No public issue is created.
When a check fails, inspect the failing step before trusting an older report.

## Releasing a new version

1. Bump `"version"` in both `package.json` and `manifest.json` (must match).
2. Commit via PR to `main`.
3. Tag and push `vX.Y.Z`:
   ```bash
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```
4. GitHub Actions validates, publishes the GitHub Release, uploads the store ZIP
   to the Chrome Web Store, and submits with `STAGED_PUBLISH`. The unpacked ZIP
   is public immediately. Maintain compatibility with the current Aurora deployment.
5. Wait for `STAGED` and `AWAITING_PUBLICATION` on the exact tag. Deploy any
   coordinated Aurora update and verify sign-in, pairing and Inbox delivery.
6. With separate publication approval, run **Publish approved Web Clipper**
   from `main`. Supply the exact Clipper `tag` and the verified 40-character
   Aurora web SHA as `aurora_commit`. If the API was deployed separately, pass
   its verified full SHA as `api_commit`. The workflow checks the mirror,
   both web deployment records, API readiness and the staged Store version
   before promoting in place. It never uploads another ZIP.
7. Confirm `PUBLISHED` and `MATCH` in **Chrome Web Store status** and repeat
   the compatibility smoke check. A partial rollout or staged build is still
   pending. If a write times out, check status before attempting another one.

### Notes on permissions and dry runs

- **Silent auto-updates:** `scripts/validate.mjs` enforces the allowlist of
  permissions that do not trigger a Chrome install/upgrade warning, so users are
  not disabled on update.
- **Upload-only test / staged rollout:** Run the **Release** workflow manually
  (`workflow_dispatch`) with an existing `tag` (e.g. `v0.5.0`), `upload_only: true`
  to replace the draft upload without submitting for review. All review
  submissions hold for separate publication.

## Optional future stores

- **Microsoft Edge:** Edge users can already install and auto-update directly
  from the Chrome Web Store. A dedicated Edge Add-ons listing can be added later
  using the Microsoft Edge Add-ons REST API with the same store ZIP.
- **Firefox:** Currently out of scope (MV3 background service worker and
  `chrome.identity` relay need a Firefox pass); when added, `addons.mozilla.org`
  (AMO) handles signing and browser auto-updates via `web-ext sign`.

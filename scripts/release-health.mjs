import { createHash } from 'node:crypto'
import { appendFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { CHROME_WEB_STORE_API_BASE } from './publish-chrome-web-store.mjs'
import { checkStore } from './chrome-web-store-status.mjs'

export const item = 'agfidojlkkmgmkfecfbbdnhjebbnnbjb'
const mirror = 'https://downloads.aurora.ink/web-clipper'
const releases = 'https://api.github.com/repos/Ogard-Labs/aurora-web-clipper/releases/latest'
const versionPattern = /^v\d+\.\d+\.\d+$/

async function read(fetchImpl, url, init = {}) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(20000), redirect: 'error', ...init })
  if (!response.ok) throw new Error('Release verification failed for ' + new URL(url).hostname + ' (HTTP ' + response.status + ')')
  return response
}

// Check the independent ZIP, not the keyless Store archive. Do not follow an
// arbitrary URL from the manifest or forward the Store credential to any host.
export async function verifyMirror(tag, fetchImpl = fetch) {
  if (!versionPattern.test(tag)) throw new Error('Invalid release tag')
  const version = tag.slice(1)
  const asset = 'auroradocs-web-clipper-' + version + '.zip'
  const url = mirror + '/releases/' + tag + '/' + asset
  const github = process.env.GH_TOKEN ? { headers: { Authorization: 'Bearer ' + process.env.GH_TOKEN } } : {}
  const release = await (await read(fetchImpl, releases, github)).json()
  const metadata = await (await read(fetchImpl, mirror + '/latest.json')).json()
  const digest = release.assets?.find(entry => entry.name === asset)?.digest
  if (release.tag_name !== tag || metadata.version !== version || metadata.asset !== asset ||
      metadata.url !== url || !/^[a-f0-9]{64}$/.test(metadata.sha256) || digest !== 'sha256:' + metadata.sha256) {
    throw new Error('Downloads mirror and latest GitHub release disagree for ' + tag)
  }
  const bytes = await (await read(fetchImpl, url)).arrayBuffer()
  if (createHash('sha256').update(new Uint8Array(bytes)).digest('hex') !== metadata.sha256) {
    throw new Error('Downloaded ZIP checksum mismatch')
  }
}

export async function promote({ tag, commit, apiCommit = commit, publisherId, itemId, token, fetchImpl = fetch }) {
  if (!versionPattern.test(tag) || !/^[a-f0-9]{40}$/.test(commit) || !/^[a-f0-9]{40}$/.test(apiCommit)
      || itemId !== item || !publisherId || !token) {
    throw new Error('Expected a release tag, production commit and configured Aurora Store identity')
  }
  await verifyMirror(tag, fetchImpl)
  for (const domain of ['aurora.ink', 'auroradocs.eu']) {
    const web = await (await read(fetchImpl, 'https://app.' + domain + '/deployment.json')).json()
    const api = await (await read(fetchImpl, 'https://api.' + domain + '/ready')).json()
    if (web.commit !== commit || !api.ok || api.status !== 'ready' || !api.runtime?.version?.endsWith('.' + apiCommit.slice(0, 7))) {
      throw new Error('Aurora production revision or readiness mismatch on ' + domain)
    }
  }
  const status = await checkStore({ tag, publisherId, itemId, token, fetchImpl })
  if (!status.canPromote) throw new Error('Expected exactly one staged revision matching ' + tag + '. ' + status.result)
  const url = CHROME_WEB_STORE_API_BASE + '/v2/publishers/' + encodeURIComponent(publisherId) + '/items/' + itemId + ':publish'
  // An already approved revision is promoted in place. Never upload during this step.
  const response = await read(fetchImpl, url, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ publishType: 'DEFAULT_PUBLISH' }),
  })
  const result = await response.json()
  if (result.itemId !== item || result.state !== 'PUBLISHED') {
    throw new Error('Publication not confirmed. Check Store status before retrying.')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { RELEASE_TAG: tag, AURORA_COMMIT: commit, API_COMMIT: apiCommit, CWS_PUBLISHER_ID: publisherId, CWS_EXTENSION_ID: itemId, CWS_ACCESS_TOKEN: token } = process.env
  if (process.argv[2] === 'promote') {
    await promote({ tag, commit, apiCommit, publisherId, itemId, token })
    console.log('Promotion requested for ' + tag + '. Confirm publication in the Store status workflow.')
  } else if (process.argv[2] === 'mirror') {
    await verifyMirror(tag)
    await appendFile(process.env.GITHUB_STEP_SUMMARY, '\nGitHub and the downloaded mirror ZIP match ' + tag + '.\n')
  } else throw new Error('Expected mirror or promote')
}

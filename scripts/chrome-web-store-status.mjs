import { appendFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { CHROME_WEB_STORE_API_BASE } from './publish-chrome-web-store.mjs'

const states = new Set(['PENDING_REVIEW', 'STAGED', 'REJECTED', 'CANCELLED', 'PUBLISHED', 'PUBLISHED_TO_TESTERS'])

function revision(value) {
  if (value == null) return { state: 'NONE', channels: [] }
  if (!states.has(value.state)) throw new Error('Unrecognized Chrome Web Store revision state.')
  const channels = (value.distributionChannels ?? []).map(({ crxVersion, deployPercentage }) => {
    if (crxVersion != null && (typeof crxVersion !== 'string' || !/^\d+(\.\d+){0,3}$/.test(crxVersion))) {
      throw new Error('Invalid Chrome Web Store package version.')
    }
    if (deployPercentage != null && (!Number.isInteger(deployPercentage) || deployPercentage < 0 || deployPercentage > 100)) {
      throw new Error('Invalid Chrome Web Store deploy percentage.')
    }
    return { version: crxVersion ?? 'unknown', percent: deployPercentage }
  })
  return { state: value.state, channels }
}

function compare(published, submitted, version, takenDown) {
  if (takenDown) return 'NOT_PUBLIC'
  const active = published.channels.filter(channel => channel.percent !== 0)
  if (published.state === 'PUBLISHED' && active.some(channel => channel.version === 'unknown')) return 'UNKNOWN_VERSION'
  if (published.state === 'PUBLISHED' && active.some(channel => channel.version === version)) {
    return active.every(channel => channel.version === version && (channel.percent ?? 100) === 100) ? 'MATCH' : 'ROLLOUT'
  }
  if (['PENDING_REVIEW', 'STAGED'].includes(submitted.state)) {
    if (!submitted.channels.length || submitted.channels.some(c => c.version === 'unknown')) return 'UNKNOWN_VERSION'
    if (submitted.channels.some(channel => channel.version === version)) return 'AWAITING_PUBLICATION'
  }
  if (published.state !== 'PUBLISHED') return 'NOT_PUBLIC'
  return active.length ? 'MISMATCH' : 'UNKNOWN_VERSION'
}

function describe({ state, channels }) {
  return [state, ...channels.map(({ version, percent }) => percent == null ? version : `${version} (${percent}%)`)].join(' · ')
}

export async function checkStore({ publisherId, itemId, token, tag, fetchImpl = fetch }) {
  if (!publisherId || !/^[a-p]{32}$/.test(itemId) || !token || !/^v\d+\.\d+\.\d+$/.test(tag)) {
    throw new Error('Check Chrome Web Store configuration and GitHub release tag.')
  }
  const name = `publishers/${encodeURIComponent(publisherId)}/items/${itemId}`
  const response = await fetchImpl(`${CHROME_WEB_STORE_API_BASE}/v2/${name}:fetchStatus`, {
    method: 'GET',
    redirect: 'error',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  }).catch(() => { throw new Error('Chrome Web Store status request failed.') })
  // API responses may contain operational details. Emit only checked states and versions.
  if (!response.ok) throw new Error(`Chrome Web Store status returned HTTP ${response.status}.`)
  const status = await response.json().catch(() => null)
  if (status?.itemId !== itemId) throw new Error('Missing or unexpected Chrome Web Store item.')
  const published = revision(status.publishedItemRevisionStatus)
  const submitted = revision(status.submittedItemRevisionStatus)
  const latest = submitted.state !== 'NONE' ? submitted : published
  const state = status.takenDown ? 'TAKEN_DOWN' : latest.state === 'NONE' ? 'UNPUBLISHED' : latest.state
  const alignment = compare(published, submitted, tag.slice(1), status.takenDown)
  const result = `Store status · ${state} · ${tag} · ${alignment}`
  const warning = ['REJECTED', 'CANCELLED', 'TAKEN_DOWN'].includes(state)
    || ['MISMATCH', 'NOT_PUBLIC', 'UNKNOWN_VERSION'].includes(alignment)
  const summary = [
    `### ${result}`,
    '',
    `- Submitted revision — ${describe(submitted)}`,
    `- Published revision — ${describe(published)}`,
    '',
    state === 'STAGED' ? 'Approved and awaiting manual publication.' : '',
    warning ? 'Check the developer dashboard before announcing this release.' : '',
    '',
  ].join('\n')
  const canPromote = !status.takenDown && submitted.state === 'STAGED'
    && submitted.channels.length === 1 && submitted.channels[0].version === tag.slice(1)
    && alignment === 'AWAITING_PUBLICATION'
  return { result, summary, canPromote, level: warning ? 'warning' : 'notice' }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { result, summary, level } = await checkStore({
    publisherId: process.env.CWS_PUBLISHER_ID,
    itemId: process.env.CWS_EXTENSION_ID,
    token: process.env.CWS_ACCESS_TOKEN,
    tag: process.env.RELEASE_TAG,
  })
  await appendFile(process.env.GITHUB_STEP_SUMMARY, summary)
  await appendFile(process.env.GITHUB_OUTPUT, `result=${result}\nlevel=${level}\n`)
}

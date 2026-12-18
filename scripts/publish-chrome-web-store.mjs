import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

export const CHROME_WEB_STORE_API_BASE = 'https://chromewebstore.googleapis.com'
export const VALID_PUBLISH_TYPES = new Set(['DEFAULT_PUBLISH', 'STAGED_PUBLISH'])

const EXTENSION_ID_PATTERN = /^[a-p]{32}$/
const DEFAULT_POLL_INTERVAL_MS = 5_000
const DEFAULT_MAX_WAIT_MS = 10 * 60 * 1_000

function redactToken(text, token) {
  if (!text) return ''
  return token ? text.split(token).join('[REDACTED]') : text
}

async function readJsonResponse(response, accessToken) {
  const raw = await response.text()
  let parsed = null
  if (raw) {
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = null
    }
  }
  if (!response.ok) {
    const detail = parsed ? JSON.stringify(parsed) : redactToken(raw.trim(), accessToken)
    throw new Error(`Chrome Web Store API returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
  }
  return parsed ?? {}
}

/**
 * Validate inputs and upload (plus optionally publish) a Chrome Web Store ZIP
 * using Chrome Web Store API v2. Handles asynchronous `IN_PROGRESS` uploads by
 * polling `:fetchStatus` until `lastAsyncUploadState` reaches a terminal state.
 */
export async function publishToChromeWebStore({
  publisherId,
  itemId,
  accessToken,
  zipBytes,
  expectedVersion = '',
  publishType = 'DEFAULT_PUBLISH',
  uploadOnly = false,
  apiBase = CHROME_WEB_STORE_API_BASE,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  fetchImpl = fetch,
  sleepImpl = delay,
  nowImpl = Date.now,
}) {
  const trimmedPublisher = typeof publisherId === 'string' ? publisherId.trim() : ''
  const trimmedItem = typeof itemId === 'string' ? itemId.trim() : ''
  const trimmedToken = typeof accessToken === 'string' ? accessToken.trim() : ''
  const trimmedVersion = typeof expectedVersion === 'string' ? expectedVersion.trim().replace(/^v/, '') : ''

  if (!trimmedPublisher) throw new Error('Missing Chrome Web Store publisher ID (CWS_PUBLISHER_ID).')
  if (!EXTENSION_ID_PATTERN.test(trimmedItem)) {
    throw new Error(`Invalid Chrome Web Store extension ID: ${JSON.stringify(itemId)}`)
  }
  if (!trimmedToken) throw new Error('Missing Chrome Web Store OAuth access token.')
  if (!VALID_PUBLISH_TYPES.has(publishType)) {
    throw new Error(`Invalid publishType ${JSON.stringify(publishType)}; expected DEFAULT_PUBLISH or STAGED_PUBLISH.`)
  }
  if (!(zipBytes instanceof Uint8Array) || zipBytes.byteLength === 0) {
    throw new Error('Store ZIP package is empty or missing.')
  }

  const base = apiBase.replace(/\/$/, '')
  const itemPath = `publishers/${encodeURIComponent(trimmedPublisher)}/items/${encodeURIComponent(trimmedItem)}`
  const authHeader = { Authorization: `Bearer ${trimmedToken}` }

  const uploadResponse = await fetchImpl(`${base}/upload/v2/${itemPath}:upload`, {
    method: 'POST',
    headers: {
      ...authHeader,
      'Content-Type': 'application/zip',
    },
    body: zipBytes,
  })
  const upload = await readJsonResponse(uploadResponse, trimmedToken)

  let uploadState = upload.uploadState
  if (uploadState === 'IN_PROGRESS') {
    const deadline = nowImpl() + maxWaitMs
    while (uploadState === 'IN_PROGRESS') {
      if (nowImpl() >= deadline) {
        throw new Error(`Timed out waiting for Chrome Web Store upload processing after ${maxWaitMs}ms.`)
      }
      await sleepImpl(pollIntervalMs)
      const statusResponse = await fetchImpl(`${base}/v2/${itemPath}:fetchStatus`, {
        method: 'GET',
        headers: authHeader,
      })
      const status = await readJsonResponse(statusResponse, trimmedToken)
      uploadState = status.lastAsyncUploadState
      if (uploadState !== 'IN_PROGRESS' && uploadState !== 'SUCCEEDED') {
        throw new Error(`Chrome Web Store async upload ended with state ${JSON.stringify(uploadState)}: ${JSON.stringify(status)}`)
      }
    }
  } else if (uploadState !== 'SUCCEEDED') {
    throw new Error(`Chrome Web Store upload ended with state ${JSON.stringify(uploadState)}: ${JSON.stringify(upload)}`)
  }

  const crxVersion = typeof upload.crxVersion === 'string' ? upload.crxVersion : null
  if (trimmedVersion && crxVersion && crxVersion !== trimmedVersion) {
    throw new Error(`Uploaded package version ${crxVersion} does not match expected release version ${trimmedVersion}.`)
  }

  if (uploadOnly) {
    return {
      itemId: trimmedItem,
      crxVersion: crxVersion ?? (trimmedVersion || null),
      uploadState,
      published: false,
      state: null,
    }
  }

  const publishResponse = await fetchImpl(`${base}/v2/${itemPath}:publish`, {
    method: 'POST',
    headers: {
      ...authHeader,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ publishType }),
  })
  const published = await readJsonResponse(publishResponse, trimmedToken)

  return {
    itemId: trimmedItem,
    crxVersion: crxVersion ?? (trimmedVersion || null),
    uploadState,
    published: true,
    publishType,
    state: typeof published.state === 'string' ? published.state : null,
  }
}

async function main() {
  const zipPath = process.argv[2]
  if (!zipPath || !zipPath.endsWith('.zip')) {
    console.error('Usage: node scripts/publish-chrome-web-store.mjs <path-to-store.zip>')
    process.exit(1)
  }

  const zipBytes = await readFile(zipPath)
  const result = await publishToChromeWebStore({
    publisherId: process.env.CWS_PUBLISHER_ID,
    itemId: process.env.CWS_EXTENSION_ID,
    accessToken: process.env.CWS_ACCESS_TOKEN,
    zipBytes,
    expectedVersion: process.env.RELEASE_VERSION ?? '',
    publishType: process.env.CWS_PUBLISH_TYPE || 'DEFAULT_PUBLISH',
    uploadOnly: process.env.CWS_UPLOAD_ONLY === 'true',
  })

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}

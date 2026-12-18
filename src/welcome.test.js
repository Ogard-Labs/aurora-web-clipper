import assert from 'node:assert/strict'
import test from 'node:test'
import { loadExtension, jsonResponse, settle } from './popupHarness.js'
import { startWelcome } from './welcome.js'

const session = {
  apiUrl: 'https://api.aurora.ink', accessToken: 'access', refreshToken: 'refresh', user: { email: 'reader@example.test' },
}
const workspaces = [
  { id: 'notes', name: 'Notes', e2eeEnabled: false },
  { id: 'archive', name: 'Archive', e2eeEnabled: true },
  { id: 'legacy', name: 'Legacy' },
]
const fetch = async (url) => url.endsWith('/workspaces') ? jsonResponse(200, { items: workspaces }) : jsonResponse(200, { items: [] })

test('the welcome tab opens only on the first install and can only list workspaces', async () => {
  const { chrome, fromTab } = await loadExtension({ local: { session }, fetch })
  const welcome = chrome.runtime.getURL('src/welcome.html')
  const tabs = []
  chrome.tabs.create = async ({ url }) => tabs.push(url)
  for (const reason of ['install', 'update', 'chrome_update']) {
    for (const listener of chrome.runtime.onInstalled.listeners) listener({ reason })
  }
  await settle()
  assert.deepEqual(tabs, [welcome])
  const list = { type: 'AURORA_LIST_WORKSPACES' }
  assert.equal(await fromTab(list), undefined)
  assert.equal(await fromTab(list, 'https://app.aurora.ink/src/welcome.html'), undefined)
  assert.equal(await fromTab({ type: 'AURORA_CAPTURE_ACTIVE_TAB' }, welcome), undefined)
  assert.equal((await fromTab(list, welcome)).workspaces.length, 3)
})

test('the user chooses to sign in, then saves a workspace and gets guidance for its encryption state', async () => {
  const { element, chrome } = await loadExtension({ fetch })
  let attempts = 0
  await startWelcome(async ({ saveSession }) => { attempts++; await saveSession(session) })
  assert.equal(attempts, 0)
  assert.equal(element('connect').hidden, false)
  await element('connect').click()
  assert.equal(attempts, 1)
  assert.deepEqual(chrome.storage.local.data.session, session)
  assert.equal(element('connect').hidden, true)
  const picker = element('workspace')
  assert.equal(picker.hidden, false)
  assert.equal(picker.children[2].textContent, 'Archive · encrypted')
  for (const [id, hint] of [['notes', /Inbox/], ['archive', /Enable encrypted capture/], ['legacy', /Quick capture is off/]]) {
    picker.value = id
    await picker.listeners.change[0]()
    await settle()
    assert.equal(chrome.storage.sync.data.workspaceId, id)
    assert.match(element('guidance').textContent, hint)
  }
  await chrome.storage.local.remove('session')
  await settle()
  assert.equal(picker.hidden, true)
  assert.equal(picker.children.length, 0)
})

test('the welcome page cannot replace a changed server or a more recent sign-in', async () => {
  const { chrome, element } = await loadExtension({ fetch })
  let complete
  await startWelcome(({ saveSession }) => new Promise((resolve) => { complete = resolve }).then(saveSession))
  const connecting = element('connect').click()
  const other = { ...session, accessToken: 'newer' }
  await chrome.storage.local.set({ session: other })
  complete(session)
  await connecting
  assert.deepEqual(chrome.storage.local.data.session, other)
  await chrome.storage.local.remove('session')
  await chrome.storage.sync.set({ apiUrl: 'https://other.example.test' })
  await settle()
  assert.equal(element('connect').hidden, true)
  assert.equal(element('workspace').hidden, true)
})

test('the hosted web connection cannot accept a session for a different API', async () => {
  const { chrome, element } = await loadExtension()
  await startWelcome(({ saveSession }) => saveSession({ ...session, apiUrl: 'https://other.example.test' }))
  await element('connect').click()
  assert.equal(chrome.storage.local.data.session, undefined)
  assert.equal(element('connect').disabled, false)
  assert.match(element('error').textContent, /could not confirm/)
})

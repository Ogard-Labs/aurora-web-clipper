import assert from 'node:assert/strict'
import test from 'node:test'
import { MENU_ITEMS, badgeFor, freshLastCapture, requestFromMenu } from './menus.js'
import { loadExtension, until } from './popupHarness.js'

test('the menu offers page, selection, link and image', () => {
  assert.deepEqual(MENU_ITEMS.map((item) => item.contexts[0]), ['page', 'selection', 'link', 'image'])
})

test('requestFromMenu maps each item to a capture request for the clicked tab and frame', () => {
  const tab = { id: 7, windowId: 2 }
  assert.deepEqual(requestFromMenu({ menuItemId: 'aurora-clip-link', linkUrl: 'https://x.test/a', frameId: 3 }, tab), { mode: 'link', tabId: 7, windowId: 2, frameId: 3, linkUrl: 'https://x.test/a', srcUrl: null, selectionText: '' })
  assert.equal(requestFromMenu({ menuItemId: 'aurora-clip-selection', selectionText: 'hi' }, tab).selectionText, 'hi')
  assert.equal(requestFromMenu({ menuItemId: 'aurora-clip-image', srcUrl: 'https://x.test/i.png' }, tab).srcUrl, 'https://x.test/i.png')
  assert.equal(requestFromMenu({ menuItemId: 'other' }, tab), null)
  assert.equal(requestFromMenu({ menuItemId: 'aurora-clip-page' }, undefined), null)
})

test('badgeFor shows a check on success and ! on failure', () => {
  assert.equal(badgeFor({ ok: true }).text, '✓')
  assert.equal(badgeFor({ ok: false }).text, '!')
})

test('freshLastCapture keeps results for 10 minutes', () => {
  const now = 1_000_000_000
  assert.ok(freshLastCapture({ at: now - 60_000 }, now))
  assert.equal(freshLastCapture({ at: now - 11 * 60_000 }, now), null)
  assert.equal(freshLastCapture(null, now), null)
})

test('background context menu rejects unsafe linkUrl schemes with a clear error and sends nothing', async () => {
  const apiUrl = 'https://api.aurora.ink'
  const session = { accessToken: 'access-token', refreshToken: 'refresh-token', apiUrl, user: { email: 'ada@aurora.ink' } }
  const badges = []
  const ext = await loadExtension({
    local: { session },
    sync: { apiUrl, workspaceId: 'workspace000001' },
    beforePopup: (chrome) => {
      chrome.action.setBadgeText = async ({ tabId, text }) => { badges.push({ tabId, text }) }
    },
  })

  for (const unsafeLinkUrl of [
    'javascript:alert(document.domain)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'custom:payload',
  ]) {
    badges.length = 0
    ext.requests.length = 0
    await ext.chrome.storage.session.remove('lastCapture')
    for (const listener of ext.chrome.contextMenus.onClicked.listeners) {
      listener({ menuItemId: 'aurora-clip-link', linkUrl: unsafeLinkUrl, frameId: 0 }, { id: 7, windowId: 1 })
    }
    await until(async () => Boolean((await ext.chrome.storage.session.get({ lastCapture: null })).lastCapture))
    const { lastCapture } = await ext.chrome.storage.session.get({ lastCapture: null })
    assert.equal(lastCapture.ok, false)
    assert.equal(lastCapture.code, 'UNSUPPORTED_URL_SCHEME')
    assert.equal(lastCapture.message, 'Only http and https links can be clipped to Aurora.')
    assert.deepEqual(badges, [{ tabId: 7, text: '!' }])
    assert.deepEqual(ext.requests, [])
  }
})

test('background rejects popup and shortcut clips when active tab page.url is not http(s)', async () => {
  const apiUrl = 'https://api.aurora.ink'
  const session = { accessToken: 'access-token', refreshToken: 'refresh-token', apiUrl, user: { email: 'ada@aurora.ink' } }

  for (const unsafePageUrl of [
    'javascript:alert(document.domain)',
    'data:text/html,<h1>local</h1>',
    'vbscript:msgbox(1)',
    'file:///Users/alice/notes.html',
    'custom:page',
  ]) {
    const ext = await loadExtension({
      local: { session },
      sync: { apiUrl, workspaceId: 'workspace000001' },
      beforePopup: (chrome) => {
        chrome.scripting.executeScript = async () => [{
          result: { title: 'Unsafe tab', url: unsafePageUrl, selection: 'picked', selectionNodes: [], description: '', linkText: '' },
        }]
      },
    })
    ext.requests.length = 0
    const response = await ext.chrome.runtime.sendMessage({ type: 'AURORA_CLIP', mode: 'page', note: 'test', tags: '', tabId: 7 })
    assert.equal(response.ok, false)
    assert.equal(response.code, 'UNSUPPORTED_URL_SCHEME')
    assert.equal(response.error, 'Only http and https pages can be clipped to Aurora.')
    assert.deepEqual(ext.requests, [])
  }
})

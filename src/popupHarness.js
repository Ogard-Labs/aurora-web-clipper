// Test helper, not shipped (scripts/package.mjs lists the shipped files).
// Loads src/popup.js and src/background.js against a small stand-in for the
// popup's DOM and the chrome.* APIs they use, and routes the popup's messages
// to the worker's listeners, so a test can click the popup's buttons and see
// what both do. Each call loads fresh copies of the two.

import { readFileSync } from 'node:fs'

let loads = 0

// The popup's elements as popup.html nests them: which start hidden, and the
// elements with an id that enclose each one. A test then asks whether an
// element is on screen (`visible`), not only whether it is hidden itself.
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'])
function popupLayout(html) {
  const hiddenAtStart = new Set()
  const enclosing = new Map()
  const open = []
  for (const [, closing, tag, attributes] of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g)) {
    const name = tag.toLowerCase()
    if (closing) {
      const at = open.findLastIndex((item) => item.name === name)
      if (at !== -1) open.length = at
      continue
    }
    const id = /\sid="([^"]+)"/.exec(attributes)?.[1] ?? null
    if (id) {
      enclosing.set(id, open.map((item) => item.id).filter(Boolean))
      if ((/\sclass="([^"]*)"/.exec(attributes)?.[1] ?? '').split(/\s+/).includes('hidden')) hiddenAtStart.add(id)
    }
    if (!VOID_TAGS.has(name) && !attributes.trimEnd().endsWith('/')) open.push({ name, id })
  }
  return { hiddenAtStart, enclosing }
}
const POPUP = popupLayout(readFileSync(new URL('./popup.html', import.meta.url), 'utf8'))

class FakeElement {
  constructor(id = '', tagName = 'div') {
    this.id = id
    this.tagName = tagName.toUpperCase()
    this.children = []
    this.textContent = ''
    this.value = ''
    this.disabled = false
    this.dataset = {}
    this.attributes = {}
    this.listeners = {}
    const classes = new Set()
    this.classList = {
      toggle: (name, force) => {
        const on = force ?? !classes.has(name)
        if (on) classes.add(name)
        else classes.delete(name)
        return on
      },
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
    }
  }

  get hidden() {
    return this.classList.contains('hidden')
  }

  set hidden(value) {
    this.classList.toggle('hidden', value)
  }

  replaceChildren(...nodes) {
    this.children = nodes
    this.textContent = nodes.map((node) => (typeof node === 'string' ? node : node?.textContent ?? '')).join('')
  }

  append(...nodes) {
    this.children.push(...nodes)
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value)
  }

  addEventListener(type, listener) {
    ;(this.listeners[type] ??= []).push(listener)
  }

  querySelectorAll(selector) {
    return selector === 'button' ? this.children.filter((child) => child instanceof FakeElement && child.tagName === 'BUTTON') : []
  }

  focus() {}

  async click() {
    for (const listener of this.listeners.click ?? []) await listener()
    await settle()
  }
}

// Lets the popup's and the worker's pending promises run.
export async function settle(rounds = 40) {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setImmediate(resolve))
}

// Waits for work nobody awaits, such as a shortcut or menu clip or an alarm,
// until `check()` holds, then lets what follows it run. Counting event-loop
// turns isn't enough there: the worker's WebCrypto calls finish on another
// thread, later on a busy machine.
export async function until(check, { timeoutMs = 10_000 } = {}) {
  const end = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > end) throw new Error('Timed out waiting for the extension.')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  await settle()
}

// Like Chrome, a write that changes a value tells every
// chrome.storage.onChanged listener, a moment later.
function storageArea(initial, areaName, onChanged) {
  const data = structuredClone(initial)
  const announce = (changes) => {
    if (Object.keys(changes).length) queueMicrotask(() => { for (const listener of onChanged.listeners) listener(changes, areaName) })
  }
  return {
    data,
    async get(keys) {
      if (keys === null || keys === undefined) return structuredClone(data)
      if (Array.isArray(keys)) return Object.fromEntries(keys.filter((key) => key in data).map((key) => [key, structuredClone(data[key])]))
      if (typeof keys === 'string') return keys in data ? { [keys]: structuredClone(data[keys]) } : {}
      return Object.fromEntries(Object.entries(keys).map(([key, fallback]) => [key, key in data ? structuredClone(data[key]) : fallback]))
    },
    async set(values) {
      const changes = {}
      for (const [key, value] of Object.entries(structuredClone(values))) {
        if (JSON.stringify(data[key]) !== JSON.stringify(value)) changes[key] = { oldValue: structuredClone(data[key]), newValue: structuredClone(value) }
        data[key] = value
      }
      announce(changes)
    },
    async remove(keys) {
      const changes = {}
      for (const key of [keys].flat()) {
        if (key in data) changes[key] = { oldValue: structuredClone(data[key]) }
        delete data[key]
      }
      announce(changes)
    },
  }
}

const event = () => {
  const listeners = []
  return { listeners, addListener: (listener) => listeners.push(listener) }
}

export const TEST_PAGE = { title: 'Example page', url: 'https://example.com/article', selection: '', selectionNodes: [], description: 'An example', linkText: '' }

// `fetch` answers the worker's and the popup's requests to AuroraCloud (none by
// default). `onMessage(message)` may answer a popup message before the worker
// does; `worker: false` leaves the popup with no worker, as one from before
// the popup that doesn't know its messages. `beforePopup(chrome)` runs after
// the worker loads and before the popup does.
export async function loadExtension({ local = {}, sync = {}, session = {}, fetch = null, onMessage = async () => undefined, worker = true, beforePopup = null } = {}) {
  const elements = new Map()
  const element = (id) => {
    if (!elements.has(id)) {
      const item = new FakeElement(id, id === 'workspaceSelect' ? 'select' : 'div')
      if (POPUP.hiddenAtStart.has(id)) item.classList.add('hidden')
      elements.set(id, item)
    }
    return elements.get(id)
  }
  const clipButtons = ['page', 'selection', 'screenshot', 'article'].map((mode) => {
    const button = new FakeElement(`clip-${mode}`, 'button')
    button.dataset.mode = mode
    return button
  })
  const messages = []
  const requests = []
  const onRuntimeMessage = event()
  const runtimeId = 'aknfkfnafcppbgknjbibgpcgfhlpgcme'
  const onStorageChanged = event()

  // The worker's onMessage listeners, called as Chrome calls them.
  const toWorker = (message) => new Promise((resolve) => {
    let waiting = false
    for (const listener of onRuntimeMessage.listeners) {
      if (listener(message, { id: runtimeId }, resolve) === true) waiting = true
    }
    if (!waiting) resolve(undefined)
  })

  const chrome = {
    runtime: {
      id: runtimeId,
      async sendMessage(message) {
        messages.push(message)
        const answer = (await onMessage(message)) ?? (worker ? await toWorker(message) : undefined)
        // A worker that doesn't answer closes the port, and Chrome rejects.
        if (answer === undefined) throw new Error('The message port closed before a response was received.')
        return answer
      },
      onMessage: onRuntimeMessage,
      onMessageExternal: event(),
      getURL: (path) => `chrome-extension://${runtimeId}/${path}`,
      onInstalled: event(),
      onStartup: event(),
    },
    storage: {
      local: storageArea(local, 'local', onStorageChanged),
      sync: storageArea(sync, 'sync', onStorageChanged),
      session: storageArea(session, 'session', onStorageChanged),
      onChanged: onStorageChanged,
    },
    tabs: {
      async query() { return [{ id: 7, windowId: 1 }] },
      async get(id) { return { id, windowId: 1 } },
      async create() {},
    },
    scripting: { async executeScript() { return [{ result: structuredClone(TEST_PAGE) }] } },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    alarms: {
      set: new Map(),
      async create(name, info) { this.set.set(name, { name, ...info }) },
      async get(name) { return this.set.get(name) },
      async clear(name) { return this.set.delete(name) },
      onAlarm: event(),
    },
    contextMenus: { onClicked: event(), removeAll() {}, create() {} },
    commands: { onCommand: event() },
    identity: {},
    permissions: { async request() { return true } },
  }
  globalThis.chrome = chrome
  globalThis.window = { closed: false, close() { this.closed = true } }
  globalThis.document = {
    querySelector: (selector) => element(selector.replace(/^#/, '')),
    querySelectorAll: (selector) => (selector === '[data-mode]' ? clipButtons : []),
    createElement: (tagName) => new FakeElement('', tagName),
  }
  // Every request to AuroraCloud goes to the test's `fetch`; there is no network.
  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method ?? 'GET', authorization: new Headers(init.headers).get('Authorization') })
    if (fetch) return fetch(String(url), init)
    throw new TypeError('No network in tests.')
  }
  loads += 1
  if (worker) await import(`./background.js?load=${loads}`)
  await beforePopup?.(chrome)
  await import(`./popup.js?load=${loads}`)
  await settle()
  return {
    chrome,
    // Sends a message to the worker as a script in a page tab would.
    fromTab: (message, url = TEST_PAGE.url) => new Promise((resolve) => {
      let waiting = false
      for (const listener of onRuntimeMessage.listeners) {
        if (listener(message, { id: runtimeId, url, tab: { id: 7 } }, resolve) === true) waiting = true
      }
      if (!waiting) resolve(undefined)
    }),
    messages,
    requests,
    element,
    // On screen: neither the element nor any element popup.html puts it in is hidden.
    visible: (id) => [id, ...(POPUP.enclosing.get(id) ?? [])].every((each) => !element(each).hidden),
    clipButton: (mode) => clipButtons.find((button) => button.dataset.mode === mode),
    statusText: () => element('status').textContent,
  }
}

export function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } })
}

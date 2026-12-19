import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'
import { htmlNodesToBlocks } from './tiptapHtml.js'

const TEXT_NODE = 3
const ELEMENT_NODE = 1

function text(value) {
  return {
    nodeType: TEXT_NODE,
    textContent: value,
  }
}

function element(tagName, children = [], attributes = {}) {
  const normalizedTag = tagName.toUpperCase()
  const childNodes = children
  const elementNode = {
    nodeType: ELEMENT_NODE,
    tagName: normalizedTag,
    childNodes,
    children: childNodes.filter((child) => child.nodeType === ELEMENT_NODE),
    textContent: childNodes.map((child) => child.textContent ?? '').join(''),
    getAttribute(name) {
      return attributes[name] ?? null
    },
  }
  return elementNode
}

test('preserves bold links inside selected paragraphs', () => {
  const blocks = htmlNodesToBlocks([
    element('p', [
      text('Read '),
      element('strong', [
        element('a', [text('Aurora')], { href: 'https://aurora.ink' }),
      ]),
    ]),
  ])

  assert.deepEqual(blocks, [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Read ' },
        {
          type: 'text',
          text: 'Aurora',
          marks: [
            { type: 'bold' },
            { type: 'link', attrs: { href: 'https://aurora.ink', target: '_blank' } },
          ],
        },
      ],
    },
  ])
})

test('resolves relative selected links against the clipped page URL', () => {
  const blocks = htmlNodesToBlocks([
    element('p', [
      element('a', [text('Docs')], { href: '/docs' }),
    ]),
  ], { baseUrl: 'https://aurora.ink/product/overview' })

  assert.deepEqual(blocks, [
    {
      type: 'paragraph',
      content: [
        {
          type: 'text',
          text: 'Docs',
          marks: [{ type: 'link', attrs: { href: 'https://aurora.ink/docs', target: '_blank' } }],
        },
      ],
    },
  ])
})

test('preserves bullet lists from selected HTML', () => {
  const blocks = htmlNodesToBlocks([
    element('ul', [
      element('li', [text('First')]),
      element('li', [text('Second')]),
    ]),
  ])

  assert.deepEqual(blocks, [
    {
      type: 'bulletList',
      content: [
        { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'First' }] }] },
        { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Second' }] }] },
      ],
    },
  ])
})

test('wraps loose inline selected nodes in one paragraph', () => {
  const blocks = htmlNodesToBlocks([
    text('Loose '),
    element('em', [text('inline')]),
    text(' text'),
  ])

  assert.deepEqual(blocks, [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Loose ' },
        { type: 'text', text: 'inline', marks: [{ type: 'italic' }] },
        { type: 'text', text: ' text' },
      ],
    },
  ])
})

test('allows explicit safe URL schemes (http, https, mailto, tel) and relative anchors with http(s) baseUrl', () => {
  const blocks = htmlNodesToBlocks([
    element('p', [
      element('a', [text('Web')], { href: 'https://aurora.ink/docs' }),
      text(' '),
      element('a', [text('Plain')], { href: 'http://example.com/guide' }),
      text(' '),
      element('a', [text('Relative')], { href: '/pricing' }),
      text(' '),
      element('a', [text('Anchor')], { href: '#security' }),
      text(' '),
      element('a', [text('Email')], { href: 'mailto:security@aurora.ink' }),
      text(' '),
      element('a', [text('Phone')], { href: 'tel:+4712345678' }),
    ]),
  ], { baseUrl: 'https://aurora.ink/product/overview' })

  assert.deepEqual(blocks, [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Web', marks: [{ type: 'link', attrs: { href: 'https://aurora.ink/docs', target: '_blank' } }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'Plain', marks: [{ type: 'link', attrs: { href: 'http://example.com/guide', target: '_blank' } }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'Relative', marks: [{ type: 'link', attrs: { href: 'https://aurora.ink/pricing', target: '_blank' } }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'Anchor', marks: [{ type: 'link', attrs: { href: 'https://aurora.ink/product/overview#security', target: '_blank' } }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'Email', marks: [{ type: 'link', attrs: { href: 'mailto:security@aurora.ink', target: '_blank' } }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'Phone', marks: [{ type: 'link', attrs: { href: 'tel:+4712345678', target: '_blank' } }] },
      ],
    },
  ])
})

test('strips unsafe, unknown, and unparseable link schemes while preserving inner text and inline formatting', () => {
  const unsafeHrefs = [
    'JAVASCRIPT:alert(1)',
    '  javascript:void(0)',
    'java\t\nscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'blob:https://aurora.ink/550e8400-e29b-41d4-a716-446655440000',
    'file:///etc/passwd',
    'custom-scheme:payload',
    'http://[::1',
  ]

  for (const baseUrl of ['https://aurora.ink/article', null]) {
    for (const href of unsafeHrefs) {
      const blocks = htmlNodesToBlocks([
        element('p', [
          element('a', [element('strong', [text('Bold')]), text(' label')], { href }),
        ]),
      ], { baseUrl })

      assert.deepEqual(blocks, [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Bold', marks: [{ type: 'bold' }] },
            { type: 'text', text: ' label' },
          ],
        },
      ], `expected unsafe href ${JSON.stringify(href)} with baseUrl=${baseUrl} to drop link mark`)
    }
  }
})

test('rejects relative and malformed links when baseUrl is missing or uses a non-http(s) scheme', () => {
  for (const baseUrl of [null, 'file:///Users/alice/page.html', 'javascript:alert(1)']) {
    const blocks = htmlNodesToBlocks([
      element('p', [
        element('a', [text('Path')], { href: '/docs' }),
        text(' '),
        element('a', [text('Hash')], { href: '#top' }),
        text(' '),
        element('a', [text('Unparseable')], { href: 'http://' }),
      ]),
    ], { baseUrl })

    assert.deepEqual(blocks, [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Path' },
          { type: 'text', text: ' ' },
          { type: 'text', text: 'Hash' },
          { type: 'text', text: ' ' },
          { type: 'text', text: 'Unparseable' },
        ],
      },
    ])
  }
})

test('Readability._fixRelativeUris strips javascript, data, and vbscript links across casing and whitespace', async () => {
  const readabilitySource = await readFile(new URL('./vendor/Readability.js', import.meta.url), 'utf8')
  const sandbox = { URL, module: { exports: null } }
  vm.runInNewContext(readabilitySource, sandbox)
  const Readability = sandbox.module.exports
  function mockLink(href, label) {
    const textChild = { nodeType: TEXT_NODE, textContent: label }
    const link = {
      nodeType: ELEMENT_NODE,
      tagName: 'A',
      href,
      textContent: label,
      childNodes: [textChild],
      get firstChild() {
        return this.childNodes[0] ?? null
      },
      getAttribute(name) {
        return name === 'href' ? this.href : null
      },
      setAttribute(name, value) {
        if (name === 'href') this.href = value
      },
    }
    return link
  }

  const links = [
    mockLink('JAVASCRIPT:alert(1)', 'upper-js'),
    mockLink('  javascript:void(0)', 'padded-js'),
    mockLink('java\tscript:alert(1)', 'tab-js'),
    mockLink('data:text/html,<script>alert(1)</script>', 'data-html'),
    mockLink('vbscript:msgbox(1)', 'vbs'),
    mockLink('/docs', 'safe-relative'),
  ]
  const containerNodes = [...links]
  for (const link of links) {
    link.parentNode = {
      replaceChild(replacement, target) {
        const idx = containerNodes.indexOf(target)
        if (idx !== -1) containerNodes[idx] = replacement
      },
    }
  }

  const fakeReader = {
    TEXT_NODE,
    _doc: {
      baseURI: 'https://aurora.ink/blog/post',
      documentURI: 'https://aurora.ink/blog/post',
      createTextNode(value) {
        return { nodeType: TEXT_NODE, textContent: value }
      },
      createElement(tag) {
        const children = []
        return {
          nodeType: ELEMENT_NODE,
          tagName: tag.toUpperCase(),
          childNodes: children,
          appendChild(child) {
            children.push(child)
          },
        }
      },
    },
    _getAllNodesWithTag(_root, tags) {
      return tags.includes('a') ? links : []
    },
    _forEachNode: Readability.prototype._forEachNode,
  }

  Readability.prototype._fixRelativeUris.call(fakeReader, {})

  assert.deepEqual(containerNodes.slice(0, 5), [
    { nodeType: TEXT_NODE, textContent: 'upper-js' },
    { nodeType: TEXT_NODE, textContent: 'padded-js' },
    { nodeType: TEXT_NODE, textContent: 'tab-js' },
    { nodeType: TEXT_NODE, textContent: 'data-html' },
    { nodeType: TEXT_NODE, textContent: 'vbs' },
  ])
  assert.equal(containerNodes[5].tagName, 'A')
  assert.equal(containerNodes[5].href, 'https://aurora.ink/docs')
})

import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path/posix'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { NOBLE_VENDOR_FILES, expectedVendoredNobleFile, rewriteNobleSource, vendoredNobleFile } from './vendor-noble.mjs'

test('the vendored @noble files are the pinned packages with only their import paths rewritten', async () => {
  for (const file of NOBLE_VENDOR_FILES) {
    assert.equal(await readFile(vendoredNobleFile(file), 'utf8'), await expectedVendoredNobleFile(file), `src/vendor/noble/${file} differs from the installed package; run node scripts/vendor-noble.mjs`)
  }
})

test('src/vendor/noble holds exactly the listed files', async () => {
  const root = fileURLToPath(vendoredNobleFile(''))
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, `${entry.parentPath ?? entry.path}/${entry.name}`))
    .sort()
  assert.deepEqual(files, [...NOBLE_VENDOR_FILES].sort())
})

test('every vendored import is relative and stays inside the vendored files', async () => {
  for (const file of NOBLE_VENDOR_FILES.filter((name) => name.endsWith('.js'))) {
    const source = await readFile(vendoredNobleFile(file), 'utf8')
    assert.doesNotMatch(source, /sourceMappingURL/)
    for (const [, specifier] of source.matchAll(/^(?:import|export)\s[^'";]*?\sfrom\s+['"]([^'"]+)['"]/gm)) {
      assert.match(specifier, /^\.\.?\//, `${file} imports ${specifier}`)
      assert.ok(NOBLE_VENDOR_FILES.includes(path.join(path.dirname(file), specifier)), `${file} imports ${specifier}, which is not vendored`)
    }
  }
})

test('the rewrite touches import statements and the source map line only', () => {
  const source = [
    "import { sha3_256 } from '@noble/hashes/sha3.js';",
    "import { u32 } from \"@noble/hashes/utils.js\";",
    "import { genCrystals } from \"./_crystals.js\";",
    ' * import { ahash } from \'@noble/hashes/utils.js\';',
    'export const x = 1;',
    '//# sourceMappingURL=ml-kem.js.map',
  ].join('\n')
  assert.equal(rewriteNobleSource(source, 'post-quantum/ml-kem.js'), [
    "import { sha3_256 } from '../hashes/sha3.js';",
    "import { u32 } from \"../hashes/utils.js\";",
    "import { genCrystals } from \"./_crystals.js\";",
    ' * import { ahash } from \'@noble/hashes/utils.js\';',
    'export const x = 1;',
    '',
  ].join('\n'))
  assert.equal(rewriteNobleSource('Copyright (c) Paul Miller\n', 'hashes/LICENSE'), 'Copyright (c) Paul Miller\n')
})

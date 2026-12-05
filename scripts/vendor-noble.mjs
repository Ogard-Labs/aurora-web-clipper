import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path/posix'
import { pathToFileURL } from 'node:url'

// Copies the ML-KEM-768 code that seals both-keys captures from the pinned
// @noble devDependencies into src/vendor/noble/, so the extension loads it
// without a bundler and fetches nothing at run time. The copy makes two edits
// only: each `import … from '@noble/<package>/<file>'` becomes a relative path
// to the vendored copy, and the `sourceMappingURL` line is dropped because the
// source maps are not shipped. scripts/vendor-noble.test.mjs checks that the
// committed files are exactly this copy of the installed packages.

export const NOBLE_VENDOR_FILES = [
  'curves/LICENSE',
  'curves/abstract/fft.js',
  'hashes/LICENSE',
  'hashes/_u64.js',
  'hashes/sha3.js',
  'hashes/utils.js',
  'post-quantum/LICENSE',
  'post-quantum/_crystals.js',
  'post-quantum/ml-kem.js',
  'post-quantum/utils.js',
]

const projectRoot = new URL('..', import.meta.url)
// Only real import statements, which start a line; the same text inside the
// packages' JSDoc examples starts with ` * ` and is left alone.
const NOBLE_IMPORT = /^(import\s[^;\n]*?\sfrom\s+)(['"])@noble\/([a-z-]+)\/([^'"\n]+)\2/gm
const SOURCE_MAP_LINE = /^\/\/# sourceMappingURL=.*(?:\n|$)/gm

export function rewriteNobleSource(source, file) {
  if (!file.endsWith('.js')) return source
  const fromDirectory = path.dirname(file)
  return source
    .replace(NOBLE_IMPORT, (_match, statement, quote, packageName, target) => {
      const relative = path.relative(fromDirectory, `${packageName}/${target}`)
      return `${statement}${quote}${relative.startsWith('.') ? relative : `./${relative}`}${quote}`
    })
    .replace(SOURCE_MAP_LINE, '')
}

export function installedNobleFile(file) {
  return new URL(`node_modules/@noble/${file}`, projectRoot)
}

export function vendoredNobleFile(file) {
  return new URL(`src/vendor/noble/${file}`, projectRoot)
}

export async function expectedVendoredNobleFile(file) {
  return rewriteNobleSource(await readFile(installedNobleFile(file), 'utf8'), file)
}

async function main() {
  for (const file of NOBLE_VENDOR_FILES) {
    const target = vendoredNobleFile(file)
    await mkdir(new URL('.', target), { recursive: true })
    await writeFile(target, await expectedVendoredNobleFile(file))
  }
  console.log(`Vendored ${NOBLE_VENDOR_FILES.length} @noble files into src/vendor/noble/.`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}

#!/usr/bin/env node
/**
 * Verify that every declared package entry artifact exists on disk AND that
 * `lib/bin.js` (plus every relative chunk reachable from it) contains zero
 * bare non-`node:` module specifiers so `dsh plugin exec` works without host
 * peerDependencies installed.
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const target = resolve(process.argv[2] ?? process.cwd())

function readManifest() {
  const path = join(target, 'package.json')
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    console.error(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(2)
  }
}

function declaredEntries(manifest) {
  const found = []
  const add = (label, value) => {
    if (typeof value !== 'string') return
    const rel = value.trim().replace(/^\.\//, '')
    if (rel === '' || rel.includes('*')) return
    found.push({ label, rel })
  }

  add('main', manifest.main)
  add('types', manifest.types)
  add('icon', manifest.icon)

  if (typeof manifest.bin === 'string') {
    add('bin', manifest.bin)
  } else if (manifest.bin !== null && typeof manifest.bin === 'object') {
    for (const [name, value] of Object.entries(manifest.bin)) add(`bin[${name}]`, value)
  }

  const { exports } = manifest
  if (typeof exports === 'string') {
    add('exports', exports)
  } else if (exports !== null && typeof exports === 'object') {
    for (const [subpath, value] of Object.entries(exports)) {
      if (typeof value === 'string') {
        add(`exports[${subpath}]`, value)
      } else if (value !== null && typeof value === 'object') {
        for (const [condition, path] of Object.entries(value)) {
          add(`exports[${subpath}].${condition}`, path)
        }
      }
    }
  }

  add('dsh.bundle.patch', manifest.dsh?.bundle?.patch)

  const seen = new Set()
  return found.filter(({ rel }) => {
    if (seen.has(rel)) return false
    seen.add(rel)
    return true
  })
}

function specifiersOf(file) {
  const source = readFileSync(file, 'utf8')
  const statement = /^[ \t]*(?:import|export)\b[^\n]*?\bfrom\s*["']([^"']+)["']/gm
  const sideEffect = /^[ \t]*import\s*["']([^"']+)["']/gm
  const dynamic = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g
  const found = [
    ...source.matchAll(statement),
    ...source.matchAll(sideEffect),
    ...source.matchAll(dynamic),
  ].map(match => match[1])
  return [...new Set(found)]
}

function reachableModules(entry) {
  const seen = new Set()
  const queue = [entry]
  while (queue.length > 0) {
    const file = queue.pop()
    if (!file || seen.has(file) || !existsSync(file)) continue
    seen.add(file)
    for (const specifier of specifiersOf(file)) {
      if (specifier.startsWith('.')) queue.push(resolve(dirname(file), specifier))
    }
  }
  return [...seen]
}

const manifest = readManifest()
const entries = declaredEntries(manifest)
if (entries.length === 0) {
  console.error(`${manifest.name ?? '(unnamed)'} declares no entry artifact at all`)
  process.exit(2)
}

const missing = []
console.log(`Entry artifacts of ${manifest.name ?? '(unnamed)'}@${manifest.version ?? '?'}`)
console.log(`  ${target}`)
console.log('')

for (const { label, rel } of entries) {
  const present = existsSync(join(target, rel))
  if (!present) missing.push({ label, rel })
  console.log(`  ${present ? 'ok     ' : 'MISSING'} ${rel.padEnd(40)} ${label}`)
}

console.log('')
if (missing.length > 0) {
  console.error(`${missing.length} of ${entries.length} declared artifact(s) are missing:`)
  for (const { label, rel } of missing) console.error(`  - ${rel}  (${label})`)
  process.exit(1)
}

const binEntry = join(target, 'lib', 'bin.js')
if (existsSync(binEntry)) {
  const modules = reachableModules(binEntry)
  const offenders = []
  for (const file of modules) {
    for (const specifier of specifiersOf(file)) {
      if (specifier.startsWith('.') || specifier.startsWith('node:')) continue
      offenders.push(`${file.slice(target.length + 1)} imports bare specifier "${specifier}"`)
    }
  }
  if (offenders.length > 0) {
    console.error('Standalone CLI peer-isolation check FAILED:')
    for (const offender of offenders) console.error(`  - ${offender}`)
    process.exit(1)
  }
  console.log(`CLI peer-isolation ok (${modules.length} module(s) reachable from lib/bin.js, 0 bare specifiers).`)
}

const clientEntry = join(target, 'lib', 'client.js')
if (existsSync(clientEntry)) {
  const source = readFileSync(clientEntry, 'utf8')
  const escapedId = manifest.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const headerRe = new RegExp(
    `window\\.__ModuleLoader__\\.load\\(\\s*\\{\\s*id:\\s*["']${escapedId}["'],\\s*factory:\\s*\\(require\\)\\s*=>\\s*\\{`,
  )
  const footerRe = /return\s+module\.exports;\s*\}\s*\}\s*\);?\s*$/
  if (!headerRe.test(source) || !footerRe.test(source)) {
    console.error('Client bundle wrapper check FAILED for lib/client.js:')
    console.error(`  Expected window.__ModuleLoader__.load({ id: "${manifest.name}", factory: (require) => { ... return module.exports; } });`)
    console.error('  Fix: restore the __ModuleLoader__ banner/footer in tsdown.config.ts.')
    process.exit(1)
  }
  console.log(`Client bundle wrapper ok (lib/client.js uses __ModuleLoader__.load for "${manifest.name}").`)
}

console.log(`${entries.length} declared artifact(s) present.`)
process.exit(0)

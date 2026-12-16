import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const clientDir = join(root, 'src', 'client')

const HOST_REGISTERED = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
] as const

function clientExternals(): string[] {
  const source = readFileSync(join(root, 'tsdown.config.ts'), 'utf8')
  const block = /const CLIENT_EXTERNALS = \[([\s\S]*?)\] as const/.exec(source)
  if (block === null) throw new Error('CLIENT_EXTERNALS not found in tsdown.config.ts')
  const body = (block[1] ?? '').replace(/^[ \t]*\/\/.*$/gm, '')
  return [...body.matchAll(/^[ \t]*'([^']+)',[ \t]*$/gm)].map(m => m[1] as string)
}

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full))
    else if (/\.tsx?$/.test(name)) out.push(full)
  }
  return out
}

function valueImports(source: string): { specifier: string; line: number }[] {
  const found: { specifier: string; line: number }[] = []
  for (const match of source.matchAll(/^[ \t]*import\b([\s\S]*?)from[ \t]+'([^']+)'/gm)) {
    const clause = match[1] ?? ''
    const specifier = match[2] ?? ''
    if (/^\s*type\b/.test(clause)) continue
    if (/^\s*\{[\s\S]*\}\s*$/.test(clause)) {
      const names = clause
        .replace(/[{}]/g, '')
        .split(',')
        .map(p => p.trim())
        .filter(Boolean)
      if (names.length > 0 && names.every(n => /^type\s/.test(n))) continue
    }
    const line = (source.slice(0, match.index).match(/\n/g)?.length ?? 0) + 1
    found.push({ specifier, line })
  }
  return found
}

describe('browser client runtime import safety', () => {
  const files = sourceFiles(clientDir)
  const externals = clientExternals()

  it('scans all client source files and status-paths.ts for zero node:* imports', () => {
    expect(files.length).toBeGreaterThanOrEqual(4)
    const statusPaths = readFileSync(join(root, 'src', 'status-paths.ts'), 'utf8')
    expect(statusPaths).not.toMatch(/from\s+['"]node:|import\s*\(\s*['"]node:/)
    for (const file of files) {
      expect(readFileSync(file, 'utf8')).not.toMatch(/from\s+['"]node:/)
    }
  })

  it('every external value import is registered by DSH __ModuleLoader__', () => {
    const offenders: string[] = []
    for (const file of files) {
      for (const { specifier, line } of valueImports(readFileSync(file, 'utf8'))) {
        if (specifier.startsWith('.') || specifier.startsWith('node:')) continue
        if (!externals.includes(specifier)) continue
        if (!(HOST_REGISTERED as readonly string[]).includes(specifier)) {
          offenders.push(`${relative(root, file)}:${line} requires unregistered ${specifier}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('no bare third-party import is left un-externalized to be bundled into lib/client.js', () => {
    const bundled: string[] = []
    for (const file of files) {
      for (const { specifier, line } of valueImports(readFileSync(file, 'utf8'))) {
        if (specifier.startsWith('.') || specifier.startsWith('node:')) continue
        if (externals.includes(specifier)) continue
        bundled.push(`${relative(root, file)}:${line} bundles ${specifier}`)
      }
    }
    expect(bundled).toEqual([])
  })
})

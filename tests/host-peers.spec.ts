import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { hostPeersInfo, resolveDshHome, withFileLock, writeFileAtomic } from '../src/host-peers.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const libDir = join(root, 'lib')

function specifiersOf(file: string): string[] {
  const source = readFileSync(file, 'utf8')
  const statement = /^[ \t]*(?:import|export)\b[^\n]*?\bfrom\s*["']([^"']+)["']/gm
  const sideEffect = /^[ \t]*import\s*["']([^"']+)["']/gm
  const dynamic = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g
  const found = [
    ...source.matchAll(statement),
    ...source.matchAll(sideEffect),
    ...source.matchAll(dynamic),
  ].map(match => match[1] as string)
  return [...new Set(found)]
}

function reachableModules(entry: string): string[] {
  const seen = new Set<string>()
  const queue = [entry]
  while (queue.length > 0) {
    const file = queue.pop() as string
    if (seen.has(file) || !existsSync(file)) continue
    seen.add(file)
    for (const specifier of specifiersOf(file)) {
      if (specifier.startsWith('.')) queue.push(resolve(dirname(file), specifier))
    }
  }
  return [...seen]
}

describe('standalone CLI peer isolation & host-peers fallback', () => {
  const built = existsSync(join(libDir, 'bin.js'))

  it.skipIf(!built)('lib/bin.js reaches zero bare non-node specifiers', () => {
    const modules = reachableModules(join(libDir, 'bin.js'))
    expect(modules.length).toBeGreaterThanOrEqual(1)
    expect(modules.some(file => file.endsWith('bin.js'))).toBe(true)

    const offenders: string[] = []
    for (const file of modules) {
      for (const specifier of specifiersOf(file)) {
        if (specifier.startsWith('.') || specifier.startsWith('node:')) continue
        offenders.push(`${file.slice(root.length + 1)} imports ${specifier}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it.skipIf(!built)('lib/index.js keeps host peers external', () => {
    const specifiers = specifiersOf(join(libDir, 'index.js'))
    expect(specifiers).not.toContain('@deepseek-ai/dsh-atomic-write')
    expect(specifiers).toContain('@deepseek-ai/dsh-llm')
    expect(specifiers).toContain('@deepseek-ai/schemastery')
  })

  it('no source module reachable from src/bin.ts statically imports a host peer', () => {
    const srcDir = join(root, 'src')
    const staticImports = (file: string): string[] => {
      const source = readFileSync(file, 'utf8')
      return [
        ...source.matchAll(/^[ \t]*import\b[^\n]*?\bfrom\s*['"]([^'"]+)['"]/gm),
        ...source.matchAll(/^[ \t]*import\s*['"]([^'"]+)['"]/gm),
      ].map(match => match[1] as string)
    }

    const seen = new Set<string>()
    const queue = [join(srcDir, 'bin.ts')]
    const offenders: string[] = []
    while (queue.length > 0) {
      const file = queue.pop() as string
      if (seen.has(file) || !existsSync(file)) continue
      seen.add(file)
      for (const specifier of staticImports(file)) {
        if (specifier.startsWith('.')) {
          const base = resolve(dirname(file), specifier)
          for (const candidate of [base, `${base}.ts`, `${base}.tsx`]) {
            if (existsSync(candidate)) queue.push(candidate)
          }
          continue
        }
        if (specifier.startsWith('node:')) continue
        offenders.push(`${file.slice(root.length + 1)} statically imports ${specifier}`)
      }
    }
    expect(seen.size).toBeGreaterThan(2)
    expect(offenders).toEqual([])
  })

  it('package.json declares ONLY @deepseek-ai/schemastery in dependencies', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
      engines?: { dsh?: string }
    }
    expect(Object.keys(manifest.dependencies ?? {})).toEqual(['@deepseek-ai/schemastery'])
    expect(manifest.engines?.dsh).toBe('>=0.1.7-rc.1 <0.4.0-0')
    expect(manifest.peerDependencies?.['@deepseek-ai/dsh-atomic-write']).toBeDefined()
    expect(manifest.peerDependencies?.['@earendil-works/pi-ai']).toBeDefined()
  })

  const scratchDirs: string[] = []
  afterEach(async () => {
    for (const d of scratchDirs.splice(0)) await rm(d, { recursive: true, force: true })
  })

  it('writes atomically and serializes concurrent file-lock writers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xhx-peers-'))
    scratchDirs.push(dir)
    const target = join(dir, 'vault', 'credentials.json')
    await writeFileAtomic(target, '{"ok":true}\n', { mode: 0o600, dirMode: 0o700 })
    expect(await readFile(target, 'utf8')).toBe('{"ok":true}\n')
    expect(await readdir(dirname(target))).toEqual(['credentials.json'])

    let active = 0
    let peak = 0
    const order: string[] = []
    const run = (label: string, delayMs: number) =>
      withFileLock(target, async () => {
        active += 1
        peak = Math.max(peak, active)
        order.push(`${label}:start`)
        if (delayMs > 0) await new Promise(done => setTimeout(done, delayMs))
        order.push(`${label}:end`)
        active -= 1
      })
    await Promise.all([run('a', 40), run('b', 0)])
    expect(peak).toBe(1)
    expect(order.indexOf('a:end')).toBe(order.indexOf('a:start') + 1)
    expect(order.indexOf('b:end')).toBe(order.indexOf('b:start') + 1)

    await writeFile(join(dir, 'dummy.txt'), '1', 'utf8')
    expect(['host', 'fallback']).toContain((await hostPeersInfo()).atomicWrite)
    expect(resolveDshHome('/custom/dsh')).toBe(resolve('/custom/dsh'))
  })
})

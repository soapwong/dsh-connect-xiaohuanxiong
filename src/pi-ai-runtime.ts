/**
 * Detect which `@earendil-works/pi-ai` generation is resolved at runtime
 * (`modern` for 0.87+ / 1.x, `legacy` for 0.85.x) using `import.meta.resolve`
 * without statically importing `@earendil-works/pi-ai` into `lib/bin.js`.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export type PiAiGeneration = 'modern' | 'legacy'

export interface PiAiRuntimeInfo {
  generation: PiAiGeneration
  version: string | undefined
  resolvedFrom: string | undefined
  resolvedLocally: boolean
}

let cached: PiAiRuntimeInfo | undefined

export function piAiRuntimeInfo(): PiAiRuntimeInfo {
  cached ??= piAiRuntimeFor(resolveModuleFile())
  return cached
}

export function piAiRuntimeFor(resolvedFrom: string | undefined): PiAiRuntimeInfo {
  if (resolvedFrom === undefined) {
    return { generation: 'modern', resolvedFrom: undefined, version: undefined, resolvedLocally: false }
  }
  const version = readVersion(resolvedFrom)
  return { generation: generationOf(version), resolvedFrom, version, resolvedLocally: true }
}

function resolveModuleFile(): string | undefined {
  try {
    return fileURLToPath(import.meta.resolve('@earendil-works/pi-ai'))
  } catch {
    return undefined
  }
}

function readVersion(moduleFile: string | undefined): string | undefined {
  if (moduleFile === undefined) return undefined
  let directory = dirname(moduleFile)
  for (let depth = 0; depth < 4; depth += 1) {
    try {
      const parsed = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as {
        name?: unknown
        version?: unknown
      }
      if (parsed.name === '@earendil-works/pi-ai' && typeof parsed.version === 'string') {
        return parsed.version
      }
    } catch {
      // keep walking up
    }
    const parent = dirname(directory)
    if (parent === directory) return undefined
    directory = parent
  }
  return undefined
}

export function generationOf(version: string | undefined): PiAiGeneration {
  if (version === undefined) return 'legacy'
  const major = /^(\d+)\./u.exec(version)
  if (major !== null && Number(major[1]) >= 1) return 'modern'
  const match = /^0\.(\d+)\./u.exec(version)
  if (match === null) return 'legacy'
  return Number(match[1]) >= 87 ? 'modern' : 'legacy'
}

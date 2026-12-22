#!/usr/bin/env node
/**
 * Repository invariant checks for `dsh-connect-xiaohuanxiong`.
 *
 * Every check prints the exact file, type, or helper to use as the fix so an
 * agent or contributor knows immediately how to resolve a violation.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const root = resolve(process.argv[2] ?? process.cwd())
const errors = []

function fail(rule, detail, fix) {
  errors.push(`[${rule}] ${detail}\n  Fix: ${fix}`)
}

function walkSourceFiles(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) {
      out.push(...walkSourceFiles(full))
    } else if (/\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/.test(name)) {
      out.push(full)
    }
  }
  return out
}

const manifestPath = join(root, 'package.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

// 1. Runtime dependencies must stay strictly limited to @deepseek-ai/schemastery
const deps = Object.keys(manifest.dependencies ?? {}).sort()
if (deps.length !== 1 || deps[0] !== '@deepseek-ai/schemastery') {
  fail(
    'deps-allowlist',
    `package.json dependencies must be strictly ["@deepseek-ai/schemastery"], found ${JSON.stringify(deps)}.`,
    'Move DSH/host/React/pi-ai packages to peerDependencies (and devDependencies for local builds/tests) in package.json.',
  )
}

// 2. engines.dsh must match every @deepseek-ai/dsh-* peerDependency range
const enginesDsh = manifest.engines?.dsh
if (typeof enginesDsh !== 'string' || enginesDsh.trim() === '') {
  fail(
    'engines-dsh-range',
    'package.json engines.dsh is missing or empty.',
    'Set package.json engines.dsh to match the @deepseek-ai/dsh-* peerDependencies range.',
  )
} else {
  for (const [name, range] of Object.entries(manifest.peerDependencies ?? {})) {
    if (!name.startsWith('@deepseek-ai/dsh-')) continue
    if (range !== enginesDsh) {
      fail(
        'engines-dsh-range',
        `peerDependencies["${name}"] is "${range}" but engines.dsh is "${enginesDsh}".`,
        `Update package.json peerDependencies["${name}"] or engines.dsh so all @deepseek-ai/dsh-* peer ranges match identically.`,
      )
    }
  }
}

const srcDir = join(root, 'src')
const srcFiles = walkSourceFiles(srcDir)

function stripCommentsPreserveLines(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\r\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/.*$/gm, (_, prefix) => prefix)
}

for (const file of srcFiles) {
  const rel = relative(root, file).replace(/\\/g, '/')
  const content = stripCommentsPreserveLines(readFileSync(file, 'utf8'))
  const lines = content.split(/\r?\n/)

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const loc = `${rel}:${i + 1}`

    // 3. No hardcoded package version literals in src/ (excluding src/version.ts)
    if (rel !== 'src/version.ts') {
      const versionMatch = /['"](0\.\d+\.\d+)['"]/.exec(line)
      if (versionMatch !== null) {
        fail(
          'no-hardcoded-version',
          `${loc} contains hardcoded version literal "${versionMatch[1]}".`,
          'Import XIAOHUANXIONG_CONNECT_VERSION from src/version.ts instead of hardcoding a version string.',
        )
      }
    }

    // 4. Never reference the CAPTCHA-gated daily-claim endpoint
    if (line.includes('/api/web/points/v2/daily-claim')) {
      fail(
        'no-daily-claim-automation',
        `${loc} references /api/web/points/v2/daily-claim.`,
        'Do not automate or call the CAPTCHA-gated daily-claim endpoint. Keep daily points read-only and link users to https://xiaohuanxiong.com.',
      )
    }

    // 5a. Never register shell.quota-notice
    if (rel.startsWith('src/client/') && line.includes('shell.quota-notice')) {
      fail(
        'slot-collision-guard',
        `${loc} references reserved slot "shell.quota-notice".`,
        'Leave shell.quota-notice unclaimed to avoid colliding with co-installed plugins.',
      )
    }

    // 5b. Model label priority must not collide with WorkBuddy (-105) or Qoder (-101)
    const prioMatch = /export const XIAOHUANXIONG_MODEL_LABEL_PRIORITY\s*=\s*(-?\d+)/.exec(line)
    if (prioMatch !== null) {
      const value = Number(prioMatch[1])
      if (value === -105 || value === -101) {
        fail(
          'model-label-priority',
          `${loc} sets XIAOHUANXIONG_MODEL_LABEL_PRIORITY to ${value}, which collides with a co-installed plugin (-105 WorkBuddy, -101 Qoder).`,
          'Use a distinct priority such as -109 in src/client/model-label-seat.ts (or src/client/index.tsx where defined).',
        )
      }
    }

    // 6. Centralize canonical account ID resolution
    if (/\.accountId\s*\?\?\s*xiaohuanxiongAccountId\(/.test(line)) {
      fail(
        'canonical-account-id',
        `${loc} duplicates "accountId ?? xiaohuanxiongAccountId(...)".`,
        'Import and call canonicalAccountId(cred) from src/store.ts instead.',
      )
    }
  }
}

if (errors.length > 0) {
  console.error(`check-invariants: FAILED (${errors.length} violation(s))\n`)
  for (const err of errors) {
    console.error(`- ${err}\n`)
  }
  process.exit(1)
}

console.log(`check-invariants: ok (${srcFiles.length} source files scanned, 0 violations)`)

/**
 * Host peer utilities with standalone CLI fallbacks (`dsh plugin exec` runs
 * without host `peerDependencies` installed).
 *
 * Never statically import `@deepseek-ai/*` here: `lib/bin.js` reaches this
 * module, and any static import of a peer throws `ERR_MODULE_NOT_FOUND` at
 * module evaluation time outside a booted DSH host.
 */

import { randomBytes } from 'node:crypto'
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export interface WriteAtomicOptions {
  mode: number
  dirMode?: number
}

export interface FileLockOptions {
  waitMs?: number
}

const ATOMIC_WRITE_SPECIFIER = '@deepseek-ai/dsh-atomic-write'

interface AtomicWriteModule {
  writeFileAtomic: (filename: string, content: string, options: WriteAtomicOptions) => Promise<void>
  withFileLock: <T>(filename: string, operation: () => Promise<T>, options?: FileLockOptions) => Promise<T>
}

async function loadHostModule<T>(specifier: string): Promise<T | undefined> {
  try {
    return (await import(specifier)) as T
  } catch {
    return undefined
  }
}

let atomicWritePromise: Promise<AtomicWriteModule | undefined> | undefined

function hostAtomicWrite(): Promise<AtomicWriteModule | undefined> {
  atomicWritePromise ??= loadHostModule<AtomicWriteModule>(ATOMIC_WRITE_SPECIFIER)
  return atomicWritePromise
}

const DSH_HOME_DIR_NAME = '.dsh'
const DSH_HOME_ENV = 'DSH_HOME'

function expandHomePath(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

export function resolveDshHome(configured?: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env[DSH_HOME_ENV]
  const chosen =
    configured ??
    (fromEnv !== undefined && fromEnv.trim().length > 0 ? fromEnv : join(homedir(), DSH_HOME_DIR_NAME))
  return resolve(expandHomePath(chosen))
}

const WINDOWS_TRANSIENT_RENAME_ERRORS = new Set(['EACCES', 'EBUSY', 'EPERM'])
const WINDOWS_RENAME_RETRY_INITIAL_MS = 20
const WINDOWS_RENAME_RETRY_MAX_MS = 200
const WINDOWS_RENAME_RETRY_LIMIT = 8

function isTransientWindowsRenameError(error: unknown): boolean {
  if (process.platform !== 'win32') return false
  return WINDOWS_TRANSIENT_RENAME_ERRORS.has((error as NodeJS.ErrnoException | undefined)?.code ?? '')
}

async function renameAtomicTemp(temp: string, filename: string): Promise<void> {
  let delay = WINDOWS_RENAME_RETRY_INITIAL_MS
  for (let retries = 0; ; retries += 1) {
    try {
      await rename(temp, filename)
      return
    } catch (error: unknown) {
      if (!isTransientWindowsRenameError(error) || retries >= WINDOWS_RENAME_RETRY_LIMIT) throw error
    }
    await new Promise(done => setTimeout(done, delay))
    delay = Math.min(delay * 2, WINDOWS_RENAME_RETRY_MAX_MS)
  }
}

async function fallbackWriteFileAtomic(
  filename: string,
  content: string,
  options: WriteAtomicOptions,
): Promise<void> {
  await mkdir(dirname(filename), {
    recursive: true,
    ...(options.dirMode === undefined ? {} : { mode: options.dirMode }),
  })
  const temp = `${filename}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(temp, content, { mode: options.mode, flag: 'wx' })
    await renameAtomicTemp(temp, filename)
  } catch (error: unknown) {
    await rm(temp, { force: true })
    throw error
  }
}

async function isLockContention(error: unknown, lockPath: string): Promise<boolean> {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'EEXIST') return true
  if (code !== 'EPERM') return false
  try {
    await lstat(lockPath)
    return true
  } catch {
    return false
  }
}

const LOCK_RETRY_INITIAL_MS = 20
const LOCK_RETRY_MAX_MS = 200
const DEFAULT_LOCK_WAIT_MS = 2000

async function fallbackWithFileLock<T>(
  filename: string,
  operation: () => Promise<T>,
  options?: FileLockOptions,
): Promise<T> {
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 })
  const lockPath = `${filename}.lock`
  const deadline = Date.now() + (options?.waitMs ?? DEFAULT_LOCK_WAIT_MS)
  let delay = LOCK_RETRY_INITIAL_MS
  let retriedUnconfirmedEperm = false
  for (;;) {
    try {
      await writeFile(lockPath, `${process.pid}\n`, { mode: 0o600, flag: 'wx' })
      break
    } catch (error: unknown) {
      if (!(await isLockContention(error, lockPath))) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (process.platform !== 'win32' || code !== 'EPERM' || retriedUnconfirmedEperm) throw error
        retriedUnconfirmedEperm = true
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`atomic-write: timed out waiting for writer lock at ${lockPath}`)
    }
    await new Promise(done => setTimeout(done, delay))
    delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS)
  }
  try {
    return await operation()
  } finally {
    await rm(lockPath, { force: true })
  }
}

export async function writeFileAtomic(
  filename: string,
  content: string,
  options: WriteAtomicOptions,
): Promise<void> {
  const host = await hostAtomicWrite()
  if (host === undefined) return fallbackWriteFileAtomic(filename, content, options)
  return host.writeFileAtomic(filename, content, options)
}

export async function withFileLock<T>(
  filename: string,
  operation: () => Promise<T>,
  options?: FileLockOptions,
): Promise<T> {
  const host = await hostAtomicWrite()
  if (host === undefined) return fallbackWithFileLock(filename, operation, options)
  return host.withFileLock(filename, operation, options)
}

export async function hostPeersInfo(): Promise<{ atomicWrite: 'host' | 'fallback' }> {
  return { atomicWrite: (await hostAtomicWrite()) === undefined ? 'fallback' : 'host' }
}

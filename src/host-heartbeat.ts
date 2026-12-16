/**
 * Host heartbeat file written to `$DSH_HOME/.xiaohuanxiong-host-heartbeat.json`
 * when the host provider mounts, read by the standalone `doctor` and `status` CLI.
 */

import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { resolveDshHome } from './host-peers.ts'
import { XIAOHUANXIONG_CONNECT_VERSION } from './version.ts'

export const XIAOHUANXIONG_HOST_HEARTBEAT_FILENAME = '.xiaohuanxiong-host-heartbeat.json'

const HEARTBEAT_FORMAT_VERSION = 2
const READABLE_HEARTBEAT_VERSIONS: readonly number[] = [1, 2]

export interface XiaohuanxiongHostHeartbeat {
  version: (typeof READABLE_HEARTBEAT_VERSIONS)[number]
  package: 'dsh-connect-xiaohuanxiong'
  pluginVersion: string
  registeredAt: number
  pid: number
  hostStartedAt?: number
}

export interface XiaohuanxiongHostHeartbeatOwner {
  readonly path: string
  readonly contents: string
}

export function xiaohuanxiongHostHeartbeatPath(): string {
  return join(resolveDshHome(), XIAOHUANXIONG_HOST_HEARTBEAT_FILENAME)
}

export const PROCESS_PROBE_OPTIONS = { encoding: 'utf8', windowsHide: true } as const
const PROCESS_PROBE_TIMEOUT_MS = 30_000

export function processProbeOptions(): {
  encoding: 'utf8'
  windowsHide: true
  timeout: number
  env: NodeJS.ProcessEnv
} {
  return {
    ...PROCESS_PROBE_OPTIONS,
    timeout: PROCESS_PROBE_TIMEOUT_MS,
    env: { ...process.env, LC_ALL: 'C' },
  }
}

export function processStartProbe(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[] } {
  if (platform === 'win32') {
    return {
      file: 'powershell',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).StartTime.ToUniversalTime().ToString('o')`,
      ],
    }
  }
  return { file: 'ps', args: ['-o', 'lstart=', '-p', String(pid)] }
}

export function processStartTimeMs(pid: number): number | undefined {
  try {
    const probe = processStartProbe(pid)
    const output = execFileSync(probe.file, probe.args, processProbeOptions())
    const parsed = Date.parse(output.trim())
    return Number.isFinite(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

export const HOST_START_REFERENCE_TOLERANCE_MS = 120_000
export const LEGACY_REFERENCE_TOLERANCE_MS = 12 * 60 * 60 * 1_000

export function isHeartbeatProcessAlive(heartbeat: XiaohuanxiongHostHeartbeat): boolean {
  if (!Number.isInteger(heartbeat.pid) || heartbeat.pid <= 0) return false
  try {
    process.kill(heartbeat.pid, 0)
  } catch {
    return false
  }
  const startedAt = processStartTimeMs(heartbeat.pid)
  if (startedAt === undefined) return true
  const recorded = heartbeat.hostStartedAt
  if (recorded !== undefined && Number.isFinite(recorded)) {
    return Math.abs(startedAt - recorded) < HOST_START_REFERENCE_TOLERANCE_MS
  }
  return Math.abs(startedAt - heartbeat.registeredAt) < LEGACY_REFERENCE_TOLERANCE_MS
}

export async function readHostHeartbeat(): Promise<XiaohuanxiongHostHeartbeat | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(xiaohuanxiongHostHeartbeatPath(), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const doc = parsed as Record<string, unknown>
    if (!READABLE_HEARTBEAT_VERSIONS.includes(doc['version'] as number)) return undefined
    if (doc['package'] !== 'dsh-connect-xiaohuanxiong') return undefined
    const pid = doc['pid']
    const registeredAt = doc['registeredAt']
    if (typeof pid !== 'number' || typeof registeredAt !== 'number') return undefined
    const hostStartedAt = doc['hostStartedAt']
    return {
      version: doc['version'] as (typeof READABLE_HEARTBEAT_VERSIONS)[number],
      package: 'dsh-connect-xiaohuanxiong',
      pluginVersion:
        typeof doc['pluginVersion'] === 'string' ? doc['pluginVersion'] : XIAOHUANXIONG_CONNECT_VERSION,
      registeredAt,
      pid,
      ...(typeof hostStartedAt === 'number' && Number.isFinite(hostStartedAt) ? { hostStartedAt } : {}),
    }
  } catch {
    return undefined
  }
}

export async function writeHostHeartbeat(): Promise<XiaohuanxiongHostHeartbeatOwner> {
  const path = xiaohuanxiongHostHeartbeatPath()
  await mkdir(dirname(path), { recursive: true })
  const hostStartedAt = processStartTimeMs(process.pid)
  const heartbeat: XiaohuanxiongHostHeartbeat = {
    version: HEARTBEAT_FORMAT_VERSION,
    package: 'dsh-connect-xiaohuanxiong',
    pluginVersion: XIAOHUANXIONG_CONNECT_VERSION,
    registeredAt: Date.now(),
    pid: process.pid,
    ...(hostStartedAt === undefined ? {} : { hostStartedAt }),
  }
  const contents = `${JSON.stringify({ ...heartbeat, registrationId: randomUUID() }, null, 2)}\n`
  await writeFile(path, contents, { mode: 0o600 })
  return { path, contents }
}

export async function clearHostHeartbeat(owner?: XiaohuanxiongHostHeartbeatOwner): Promise<void> {
  if (owner === undefined) return
  let current: string
  try {
    current = await readFile(owner.path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (current === owner.contents) await rm(owner.path, { force: true })
}

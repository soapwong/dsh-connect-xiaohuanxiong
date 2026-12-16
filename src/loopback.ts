/**
 * Loopback and same-listener Host / Origin admission guards for both the
 * loopback OpenAI shim (`hostIsLoopback`) and the Settings Web routes
 * (`hostMatchesListener`, `originIsLoopback`).
 */

import { isIP } from 'node:net'

export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '[::1]'])

function isIpLiteral(value: string): boolean {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(value)) {
    return value
      .split('.')
      .every(part => Number(part) <= 255 && !(part.length > 1 && part.startsWith('0')))
  }
  const inner = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value
  return isIP(inner) === 6
}

function isIpv4Loopback(hostname: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(hostname)
  if (match === null) return false
  const octets = match.slice(1, 5).map(part => Number(part))
  if (octets.some(octet => octet > 255)) return false
  if (match.slice(1, 5).some(part => part.length > 1 && part.startsWith('0'))) return false
  return octets[0] === 127
}

export function hostnameOfHost(host: string): string {
  let hostname = host.trim().toLowerCase()
  if (hostname.startsWith('[')) {
    const end = hostname.indexOf(']')
    if (end === -1) return hostname
    const after = hostname.slice(end + 1)
    if (after !== '' && !/^:\d+$/.test(after)) return hostname
    return hostname.slice(0, end + 1)
  }
  const colon = hostname.lastIndexOf(':')
  if (colon !== -1 && /^\d+$/.test(hostname.slice(colon + 1))) hostname = hostname.slice(0, colon)
  return hostname
}

export type TrustedHosts = () => readonly string[]

interface AuthorityParts {
  hostname: string
  host: string
}

function authorityParts(authority: string, scheme: 'http:' | 'https:' = 'http:'): AuthorityParts | undefined {
  try {
    const url = new URL(`${scheme}//${authority}`)
    if (
      url.pathname !== '/' ||
      url.username !== '' ||
      url.password !== '' ||
      url.search !== '' ||
      url.hash !== ''
    ) {
      return undefined
    }
    return { hostname: url.hostname, host: url.host }
  } catch {
    return undefined
  }
}

export function assertTrustedAuthority(entry: string): void {
  const parsed = authorityParts(entry)
  if (parsed === undefined || parsed.host.toLowerCase() !== entry.toLowerCase()) {
    throw new Error(
      `dsh-connect-xiaohuanxiong: trustedHosts entry ${JSON.stringify(entry)} is not a bare host[:port] authority`,
    )
  }
}

function matchesTrustedAuthority(
  parts: AuthorityParts,
  trustedHosts: readonly string[],
  scheme: 'http:' | 'https:' = 'http:',
): boolean {
  return trustedHosts.some(entry => {
    const configured = authorityParts(entry, scheme)
    if (configured === undefined) return false
    if (configured.host === configured.hostname) return configured.hostname === parts.hostname
    return configured.host === parts.host
  })
}

function trustedList(getter: TrustedHosts | undefined): readonly string[] {
  return getter === undefined ? [] : getter()
}

function isLocalHostname(hostname: string): boolean {
  const name = hostname.endsWith('.') && !hostname.endsWith('..') ? hostname.slice(0, -1) : hostname
  return LOOPBACK_HOSTS.has(name) || name === '::1' || isIpv4Loopback(name)
}

export function hostIsLoopback(host: string | undefined): boolean {
  if (host === undefined || host.trim() === '') return false
  return isLocalHostname(hostnameOfHost(host))
}

export function hostMatchesListener(
  host: string | undefined,
  localAddress: string | undefined,
  trustedHosts?: TrustedHosts,
): boolean {
  if (host === undefined || host.trim() === '') return false
  const hostname = hostnameOfHost(host)
  if (isLocalHostname(hostname)) return true
  if (hostname === '0.0.0.0' || hostname === '[::]') return false
  const parts = authorityParts(host.trim())
  if (parts !== undefined && matchesTrustedAuthority(parts, trustedList(trustedHosts))) return true
  if (localAddress === undefined || localAddress.trim() === '') return false
  const local = localAddress.trim().toLowerCase()
  if (!isIpLiteral(local) && !isIpLiteral(`[${local}]`)) return false
  const bare = (value: string): string =>
    value.startsWith('[') && value.endsWith(']') && isIP(value.slice(1, -1)) === 6
      ? value.slice(1, -1)
      : value
  return bare(hostname) === bare(local)
}

export function originIsLoopback(
  origin: string | undefined,
  localAddress?: string | undefined,
  trustedHosts?: TrustedHosts,
): boolean {
  if (origin === undefined || origin.trim() === '') return true
  try {
    const { protocol, hostname, host } = new URL(origin)
    const scheme = protocol === 'https:' ? 'https:' : protocol === 'http:' ? 'http:' : undefined
    if (scheme === undefined) return false
    if (isLocalHostname(hostname)) return true
    const parts = authorityParts(host, scheme)
    if (parts !== undefined && matchesTrustedAuthority(parts, trustedList(trustedHosts), scheme)) return true
    return hostMatchesListener(hostname, localAddress, trustedHosts)
  } catch {
    return false
  }
}

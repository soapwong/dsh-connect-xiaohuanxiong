/**
 * Build-time injected package version (`tsdown.config.ts`).
 */

declare const __DSH_XIAOHUANXIONG_VERSION__: string

export const XIAOHUANXIONG_CONNECT_VERSION: string =
  typeof __DSH_XIAOHUANXIONG_VERSION__ === 'string' && __DSH_XIAOHUANXIONG_VERSION__ !== ''
    ? __DSH_XIAOHUANXIONG_VERSION__
    : '0.0.0-dev'

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'

const isolatedHome = mkdtempSync(join(tmpdir(), 'dsh-connect-xiaohuanxiong-test-'))

const isolatedEnv = {
  DSH_HOME: isolatedHome,
  HOME: isolatedHome,
  USERPROFILE: isolatedHome,
  LOCALAPPDATA: join(isolatedHome, 'AppData', 'Local'),
  APPDATA: join(isolatedHome, 'AppData', 'Roaming'),
  XDG_CONFIG_HOME: join(isolatedHome, '.config'),
  BOX_AGENT_CONFIG_DIR: '',
  XIAOHUANXIONG_AUTH_FILE: '',
  BOX_AGENT_AUTH_TOKEN: '',
  OFFICEV3_AUTH_TOKEN: '',
  RACCOON_ACCESS_TOKEN: '',
  RACCOON_TOKEN: '',
  TZ: 'UTC',
}

export default defineConfig({
  test: {
    setupFiles: ['./tests/setup-per-file-home.ts'],
    include: ['tests/**/*.spec.ts', 'tests/**/*.spec.tsx'],
    environment: 'node',
    env: isolatedEnv,
    testTimeout: 30_000,
  },
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'

const perFileHome = mkdtempSync(join(tmpdir(), 'xhx-file-home-'))

process.env['DSH_HOME'] = join(perFileHome, '.dsh')
process.env['HOME'] = perFileHome
process.env['USERPROFILE'] = perFileHome
process.env['LOCALAPPDATA'] = join(perFileHome, 'AppData', 'Local')
process.env['APPDATA'] = join(perFileHome, 'AppData', 'Roaming')
process.env['XDG_CONFIG_HOME'] = join(perFileHome, '.config')
process.env['BOX_AGENT_CONFIG_DIR'] = ''
process.env['XIAOHUANXIONG_AUTH_FILE'] = ''
process.env['BOX_AGENT_AUTH_TOKEN'] = ''
process.env['OFFICEV3_AUTH_TOKEN'] = ''
process.env['RACCOON_ACCESS_TOKEN'] = ''
process.env['RACCOON_TOKEN'] = ''

afterAll(() => {
  try {
    rmSync(perFileHome, { recursive: true, force: true })
  } catch {
    // ignore Windows transient cleanup locks
  }
})

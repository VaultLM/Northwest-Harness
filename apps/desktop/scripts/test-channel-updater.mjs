/** Run the channel qualification against loopback feeds in plain Node, without installing software. */
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = await mkdtemp(join(tmpdir(), 'dsh-channel-updater-'))
try {
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/KEY|SECRET|TOKEN|PASSWORD|^NODE_OPTIONS$/iu.test(name)))
  const fixtures = new URL('../tests/fixtures/', import.meta.url)
  const child = spawn(process.execPath, ['--import', new URL('electron-stub-register.mjs', fixtures).href,
    fileURLToPath(new URL('channel-updater.mjs', fixtures))], {
    env: { ...environment, DSH_LOCAL_UPDATE_TEST_ROOT: root }, stdio: 'inherit', windowsHide: true,
  })
  const timeout = setTimeout(() => { child.kill() }, 120_000)
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve) })
  clearTimeout(timeout)
  if (code !== 0) throw new Error(`Channel updater qualification failed: exit=${code}`)
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

/**
 * Qualification of update channels against two loopback feeds (stable and beta) with the real electron-updater and
 * the built coordinator; installer execution is forbidden. Runs in plain Node through an `electron` stand-in.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import updaterModule from 'electron-updater'
import { dump } from 'js-yaml'
import { DesktopUpdateCoordinator } from '../../lib/types/update-coordinator.js'
import { DesktopUpdateHttpExecutor } from '../../lib/types/update-http-executor.js'

const root = process.env.DSH_LOCAL_UPDATE_TEST_ROOT
assert.ok(root, 'The launcher must allocate a private test root')
const { NsisUpdater } = updaterModule

const feeds = { main: undefined, beta: undefined }
const requests = []
const payloads = { main: Buffer.alloc(64 * 1024, 0x4d), beta: Buffer.alloc(64 * 1024, 0x42) }
const server = createServer((request, response) => {
  const path = new URL(request.url, 'http://x').pathname
  requests.push(path)
  const [, feed, file] = path.split('/')
  const version = feeds[feed]
  if (version === undefined || version === 'missing') { response.writeHead(404).end(); return }
  const payload = payloads[feed]
  if (file === 'nightly.yml') {
    const sha512 = createHash('sha512').update(payload).digest('base64')
    response.end(dump({ version, files: [{ url: 'payload.exe', size: payload.length, sha512 }],
      path: 'payload.exe', sha512, releaseDate: '2026-12-02T00:00:00.000Z' }))
  } else if (file === 'payload.exe') response.end(payload)
  else response.writeHead(404).end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = `http://127.0.0.1:${server.address().port}`
const channelFeeds = { main: [`${origin}/main/`], beta: [`${origin}/main/`, `${origin}/beta/`] }

let serial = 0
async function userOn(channel, installed) {
  const directory = join(root, String(++serial))
  await mkdir(directory, { recursive: true })
  const config = join(directory, 'app-update.yml')
  await writeFile(config, 'updaterCacheDirName: cache\n')
  const forbidden = () => { throw new Error('Unexpected application quit or relaunch') }
  const updater = new NsisUpdater(undefined, {
    version: installed, name: 'channel-qualification', isPackaged: true, appUpdateConfigPath: config,
    userDataPath: directory, baseCachePath: directory, whenReady: async () => {}, quit: forbidden, relaunch: forbidden, onQuit: forbidden,
  })
  updater.logger = null
  updater.httpExecutor = new DesktopUpdateHttpExecutor(10_000)
  updater.disableDifferentialDownload = true
  updater.disableWebInstaller = true
  updater.setFeedURL({ provider: 'generic', url: `${origin}/main/`, channel: 'nightly' })
  const coordinator = new DesktopUpdateCoordinator(state => state, async () => true, updater, () => true,
    () => installed, { channel: () => channel, feedUrls: c => channelFeeds[c] })
  return { coordinator, directory }
}

const report = []
async function scenario(name, { channel, installed, main, beta, expect, downloadFrom }) {
  feeds.main = main
  feeds.beta = beta
  requests.length = 0
  const user = await userOn(channel, installed)
  const state = await user.coordinator.check(true)
  const seen = [...new Set(requests.filter(path => path.endsWith('nightly.yml')))]
  if (expect === undefined) assert.equal(state.phase, 'idle', `${name}: expected no update, got ${JSON.stringify(state)}`)
  else assert.deepEqual({ phase: state.phase, version: state.version }, { phase: 'available', version: expect }, name)
  let downloadedFrom
  if (downloadFrom !== undefined) {
    requests.length = 0
    assert.equal((await user.coordinator.download(expect)).phase, 'ready', `${name}: download`)
    downloadedFrom = requests.filter(path => path.endsWith('payload.exe'))
    assert.deepEqual(downloadedFrom, [`/${downloadFrom}/payload.exe`], `${name}: installer came from the wrong feed`)
  }
  report.push({ name, channel, installed, main, beta, result: state.phase === 'idle' ? 'no update' : state.version, feedsChecked: seen, downloadedFrom })
  console.log(`channel updater: ${name}: ${JSON.stringify(report.at(-1))}`)
}

try {
  await scenario('main ignores a beta', { channel: 'main', installed: '0.2.0', main: '0.2.0', beta: '0.3.0-beta.1' })
  await scenario('main takes a newer main', { channel: 'main', installed: '0.2.0', main: '0.2.1', beta: '0.3.0-beta.1', expect: '0.2.1', downloadFrom: 'main' })
  await scenario('beta takes a newer beta', { channel: 'beta', installed: '0.2.0-beta.1', main: '0.1.9', beta: '0.2.0-beta.2', expect: '0.2.0-beta.2', downloadFrom: 'beta' })
  await scenario('beta takes a newer main over an older beta', { channel: 'beta', installed: '0.2.0-beta.1', main: '0.2.0', beta: '0.2.0-beta.2', expect: '0.2.0', downloadFrom: 'main' })
  await scenario('beta does not downgrade to an older main', { channel: 'beta', installed: '0.3.0-beta.1', main: '0.2.0', beta: '0.3.0-beta.1' })
  await scenario('beta works before any beta exists', { channel: 'beta', installed: '0.1.6-alpha.2.20261202.2', main: '0.1.6', beta: 'missing', expect: '0.1.6', downloadFrom: 'main' })
  await writeFile(join(root, 'result.json'), JSON.stringify({ screenshot: { captured: false }, dialogScreenshots: [], report }, null, 2))
  console.log(`channel updater: all ${report.length} scenarios passed`)
} finally {
  server.close()
}

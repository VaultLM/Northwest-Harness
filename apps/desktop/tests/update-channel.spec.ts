import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DesktopUpdateChannelStore, betaFeedUrl, channelOfVersion, feedUrlsForChannel,
  isReleaseVersionForChannel, pickOffer, readFeedUrl,
} from '../src/update-channel.ts'

const MAIN = 'https://github.com/VaultLM/Northwest-Harness/releases/latest/download/'
const BETA = 'https://github.com/VaultLM/Northwest-Harness/releases/download/beta-channel/'

describe('update channel versions', () => {
  it('accepts X.Y.Z for main and X.Y.Z-beta.N for beta only', () => {
    expect(isReleaseVersionForChannel('main', '0.2.0')).toBe(true)
    expect(isReleaseVersionForChannel('main', '0.2.0-beta.1')).toBe(false)
    expect(isReleaseVersionForChannel('main', '0.1.6-alpha.2.20261202.2')).toBe(false)
    expect(isReleaseVersionForChannel('beta', '0.2.0-beta.3')).toBe(true)
    expect(isReleaseVersionForChannel('beta', '0.2.0')).toBe(false)
    expect(isReleaseVersionForChannel('beta', '0.2.0-beta')).toBe(false)
    expect(isReleaseVersionForChannel('beta', '0.2.0-rc.1')).toBe(false)
  })

  it('defaults an installation to the channel of its own version', () => {
    expect(channelOfVersion('0.2.0-beta.4')).toBe('beta')
    expect(channelOfVersion('0.2.0')).toBe('main')
    expect(channelOfVersion('0.1.6-alpha.2.20261202.2')).toBe('main')
  })
})

describe('update channel feeds', () => {
  it('derives the rolling beta feed only for a GitHub latest feed', () => {
    expect(betaFeedUrl(MAIN)).toBe(BETA)
    expect(betaFeedUrl('https://updates.example.com/feeds/')).toBeUndefined()
  })

  it('reads main alone for main, and both feeds for beta', () => {
    expect(feedUrlsForChannel('main', MAIN)).toEqual([MAIN])
    expect(feedUrlsForChannel('beta', MAIN)).toEqual([MAIN, BETA])
    expect(feedUrlsForChannel('beta', 'https://updates.example.com/feeds/')).toEqual(['https://updates.example.com/feeds/'])
  })

  it('reads the packaged feed url', () => {
    expect(readFeedUrl(`provider: generic\nurl: ${MAIN}\nchannel: nightly\n`)).toBe(MAIN)
    expect(readFeedUrl('url: \'https://x.example/f\'\n')).toBe('https://x.example/f/')
    expect(readFeedUrl('provider: generic\n')).toBeUndefined()
  })
})

describe('offer selection', () => {
  const main = (version: string) => ({ feedUrl: MAIN, version })
  const beta = (version: string) => ({ feedUrl: BETA, version })

  it('lets a beta user take a newer beta, and a newer main over an older beta', () => {
    expect(pickOffer([main('0.2.0'), beta('0.3.0-beta.1')], '0.2.0-beta.2')).toEqual(beta('0.3.0-beta.1'))
    expect(pickOffer([main('0.3.0'), beta('0.3.0-beta.2')], '0.3.0-beta.1')).toEqual(main('0.3.0'))
  })

  it('never offers a downgrade or the installed version', () => {
    expect(pickOffer([main('0.2.0'), beta('0.3.0-beta.1')], '0.3.0-beta.1')).toBeUndefined()
    expect(pickOffer([main('0.2.0')], '0.3.0-beta.1')).toBeUndefined()
    expect(pickOffer([main('0.2.0')], '0.2.0')).toBeUndefined()
  })

  it('moves a legacy alpha build to the first stable or beta release', () => {
    expect(pickOffer([main('0.1.6')], '0.1.6-alpha.2.20261202.2')).toEqual(main('0.1.6'))
    expect(pickOffer([beta('0.1.6-beta.1')], '0.1.6-alpha.2.20261202.2')).toEqual(beta('0.1.6-beta.1'))
  })
})

describe('channel store', () => {
  it('defaults, persists, and ignores corrupt data', () => {
    const dir = mkdtempSync(join(tmpdir(), 'channel-'))
    try {
      const store = new DesktopUpdateChannelStore(join(dir, 'x'), '0.2.0-beta.1')
      expect(store.get()).toBe('beta')
      store.set('main')
      expect(new DesktopUpdateChannelStore(join(dir, 'x'), '0.2.0-beta.1').get()).toBe('main')
      writeFileSync(join(dir, 'x', 'update-channel.json'), '{"channel":"nightly"}')
      expect(store.get()).toBe('beta')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

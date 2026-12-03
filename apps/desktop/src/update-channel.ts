/** Update channels: which published feeds one installed Desktop reads, and which release it may take. */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gt, prerelease, valid } from 'semver'

/** Stable releases (`X.Y.Z`) and opt-in early releases (`X.Y.Z-beta.N`). */
export type DesktopUpdateChannel = 'main' | 'beta'

/** Channels in the order the settings control lists them. */
export const DESKTOP_UPDATE_CHANNELS: readonly DesktopUpdateChannel[] = ['main', 'beta']

/** Fixed rolling GitHub pre-release tag whose assets carry the beta feed. */
export const BETA_FEED_TAG = 'beta-channel'

const VERSION_PATTERNS: Readonly<Record<DesktopUpdateChannel, RegExp>> = {
  main: /^\d+\.\d+\.\d+$/u,
  beta: /^\d+\.\d+\.\d+-beta\.\d+$/u,
}

const GITHUB_LATEST_FEED = /^(https:\/\/github\.com\/[^/]+\/[^/]+)\/releases\/latest\/download\/$/u

/**
 * @param value - Untrusted channel name.
 * @returns Whether the value names a known channel.
 */
export function isDesktopUpdateChannel(value: unknown): value is DesktopUpdateChannel {
  return value === 'main' || value === 'beta'
}

/**
 * Check that a version to release belongs to its channel's version shape.
 * @param channel - Channel the release is published on.
 * @param version - Candidate release version.
 * @returns Whether the version is `X.Y.Z` for main or `X.Y.Z-beta.N` for beta.
 */
export function isReleaseVersionForChannel(channel: DesktopUpdateChannel, version: string): boolean {
  return VERSION_PATTERNS[channel].test(version) && valid(version) !== null
}

/**
 * Pick the channel an installation starts on: its own version's channel.
 * @param version - Installed application version.
 * @returns `beta` for a `-beta.N` build, otherwise `main`.
 */
export function channelOfVersion(version: string): DesktopUpdateChannel {
  return prerelease(version)?.[0] === 'beta' ? 'beta' : 'main'
}

/**
 * Derive the rolling beta feed from a GitHub `releases/latest/download/` feed.
 * @param mainFeedUrl - Stable feed base URL packaged into the application.
 * @returns The beta feed base URL, or undefined when the feed host has no beta convention.
 */
export function betaFeedUrl(mainFeedUrl: string): string | undefined {
  const match = GITHUB_LATEST_FEED.exec(mainFeedUrl)
  return match === null ? undefined : `${match[1]}/releases/download/${BETA_FEED_TAG}/`
}

/**
 * Select the feeds one channel reads. Beta reads both so it still receives newer stable releases.
 * @param channel - Chosen channel.
 * @param mainFeedUrl - Stable feed base URL.
 * @returns Feed base URLs in check order; a feed host without a beta feed reads only the stable one.
 */
export function feedUrlsForChannel(channel: DesktopUpdateChannel, mainFeedUrl: string): readonly string[] {
  const beta = channel === 'beta' ? betaFeedUrl(mainFeedUrl) : undefined
  return beta === undefined ? [mainFeedUrl] : [mainFeedUrl, beta]
}

/** One feed's answer to an update check. */
export interface FeedOffer {
  readonly feedUrl: string
  readonly version: string
}

/**
 * Choose the release to offer across the feeds a channel reads.
 * @param offers - Versions advertised by the feeds that answered.
 * @param installedVersion - Actual installed version.
 * @returns The highest offer strictly newer than the install, or undefined; never a downgrade.
 */
export function pickOffer(offers: readonly FeedOffer[], installedVersion: string): FeedOffer | undefined {
  let best: FeedOffer | undefined
  for (const offer of offers) {
    if (valid(offer.version) === null || !gt(offer.version, installedVersion)) continue
    if (best === undefined || gt(offer.version, best.version)) best = offer
  }
  return best
}

/**
 * Read the stable feed base URL from a packaged `app-update.yml`.
 * @param yaml - File contents.
 * @returns The `url` value, or undefined when the file has none.
 */
export function readFeedUrl(yaml: string): string | undefined {
  const url = /^url:\s*['"]?(\S+?)['"]?\s*$/mu.exec(yaml)?.[1]
  return url === undefined ? undefined : url.endsWith('/') ? url : `${url}/`
}

/** Per-user channel choice kept beside the application's other user data. */
export class DesktopUpdateChannelStore {
  private readonly file: string

  /**
   * @param directory - Per-user data directory.
   * @param installedVersion - Installed version, whose channel is the default.
   */
  constructor(private readonly directory: string, private readonly installedVersion: string) {
    this.file = join(directory, 'update-channel.json')
  }

  /** @returns The saved channel, or the installed version's channel when nothing valid is saved. */
  get(): DesktopUpdateChannel {
    let saved: unknown
    try { saved = (JSON.parse(readFileSync(this.file, 'utf8')) as { channel?: unknown }).channel }
    catch (error) {
      // A missing or unreadable file is the first-run state; the default applies.
      void error
      return channelOfVersion(this.installedVersion)
    }
    return isDesktopUpdateChannel(saved) ? saved : channelOfVersion(this.installedVersion)
  }

  /**
   * @param channel - Channel to keep for later launches.
   */
  set(channel: DesktopUpdateChannel): void {
    mkdirSync(this.directory, { recursive: true })
    const temporary = `${this.file}.tmp`
    writeFileSync(temporary, `${JSON.stringify({ channel })}\n`)
    renameSync(temporary, this.file)
  }
}

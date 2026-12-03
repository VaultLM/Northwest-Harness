/**
 * Build one Northwest Harness release for a channel and print, or with --publish run, its GitHub publication.
 *
 * pnpm --dir apps/desktop run release:northwest -- --channel beta --version 0.2.0-beta.1
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { BETA_FEED_TAG, isDesktopUpdateChannel, isReleaseVersionForChannel, type DesktopUpdateChannel } from '../src/update-channel.ts'

const APP_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = join(APP_ROOT, '..', '..')
const DEFAULT_REPO = 'VaultLM/Northwest-Harness'

/** One external command in the publication, shown to the operator before it runs. */
export interface ReleaseStep {
  readonly argv: readonly string[]
  /** A probe whose failure is an answer, not an error: here, whether the release exists. */
  readonly probe?: true
  /** Run only when the preceding probe failed. */
  readonly onlyIfProbeFailed?: true
}

/** Everything the operator needs to publish one built release. */
export interface ReleasePlan {
  readonly channel: DesktopUpdateChannel
  readonly version: string
  readonly tag: string
  /** Installer files, uploaded first. */
  readonly installerFiles: readonly string[]
  /** Update feed, uploaded last so no client sees it before its installer. */
  readonly feedFile: string
  readonly steps: readonly ReleaseStep[]
}

/**
 * Validate the channel and version pairing.
 * @param channel - Requested channel name.
 * @param version - Requested release version.
 * @returns The validated channel.
 */
export function validateRelease(channel: string, version: string): DesktopUpdateChannel {
  if (!isDesktopUpdateChannel(channel)) throw new Error(`release: channel must be "main" or "beta", got ${JSON.stringify(channel)}`)
  if (!isReleaseVersionForChannel(channel, version)) {
    throw new Error(`release: ${channel} versions look like ${channel === 'main' ? 'X.Y.Z' : 'X.Y.Z-beta.N'}, got ${JSON.stringify(version)}`)
  }
  return channel
}

/**
 * Rewrite the release settings in a dotenv file, keeping every other line.
 * @param text - Current `.env.windows` contents.
 * @param settings - Keys to set.
 * @returns Updated contents.
 */
export function applyEnvSettings(text: string, settings: Readonly<Record<string, string>>): string {
  const lines = text.split(/\r?\n/u)
  const done = new Set<string>()
  const out = lines.map((line) => {
    const name = /^([A-Z0-9_]+)=/u.exec(line)?.[1]
    if (name === undefined || !(name in settings)) return line
    done.add(name)
    return `${name}=${settings[name]!}`
  })
  const missing = Object.entries(settings).filter(([name]) => !done.has(name)).map(([name, value]) => `${name}=${value}`)
  const trimmed = out.at(-1) === '' ? out.slice(0, -1) : out
  return `${[...trimmed, ...missing].join('\n')}\n`
}

/**
 * Describe the publication of one built release.
 * @param options - Channel, version, repository, and the installer's file names.
 * @returns Ordered files and `gh` commands; the exe always precedes the feed.
 */
export function buildReleasePlan(options: {
  channel: DesktopUpdateChannel
  version: string
  repo: string
  artifactDir: string
}): ReleasePlan {
  const { channel, version, repo, artifactDir } = options
  const installer = join(artifactDir, `northwest-harness-${version}-win-x64.exe`)
  const installerFiles = [installer, `${installer}.blockmap`].filter((file, index) => index === 0 || existsSync(file))
  const feedFile = join(artifactDir, 'nightly.yml')
  const tag = channel === 'main' ? `v${version}` : BETA_FEED_TAG
  const steps: ReleaseStep[] = channel === 'main'
    ? [
      { argv: ['gh', 'release', 'create', tag, ...installerFiles, '--repo', repo, '--title', `Northwest Harness ${version}`,
        '--notes', `Northwest Harness ${version} (stable).`, '--latest'] },
      { argv: ['gh', 'release', 'upload', tag, feedFile, '--repo', repo, '--clobber'] },
    ]
    : [
      { argv: ['gh', 'release', 'view', tag, '--repo', repo], probe: true },
      { argv: ['gh', 'release', 'create', tag, '--repo', repo, '--title', 'Northwest Harness early access',
        '--notes', 'Rolling early-access (beta) feed. Not a stable release.', '--prerelease', '--latest=false'], onlyIfProbeFailed: true },
      { argv: ['gh', 'release', 'upload', tag, ...installerFiles, '--repo', repo, '--clobber'] },
      { argv: ['gh', 'release', 'upload', tag, feedFile, '--repo', repo, '--clobber'] },
    ]
  return { channel, version, tag, installerFiles, feedFile, steps }
}

/**
 * Run the commands of a plan in order.
 * @param plan - Plan to publish.
 * @param run - Command runner returning the exit status.
 */
export function publishPlan(plan: ReleasePlan, run: (argv: readonly string[]) => number): void {
  let probeFailed = false
  for (const step of plan.steps) {
    if (step.onlyIfProbeFailed === true && !probeFailed) continue
    const status = run(step.argv)
    if (step.probe === true) { probeFailed = status !== 0; continue }
    if (status !== 0) throw new Error(`release: command failed (${status}): ${step.argv.slice(0, 3).join(' ')}`)
  }
}

function main(): void {
  const { values } = parseArgs({
    options: {
      channel: { type: 'string' },
      version: { type: 'string' },
      repo: { type: 'string', default: DEFAULT_REPO },
      publish: { type: 'boolean', default: false },
      'skip-build': { type: 'boolean', default: false },
    },
  })
  const channel = validateRelease(values.channel ?? '', values.version ?? '')
  const version = values.version!
  const repo = values.repo!
  const envFile = join(APP_ROOT, '.env.windows')
  const feed = `https://github.com/${repo}/releases/latest/download/`
  writeFileSync(envFile, applyEnvSettings(readFileSync(envFile, 'utf8'), {
    DSH_DESKTOP_AUTO_UPDATE_ENV: 'selfhosted',
    DSH_DESKTOP_SELFHOSTED_UPDATE_URL: feed,
    DSH_DESKTOP_RELEASE_VERSION: version,
  }))
  console.log(`release: ${envFile} set to selfhosted, ${feed}, version ${version}`)
  if (!values['skip-build']) {
    console.log('release: building (pnpm run package:desktop:win:x64:unsigned) ...')
    const build = spawnSync('pwsh', ['-NoProfile', '-Command', 'pnpm run package:desktop:win:x64:unsigned'],
      { cwd: REPO_ROOT, stdio: 'inherit' })
    if (build.status !== 0) throw new Error(`release: build failed (${build.status ?? 'no status'})`)
  }
  const artifactDir = join(APP_ROOT, '.desktop-build', 'targets', 'win-x64', 'unsigned-artifacts')
  const plan = buildReleasePlan({ channel, version, repo, artifactDir })
  const missing = [...plan.installerFiles, plan.feedFile].filter(file => !existsSync(file))
  console.log(`release: ${channel} ${version}, tag ${plan.tag}`)
  console.log('release: files, in upload order (installer before feed):')
  for (const file of [...plan.installerFiles, plan.feedFile]) console.log(`  ${file}${existsSync(file) ? '' : '  (MISSING)'}`)
  console.log('release: commands:')
  for (const { argv } of plan.steps) console.log(`  ${argv.map(arg => (/\s/u.test(arg) ? JSON.stringify(arg) : arg)).join(' ')}`)
  if (!values.publish) { console.log('release: not published (pass --publish to run the commands above)'); return }
  if (missing.length > 0) throw new Error(`release: cannot publish, missing files: ${missing.join(', ')}`)
  publishPlan(plan, argv => spawnSync(argv[0]!, argv.slice(1), { cwd: REPO_ROOT, stdio: 'inherit' }).status ?? 1)
  console.log('release: published')
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main() }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1 }
}

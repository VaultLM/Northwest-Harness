import { describe, expect, it } from 'vitest'
import { applyEnvSettings, buildReleasePlan, publishPlan, validateRelease } from '../scripts/release-northwest.ts'

describe('release-northwest', () => {
  it('validates the version shape per channel', () => {
    expect(validateRelease('main', '1.2.3')).toBe('main')
    expect(validateRelease('beta', '1.2.3-beta.4')).toBe('beta')
    expect(() => validateRelease('main', '1.2.3-beta.4')).toThrow(/X\.Y\.Z/u)
    expect(() => validateRelease('beta', '1.2.3')).toThrow(/beta\.N/u)
    expect(() => validateRelease('alpha', '1.2.3')).toThrow(/"main" or "beta"/u)
  })

  it('rewrites only the release settings in a dotenv file', () => {
    const out = applyEnvSettings('# note\nDSH_DESKTOP_APP_ID=a.b\nDSH_DESKTOP_RELEASE_VERSION=0.1.0\n', {
      DSH_DESKTOP_RELEASE_VERSION: '0.2.0', DSH_DESKTOP_AUTO_UPDATE_ENV: 'selfhosted',
    })
    expect(out).toBe('# note\nDSH_DESKTOP_APP_ID=a.b\nDSH_DESKTOP_RELEASE_VERSION=0.2.0\nDSH_DESKTOP_AUTO_UPDATE_ENV=selfhosted\n')
  })

  it('publishes main as Latest with the installer before the feed', () => {
    const plan = buildReleasePlan({ channel: 'main', version: '1.2.3', repo: 'o/r', artifactDir: 'dir' })
    const joined = plan.steps.map(step => step.argv.join(' '))
    expect(joined[0]).toContain('release create v1.2.3')
    expect(joined[0]).toContain('northwest-harness-1.2.3-win-x64.exe')
    expect(joined[0]).toContain('--latest')
    expect(joined[0]).not.toContain('nightly.yml')
    expect(joined[1]).toContain('nightly.yml')
    expect(joined.join('\n')).not.toContain('--prerelease')
  })

  it('publishes beta to the rolling pre-release tag, never Latest, installer before feed', () => {
    const plan = buildReleasePlan({ channel: 'beta', version: '1.2.3-beta.1', repo: 'o/r', artifactDir: 'dir' })
    const joined = plan.steps.map(step => step.argv.join(' '))
    expect(plan.tag).toBe('beta-channel')
    expect(joined.join('\n')).toContain('--prerelease')
    expect(joined.join('\n')).toContain('--latest=false')
    expect(joined.join('\n')).not.toMatch(/ --latest$|--latest\s/mu)
    const installer = joined.findIndex(line => line.includes('upload') && line.includes('.exe'))
    const feed = joined.findIndex(line => line.includes('nightly.yml'))
    expect(installer).toBeGreaterThan(-1)
    expect(feed).toBeGreaterThan(installer)
  })

  it('creates the beta tag only when it does not exist', () => {
    const plan = buildReleasePlan({ channel: 'beta', version: '1.2.3-beta.1', repo: 'o/r', artifactDir: 'dir' })
    const ran: string[] = []
    publishPlan(plan, (argv) => { ran.push(argv[2]!); return 0 })
    expect(ran).toEqual(['view', 'upload', 'upload'])
    const missing: string[] = []
    publishPlan(plan, (argv) => { missing.push(argv[2]!); return argv[2] === 'view' ? 1 : 0 })
    expect(missing).toEqual(['view', 'create', 'upload', 'upload'])
    expect(() => { publishPlan(plan, () => 1) }).toThrow(/command failed/u)
  })
})

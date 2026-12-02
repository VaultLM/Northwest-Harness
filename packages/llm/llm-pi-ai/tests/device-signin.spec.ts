import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuthorizationService from '@deepseek-ai/dsh-authorization'
import type { AuthorizationNotice } from '@deepseek-ai/dsh-authorization'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import { credentialKeyScope } from '@deepseek-ai/dsh-credentials'
import { createDeviceSignIn, deviceKeyFor, originOf } from '../src/device-signin.ts'
import type { DeviceRoute } from '../src/device-signin.ts'
import { DeviceGatewayMock } from './device-gateway-mock.ts'

const dirs: string[] = []
const gateways: DeviceGatewayMock[] = []

afterEach(async () => {
  await Promise.all(gateways.splice(0).map(gateway => gateway.close()))
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** A context with real record storage and the authorization seam, a mock gateway, and a fake clock. */
async function setup(options: ConstructorParameters<typeof DeviceGatewayMock>[0] = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-device-signin-'))
  dirs.push(dir)
  const gateway = new DeviceGatewayMock(options)
  gateways.push(gateway)
  await gateway.start()
  const ctx = new Context()
  await ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
  await ctx.plugin(AuthorizationService)
  const clock = { t: 1_000_000_000_000 }
  const sleeps: number[] = []
  const deviceSignIn = createDeviceSignIn(ctx, {
    now: () => clock.t,
    sleep: async (ms) => {
      sleeps.push(ms)
      clock.t += ms
      // Yield for real so the mock server's answers interleave with the fake wait.
      await new Promise(resolve => setTimeout(resolve, 1))
    },
  })
  const route: DeviceRoute = { provider: 'vaultai', baseURL: `${gateway.url}/v1`, displayName: 'Northwest Harness' }
  ctx.authorization.registerFlow(deviceSignIn.flowFor(route, () => route))
  return { ctx, gateway, clock, sleeps, deviceSignIn, route }
}
type Env = Awaited<ReturnType<typeof setup>>

const quiet = { notify: () => {}, prompt: () => Promise.reject(new Error('no prompts expected')) }
const tokenPolls = (env: Env): number => env.gateway.requests.filter(request => request.path === '/oauth/token').length
const refreshes = (env: Env) => env.gateway.requests.filter(request => request.form['grant_type'] === 'refresh_token')

/** Sign in, approving once `approveAfterPolls` polls have been answered pending. */
async function signIn(env: Env, approveAfterPolls = 0): Promise<{ notices: AuthorizationNotice[] }> {
  const notices: AuthorizationNotice[] = []
  const outcome = env.ctx.authorization.begin({
    key: deviceKeyFor('vaultai'),
    interaction: { ...quiet, notify: (notice) => { notices.push(notice) } },
  })
  const timer = setInterval(() => {
    if (tokenPolls(env) >= approveAfterPolls) env.gateway.approve()
  }, 1)
  try {
    await expect(outcome).resolves.toEqual({ status: 'authorized' })
  } finally {
    clearInterval(timer)
  }
  return { notices }
}

describe('device sign-in', () => {
  it('shows the code and approval page, polls past pending, and stores the grant under its own scope', async () => {
    const env = await setup()
    const { notices } = await signIn(env, 2)

    expect(notices).toHaveLength(1)
    expect(notices[0]?.url).toMatch(new RegExp(`^${env.gateway.url}/device\\?user_code=`))
    expect(notices[0]?.code).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}$/)

    const start = env.gateway.requests.find(request => request.path === '/oauth/device_authorization')
    expect(start?.form['scope']).toBe('inference')
    const first = env.gateway.requests.find(request => request.path === '/oauth/token')
    expect(first?.form['grant_type']).toBe('urn:ietf:params:oauth:grant-type:device_code')
    expect(tokenPolls(env)).toBeGreaterThanOrEqual(3)
    expect(env.sleeps[0]).toBe(5000)

    await expect(env.deviceSignIn.keyFor(env.route)).resolves.toEqual({ kind: 'key', key: env.gateway.currentAccessToken })
    const records = await env.ctx.credentials.listRecords()
    expect(records.map(record => `${credentialKeyScope(record.key)}:${record.kind}`)).toEqual(['llm-pi-ai-device:grant'])
  })

  it('opens the approval page the server names even on another host, while polling only the baseURL origin', async () => {
    const env = await setup({ verificationBase: 'https://northwest.vaultai.ca' })
    const { notices } = await signIn(env, 1)
    expect(notices[0]?.url?.startsWith('https://northwest.vaultai.ca/device?user_code=')).toBe(true)
    expect(env.gateway.requests.every(request => request.path.startsWith('/oauth/'))).toBe(true)
    await expect(env.deviceSignIn.keyFor(env.route)).resolves.toMatchObject({ kind: 'key' })
  })

  it('refuses an approval page that is not http(s)', async () => {
    const env = await setup({ verificationBase: 'javascript:alert(1)//' })
    await expect(env.ctx.authorization.begin({ key: deviceKeyFor('vaultai'), interaction: quiet }))
      .rejects.toMatchObject({ code: 'DEVICE_SIGN_IN_FAILED' })
  })

  it('works for an https baseURL origin', () => {
    expect(originOf('https://northwest.vaultai.ca/v1')).toBe('https://northwest.vaultai.ca')
  })

  it('lengthens the interval by five seconds on slow_down', async () => {
    const env = await setup()
    env.gateway.pollScript.push({ error: 'slow_down', interval: 10 })
    await signIn(env, 2)
    expect(env.sleeps.slice(0, 3)).toEqual([5000, 10_000, 10_000])
  })

  it('fails with a clear error when the server says the code expired', async () => {
    const env = await setup()
    env.gateway.pollScript.push({ error: 'expired_token' })
    await expect(env.ctx.authorization.begin({ key: deviceKeyFor('vaultai'), interaction: quiet }))
      .rejects.toMatchObject({ code: 'DEVICE_CODE_EXPIRED' })
  })

  it('fails with a clear error when the sign-in is denied, and stores nothing', async () => {
    const env = await setup()
    env.gateway.pollScript.push({ error: 'access_denied' })
    await expect(env.ctx.authorization.begin({ key: deviceKeyFor('vaultai'), interaction: quiet }))
      .rejects.toMatchObject({ code: 'DEVICE_SIGN_IN_DENIED' })
    expect(await env.ctx.credentials.listRecords()).toEqual([])
  })

  it('stops polling when the local deadline passes', async () => {
    const env = await setup({ codeTtlSec: 12 })
    await expect(env.ctx.authorization.begin({ key: deviceKeyFor('vaultai'), interaction: quiet }))
      .rejects.toMatchObject({ code: 'DEVICE_CODE_EXPIRED' })
  })

  it('cancels a pending sign-in through the seam', async () => {
    const env = await setup()
    const begin = env.ctx.authorization.begin({ key: deviceKeyFor('vaultai'), interaction: quiet })
    while (tokenPolls(env) < 1) await new Promise(resolve => setTimeout(resolve, 1))
    env.ctx.authorization.cancel(deviceKeyFor('vaultai'))
    await expect(begin).resolves.toEqual({ status: 'cancelled' })
  })
})

describe('device key renewal', () => {
  const HOUR = 3600 * 1000

  it('serves the stored key without any request while it is fresh', async () => {
    const env = await setup({ accessTtlSec: 3600 })
    await signIn(env)
    const before = env.gateway.requests.length
    await env.deviceSignIn.keyFor(env.route)
    await env.deviceSignIn.keyFor(env.route)
    expect(env.gateway.requests).toHaveLength(before)
  })

  it('renews near expiry, rotates the refresh token, and persists the new pair', async () => {
    const env = await setup({ accessTtlSec: 3600 })
    await signIn(env)
    const firstAccess = env.gateway.currentAccessToken
    const firstRefresh = env.gateway.currentRefreshToken
    env.clock.t += HOUR - 60_000

    const renewed = await env.deviceSignIn.keyFor(env.route)
    expect(renewed).toEqual({ kind: 'key', key: env.gateway.currentAccessToken })
    expect(env.gateway.currentAccessToken).not.toBe(firstAccess)
    expect(env.gateway.currentRefreshToken).not.toBe(firstRefresh)
    expect(refreshes(env).map(request => request.form['refresh_token'])).toEqual([firstRefresh])

    // The stored pair is the rotated one: the next reader neither refreshes nor presents the old token.
    env.clock.t -= HOUR - 60_000
    await expect(env.deviceSignIn.keyFor(env.route)).resolves.toEqual({ kind: 'key', key: env.gateway.currentAccessToken })
    expect(refreshes(env)).toHaveLength(1)
    env.clock.t += 2 * HOUR - 100_000
    await env.deviceSignIn.keyFor(env.route)
    // Each renewal presents the token the previous one issued, never an older one.
    const presented = refreshes(env).map(request => request.form['refresh_token'])
    expect(new Set(presented).size).toBe(2)
    expect(env.gateway.currentRefreshToken).not.toBe(presented[1])
    expect(env.gateway.issuedCount).toBe(3)
  })

  it('refreshes once when several requests find the key due together', async () => {
    const env = await setup({ accessTtlSec: 3600 })
    await signIn(env)
    env.clock.t += HOUR - 60_000
    const keys = await Promise.all([1, 2, 3, 4].map(() => env.deviceSignIn.keyFor(env.route)))
    expect(new Set(keys.map(key => key.kind === 'key' ? key.key : undefined)).size).toBe(1)
    expect(refreshes(env)).toHaveLength(1)
    expect(env.gateway.issuedCount).toBe(2)
  })

  it('renews on demand for a rejected key, but not again when another request already did', async () => {
    const env = await setup({ accessTtlSec: 3600 })
    await signIn(env)
    const stale = env.gateway.currentAccessToken!
    const first = await env.deviceSignIn.keyFor(env.route, { rejectedKey: stale })
    expect(first).toEqual({ kind: 'key', key: env.gateway.currentAccessToken })
    await expect(env.deviceSignIn.keyFor(env.route, { rejectedKey: stale })).resolves.toEqual(first)
    expect(env.gateway.issuedCount).toBe(2)
  })

  it('removes the grant and reports revoked when the gateway refuses the refresh token', async () => {
    const env = await setup({ accessTtlSec: 3600 })
    await signIn(env)
    env.gateway.revoke()
    env.clock.t += HOUR

    await expect(env.deviceSignIn.keyFor(env.route)).resolves.toEqual({ kind: 'revoked' })
    expect(await env.ctx.credentials.listRecords()).toEqual([])
    await expect(env.deviceSignIn.keyFor(env.route)).resolves.toEqual({ kind: 'none' })
  })

  it('keeps a still-valid key through a transient refresh failure, and fails once it is dead', async () => {
    const env = await setup({ accessTtlSec: 3600 })
    await signIn(env)
    const access = env.gateway.currentAccessToken
    env.clock.t += HOUR - 60_000
    env.gateway.failNextRefreshWith = 503
    await expect(env.deviceSignIn.keyFor(env.route)).resolves.toEqual({ kind: 'key', key: access })
    // The record survives, so the next request retries the refresh and succeeds.
    const retried = await env.deviceSignIn.keyFor(env.route)
    expect(retried).toEqual({ kind: 'key', key: env.gateway.currentAccessToken })
    expect(retried).not.toEqual({ kind: 'key', key: access })

    env.clock.t += HOUR + 1000
    env.gateway.failNextRefreshWith = 503
    await expect(env.deviceSignIn.keyFor(env.route)).rejects.toMatchObject({ code: 'DEVICE_REFRESH_FAILED' })
    expect(await env.ctx.credentials.listRecords()).toHaveLength(1)
  })

  it('never sends a grant to an origin other than the one that issued it', async () => {
    const env = await setup({ accessTtlSec: 3600 })
    await signIn(env)
    const other = await setup()
    env.clock.t += HOUR
    const elsewhere: DeviceRoute = { ...env.route, baseURL: `${other.gateway.url}/v1` }
    await expect(env.deviceSignIn.keyFor(elsewhere)).resolves.toEqual({ kind: 'none' })
    expect(other.gateway.requests).toEqual([])
  })

  it('signs out by deleting the record', async () => {
    const env = await setup()
    await signIn(env)
    await env.deviceSignIn.signOut('vaultai')
    await expect(env.deviceSignIn.keyFor(env.route)).resolves.toEqual({ kind: 'none' })
  })

  it('derives the origin from the endpoint only', () => {
    expect(originOf('http://vaultai.local/v1')).toBe('http://vaultai.local')
    expect(originOf('https://gw.example.com:8443/a/b?x=1')).toBe('https://gw.example.com:8443')
    expect(originOf('ftp://x')).toBeUndefined()
    expect(originOf('nonsense')).toBeUndefined()
  })
})

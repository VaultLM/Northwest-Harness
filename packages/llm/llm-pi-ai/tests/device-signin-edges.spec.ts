import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuthorizationService from '@deepseek-ai/dsh-authorization'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import { createDeviceSignIn, deviceKeyFor, originOf } from '../src/device-signin.ts'
import type { DeviceRoute } from '../src/device-signin.ts'

/** Edge behaviour of the sign-in against scripted answers, with no gateway mock in the way. */

const dirs: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

type Answer = Response | Error | string
const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

const start = { device_code: 'dc', user_code: 'AAAA-BBBB', verification_uri_complete: 'https://dash.test/device?c=1', interval: 5, expires_in: 600 }
const tokens = { access_token: 'llmgw_sk_abc', refresh_token: 'llmgw_rt_abc', expires_in: 3600, refresh_token_expires_in: 7200 }

const route: DeviceRoute = { provider: 'vaultai', baseURL: 'https://gw.test/v1', displayName: 'Northwest Harness' }
const quiet = { notify: () => {}, prompt: () => Promise.reject(new Error('no prompts expected')) }

async function setup(answers: Answer[], options: { store?: boolean; realSleep?: boolean; route?: DeviceRoute; onFetch?: () => void } = {}) {
  const ctx = new Context()
  if (options.store !== false) {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-device-edges-'))
    dirs.push(dir)
    await ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
  }
  if (options.store !== false) await ctx.plugin(AuthorizationService)
  const clock = { t: 1_000_000_000_000 }
  const sleeps: number[] = []
  const calls: string[] = []
  const queue = [...answers]
  const fetchStub = (input: string | URL | Request): Promise<Response> => {
    calls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    options.onFetch?.()
    const next = queue.shift()
    if (next === undefined) return Promise.reject(new Error('unscripted request'))
    if (next instanceof Response) return Promise.resolve(next)
    // A transport can reject with a non-Error; the sign-in must describe it all the same.
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors
    return Promise.reject(next)
  }
  const deviceSignIn = createDeviceSignIn(ctx, {
    fetch: fetchStub,
    now: () => clock.t,
    ...options.realSleep === true
      ? {}
      : { sleep: (ms: number) => { sleeps.push(ms); clock.t += ms; return Promise.resolve() } },
  })
  const flow = deviceSignIn.flowFor(options.route ?? route)
  if (options.store !== false) ctx.authorization.registerFlow(flow)
  return { ctx, clock, sleeps, calls, deviceSignIn, flow }
}
type Env = Awaited<ReturnType<typeof setup>>
const begin = (env: Env) => env.ctx.authorization.begin({ key: deviceKeyFor('vaultai'), interaction: quiet })

describe('device sign-in edges', () => {
  it('has no origin for an absent endpoint', () => {
    expect(originOf(undefined)).toBeUndefined()
  })

  it('falls back to the plain approval page and default pacing when the server names none', async () => {
    const env = await setup([
      json({ device_code: 'dc', user_code: 'AAAA-BBBB', verification_uri: 'https://dash.test/device' }),
      json({ ...tokens, refresh_token_expires_in: undefined, refresh_expires_in: 7200 }),
    ])
    const notices: Array<string | undefined> = []
    const outcome = env.ctx.authorization.begin({
      key: deviceKeyFor('vaultai'),
      interaction: { ...quiet, notify: (notice) => { notices.push(notice.url) } },
    })
    await expect(outcome).resolves.toEqual({ status: 'authorized' })
    expect(notices).toEqual(['https://dash.test/device'])
    expect(env.sleeps).toEqual([5000])
  })

  it('refuses to sign in a route without an http(s) endpoint', async () => {
    const env = await setup([], { route: { ...route, baseURL: undefined } })
    await expect(begin(env)).rejects.toMatchObject({ code: 'DEVICE_SIGN_IN_FAILED' })
    expect(env.calls).toEqual([])
  })

  it.each([
    ['an Error', new Error('connection refused')],
    ['a bare value', 'connection refused'],
  ])('reports a failed start when the request rejects with %s', async (_label, failure) => {
    const env = await setup([failure])
    await expect(begin(env)).rejects.toMatchObject({
      code: 'DEVICE_SIGN_IN_FAILED',
      message: expect.stringContaining('connection refused') as string,
    })
  })

  it('rejects a start answer without a device code or approval page', async () => {
    const env = await setup([json({ user_code: 'AAAA-BBBB' })])
    await expect(begin(env)).rejects.toMatchObject({ code: 'DEVICE_SIGN_IN_FAILED' })
  })

  it('rejects a token answer without usable lifetimes', async () => {
    const env = await setup([json(start), json({ access_token: 'llmgw_sk_abc', refresh_token: 'llmgw_rt_abc' })])
    await expect(begin(env)).rejects.toMatchObject({ code: 'DEVICE_SIGN_IN_FAILED' })
  })

  it('paces on rate limits from the header, then the body, then not at all', async () => {
    const env = await setup([
      json(start),
      json({ error: 'rate_limited' }, 429, { 'retry-after': '7' }),
      json({ error: 'rate_limited', retry_after: 9 }, 429),
      json({ error: 'rate_limited' }, 429),
      json(tokens),
    ])
    await expect(begin(env)).resolves.toEqual({ status: 'authorized' })
    expect(env.sleeps).toEqual([5000, 7000, 9000, 9000])
  })

  it('fails on an unexpected refusal and names a bare status when the body has no error', async () => {
    const env = await setup([json(start), new Response('<html>bad gateway</html>', { status: 502 })])
    await expect(begin(env)).rejects.toMatchObject({
      code: 'DEVICE_SIGN_IN_FAILED',
      message: expect.stringContaining('http_502') as string,
    })
  })

  it('gives up after repeated transport failures while polling', async () => {
    const env = await setup([json(start), ...Array.from({ length: 5 }, () => new Error('socket hang up'))])
    await expect(begin(env)).rejects.toMatchObject({
      code: 'DEVICE_SIGN_IN_FAILED',
      message: expect.stringContaining('could not reach') as string,
    })
  })

  it('rides out a dropped poll', async () => {
    const env = await setup([json(start), new Error('socket hang up'), json(tokens)])
    await expect(begin(env)).resolves.toEqual({ status: 'authorized' })
  })

  it('needs a credentials service to sign in, and offers nothing without one', async () => {
    const env = await setup([], { store: false })
    const session = { signal: new AbortController().signal, notify: () => {}, prompt: () => Promise.reject(new Error('none')) }
    await expect(env.flow.run(session as never)).rejects.toMatchObject({ code: 'NO_CREDENTIAL_STORE' })
    await expect(env.deviceSignIn.keyFor(route)).resolves.toEqual({ kind: 'none' })
    await expect(env.deviceSignIn.signOut('vaultai')).rejects.toMatchObject({ code: 'NO_CREDENTIAL_STORE' })
  })

  it('ignores routes it cannot address', async () => {
    const env = await setup([])
    await expect(env.deviceSignIn.keyFor({ ...route, baseURL: undefined })).resolves.toEqual({ kind: 'none' })
    await expect(env.deviceSignIn.keyFor({ ...route, provider: 'a/b' })).resolves.toEqual({ kind: 'none' })
    await expect(env.deviceSignIn.signOut('a/b')).resolves.toBeUndefined()
  })

  it('stops waiting when cancelled mid-wait, with the real timer', async () => {
    const env = await setup([json(start)], { realSleep: true })
    const outcome = begin(env)
    while (env.calls.length < 1) await new Promise(resolve => setTimeout(resolve, 1))
    await new Promise(resolve => setTimeout(resolve, 5))
    env.ctx.authorization.cancel(deviceKeyFor('vaultai'))
    await expect(outcome).resolves.toEqual({ status: 'cancelled' })
  })

  it('stops before waiting when cancelled while the start request is in flight', async () => {
    const key = deviceKeyFor('vaultai')
    const holder: { env?: Env } = {}
    const env = await setup([json(start)], { realSleep: true, onFetch: () => { holder.env?.ctx.authorization.cancel(key) } })
    holder.env = env
    await expect(begin(env)).resolves.toEqual({ status: 'cancelled' })
  })

  it('treats a start request aborted by the user as a cancellation, not a failure', async () => {
    const key = deviceKeyFor('vaultai')
    const holder: { env?: Env } = {}
    const env = await setup([new Error('This operation was aborted')], { realSleep: true, onFetch: () => { holder.env?.ctx.authorization.cancel(key) } })
    holder.env = env
    await expect(begin(env)).resolves.toEqual({ status: 'cancelled' })
  })

  it('slows down by five seconds when the server names no interval', async () => {
    const env = await setup([json(start), json({ error: 'slow_down' }, 400), json(tokens)])
    await expect(begin(env)).resolves.toEqual({ status: 'authorized' })
    expect(env.sleeps).toEqual([5000, 10_000])
  })
})

describe('device key edges', () => {
  async function signedIn() {
    const env = await setup([json(start), json(tokens)])
    await expect(begin(env)).resolves.toEqual({ status: 'authorized' })
    return env
  }

  it('reads a record that is not a well-formed grant as no sign-in', async () => {
    const env = await setup([])
    const key = deviceKeyFor('vaultai')
    const good = { v: 1, origin: 'https://gw.test', accessToken: 'a', accessExpiresAt: 1, refreshToken: 'r', refreshExpiresAt: 1 }
    const bad: unknown[] = [
      null,
      'text',
      { ...good, v: 2 },
      { ...good, origin: 1 },
      { ...good, accessToken: '' },
      { ...good, accessExpiresAt: 'soon' },
      { ...good, refreshToken: '' },
      { v: 1, origin: good.origin, accessToken: 'a', accessExpiresAt: 1, refreshToken: 'r' },
    ]
    for (const payload of bad) {
      await env.ctx.credentials.modifyRecord(key, () => Promise.resolve({ kind: 'grant', payload } as never))
      await expect(env.deviceSignIn.keyFor(route)).resolves.toEqual({ kind: 'none' })
    }
    await env.ctx.credentials.modifyRecord(key, () => Promise.resolve({ kind: 'api-key', key: 'k' } as never))
    await expect(env.deviceSignIn.keyFor(route)).resolves.toEqual({ kind: 'none' })
  })

  it('reports nothing when the grant disappears while a renewal waits for the lock', async () => {
    const env = await signedIn()
    const stored = await env.ctx.credentials.readRecord(deviceKeyFor('vaultai'))
    await env.deviceSignIn.signOut('vaultai')
    vi.spyOn(env.ctx.credentials, 'readRecord').mockResolvedValue(stored)
    env.clock.t += 3_600_000
    await expect(env.deviceSignIn.keyFor(route)).resolves.toEqual({ kind: 'none' })
    expect(env.calls).toHaveLength(2)
  })

  it('describes a refresh failure that rejects with a bare value', async () => {
    const env = await setup([json(start), json(tokens), 'upstream gone'])
    await expect(begin(env)).resolves.toEqual({ status: 'authorized' })
    env.clock.t += 7_200_000
    await expect(env.deviceSignIn.keyFor(route)).rejects.toMatchObject({
      code: 'DEVICE_REFRESH_FAILED',
      message: expect.stringContaining('"upstream gone"') as string,
    })
  })

  it('names the cause of a refresh failure', async () => {
    const env = await signedIn()
    env.clock.t += 7_200_000
    // Nothing is queued, so the refresh request rejects.
    await expect(env.deviceSignIn.keyFor(route)).rejects.toMatchObject({
      code: 'DEVICE_REFRESH_FAILED',
      message: expect.stringContaining('unscripted request') as string,
    })
  })
})

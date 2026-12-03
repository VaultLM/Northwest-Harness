import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuthorizationService from '@deepseek-ai/dsh-authorization'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { deviceKeyFor } from '../src/device-signin.ts'
import { assemble } from './assemble.ts'
import { DeviceGatewayMock } from './device-gateway-mock.ts'

const dirs: string[] = []
const gateways: DeviceGatewayMock[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(gateways.splice(0).map(gateway => gateway.close()))
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** The whole plugin mounted as the shipped profile mounts it, against the mock gateway. */
async function mount(profile: Record<string, unknown> = {}, gatewayOptions: ConstructorParameters<typeof DeviceGatewayMock>[0] = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-device-route-'))
  dirs.push(dir)
  const gateway = new DeviceGatewayMock({ intervalSec: 0.01, ...gatewayOptions })
  gateways.push(gateway)
  await gateway.start()
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
  await ctx.plugin(AuthorizationService)
  await ctx.plugin(LlmPiAi, {
    providers: {
      vaultai: {
        api: 'openai-completions',
        baseURL: `${gateway.url}/v1`,
        deviceSignIn: true,
        models: [{ id: 'mock-model' }],
        ...profile,
      },
    },
  })
  const quiet = { notify: () => {}, prompt: () => Promise.reject(new Error('no prompts expected')) }
  const signIn = async (): Promise<void> => {
    const begin = ctx.authorization.begin({ key: deviceKeyFor('vaultai'), interaction: quiet })
    // The mock forgets an approval made before the code exists, so keep answering until it is taken.
    const timer = setInterval(() => { gateway.approve() }, 2)
    try {
      await expect(begin).resolves.toEqual({ status: 'authorized' })
    } finally {
      clearInterval(timer)
    }
  }
  const ask = () => assemble(ctx, {
    provider: 'vaultai',
    model: 'mock-model',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'plugin', plugin: 'test' } })],
  })
  const chats = () => gateway.requests.filter(request => request.path === '/v1/chat/completions')
  return { ctx, gateway, signIn, ask, chats }
}

describe('a route with deviceSignIn', () => {
  it('registers a sign-in flow for the route, and only for routes that opt in', async () => {
    const on = await mount()
    expect(on.ctx.authorization.list().map(entry => entry.key)).toContain(deviceKeyFor('vaultai'))
    const off = await mount({ deviceSignIn: false })
    expect(off.ctx.authorization.list().map(entry => entry.key)).not.toContain(deviceKeyFor('vaultai'))
  })

  it('sends the signed-in key, ahead of a typed one', async () => {
    vi.stubEnv('VAULTAI_TEST_KEY', 'typed-key')
    const env = await mount({ apiKeyEnv: 'VAULTAI_TEST_KEY' })
    await env.signIn()
    const result = await env.ask()
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(env.chats().map(request => request.authorization)).toEqual([`Bearer ${env.gateway.currentAccessToken}`])
  })

  it('retries once with a renewed key when the gateway answers 401 before any content', async () => {
    const env = await mount()
    await env.signIn()
    const stale = env.gateway.currentAccessToken
    env.gateway.invalidateAccess()

    const result = await env.ask()

    expect(result.finish).toEqual({ kind: 'stop' })
    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(env.chats().map(request => request.authorization)).toEqual([
      `Bearer ${stale}`,
      `Bearer ${env.gateway.currentAccessToken}`,
    ])
    expect(env.gateway.issuedCount).toBe(2)
  })

  it('reports the 401 when the session cannot be renewed, falling back to nothing', async () => {
    const env = await mount()
    await env.signIn()
    env.gateway.revoke()
    const result = await env.ask()
    expect(result.finish).toMatchObject({ kind: 'error' })
    // The grant is gone, so the next request says to sign in again instead of sending a dead key.
    const again = await env.ask()
    expect(again.finish).toMatchObject({ kind: 'error' })
    expect(JSON.stringify(again.finish)).toMatch(/sign in/i)
  })

  it('says the sign-in was revoked when a due renewal is refused and no typed key remains', async () => {
    const env = await mount({}, { accessTtlSec: 1 })
    await env.signIn()
    env.gateway.revoke()
    const result = await env.ask()
    expect(JSON.stringify(result.finish)).toMatch(/revoked or expired/)
  })

  it('falls back to the typed key once the sign-in is revoked', async () => {
    vi.stubEnv('VAULTAI_TEST_KEY', 'typed-key')
    const env = await mount({ apiKeyEnv: 'VAULTAI_TEST_KEY' })
    await env.signIn()
    env.gateway.revoke()
    await env.ask()
    await env.ask()
    expect(env.chats().map(request => request.authorization).at(-1)).toBe('Bearer typed-key')
  })
})

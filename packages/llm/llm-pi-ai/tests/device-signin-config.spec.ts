import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import { FileSettingsProvider } from '@deepseek-ai/dsh-settings-file'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import AuthorizationService from '@deepseek-ai/dsh-authorization'
import { deviceKeyFor } from '../src/device-signin.ts'
import { assemble } from './assemble.ts'

const NS = 'llm-pi-ai'
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
  vi.unstubAllEnvs()
})

const profile = (extra: Record<string, unknown> = {}) => ({
  api: 'openai-completions',
  baseURL: 'http://127.0.0.1:9/v1',
  deviceSignIn: true,
  models: [{ id: 'm' }],
  ...extra,
})

async function boot(providers: Record<string, unknown>) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-device-config-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'settings.yaml')
  await writeFile(path, JSON.stringify({ [NS]: { providers } }))
  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(FileSettingsProvider, { path, watch: true })
  await ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
  const authorization = await ctx.plugin(AuthorizationService)
  await ctx.plugin(LlmPiAi, {})
  const edit = (next: Record<string, unknown>) => writeFile(path, JSON.stringify({ [NS]: { providers: next } }))
  const ask = () => assemble(ctx, {
    provider: 'vaultai',
    model: 'm',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'plugin', plugin: 'test' } })],
  })
  return { ctx, edit, ask, authorization }
}

const key = deviceKeyFor('vaultai')

describe('device sign-in follows the settings document', () => {
  it('re-registers a route whose name changes, and withdraws it when sign-in is turned off', { timeout: 30_000 }, async () => {
    const { ctx, edit } = await boot({ vaultai: profile({ displayName: 'First' }) })
    expect(ctx.authorization.describe(key)?.label).toBe('First')

    await edit({ vaultai: profile({ displayName: 'Second' }) })
    await expect.poll(() => ctx.authorization.describe(key)?.label, { timeout: 10_000 }).toBe('Second')

    // An edit that leaves the route alone keeps its flow.
    await edit({ vaultai: profile({ displayName: 'Second', models: [{ id: 'm' }, { id: 'n' }] }) })
    await expect.poll(async () => (await ctx.llm.listModels('vaultai')).length, { timeout: 10_000 }).toBe(2)
    expect(ctx.authorization.describe(key)?.label).toBe('Second')

    await edit({ vaultai: profile({ deviceSignIn: false }) })
    await expect.poll(() => ctx.authorization.describe(key), { timeout: 10_000 }).toBeUndefined()
  })

  it('drops its flows when the authorization seam goes away, and ignores later edits', { timeout: 30_000 }, async () => {
    const { ctx, authorization, edit } = await boot({ vaultai: profile() })
    expect(ctx.authorization.describe(key)).toBeDefined()
    await authorization.dispose()
    expect(ctx.get('authorization')).toBeUndefined()
    await edit({ vaultai: profile({ models: [{ id: 'm' }, { id: 'n' }] }) })
    await expect.poll(async () => (await ctx.llm.listModels('vaultai')).length, { timeout: 10_000 }).toBe(2)
  })

  it('tells an unsigned route to sign in, whether or not it names a typed key', { timeout: 30_000 }, async () => {
    vi.stubEnv('VAULTAI_CONFIG_TEST_KEY', '')
    const bare = await boot({ vaultai: profile() })
    expect(JSON.stringify((await bare.ask()).finish)).toMatch(/not signed in/)

    const typed = await boot({ vaultai: profile({ apiKeyEnv: 'VAULTAI_CONFIG_TEST_KEY' }) })
    expect(JSON.stringify((await typed.ask()).finish)).toMatch(/not signed in/)
  })
})

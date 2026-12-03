import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuthorizationService from '@deepseek-ai/dsh-authorization'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { remoteErrorOf, remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import AuthorizationController from '../src/authorization.ts'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'

const KEY = credentialKey('demo', 'gateway')

/** The seam, a store, the controller, and a flow whose end the test decides. */
async function boot(run: 'commit' | 'fail' = 'commit') {
  const ctx = new Context()
  await ctx.plugin(MemoryCredentials)
  await ctx.plugin(AuthorizationService)
  await ctx.plugin(AuthorizationController)
  const gate = Promise.withResolvers<undefined>()
  ctx.authorization.registerFlow({
    key: KEY,
    label: 'Demo gateway',
    methods: [{ id: 'device', label: 'Sign in' }],
    async run(session) {
      session.notify({ message: 'Approve it', url: 'http://gw.test/device', code: 'ABCD-1234' })
      await gate.promise
      if (run === 'fail') throw new Error('the server refused')
      await ctx.credentials.modifyRecord(KEY, () => Promise.resolve({ kind: 'grant', payload: { secret: 'never-on-the-wire' } }))
    },
  })
  return { ctx, controller: ctx.authorizationController, finish: () => { gate.resolve(undefined) } }
}

const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 10))

describe('the authorization Remote namespace', () => {
  it('publishes its namespace and methods', async () => {
    const { controller } = await boot()
    expect(controller.typertRemote.namespace).toBe('authorization')
    expect(remoteMethods(controller).map(method => method.method)).toEqual(['status', 'begin', 'cancel', 'signOut'])
  })

  it('answers begin with the flow notice while the attempt keeps running, then reports the outcome', async () => {
    const { controller, finish } = await boot()
    expect(await controller.status(KEY)).toEqual({ available: true, label: 'Demo gateway', signedIn: false, inFlight: false })

    const started = await controller.begin(KEY)
    expect(started).toMatchObject({
      inFlight: true,
      signedIn: false,
      notice: { message: 'Approve it', url: 'http://gw.test/device', code: 'ABCD-1234' },
    })
    // A second click joins the attempt rather than starting another.
    expect(await controller.begin(KEY)).toMatchObject({ inFlight: true })

    finish()
    await settle()
    const done = await controller.status(KEY)
    expect(done).toEqual({ available: true, label: 'Demo gateway', signedIn: true, inFlight: false, outcome: 'authorized' })
    expect(JSON.stringify(done)).not.toContain('never-on-the-wire')
  })

  it('reports a failed attempt with its reason', async () => {
    const { controller, finish } = await boot('fail')
    await controller.begin(KEY)
    finish()
    await settle()
    expect(await controller.status(KEY)).toMatchObject({ signedIn: false, inFlight: false, outcome: 'failed', error: 'the server refused' })
  })

  it('cancels a running attempt', async () => {
    const { controller } = await boot()
    await controller.begin(KEY)
    await controller.cancel(KEY)
    await settle()
    expect(await controller.status(KEY)).toMatchObject({ inFlight: false, signedIn: false, outcome: 'cancelled' })
  })

  it('signs out by removing the record', async () => {
    const { controller, finish } = await boot()
    await controller.begin(KEY)
    finish()
    await settle()
    expect(await controller.signOut(KEY)).toMatchObject({ signedIn: false })
  })

  it('refuses malformed keys and keys with no flow', async () => {
    const { controller } = await boot()
    expect(remoteErrorOf(await controller.status('NOT A KEY').catch((error: unknown) => error))).toMatchObject({ code: 'gateway/bad-request' })
    for (const call of [() => controller.begin('demo/other'), () => controller.signOut('demo/other')]) {
      expect(remoteErrorOf(await call().catch((error: unknown) => error))).toMatchObject({ code: 'authorization/unavailable' })
    }
  })

  it('reports unavailable when the deployment mounts no authorization seam', async () => {
    const ctx = new Context()
    await ctx.plugin(AuthorizationController)
    expect(await ctx.authorizationController.status(KEY)).toEqual({ available: false, signedIn: false, inFlight: false })
    expect(remoteErrorOf(await ctx.authorizationController.begin(KEY).catch((error: unknown) => error)))
      .toMatchObject({ code: 'authorization/unavailable' })
  })
})

describe('the authorization Remote namespace, flow shapes', () => {
  async function bootFlows() {
    const ctx = new Context()
    await ctx.plugin(MemoryCredentials)
    await ctx.plugin(AuthorizationService)
    await ctx.plugin(AuthorizationController)
    const gate = Promise.withResolvers<undefined>()
    const keys = {
      plain: credentialKey('demo', 'plain'),
      silent: credentialKey('demo', 'silent'),
      asks: credentialKey('demo', 'asks'),
      bare: credentialKey('demo', 'bare'),
    }
    const flow = (key: typeof keys.plain, run: Parameters<typeof ctx.authorization.registerFlow>[0]['run']) => {
      ctx.authorization.registerFlow({ key, label: 'Demo', methods: [{ id: 'device', label: 'Sign in' }], run })
    }
    flow(keys.plain, async (session) => {
      session.notify({ message: 'Just a message' })
      await gate.promise
    })
    flow(keys.silent, () => Promise.reject(new Error('plain failure')))
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors
    flow(keys.bare, () => Promise.reject(undefined))
    flow(keys.asks, async (session) => {
      await session.prompt({ message: 'Which account?' } as never)
    })
    return { controller: ctx.authorizationController, keys, finish: () => { gate.resolve(undefined) } }
  }

  it('leaves out the link and code a notice does not carry', async () => {
    const { controller, keys, finish } = await bootFlows()
    const view = await controller.begin(keys.plain)
    expect(view).toMatchObject({ inFlight: true, notice: { message: 'Just a message' } })
    expect(view.notice).toEqual({ message: 'Just a message' })
    finish()
  })

  it('waits for a flow that ends before it shows anything, and reports why it failed', async () => {
    const { controller, keys } = await bootFlows()
    expect(await controller.begin(keys.silent)).toMatchObject({ inFlight: false, outcome: 'failed', error: 'plain failure' })
  })

  it('reports a failure that is not an Error by its text', async () => {
    const { controller, keys } = await bootFlows()
    expect(await controller.begin(keys.bare)).toMatchObject({ outcome: 'failed', error: 'undefined' })
  })

  it('declines a question a browser page cannot answer', async () => {
    const { controller, keys } = await bootFlows()
    const view = await controller.begin(keys.asks)
    expect(view).toMatchObject({ inFlight: false, signedIn: false })
    expect(view.outcome).not.toBe('authorized')
  })
})

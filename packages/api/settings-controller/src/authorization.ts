/**
 * Host owner of the `authorization` Remote namespace: the browser-facing half
 * of `ctx.authorization`. A request/response transport cannot hold a running
 * flow open, so an attempt runs in the background and the page reads its state
 * with `status`; the flow's notices (a page to open, a code to enter) are kept
 * as that state. Prompts are declined: this surface renders notices only.
 *
 * @module @deepseek-ai/dsh-api-settings-controller/src/authorization.ts
 */

import { Context } from '@deepseek-ai/cordis'
import { AuthorizationDeclinedError } from '@deepseek-ai/dsh-authorization'
import { parseCredentialKey } from '@deepseek-ai/dsh-credentials'
import type { CredentialKey } from '@deepseek-ai/dsh-credentials'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { AuthorizationNoticeValue, AuthorizationStatusValue } from './types.ts'

/** How long `begin` waits for the flow's first instruction before answering with what it has. */
const FIRST_NOTICE_WAIT_MS = 15_000

/** What the last attempt for one key left behind. */
interface AttemptState {
  notice?: AuthorizationNoticeValue
  outcome?: 'authorized' | 'cancelled' | 'failed'
  error?: string
  /** Resolvers waiting for the next change. */
  readonly waiters: Array<() => void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host owner of the `authorization` Remote namespace. */
    authorizationController: AuthorizationController
  }
}

/** Host service backing the generated `ctx.remote.authorization` namespace. */
export class AuthorizationController extends TypertRemoteService {
  private readonly attempts = new Map<CredentialKey, AttemptState>()

  /** @param ctx - Host context where the authorization and credentials seams may be mounted. */
  constructor(ctx: Context) {
    super(ctx, 'authorizationController', { namespace: 'authorization' })
  }

  /**
   * Read one key's state.
   * @param key - credential record key, `<scope>/<id>`.
   * @returns availability, whether a record is stored, and the latest attempt's notice or outcome.
   * @throws RemoteError when the key is malformed.
   */
  @Remote
  async status(key: string): Promise<AuthorizationStatusValue> {
    return this.view(this.parse(key))
  }

  /**
   * Start an attempt in the background and answer once the flow has told the
   * human what to do (or ended). Starting while an attempt runs answers with
   * that attempt's state instead of starting a second one.
   * @param key - credential record key to authorize.
   * @returns the state after the first instruction, the end, or a bounded wait.
   * @throws RemoteError when the key is malformed or no flow is registered for it.
   */
  @Remote
  async begin(key: string): Promise<AuthorizationStatusValue> {
    const parsed = this.parse(key)
    const authorization = this.ctx.get('authorization')
    const entry = authorization?.describe(parsed)
    if (authorization === undefined || entry === undefined) {
      throw new RemoteError('authorization/unavailable', `no sign-in is available for "${key}"`, { key })
    }
    if (!entry.inFlight) {
      const state: AttemptState = { waiters: [] }
      this.attempts.set(parsed, state)
      const changed = (): void => { for (const wake of state.waiters.splice(0)) wake() }
      void authorization.begin({
        key: parsed,
        interaction: {
          notify: (notice) => {
            state.notice = {
              message: notice.message,
              ...notice.url === undefined ? {} : { url: notice.url },
              ...notice.code === undefined ? {} : { code: notice.code },
            }
            changed()
          },
          // A browser page that cannot answer a question must decline, not hang the flow.
          prompt: () => Promise.reject(new AuthorizationDeclinedError()),
        },
      }).then((outcome) => {
        state.outcome = outcome.status
      }, (error: unknown) => {
        state.outcome = 'failed'
        state.error = error instanceof Error ? error.message : String(error)
      }).finally(changed)
    }
    const state = this.attempts.get(parsed)
    if (state !== undefined && state.notice === undefined && state.outcome === undefined) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, FIRST_NOTICE_WAIT_MS)
        state.waiters.push(() => { clearTimeout(timer); resolve() })
      })
    }
    return this.view(parsed)
  }

  /**
   * Withdraw the running attempt, if any.
   * @param key - credential record key.
   * @returns the state after withdrawal was requested.
   * @throws RemoteError when the key is malformed.
   */
  @Remote
  async cancel(key: string): Promise<AuthorizationStatusValue> {
    const parsed = this.parse(key)
    this.ctx.get('authorization')?.cancel(parsed)
    return this.view(parsed)
  }

  /**
   * Remove the stored record of a key that has a registered flow.
   * @param key - credential record key.
   * @returns the state after removal.
   * @throws RemoteError when the key is malformed, has no flow, or no credential provider is mounted.
   */
  @Remote
  async signOut(key: string): Promise<AuthorizationStatusValue> {
    const parsed = this.parse(key)
    const credentials = this.ctx.get('credentials')
    if (credentials === undefined || this.ctx.get('authorization')?.describe(parsed) === undefined) {
      throw new RemoteError('authorization/unavailable', `no sign-in is available for "${key}"`, { key })
    }
    await credentials.deleteRecord(parsed)
    this.attempts.delete(parsed)
    return this.view(parsed)
  }

  private parse(key: string): CredentialKey {
    try {
      return parseCredentialKey(key)
    } catch (_malformed) {
      throw new RemoteError('gateway/bad-request', 'invalid payload for authorization: key must be "<scope>/<id>"', {})
    }
  }

  private async view(key: CredentialKey): Promise<AuthorizationStatusValue> {
    const entry = this.ctx.get('authorization')?.describe(key)
    const state = this.attempts.get(key)
    const record = await this.ctx.get('credentials')?.describeRecord(key)
    const running = entry?.inFlight === true
    return {
      available: entry !== undefined,
      ...entry === undefined ? {} : { label: entry.label },
      signedIn: record?.configured === true,
      inFlight: running,
      ...state?.notice === undefined || (!running && state.outcome === 'authorized') ? {} : { notice: state.notice },
      ...running || state?.outcome === undefined ? {} : { outcome: state.outcome },
      ...running || state?.error === undefined ? {} : { error: state.error },
    }
  }
}

export default AuthorizationController

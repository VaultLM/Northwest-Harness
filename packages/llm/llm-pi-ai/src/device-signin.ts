/**
 * Browser sign-in for a gateway that is its own OAuth 2.0 authorization server
 * (RFC 8628 device grant): the human approves a short code on the gateway's
 * dashboard, and the harness keeps the long-running credential it receives and
 * renews it silently.
 *
 * The grant is stored under its own record scope rather than the one
 * `credentialStoreFrom` serves to pi-ai, so a gateway token is never mistaken
 * for a pi-ai OAuth credential. Every request the harness makes about a grant
 * goes to the origin of the route's `baseURL`, and a grant records the origin
 * that issued it: a route repointed elsewhere neither sends it nor refreshes
 * it there.
 *
 * Refresh tokens rotate, and presenting a superseded one ends the session
 * server-side. Every refresh therefore runs inside `credentials.modifyRecord`,
 * which holds the cross-process writer lock across the round trip, so two
 * requests (or two processes) never present the same refresh token.
 *
 * @module dsh-llm-pi-ai/device-signin
 */

import { hostname } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import type { AuthorizationFlow, AuthorizationSession } from '@deepseek-ai/dsh-authorization'
import { credentialKey, isCredentialKeySegment } from '@deepseek-ai/dsh-credentials'
import type { CredentialKey, CredentialProvider, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { assertUsableApiKey, LlmError } from '@deepseek-ai/dsh-llm'

/** Record scope of every device grant; distinct from {@link import('./auth.ts').RECORD_SCOPE}. */
export const DEVICE_RECORD_SCOPE = 'llm-pi-ai-device'

/** The only method the sign-in flow offers. */
export const DEVICE_METHOD_ID = 'device'

const GRANT_DEVICE = 'urn:ietf:params:oauth:grant-type:device_code'
const GRANT_REFRESH = 'refresh_token'

/** Poll cadence bounds (seconds) the server may ask for; RFC 8628 leaves the ceiling to the server. */
const DEFAULT_INTERVAL_SEC = 5
const MAX_INTERVAL_SEC = 60

/** A key this close to expiry is renewed before use, so a request never starts with a dying key. */
const RENEW_SKEW_MS = 120_000

/** Consecutive transport failures a sign-in poll rides out before giving up. */
const MAX_POLL_TRANSPORT_FAILURES = 5

/** How long one OAuth round trip may take. */
const REQUEST_TIMEOUT_MS = 30_000

/** The stored payload of one device grant. Plain JSON, owned by this module. */
export interface DeviceGrant {
  /** Payload format version. */
  readonly v: 1
  /** Origin that issued this grant and the only one it may be sent to. */
  readonly origin: string
  /** Bearer key for the route's `/v1` endpoints. */
  readonly accessToken: string
  /** Epoch milliseconds at which the access token stops working. */
  readonly accessExpiresAt: number
  /** Single-use refresh token; each refresh replaces it. */
  readonly refreshToken: string
  /** Epoch milliseconds at which the refresh token stops working. */
  readonly refreshExpiresAt: number
}

/** What a caller needs from a profile to find its grant. */
export interface DeviceRoute {
  /** Route key, also the record id. */
  readonly provider: string
  /** The route's configured endpoint. */
  readonly baseURL?: string | undefined
  /** Name shown to the human. */
  readonly displayName: string
}

/** Test seams: the network, the clock, and the poll wait. */
export interface DeviceSignInDeps {
  readonly fetch?: typeof fetch
  readonly now?: () => number
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/** The OAuth error body a gateway answers a refused token or device request with. */
class OAuthRefusal extends Error {
  constructor(
    readonly error: string,
    description: string,
    readonly status: number,
    readonly interval: number | undefined,
    readonly retryAfterSec: number | undefined,
  ) {
    super(description.length > 0 ? `${error}: ${description}` : error)
    this.name = 'OAuthRefusal'
  }
}

/** The result of looking for a usable device key. */
export type DeviceKeyResult =
  /** A key to send. */
  | { readonly kind: 'key'; readonly key: string }
  /** Nothing usable is stored for this route and origin. */
  | { readonly kind: 'none' }
  /** The gateway refused the refresh; the stored grant was removed. */
  | { readonly kind: 'revoked' }

/**
 * The record address of one route's device grant.
 * @param provider - route key.
 * @returns the scoped record key.
 */
export function deviceKeyFor(provider: string): CredentialKey {
  return credentialKey(DEVICE_RECORD_SCOPE, provider)
}

/**
 * The only origin a route's grant may talk to.
 * @param baseURL - the route's configured endpoint.
 * @returns the URL origin, or undefined when it is not an http(s) URL.
 */
export function originOf(baseURL: string | undefined): string | undefined {
  if (baseURL === undefined) return undefined
  let url: URL
  try {
    url = new URL(baseURL)
  } catch (_malformed) {
    // A route whose endpoint does not parse has no origin to sign in to; the route itself fails elsewhere.
    return undefined
  }
  return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : undefined
}

/**
 * Whether a route can offer browser sign-in at all.
 * @param provider - route key; it must be usable as a credential key segment.
 * @param baseURL - the route's configured endpoint.
 * @returns true when the route has a valid key and an http(s) origin to sign in to.
 */
export function offersDeviceSignIn(provider: string, baseURL: string | undefined): boolean {
  return isCredentialKeySegment(provider) && originOf(baseURL) !== undefined
}

/** Narrow a stored record to a well-formed grant; anything else reads as no grant. */
function parseGrant(record: CredentialRecord | undefined): DeviceGrant | undefined {
  if (record?.kind !== 'grant') return undefined
  const payload = record.payload as Partial<Record<keyof DeviceGrant, unknown>> | null
  if (typeof payload !== 'object' || payload === null) return undefined
  if (payload.v !== 1
    || typeof payload.origin !== 'string'
    || typeof payload.accessToken !== 'string' || payload.accessToken.length === 0
    || typeof payload.accessExpiresAt !== 'number'
    || typeof payload.refreshToken !== 'string' || payload.refreshToken.length === 0
    || typeof payload.refreshExpiresAt !== 'number') return undefined
  return payload as unknown as DeviceGrant
}

/** The record to store for one grant. */
function grantRecord(grant: DeviceGrant): CredentialRecord {
  return { kind: 'grant', payload: { ...grant } }
}

/** Seconds field of a token response, or undefined when absent or malformed. */
function seconds(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/** Cancellable wait. */
function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortReason(signal)); return }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = (): void => { clearTimeout(timer); reject(abortReason(signal)) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** The rejection of a wait the sign-in was withdrawn from; the cause is whatever aborted it. */
function abortReason(signal: AbortSignal): Error {
  return new Error('the wait was aborted', { cause: signal.reason })
}

/** Everything the module needs bound to one plugin context. */
export interface DeviceSignIn {
  /**
   * The authorization flow for one route.
   * @param route - the route being offered.
   * @returns the flow to register with `ctx.authorization`.
   */
  flowFor(route: DeviceRoute): AuthorizationFlow
  /**
   * The key to send for one route, renewing it first when it is close to expiry.
   * @param route - the route making a request.
   * @param options - `force` renews now; `rejectedKey` is the key a gateway just refused.
   * @returns the key, nothing usable, or the revoked marker.
   * @throws {LlmError} when a due renewal fails for a reason other than revocation and the key is already dead.
   */
  keyFor(route: DeviceRoute, options?: { force?: boolean; rejectedKey?: string }): Promise<DeviceKeyResult>
  /**
   * Forget one route's grant.
   * @param provider - route key.
   */
  signOut(provider: string): Promise<void>
}

/**
 * Bind device sign-in to a plugin context.
 * @param ctx - the plugin context carrying the optional `ctx.credentials`.
 * @param deps - test seams; production passes none.
 * @returns the operations this module offers.
 */
export function createDeviceSignIn(ctx: Context, deps: DeviceSignInDeps = {}): DeviceSignIn {
  const doFetch = deps.fetch ?? ((input, init) => fetch(input, init))
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? defaultSleep

  const credentials = (): CredentialProvider => {
    const store = ctx.get('credentials')
    if (store === undefined) {
      throw new LlmError(
        'llm-pi-ai: this composition mounts no credentials service, so there is nowhere to store the'
        + ' credential a sign-in produces; mount one (dsh-credentials-local) to sign in',
        'NO_CREDENTIAL_STORE',
      )
    }
    return store
  }

  /** POST one form to the route's origin and parse the answer. Redirects are refused: a grant never leaves its origin. */
  async function post(
    origin: string,
    path: string,
    form: Record<string, string>,
    signal: AbortSignal | undefined,
  ): Promise<Record<string, unknown>> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    const response = await doFetch(`${origin}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
      redirect: 'error',
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    })
    const text = await response.text()
    let body: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed === 'object' && parsed !== null) body = parsed as Record<string, unknown>
    } catch (_notJson) {
      // A proxy error page or empty body: the status below still classifies it.
    }
    if (response.ok) return body
    const retryAfter = Number(response.headers.get('retry-after'))
    throw new OAuthRefusal(
      typeof body['error'] === 'string' ? body['error'] : `http_${String(response.status)}`,
      typeof body['error_description'] === 'string' ? body['error_description'] : '',
      response.status,
      seconds(body['interval']),
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : seconds(body['retry_after']),
    )
  }

  /** Turn a successful token response into a grant bound to its issuing origin. */
  function grantFrom(origin: string, body: Record<string, unknown>, issuedAt: number): DeviceGrant {
    const access = body['access_token']
    const refresh = body['refresh_token']
    const accessTtl = seconds(body['expires_in'])
    const refreshTtl = seconds(body['refresh_token_expires_in']) ?? seconds(body['refresh_expires_in'])
    if (typeof access !== 'string' || typeof refresh !== 'string' || accessTtl === undefined || refreshTtl === undefined) {
      throw new LlmError(
        `llm-pi-ai: the sign-in server at ${origin} answered without a usable access_token, refresh_token and lifetimes`,
        'DEVICE_SIGN_IN_FAILED',
      )
    }
    return {
      v: 1,
      origin,
      accessToken: assertUsableApiKey(access, 'llm-pi-ai', 'the sign-in access_token'),
      accessExpiresAt: issuedAt + accessTtl * 1000,
      refreshToken: refresh,
      refreshExpiresAt: issuedAt + refreshTtl * 1000,
    }
  }

  /** Wait for the human to approve the code, honoring the server's pacing. */
  async function awaitApproval(
    origin: string,
    start: { deviceCode: string; intervalSec: number; deadline: number },
    signal: AbortSignal,
  ): Promise<DeviceGrant> {
    let interval = start.intervalSec
    let transportFailures = 0
    while (true) {
      await sleep(interval * 1000, signal)
      if (now() >= start.deadline) {
        throw new LlmError('llm-pi-ai: the sign-in code expired before it was approved; start the sign-in again', 'DEVICE_CODE_EXPIRED')
      }
      try {
        const issuedAt = now()
        const body = await post(origin, '/oauth/token', {
          grant_type: GRANT_DEVICE,
          device_code: start.deviceCode,
        }, signal)
        return grantFrom(origin, body, issuedAt)
      } catch (error) {
        if (signal.aborted) throw error
        if (error instanceof OAuthRefusal) {
          transportFailures = 0
          switch (error.error) {
            case 'authorization_pending':
              continue
            case 'slow_down':
              // RFC 8628 3.5: the new interval is at least five seconds longer; the
              // server may name it, and the larger of the two is never too slow.
              interval = Math.min(MAX_INTERVAL_SEC, Math.max(interval + 5, error.interval ?? 0))
              continue
            case 'rate_limited':
              interval = Math.min(MAX_INTERVAL_SEC, Math.max(interval, error.retryAfterSec ?? interval))
              continue
            case 'expired_token':
              throw new LlmError('llm-pi-ai: the sign-in code expired before it was approved; start the sign-in again', 'DEVICE_CODE_EXPIRED', { cause: error })
            case 'access_denied':
              throw new LlmError('llm-pi-ai: the sign-in was denied on the approval page', 'DEVICE_SIGN_IN_DENIED', { cause: error })
            default:
              throw new LlmError(`llm-pi-ai: the sign-in server refused the sign-in (${error.message})`, 'DEVICE_SIGN_IN_FAILED', { cause: error })
          }
        }
        // A dropped connection or timeout while polling is not the human's answer.
        transportFailures += 1
        if (transportFailures >= MAX_POLL_TRANSPORT_FAILURES) {
          throw new LlmError(`llm-pi-ai: could not reach the sign-in server at ${origin}`, 'DEVICE_SIGN_IN_FAILED', { cause: error })
        }
      }
    }
  }

  /** One full device sign-in against a route's origin; commits the grant. */
  async function runSignIn(route: DeviceRoute, session: AuthorizationSession): Promise<void> {
    const origin = originOf(route.baseURL)
    if (origin === undefined) {
      throw new LlmError(`llm-pi-ai: route "${route.provider}" has no http(s) baseURL to sign in to`, 'DEVICE_SIGN_IN_FAILED')
    }
    const store = credentials()
    let body: Record<string, unknown>
    try {
      body = await post(origin, '/oauth/device_authorization', {
        scope: 'inference',
        device_name: `Northwest Harness on ${hostname()}`,
      }, session.signal)
    } catch (error) {
      if (session.signal.aborted) throw error
      throw new LlmError(
        `llm-pi-ai: could not start sign-in at ${origin}: ${error instanceof Error ? error.message : String(error)}`,
        'DEVICE_SIGN_IN_FAILED',
        { cause: error },
      )
    }
    const deviceCode = body['device_code']
    const userCode = body['user_code']
    const verification = body['verification_uri_complete'] ?? body['verification_uri']
    if (typeof deviceCode !== 'string' || typeof userCode !== 'string' || typeof verification !== 'string') {
      throw new LlmError(`llm-pi-ai: the sign-in server at ${origin} answered without a device code and approval page`, 'DEVICE_SIGN_IN_FAILED')
    }
    // The approval page may live on another host than the API (a gateway reached as
    // vaultai.local can name its public dashboard), so only the scheme is checked:
    // the human opens it, and no token is ever sent to it. Token and device requests
    // stay on the baseURL origin.
    const approval = new URL(verification, origin)
    if (approval.protocol !== 'http:' && approval.protocol !== 'https:') {
      throw new LlmError(`llm-pi-ai: the sign-in server at ${origin} named an approval page that is not http(s); refusing`, 'DEVICE_SIGN_IN_FAILED')
    }
    session.notify({
      message: `Approve this code in your browser to sign in to ${route.displayName}.`,
      url: approval.href,
      code: userCode,
    })
    const startedAt = now()
    const grant = await awaitApproval(origin, {
      deviceCode,
      intervalSec: Math.min(MAX_INTERVAL_SEC, seconds(body['interval']) ?? DEFAULT_INTERVAL_SEC),
      deadline: startedAt + (seconds(body['expires_in']) ?? 600) * 1000,
    }, session.signal)
    await store.modifyRecord(deviceKeyFor(route.provider), () => Promise.resolve(grantRecord(grant)))
  }

  async function renew(
    store: CredentialProvider,
    route: DeviceRoute,
    origin: string,
    options: { force: boolean; rejectedKey: string | undefined },
  ): Promise<DeviceKeyResult> {
    const key = deviceKeyFor(route.provider)
    // Assigned inside the callback below, which the control-flow analysis cannot see.
    let result = { kind: 'none' } as DeviceKeyResult
    let failure = undefined as unknown
    let refused = false as boolean
    await store.modifyRecord(key, async (record) => {
      const grant = parseGrant(record)
      if (grant === undefined || grant.origin !== origin) return undefined
      // Another request or process refreshed while this one waited for the lock.
      const alreadyRenewed = options.rejectedKey === undefined
        ? !options.force && grant.accessExpiresAt - now() > RENEW_SKEW_MS
        : grant.accessToken !== options.rejectedKey
      if (alreadyRenewed) {
        result = { kind: 'key', key: grant.accessToken }
        return undefined
      }
      const issuedAt = now()
      try {
        const body = await post(origin, '/oauth/token', {
          grant_type: GRANT_REFRESH,
          refresh_token: grant.refreshToken,
        }, undefined)
        const next = grantFrom(origin, body, issuedAt)
        result = { kind: 'key', key: next.accessToken }
        return grantRecord(next)
      } catch (error) {
        if (error instanceof OAuthRefusal && error.error === 'invalid_grant') {
          refused = true
          return undefined
        }
        failure = error
        // Keep serving the key it has while it still works; the refresh is retried on the next request.
        if (grant.accessExpiresAt > issuedAt && options.rejectedKey !== grant.accessToken) {
          result = { kind: 'key', key: grant.accessToken }
        }
        return undefined
      }
    })
    if (refused) {
      // The session ended server-side (revoked, expired, or reused): the record can never work again.
      await store.deleteRecord(key)
      return { kind: 'revoked' }
    }
    if (result.kind === 'none' && failure !== undefined) {
      throw new LlmError(
        `llm-pi-ai: could not renew the sign-in for route "${route.provider}" at ${origin}: ${failure instanceof Error ? failure.message : JSON.stringify(failure)}`,
        'DEVICE_REFRESH_FAILED',
        { cause: failure },
      )
    }
    return result
  }

  return {
    flowFor(route) {
      return {
        key: deviceKeyFor(route.provider),
        label: route.displayName,
        methods: [{ id: DEVICE_METHOD_ID, label: 'Sign in with your browser' }],
        run: session => runSignIn(route, session),
      }
    },
    async keyFor(route, options = {}) {
      const store = ctx.get('credentials')
      const origin = originOf(route.baseURL)
      if (store === undefined || origin === undefined || !isCredentialKeySegment(route.provider)) return { kind: 'none' }
      const grant = parseGrant(await store.readRecord(deviceKeyFor(route.provider)))
      // A grant issued by another origin is not this route's: it is neither sent nor refreshed here.
      if (grant === undefined || grant.origin !== origin) return { kind: 'none' }
      const rejected = options.rejectedKey
      const due = options.force === true
        || rejected !== undefined
        || grant.accessExpiresAt - now() <= RENEW_SKEW_MS
      if (!due) return { kind: 'key', key: grant.accessToken }
      return renew(store, route, origin, { force: options.force === true, rejectedKey: rejected })
    },
    async signOut(provider) {
      if (!isCredentialKeySegment(provider)) return
      await credentials().deleteRecord(deviceKeyFor(provider))
    },
  }
}

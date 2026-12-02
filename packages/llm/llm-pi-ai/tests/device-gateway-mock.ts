import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { textEvents } from './mock-server.ts'

/**
 * A MOCK of the VaultAI gateway's desktop sign-in surface, written from
 * `server/src/routes/oauthServer.js` and `deviceAuth.js` (form bodies,
 * RFC 8628 answers, rolling refresh with rotation and reuse detection). It is
 * not the real gateway, which needs Postgres, Prisma and Redis; it exists so
 * the client side can be exercised end to end without them.
 *
 * Also serves an approval page at `/device` and a Bearer-protected
 * `/v1/chat/completions`, so a whole sign-in and a request can run in a browser.
 */
export interface DeviceGatewayOptions {
  /** Seconds the issued access token lives. */
  accessTtlSec?: number
  /** Seconds the issued refresh token lives. */
  refreshTtlSec?: number
  /** Seconds the sign-in code can be approved. */
  codeTtlSec?: number
  /** Poll interval the server asks for. */
  intervalSec?: number
  /** Host named in verification links; defaults to this server's own origin. */
  verificationBase?: string
  /** Port to listen on; 0 picks one. */
  port?: number
}

/** One recorded request. */
export interface RecordedRequest {
  method: string
  path: string
  form: Record<string, string>
  authorization: string | undefined
}

const hex = (bytes: number): string => randomBytes(bytes).toString('hex')

export class DeviceGatewayMock {
  /** Origin of the running server. */
  url = ''
  /** Every request, in order. */
  readonly requests: RecordedRequest[] = []
  /** Scripted answers to the next device-code polls, consumed before real state is consulted. */
  readonly pollScript: Array<{ error: string; interval?: number; status?: number }> = []
  /** Whether the pending sign-in has been approved. */
  approved = false
  /** Whether the pending sign-in has been denied. */
  denied = false
  /** Answer the next refresh as a lost reply: rotate but report 500. Unused unless set. */
  failNextRefreshWith: number | undefined

  private server: Server | undefined
  private deviceCode = ''
  private userCode = ''
  private codeExpiresAt = 0
  private consumed = false
  private session: { access: string; refresh: string; prevRefresh: string; revoked: boolean; accessDead: boolean } | undefined
  private issued = 0
  private readonly options: Required<Omit<DeviceGatewayOptions, 'port' | 'verificationBase'>> & { port: number; verificationBase: string | undefined }

  constructor(options: DeviceGatewayOptions = {}) {
    this.options = {
      accessTtlSec: options.accessTtlSec ?? 2_592_000,
      refreshTtlSec: options.refreshTtlSec ?? 7_776_000,
      codeTtlSec: options.codeTtlSec ?? 600,
      intervalSec: options.intervalSec ?? 5,
      port: options.port ?? 0,
      verificationBase: options.verificationBase,
    }
  }

  /** The access token a request must carry right now. */
  get currentAccessToken(): string | undefined { return this.session?.access }
  /** The refresh token the server will accept right now. */
  get currentRefreshToken(): string | undefined { return this.session?.refresh }
  /** How many token pairs were issued (sign-in plus refreshes). */
  get issuedCount(): number { return this.issued }

  /** Approve the pending sign-in, as the dashboard user would. */
  approve(): void { this.approved = true }
  /** Kill the current access token while the refresh token stays valid, as a server-side key rotation would. */
  invalidateAccess(): void { if (this.session !== undefined) this.session.accessDead = true }
  /** End the session server-side, as an admin revoking the device would. */
  revoke(): void { if (this.session !== undefined) this.session.revoked = true }

  async start(): Promise<void> {
    this.server = createServer((request, response) => { void this.handle(request, response) })
    await new Promise<void>(resolve => this.server!.listen(this.options.port, '127.0.0.1', resolve))
    const address = this.server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    this.url = `http://127.0.0.1:${String(address.port)}`
  }

  async close(): Promise<void> {
    const server = this.server
    if (server === undefined) return
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => { resolve() }))
  }

  private oauthError(response: ServerResponse, error: string, description: string, extra: object = {}, status = 400): void {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    response.end(JSON.stringify({ error, error_description: description, ...extra }))
  }

  private tokenResponse(response: ServerResponse): void {
    const prev = this.session?.refresh ?? ''
    this.session = { access: `llmgw_sk_${hex(24)}`, refresh: `llmgw_rt_${hex(32)}`, prevRefresh: prev, revoked: false, accessDead: false }
    this.issued += 1
    const now = Date.now()
    response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    response.end(JSON.stringify({
      access_token: this.session.access,
      token_type: 'Bearer',
      expires_in: this.options.accessTtlSec,
      expires_at: new Date(now + this.options.accessTtlSec * 1000).toISOString(),
      refresh_token: this.session.refresh,
      refresh_token_expires_in: this.options.refreshTtlSec,
      refresh_expires_in: this.options.refreshTtlSec,
      refresh_expires_at: new Date(now + this.options.refreshTtlSec * 1000).toISOString(),
      scope: 'inference',
    }))
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let raw = ''
    for await (const chunk of request) raw += (chunk as Buffer).toString('utf8')
    const url = new URL(request.url ?? '/', this.url)
    const form = Object.fromEntries(new URLSearchParams(raw))
    this.requests.push({
      method: request.method ?? 'GET',
      path: url.pathname,
      form,
      authorization: request.headers.authorization,
    })
    const post = request.method === 'POST'

    if (post && url.pathname === '/oauth/device_authorization') {
      this.deviceCode = randomBytes(32).toString('base64url')
      this.userCode = `${hex(2).toUpperCase()}-${hex(2).toUpperCase()}`
      this.codeExpiresAt = Date.now() + this.options.codeTtlSec * 1000
      this.approved = false
      this.denied = false
      this.consumed = false
      const verificationUri = `${this.options.verificationBase ?? this.url}/device`
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({
        device_code: this.deviceCode,
        user_code: this.userCode,
        verification_uri: verificationUri,
        verification_uri_complete: `${verificationUri}?user_code=${encodeURIComponent(this.userCode)}`,
        expires_in: this.options.codeTtlSec,
        interval: this.options.intervalSec,
      }))
      return
    }

    if (post && url.pathname === '/oauth/token') {
      if (form['grant_type'] === 'urn:ietf:params:oauth:grant-type:device_code') {
        const scripted = this.pollScript.shift()
        if (scripted !== undefined) {
          this.oauthError(response, scripted.error, 'scripted', scripted.interval === undefined ? {} : { interval: scripted.interval }, scripted.status ?? 400)
          return
        }
        if (form['device_code'] !== this.deviceCode || this.consumed) { this.oauthError(response, 'invalid_grant', 'Unknown device_code'); return }
        if (Date.now() >= this.codeExpiresAt) { this.oauthError(response, 'expired_token', 'The device_code expired, start the sign-in again'); return }
        if (this.denied) { this.oauthError(response, 'access_denied', 'The sign-in request was denied'); return }
        if (!this.approved) { this.oauthError(response, 'authorization_pending', 'The user has not answered yet', { interval: this.options.intervalSec }); return }
        this.consumed = true
        this.tokenResponse(response)
        return
      }
      if (form['grant_type'] === 'refresh_token') {
        const token = form['refresh_token'] ?? ''
        const session = this.session
        if (session === undefined || session.revoked) { this.oauthError(response, 'invalid_grant', 'Invalid refresh_token'); return }
        if (token === session.prevRefresh) {
          // A superseded token: the real gateway ends the session when the newer key was used.
          session.revoked = true
          this.oauthError(response, 'invalid_grant', 'Invalid refresh_token')
          return
        }
        if (token !== session.refresh) { this.oauthError(response, 'invalid_grant', 'Invalid refresh_token'); return }
        if (this.failNextRefreshWith !== undefined) {
          const status = this.failNextRefreshWith
          this.failNextRefreshWith = undefined
          response.writeHead(status, { 'content-type': 'text/plain' })
          response.end('upstream unavailable')
          return
        }
        this.tokenResponse(response)
        return
      }
      this.oauthError(response, 'unsupported_grant_type', 'grant_type must be device_code or refresh_token')
      return
    }

    if (url.pathname === '/device' && request.method === 'GET') {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end(`<!doctype html><title>Mock gateway approval</title><h1>Approve sign-in</h1>
<p id="code">${url.searchParams.get('user_code') ?? ''}</p>
<form method="post" action="/device/approve"><button id="approve" type="submit">Approve</button></form>`)
      return
    }
    if (post && url.pathname === '/device/approve') {
      this.approved = true
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<!doctype html><title>Approved</title><h1 id="done">Approved. You can return to the app.</h1>')
      return
    }

    if (post && url.pathname === '/v1/chat/completions') {
      const bearer = request.headers.authorization?.replace(/^Bearer\s+/i, '')
      if (this.session === undefined || this.session.revoked || this.session.accessDead || bearer !== this.session.access) {
        response.writeHead(401, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: '401 invalid api key', type: 'invalid_request_error' } }))
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of textEvents) response.write(`data: ${event}\n\n`)
      response.end()
      return
    }
    if (request.method === 'GET' && url.pathname === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: [{ id: 'mock-model' }] }))
      return
    }
    response.writeHead(404)
    response.end('not found')
  }
}

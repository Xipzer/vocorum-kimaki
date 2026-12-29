// Claude Pro/Max subscription login for the OpenCode `anthropic` provider.
//
// OpenCode V2 ships no Anthropic OAuth. This adds one OAuth method; OpenCode
// stores the credential, refreshes it through `refresh`, and already sends an
// OAuth access token as `authorization: Bearer` (model-resolver.ts
// nativeCredentialSettings). Request changes Anthropic requires for
// subscription tokens, verified 2026-10-01 by bisecting a real OpenCode request:
// - the first system block is exactly the Claude Code identity, else 429;
// - OpenCode's `<env>` block is re-wrapped, else "third-party" extra-usage billing.
// No beta header, user agent, or tool rename is needed on /v1/messages.
// The body is also gzipped, and images and PDFs go to the Files API (files.ts).
//
// A separate plugin (`kimaki-anthropic`, own shim in plugins/kimaki-anthropic/):
// unlike the `kimaki` plugin it is not limited to marked Kimaki sessions,
// because a stored subscription credential must work in every session, TUI
// included. API-key requests (x-api-key) are left untouched.
//
// Standalone in plain OpenCode without the bot: list this directory in
// opencode.json `plugins` (OpenCode only accepts directories there). The bot
// then skips its shim, see installPluginShim in opencode-server.ts.
// It imports nothing from Kimaki outside this folder except npm packages.

import * as errore from 'errore'
import http from 'node:http'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { Cause, Effect } from 'effect'
import { Credential, Integration, Rpc } from '@opencode/plugin'
import { Plugin } from '@opencode/plugin/effect'
import { createFileCache, missingFileIds, type FileCache, type MessagesPayload } from './files.ts'
import { endOf, loginEnd, takeOver } from './ends.ts'
import { lastSignIn, noteSignIn, standsBack, switchedOff, watch, type StandsBack, type Watch } from './others.ts'
import { RefreshFailure, createRefresher, fileLog, lastDead, readLoginStates, refreshDir, tokenHash, writeLoginStates, type LoginState, type Tokens } from './refresh.ts'

const CLIENT_ID = Buffer.from('OWQxYzI1MGEtZTYxYi00NGQ5LTg4ZWQtNTk0NGQxOTYyZjVl', 'base64').toString('utf8')
const AUTHORIZE_URL = 'https://claude.ai/oauth/authorize'
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token'
const CALLBACK_PORT = 53692
const REDIRECT_URI = `http://localhost:${CALLBACK_PORT}/callback`
const SCOPES = 'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload'
const CLAUDE_CODE_USER_AGENT = 'claude-cli/2.1.280 (external, cli)'
// Browser: the localhost callback finishes the login. Headless: the user pastes
// the callback URL, for a browser on another machine than OpenCode (Discord /login).
const METHOD_ID = Integration.MethodID.make('claude-pro-max')
const HEADLESS_METHOD_ID = Integration.MethodID.make('claude-pro-max-headless')
export const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
const gzip = promisify(zlib.gzip)
const gunzip = promisify(zlib.gunzip)
// Missing in runtimes without zstd; such a body is then sent unchanged.
const zstdDecompress = zlib.zstdDecompress ? promisify(zlib.zstdDecompress) : undefined

export class AnthropicOAuthError extends errore.createTaggedError({
  name: 'AnthropicOAuthError',
  message: 'Claude Pro/Max login failed: $reason',
}) {}

const SECRET = ['code', 'state', 'code_verifier', 'refresh_token']
const without = (sent: Record<string, string>, text: string) => SECRET.reduce((words, key) => (sent[key] ? words.replaceAll(sent[key], '…') : words), text)
export async function requestToken({ body, methodID }: { body: Record<string, string>; methodID: Integration.MethodID }) {
  const response = await fetch(tokenUrl(), {
    method: 'POST',
    // OpenCode sets `user-agent: opencode/...` on every fetch; the token endpoint answers 429 to it.
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': CLAUDE_CODE_USER_AGENT },
    body: JSON.stringify(body),
  }).catch((cause) => new AnthropicOAuthError({ reason: 'token request failed', cause }))
  if (response instanceof Error) return response
  const text = await response.text().catch(() => '')
  if (!response.ok) return new AnthropicOAuthError({ reason: `token endpoint returned ${response.status}: ${without(body, text)}` })
  const json = errore.try(() => JSON.parse(text) as { access_token?: string; refresh_token?: string; expires_in?: number; refresh_token_expires_in?: unknown; account?: { email_address?: string } })
  if (json instanceof Error) return new AnthropicOAuthError({ reason: 'token response is not JSON', cause: json })
  if (!json.access_token || !json.refresh_token || !json.expires_in) return new AnthropicOAuthError({ reason: 'token response has no tokens' })
  const ends = endOf(json.refresh_token_expires_in)
  const email = json.account?.email_address || (await claudeEmail(json.access_token))
  return Credential.OAuth.make({
    type: 'oauth',
    methodID,
    ...((email || ends) && { metadata: { ...(email && { email }), ...(ends && { ends }) } }),
    access: json.access_token,
    refresh: json.refresh_token,
    expires: Date.now() + json.expires_in * 1000,
  })
}

export async function claudeEmail(access: string): Promise<string | undefined> {
  const response = await fetch('https://api.anthropic.com/api/oauth/profile', {
    headers: { authorization: `Bearer ${access}`, 'anthropic-beta': 'oauth-2025-04-20' },
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined)
  const body = response?.ok ? ((await response.json().catch(() => undefined)) as { account?: { email?: unknown } } | undefined) : undefined
  return typeof body?.account?.email === 'string' && body.account.email ? body.account.email : undefined
}
const emailLabel = (credential: Credential.OAuth) => (typeof credential.metadata?.['email'] === 'string' ? credential.metadata['email'] : undefined)

// OAuth callbacks fail by rejecting; OpenCode then ends the attempt.
const tokenEffect = (input: { body: Record<string, string>; methodID: Integration.MethodID }) =>
  Effect.promise(() => requestToken(input)).pipe(Effect.flatMap((result) => (result instanceof Error ? Effect.fail(result) : Effect.sync(() => (noteSignIn(), result)))))

// The user pastes the final redirect URL, `code#state`, or the bare code.
export function parseAuthorizationInput(input: string) {
  const trimmed = input.trim()
  const url = errore.try(() => new URL(trimmed))
  if (!(url instanceof Error) && url.searchParams.get('code')) return { code: url.searchParams.get('code') ?? '', state: url.searchParams.get('state') ?? undefined }
  const [code = '', state] = trimmed.split('#', 2)
  return { code, state }
}

function pastedCode(input: string, state: string) {
  const pasted = parseAuthorizationInput(input)
  if (pasted.state !== undefined && pasted.state !== state) return new AnthropicOAuthError({ reason: 'wrong state in the pasted text. Start the login again.' })
  return pasted.code || new AnthropicOAuthError({ reason: 'no authorization code in the pasted text' })
}

const waiting = new Map<string, (code: string) => void>()
let listening: { server: http.Server; error: Promise<Error | null> } | null = null

function listen() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', REDIRECT_URI)
    const code = url.searchParams.get('code'), take = waiting.get(url.searchParams.get('state') ?? '')
    if (url.pathname !== '/callback' || !code || !take) {
      response.writeHead(400, { 'content-type': 'text/plain', connection: 'close' }).end(code ? 'This sign-in was begun on another computer, or is over. Copy the address of this page and paste it where you began.' : 'Claude did not send a code. Begin the sign-in again.')
      return
    }
    take(code)
    response.writeHead(200, { 'content-type': 'text/plain', connection: 'close' }).end('Claude authorized. You can close this page.')
  })
  const error = new Promise<Error | null>((resolve) => {
    server.once('error', (error) => resolve(error))
    server.listen(CALLBACK_PORT, '127.0.0.1', () => resolve(null))
  })
  return { server, error }
}

export async function waitForCallback({ state }: { state: string }) {
  const received = Promise.withResolvers<string>()
  waiting.set(state, received.resolve)
  const here = (listening ??= listen())
  const close = () => {
    waiting.delete(state)
    if (waiting.size || listening !== here) return
    listening = null
    here.server.close()
  }
  const error = await here.error
  if (error) {
    close()
    return new AnthropicOAuthError({ reason: `cannot bind callback port ${CALLBACK_PORT}. Free the port, then retry.`, cause: error })
  }
  return { code: received.promise, take: received.resolve, close }
}

const pkce = Effect.gen(function* () {
  const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
  const state = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
  const challenge = Buffer.from(yield* Effect.promise(() => crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))).toString('base64url')
  const params = new URLSearchParams({
    code: 'true',
    client_id: CLIENT_ID,
    response_type: 'code',
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  })
  const exchange = ({ code, methodID }: { code: string; methodID: Integration.MethodID }) =>
    tokenEffect({
      body: { grant_type: 'authorization_code', client_id: CLIENT_ID, code, state, redirect_uri: REDIRECT_URI, code_verifier: verifier },
      methodID,
    })
  return { state, url: `${AUTHORIZE_URL}?${params}`, exchange }
})

const authorize = () =>
  Effect.gen(function* () {
    const { url, state, exchange } = yield* pkce
    const callbackServer = yield* Effect.promise(() => waitForCallback({ state }))
    if (callbackServer instanceof Error) return yield* Effect.fail(callbackServer)
    // The attempt scope closes on success, failure, cancel, expiry, and plugin unload.
    yield* Effect.addFinalizer(() => Effect.sync(() => callbackServer.close()))
    return {
      mode: 'auto' as const,
      url,
      instructions: 'Open the link and sign in. It finishes by itself.',
      callback: Effect.promise(() => callbackServer.code).pipe(Effect.flatMap((code) => exchange({ code, methodID: METHOD_ID }))),
      submit: (input: string) => Effect.suspend(() => {
        const code = pastedCode(input, state)
        return code instanceof Error ? Effect.fail(code) : Effect.sync(() => callbackServer.take(code))
      }),
    }
  })

const authorizeHeadless = () =>
  Effect.gen(function* () {
    const { url, state, exchange } = yield* pkce
    return {
      mode: 'code' as const,
      url,
      instructions: 'Open the link and sign in. The last page (localhost:53692) does not load: copy its address and paste it here.',
      callback: (input: string) => {
        const code = pastedCode(input, state)
        return code instanceof Error ? Effect.fail(code) : exchange({ code, methodID: HEADLESS_METHOD_ID })
      },
    }
  })

export const requestRefreshAt = (url: string) => async (refreshToken: string, signal: AbortSignal): Promise<Tokens | RefreshFailure> => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': CLAUDE_CODE_USER_AGENT },
    body: JSON.stringify({ grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: refreshToken }),
    signal,
  }).catch((cause: unknown) => new RefreshFailure('token request failed', false, { cause }))
  if (response instanceof RefreshFailure) return response
  const text = await response.text().catch(() => null)
  if (text === null) return new RefreshFailure('token request failed', false)
  if (!response.ok) return new RefreshFailure(`token endpoint returned ${response.status}: ${without({ refresh_token: refreshToken }, text)}`, response.status >= 400 && response.status < 500 && /invalid_grant|invalid_client|unauthorized_client/.test(text))
  const json = errore.try(() => JSON.parse(text) as { access_token?: string; refresh_token?: string; expires_in?: number; refresh_token_expires_in?: unknown })
  if (json instanceof Error) return new RefreshFailure('token response is not JSON', false, { cause: json })
  if (!json.access_token || !json.expires_in) return new RefreshFailure('token response has no tokens', false)
  const ends = endOf(json.refresh_token_expires_in)
  return { access: json.access_token, refresh: json.refresh_token || refreshToken, expires: Date.now() + json.expires_in * 1000, ...(ends && { ends }) }
}

function tokenUrl(): string {
  const override = process.env['KIMAKI_ANTHROPIC_TOKEN_URL']
  const url = override ? errore.try(() => new URL(override)) : null
  return url && !(url instanceof Error) && url.protocol === 'http:' && url.hostname === '127.0.0.1' ? url.toString() : TOKEN_URL
}
const envMs = (name: string, fallback: number) => (/^\d+$/.test(process.env[name] ?? '') ? Number(process.env[name]) : fallback)

const refresher = createRefresher({ dir: refreshDir(), request: requestRefreshAt(tokenUrl()), log: fileLog() })

const refresh = (credential: Credential.OAuth) =>
  Effect.promise(() => refresher.refresh(credential.refresh)).pipe(
    Effect.flatMap((result) =>
      result instanceof RefreshFailure
        ? Effect.fail(new AnthropicOAuthError({ reason: result.message, cause: result.cause }))
        : Effect.succeed(Credential.OAuth.make({ type: 'oauth', methodID: credential.methodID, access: result.access, refresh: result.refresh, expires: result.expires, ...((credential.metadata || result.ends) && { metadata: { ...credential.metadata, ...(result.ends && { ends: result.ends }) } }) })),
    ),
  )

const KEEPALIVE_FIRST_MS = envMs('KIMAKI_KEEPALIVE_FIRST_MS', 20_000)
const KEEPALIVE_EVERY_MS = envMs('KIMAKI_KEEPALIVE_EVERY_MS', 4 * 60_000)
const KEEPALIVE_KEY = 'keepalive/last'
const STAY_KEY = 'stay/'
const WATCH_KEY = 'watch/'
const SIGN_IN_MS = 5 * 60_000
const KEEPALIVE_RPC_GAP_MS = Math.min(60_000, KEEPALIVE_EVERY_MS / 2)

const OBJECT = { type: 'object' } as const
export const LoginsRpc = Rpc.define({ id: 'kimaki-logins', methods: { keepalive: { input: OBJECT, output: OBJECT } }, events: {} })

// Anthropic bills subscription requests that carry OpenCode's exact environment
// block as third-party usage ("Third-party apps now draw from your extra usage").
// Changing its wrapper keeps every line for the model and avoids the fingerprint.
const OPENCODE_ENV_BLOCK = /Here is some useful information about the environment you are running in:\n<env>\n([\s\S]*?)<\/env>/

// The body comes from OpenCode's Anthropic provider, so its shape is known.
type MessagesBody = MessagesPayload & { system?: string | Array<{ type: string; text?: string }> }

// Puts the Claude Code identity first and re-wraps OpenCode's environment block, in place.
// False when the system prompt already fits.
export function rewriteSystem(payload: MessagesBody): boolean {
  const blocks = typeof payload.system === 'string' ? [{ type: 'text', text: payload.system }] : (payload.system ?? [])
  const rewrapped = blocks.map((block) => (block.text === undefined ? block : { ...block, text: block.text.replace(OPENCODE_ENV_BLOCK, '<environment>\n$1</environment>') }))
  const next = rewrapped[0]?.text === CLAUDE_CODE_IDENTITY ? rewrapped : [{ type: 'text', text: CLAUDE_CODE_IDENTITY }, ...rewrapped]
  if (JSON.stringify(next) === JSON.stringify(payload.system)) return false
  payload.system = next
  return true
}

// api.anthropic.com decodes gzip request bodies; zstd gets 400 and br 415 (checked 2026-11-20).
// OpenCode sends plain JSON to Anthropic unless the provider sets `encoding`, and long
// sessions send megabytes per step, so subscription bodies are always gzipped here.
const ANTHROPIC_HOST = 'api.anthropic.com'

// The request to send for a subscription token, or null when it already fits.
// A body OpenCode gzipped itself (provider `encoding: "gzip"`) is decoded first.
// Images and PDFs go to the Files API only on api.anthropic.com, see files.ts.
export async function prepareSubscriptionRequest({ request, files }: { request: Request; files?: FileCache }): Promise<Request | null> {
  const url = new URL(request.url)
  if (!url.pathname.endsWith('/messages')) return null
  const official = url.hostname === ANTHROPIC_HOST
  const encoding = request.headers.get('content-encoding')
  // Anthropic rejects zstd, which OpenCode sends for `encoding: "zstd"`: decode it and send gzip.
  const decode = encoding === null ? undefined : encoding === 'gzip' ? gunzip : encoding === 'zstd' && official ? (zstdDecompress ?? null) : null
  if (decode === null) return null
  const raw = Buffer.from(await request.clone().arrayBuffer())
  const plain = decode ? await decode(raw).catch(() => null) : raw
  if (plain === null) return null
  const text = plain.toString('utf8')
  const payload = errore.try(() => JSON.parse(text) as MessagesBody)
  if (payload instanceof Error) return null
  const rewritten = rewriteSystem(payload)
  const swapped = official && files ? await files.swap({ payload, headers: request.headers }) : false
  // Custom base URLs (proxies) may not decode gzip, so only compress what OpenCode already did.
  const compress = encoding === 'gzip' || official
  const encoded = compress ? encoding === 'gzip' : encoding === null
  if (!rewritten && !swapped && encoded) return null
  const body = rewritten || swapped ? JSON.stringify(payload) : text
  const headers = new Headers(request.headers)
  headers.delete('content-length')
  if (!compress) return new Request(request, { body, headers })
  headers.set('content-encoding', 'gzip')
  return new Request(request, { body: new Uint8Array(await gzip(body)), headers })
}

export default Plugin.define({
  id: 'kimaki-anthropic',
  effect: (ctx) =>
    Effect.gen(function* () {
      const files = createFileCache({
        storage: {
          get: (key) => Effect.runPromise(ctx.storage.get(key)),
          set: (key, value) => Effect.runPromise(ctx.storage.set(key, value)),
          remove: (key) => Effect.runPromise(ctx.storage.remove(key)),
          scan: (input) => Effect.runPromise(ctx.storage.scan(input)),
        },
      })
      yield* Effect.forkScoped(Effect.promise(() => files.prune()))
      yield* ctx.integration.transform((editor) => {
        editor.method.update({
          integrationID: 'anthropic',
          method: { id: METHOD_ID, type: 'oauth', label: 'Claude Pro/Max (browser)' },
          label: emailLabel,
          authorize,
          refresh,
        })
        editor.method.update({
          integrationID: 'anthropic',
          method: { id: HEADLESS_METHOD_ID, type: 'oauth', label: 'Claude Pro/Max (headless)' },
          label: emailLabel,
          authorize: authorizeHeadless,
          refresh,
        })
      })
      yield* Effect.forkScoped(Effect.sync(() => refresher.prune()))
      const round = (minGapMs: number, { login: about, look = about }: { login?: unknown; look?: unknown } = {}) =>
        Effect.gen(function* () {
          const last = yield* ctx.storage.get(KEEPALIVE_KEY)
          if (typeof last === 'number' && Date.now() - last < minGapMs) {
            const logins = readLoginStates()
            if (!logins.some((login) => (login.id === about && login.state === 'dead') || (login.id === look && login.unasked))) return { logins, ran: false }
          }
          yield* ctx.storage.set(KEEPALIVE_KEY, Date.now())
          const integrations = yield* ctx.integration.list()
          const before = readLoginStates()
          const logins: LoginState[] = []
          const back: Array<{ integration: string; why: StandsBack }> = []
          for (const integration of integrations.data) {
            let why: StandsBack | undefined = switchedOff(integration.id) ? 'switched off' : undefined
            if (integration.id === 'anthropic') {
              const key = `${WATCH_KEY}${integration.id}`
              const seen = watch({
                kept: (yield* ctx.storage.get(key)) as Watch | undefined,
                before: before.filter((login) => login.integration === integration.id),
                now: integration.connections.flatMap((c) => (c.type === 'credential' && c.method === 'oauth' ? [{ id: c.id, label: c.label }] : [])),
                signedIn: lastSignIn() > (typeof last === 'number' ? last : 0) - SIGN_IN_MS,
              })
              yield* ctx.storage.set(key, seen)
              why ??= standsBack(seen)
            }
            if (why) back.push({ integration: integration.id, why })
            const inUse = ctx.integration.connection.active(integration.id).pipe(
              Effect.map((active) => (active?.type === 'credential' ? active.id : undefined)),
              Effect.catchCause(() => Effect.succeed(undefined)),
            )
            const own: LoginState[] = []
            const refused = why && integration.id === 'anthropic' && lastDead() > (typeof last === 'number' ? last : 0) ? yield* inUse : undefined
            for (const connection of integration.connections) {
              if (connection.type !== 'credential' || connection.method !== 'oauth') continue
              const unasked = why !== undefined && connection.id !== look && connection.id !== refused
              const { value, error } = unasked ? { value: undefined, error: undefined } : yield* ctx.integration.connection.resolve(connection).pipe(
                Effect.map((value) => ({ value, error: undefined })),
                Effect.catchCause((cause) => Effect.succeed({ value: undefined, error: String(Cause.squash(cause)) })),
              )
              const dead = unasked ? connection.status?.status === 'needs_auth' : error !== undefined && /invalid_grant|invalid_client|unauthorized_client/.test(error)
              if (unasked) {  } else if (dead) yield* ctx.integration.connection.status({ integrationID: integration.id, connection, status: { status: 'needs_auth', message: 'This login can no longer renew its token. Sign in again.' } }).pipe(Effect.ignore)
              else if (error === undefined && connection.status?.status === 'needs_auth') yield* ctx.integration.connection.status({ integrationID: integration.id, connection, status: undefined }).pipe(Effect.ignore)
              own.push({
                integration: integration.id,
                id: connection.id,
                label: connection.label,
                ...loginEnd({ integration: integration.id, id: connection.id, ends: value ? (value.type === 'oauth' ? value.metadata?.['ends'] : undefined) : before.find((login) => login.id === connection.id && !login.estimated)?.ends }),
                state: dead ? 'dead' : error === undefined ? 'ok' : 'unreachable', ...(error !== undefined ? { error: error.slice(0, 300) } : dead && { error: before.find((login) => login.id === connection.id)?.error }), ...(unasked && { unasked }),
              })
            }
            const active = yield* inUse
            for (const login of own) login.active = login.id === active
            const stays = (yield* ctx.storage.scan({ prefix: STAY_KEY })).entries.some((entry) => entry.value === true)
            const left = own.find((login) => login.active)
            const next = stays || (why && left?.state !== 'dead') ? undefined : takeOver(own)
            if (next?.id && left?.id && (left.state === 'dead' || !(yield* ctx.storage.get(`left/${left.id}`)))) {
              const moved = yield* ctx.credential.activate({ credentialID: Credential.ID.make(next.id) }).pipe(Effect.as(true), Effect.catchCause(() => Effect.succeed(false)))
              if (moved) {
                yield* ctx.storage.set(`left/${left.id}`, Date.now())
                left.active = false
                next.active = true
              }
              fileLog()(`the ${integration.id} login in use ${left.state === 'dead' ? 'is finished' : 'ends soon'}: ${moved ? 'another saved one took over' : 'the change to another saved one failed'}`)
            }
            logins.push(...own)
          }
          yield* Effect.sync(() => writeLoginStates(logins))
          return { logins, ran: true, back }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              fileLog()(`keepalive round failed: ${String(Cause.squash(cause)).slice(0, 300)}`)
              return { logins: readLoginStates(), ran: false }
            }),
          ),
        )
      const asked = (input: { login?: unknown; look?: unknown; bot?: unknown; stay?: unknown }) =>
        Effect.gen(function* () {
          if (typeof input.bot === 'string' && typeof input.stay === 'boolean') yield* ctx.storage.set(`${STAY_KEY}${tokenHash(input.bot)}`, input.stay)
          return yield* round(KEEPALIVE_RPC_GAP_MS, input)
        })
      yield* ctx.rpc.register(LoginsRpc, { keepalive: (input) => asked(input as Record<string, unknown>) }).pipe(Effect.ignore)
      yield* Effect.forkScoped(
        Effect.sleep(KEEPALIVE_FIRST_MS + Math.floor(Math.random() * KEEPALIVE_FIRST_MS)).pipe(
          Effect.andThen(Effect.forever(round(KEEPALIVE_EVERY_MS * 0.9).pipe(Effect.andThen(Effect.sleep(KEEPALIVE_EVERY_MS))))),
        ),
      )
      yield* ctx.session.hook(
        'http.request',
        (event) =>
          Effect.gen(function* () {
            const request = event.request
            if (request.headers.has('x-api-key') || !request.headers.get('authorization')?.startsWith('Bearer ')) return
            // Only these kinds pass through the retry hook that repairs a deleted file. Others send base64,
            // which hits the same prompt cache entry.
            const repairable = event.kind === 'primary' || event.kind === 'compaction'
            const next = yield* Effect.promise(() => prepareSubscriptionRequest({ request, files: repairable ? files : undefined }))
            if (next !== null) event.request = next
          }),
        { providerID: 'anthropic' },
      )
      // A deleted or expired file fails the request with 404. Forget it and retry: the retry uploads it again.
      yield* ctx.session.hook(
        'retry',
        (event) =>
          Effect.gen(function* () {
            const missing = missingFileIds(event.error)
            if (missing.length === 0) return
            if (yield* Effect.promise(() => files.forget(missing))) event.decision = { retry: true, delay: 0 }
          }),
        { providerID: 'anthropic' },
      )
    }),
})

/**
 * Host half of dsh-hands-free-chat.
 *
 * It keeps the AI Gateway key out of the page (the page only ever gets a
 * single-use token for one voice session) and follows the chat's session log,
 * so the voice can say what the agent is doing and how it ended.
 *
 * Everything is a JSON POST under /hands-free-chat/api.
 */
import { SessionFold, endsRunning, recentMessages } from './session-feed.js'

export const name = 'dsh-hands-free-chat'
export const inject = ['webServer', 'sessions', 'sessionQuery']

export const MODEL = 'openai/gpt-live-1.2'
export const KEY_REF = 'AI_GATEWAY_API_KEY'
const ROUTE = '/hands-free-chat/api'
const MAX_BODY = 64 * 1024
/** A watch request is answered with nothing after this long, and asked again. */
const WATCH_MS = 20_000
/** A chat nobody watched for this long is no longer followed. */
const FORGET_MS = 90_000
const MAX_UPDATES = 300

class ApiError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

const isLoopback = host => /^(localhost|127(\.\d{1,3}){3}|\[::1\])(:\d+)?$/.test(host || '')

/**
 * Only the owner of this Harness may use the key. The web server authenticates
 * requests and names the caller; a caller it does not name must be local.
 */
export function refusal(req, peer) {
  const headers = req.headers
  if (headers['sec-fetch-site'] === 'cross-site') return 'cross-site request'
  if (headers.origin !== undefined) {
    let origin
    try { origin = new URL(headers.origin).host } catch { return 'bad origin' }
    if (origin !== headers.host) return 'foreign origin'
  }
  if (!/^application\/json\b/.test(headers['content-type'] || '')) return 'not JSON'
  if (peer && peer.principal) return peer.principal.kind === 'owner' ? undefined : 'not the owner'
  return isLoopback(headers.host) ? undefined : 'not local'
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new ApiError('too-large', 'Request is too large', 413)
    chunks.push(chunk)
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    if (body !== null && typeof body === 'object') return body
  } catch { /* reported below */ }
  throw new ApiError('bad-request', 'Request is not valid JSON')
}

function requireSession(body) {
  if (typeof body.sessionId !== 'string' || body.sessionId === '') throw new ApiError('bad-request', 'sessionId is missing')
  return body.sessionId
}

/** Update feeds of the chats that are on a call. */
export class Feeds {
  constructor() { this.feeds = new Map() }

  open(sessionId) {
    let feed = this.feeds.get(sessionId)
    if (feed === undefined) {
      feed = { fold: new SessionFold(), updates: [], next: 1, waiters: new Set(), seen: Date.now() }
      this.feeds.set(sessionId, feed)
    }
    feed.seen = Date.now()
    return feed
  }

  event(sessionId, event) {
    const feed = this.feeds.get(sessionId)
    if (feed === undefined) return
    if (feed.waiters.size === 0 && Date.now() - feed.seen > FORGET_MS) { this.feeds.delete(sessionId); return }
    const updates = feed.fold.push(event)
    if (updates.length === 0) return
    for (const update of updates) feed.updates.push({ id: feed.next++, ...update })
    if (feed.updates.length > MAX_UPDATES) feed.updates.splice(0, feed.updates.length - MAX_UPDATES)
    for (const wake of [...feed.waiters]) wake()
  }

  /** Updates after `cursor`, waiting up to `ms` for the first one. */
  async wait(sessionId, cursor, signal, ms = WATCH_MS) {
    const feed = this.open(sessionId)
    const after = () => feed.updates.filter(update => update.id > cursor)
    if (after().length === 0 && !signal.aborted) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer)
          feed.waiters.delete(done)
          signal.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, ms)
        feed.waiters.add(done)
        signal.addEventListener('abort', done)
      })
    }
    feed.seen = Date.now()
    return { updates: after(), cursor: feed.next - 1, running: feed.fold.running }
  }

  dispose() {
    for (const feed of this.feeds.values()) for (const wake of [...feed.waiters]) wake()
    this.feeds.clear()
  }
}

export function apply(ctx) {
  const gateway = (process.env.DSH_HANDS_FREE_GATEWAY || 'https://ai-gateway.vercel.sh').replace(/\/+$/, '')
  const feeds = new Feeds()

  const readKey = async () => {
    const credentials = ctx.get('credentials')
    const stored = credentials === undefined ? undefined : await credentials.resolve(KEY_REF)
    return (stored && stored.value) || process.env[KEY_REF] || undefined
  }

  const methods = {
    async status() {
      return { configured: (await readKey()) !== undefined, canStore: ctx.get('credentials') !== undefined, model: MODEL }
    },

    async 'set-key'(body) {
      const key = typeof body.key === 'string' ? body.key.trim() : ''
      if (!/^[\x21-\x7e]{8,512}$/.test(key)) throw new ApiError('bad-key', 'That does not look like an API key')
      const credentials = ctx.get('credentials')
      if (credentials === undefined) throw new ApiError('no-store', `This Harness has no key store. Set ${KEY_REF} instead.`)
      await credentials.set(KEY_REF, key)
      return { configured: true }
    },

    /** A single-use token for one GPT-Live connection. */
    async token() {
      const key = await readKey()
      if (key === undefined) throw new ApiError('no-key', 'No AI Gateway key is set', 409)
      let response
      try {
        response = await fetch(`${gateway}/v1/realtime/client-secrets`, {
          method: 'POST',
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: MODEL, routeKind: 'live' }),
          signal: AbortSignal.timeout(10_000),
        })
      } catch (error) {
        throw new ApiError('gateway-unreachable', `Could not reach Vercel AI Gateway: ${error.message}`, 502)
      }
      if (response.status === 401 || response.status === 403) throw new ApiError('key-refused', 'Vercel AI Gateway refused the key', 502)
      if (response.status === 402) throw new ApiError('no-credit', 'The Vercel account is out of AI Gateway credit', 502)
      if (!response.ok) throw new ApiError('gateway-error', `Vercel AI Gateway answered ${response.status}`, 502)
      const { token } = await response.json()
      if (typeof token !== 'string') throw new ApiError('gateway-error', 'Vercel AI Gateway sent no token', 502)
      return { token, model: MODEL, url: `${gateway.replace(/^http/, 'ws')}/v1/live/sessions` }
    },

    /** Start following a chat; answers with where it stands. */
    async open(body) {
      const sessionId = requireSession(body)
      const feed = feeds.open(sessionId)
      const cursor = feed.next - 1
      let events = []
      try {
        events = (await ctx.sessionQuery.readSession(sessionId)).events
      } catch { /* a chat with no message yet has no log */ }
      // A turn that opened or closed while the log was read already set this.
      if (feed.next - 1 === cursor) feed.fold.running = endsRunning(events)
      return { cursor, running: feed.fold.running, messages: recentMessages(events) }
    },

    async watch(body, signal) {
      const sessionId = requireSession(body)
      return await feeds.wait(sessionId, Number.isInteger(body.cursor) ? body.cursor : 0, signal)
    },
  }

  ctx.on('session/event', (session, event) => { feeds.event(session.id, event) })
  ctx.effect(() => () => { feeds.dispose() }, 'hands-free-chat.feeds')

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE,
    handler: async (req, res, peer) => {
      const send = (status, body) => {
        if (res.destroyed) return
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      const gone = new AbortController()
      res.on('close', () => { gone.abort() })
      try {
        if (req.method !== 'POST') throw new ApiError('bad-request', 'Use POST', 405)
        const why = refusal(req, peer)
        if (why !== undefined) throw new ApiError('forbidden', why, 403)
        const method = new URL(req.url, 'http://dsh.internal').pathname.slice(ROUTE.length + 1)
        if (!Object.hasOwn(methods, method)) throw new ApiError('not-found', 'Unknown method', 404)
        send(200, { ok: true, value: await methods[method](await readBody(req), gone.signal) })
      } catch (error) {
        if (!(error instanceof ApiError)) ctx.logger.warn(`dsh-hands-free-chat: ${String(error)}`)
        send(error.status || 500, { ok: false, error: { code: error.code || 'internal', message: error.message } })
      }
    },
  }), 'hands-free-chat.routes')
}

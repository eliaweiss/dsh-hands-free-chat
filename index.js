/**
 * Host half of dsh-hands-free-chat.
 *
 * It keeps the AI Gateway key out of the page (the page only ever gets a
 * single-use token for one voice session), turns what was said into orders for the
 * chat, its subagents and a few quick tools, and follows the work, so the voice
 * can say what is going on and how it ended.
 *
 * Everything is a JSON POST under /hands-free-chat/api.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { answerRequest, briefFor, foundText, plannerRequest, readPlan, vocabularyFrom, wrongLanguage } from './planner.js'
import { ASK_ALOUD, SessionFold, endsRunning, recentMessages } from './session-feed.js'

export const name = 'dsh-hands-free-chat'
export const inject = ['webServer', 'sessions', 'sessionQuery']

/** Read once: the page compares it with its own, to notice a host half that was not reloaded. */
export const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version

export const MODEL = 'openai/gpt-live-1.2'
/** Transcribes the same audio a second time, to catch what the voice model misheard. */
export const HEARING_MODEL = 'google/gemini-transcribe-live-1'
export const KEY_REF = 'AI_GATEWAY_API_KEY'
const ROUTE = '/hands-free-chat/api'
const MAX_BODY = 64 * 1024
/** A watch request is answered with nothing after this long, and asked again. */
const WATCH_MS = 20_000
/** A chat nobody watched for this long is no longer followed. */
const FORGET_MS = 90_000
const MAX_UPDATES = 300
/** From the start of a call to its first watch request. */
const CALL_GRACE_MS = 20_000
/** The planner normally answers within a second or two. */
const PLAN_MS = 12_000
const LOOKUP_MS = 30_000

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

const RUNNING = new Set(['running', 'needs-user'])

/** Update feeds of the chats that are on a call, each with its background tasks. */
export class Feeds {
  constructor() {
    this.feeds = new Map()
    /** Task session id → the feed and task it belongs to. */
    this.children = new Map()
    /** Chat session id → how to take its question cards down. */
    this.cards = new Map()
  }

  open(sessionId) {
    let feed = this.feeds.get(sessionId)
    if (feed === undefined) {
      feed = { fold: new SessionFold(), updates: [], next: 1, waiters: new Set(), seen: Date.now(), tasks: [], taskCount: 0, lookups: 0, orders: [], calledAt: 0 }
      this.feeds.set(sessionId, feed)
    }
    feed.seen = Date.now()
    return feed
  }

  /** A call starts: question cards already on screen are taken down. */
  callStarted(sessionId) {
    this.open(sessionId).calledAt = Date.now()
    for (const takeDown of [...(this.cards.get(sessionId) || [])]) takeDown()
  }

  onCall(sessionId) {
    const feed = this.feeds.get(sessionId)
    return feed !== undefined && (feed.waiters.size > 0 || Date.now() - feed.calledAt < CALL_GRACE_MS)
  }

  /** Put a task on the board before it starts, so none of its events are missed. */
  addTask(feed, { title, brief }) {
    const fold = new SessionFold()
    fold.cardless = true // Harness lets no subagent ask the user
    const task = { id: `t${++feed.taskCount}`, sessionId: randomUUID(), title, brief, state: 'running', latest: '', fold }
    feed.tasks.push(task)
    this.children.set(task.sessionId, { feed, task })
    return task
  }

  dropTask(feed, task) {
    feed.tasks = feed.tasks.filter(other => other !== task)
    this.children.delete(task.sessionId)
  }

  /** Forget a feed and its tasks. */
  forget(sessionId, feed) {
    for (const task of feed.tasks) this.children.delete(task.sessionId)
    this.feeds.delete(sessionId)
  }

  event(sessionId, event) {
    const child = this.children.get(sessionId)
    if (child !== undefined) { this.taskEvent(child.feed, child.task, event); return }
    const feed = this.feeds.get(sessionId)
    if (feed === undefined) return
    if (feed.waiters.size === 0 && Date.now() - feed.seen > FORGET_MS && !feed.tasks.some(task => RUNNING.has(task.state))) {
      this.forget(sessionId, feed)
      return
    }
    feed.fold.cardless = this.onCall(sessionId)
    this.publish(feed, feed.fold.push(event).map(({ settled, ...update }) => (
      // The chat writing up tasks that were already reported aloud is not news.
      settled !== undefined && settled.every(id => this.children.has(id)) ? { ...update, recap: true } : update)))
  }

  taskEvent(feed, task, event) {
    const updates = task.fold.push(event)
    for (const update of updates) {
      if (update.kind === 'started' || update.kind === 'answered') task.state = 'running'
      else if (update.kind === 'needs-user') task.state = 'needs-user'
      else if (update.kind === 'finished') {
        task.state = update.outcome === 'aborted' ? 'stopped' : update.outcome === 'completed' || update.outcome === 'max-tokens' ? 'done' : 'failed'
        task.latest = update.text || update.error || ''
      } else {
        task.latest = update.text
        if (task.state === 'needs-user') task.state = 'running'
      }
    }
    this.publish(feed, updates.map(({ settled, ...update }) => ({ ...update, task: task.id, title: task.title })))
  }

  publish(feed, updates) {
    if (updates.length === 0) return
    for (const update of updates) feed.updates.push({ id: feed.next++, ...update })
    if (feed.updates.length > MAX_UPDATES) feed.updates.splice(0, feed.updates.length - MAX_UPDATES)
    for (const wake of [...feed.waiters]) wake()
  }

  board(feed) { return feed.tasks.map(({ id, title, state }) => ({ id, title, state })) }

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
    // The page hung up or went away; between two requests the call goes on.
    feed.calledAt = signal.aborted ? 0 : feed.seen
    return { updates: after(), cursor: feed.next - 1, running: feed.fold.running, tasks: this.board(feed) }
  }

  dispose() {
    for (const feed of this.feeds.values()) for (const wake of [...feed.waiters]) wake()
    this.feeds.clear()
    this.children.clear()
  }
}

/** Where each order is kept beside what it was made from, to look into misunderstandings. Stays on this computer. */
export const recordPath = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'logs', 'hands-free-chat.jsonl')

/** What happened in each call, step by step: said, paused, woken and why. Stays on this computer. */
export const callLogPath = () => join(dirname(recordPath()), 'hands-free-calls.jsonl')

async function record(entries, path = recordPath()) {
  try {
    await mkdir(dirname(path), { recursive: true })
    const size = await stat(path).then(file => file.size, () => 0)
    if (size > 5_000_000) await rename(path, `${path}.old`)
    await appendFile(path, entries.map(entry => `${JSON.stringify(entry)}\n`).join(''), { mode: 0o600 })
  } catch { /* a call never depends on it */ }
}

export function apply(ctx) {
  const gateway = (process.env.DSH_HANDS_FREE_GATEWAY || 'https://ai-gateway.vercel.sh').replace(/\/+$/, '')
  const feeds = new Feeds()

  const readKey = async () => {
    const credentials = ctx.get('credentials')
    const stored = credentials === undefined ? undefined : await credentials.resolve(KEY_REF)
    return (stored && stored.value) || process.env[KEY_REF] || undefined
  }

  /** A single-use token for one connection to one model. */
  const clientToken = async (model, routeKind) => {
    const key = await readKey()
    if (key === undefined) throw new ApiError('no-key', 'No AI Gateway key is set', 409)
    let response
    try {
      response = await fetch(`${gateway}/v1/realtime/client-secrets`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, routeKind }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch (error) {
      throw new ApiError('gateway-unreachable', `Could not reach Vercel AI Gateway: ${error.message}`, 502)
    }
    if (response.status === 401 || response.status === 403) throw new ApiError('key-refused', 'Vercel AI Gateway refused the key', 502)
    if (response.status === 402) throw new ApiError('no-credit', 'The Vercel account is out of AI Gateway credit', 502)
    if (!response.ok) throw new ApiError('gateway-error', `Vercel AI Gateway answered ${response.status}`, 502)
    const { token, expiresAt } = await response.json()
    if (typeof token !== 'string') throw new ApiError('gateway-error', 'Vercel AI Gateway sent no token', 502)
    return { token, expiresAt }
  }

  const chatLog = async (sessionId) => {
    // A chat with no message yet has no log.
    try { return (await ctx.sessionQuery.readSession(sessionId)).events } catch { return [] }
  }

  /** The chat's live agent, woken if Harness restarted since it last ran. */
  const agentOf = async (sessionId) => {
    const live = ctx.get('agents')?.get(sessionId)
    if (live !== undefined) return live
    const found = await ctx.get('sessionController')?.resolveAgent(sessionId)
    if (found === undefined || found.agent === undefined) throw new ApiError('no-chat', found?.error?.message || 'The chat is not available', 409)
    return found.agent
  }

  const subagents = () => {
    const service = ctx.get('subagents')
    if (service === undefined) throw new ApiError('no-subagents', 'This Harness cannot run background tasks', 409)
    return service
  }

  const taskOf = (feed, id) => {
    const task = feed.tasks.find(candidate => candidate.id === id)
    if (task === undefined) throw new ApiError('no-task', 'That task is no longer on the board', 404)
    return task
  }

  const askModel = async (request) => {
    const key = await readKey()
    const response = await fetch(`${gateway}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(PLAN_MS),
    })
    if (!response.ok) throw new Error(`Vercel AI Gateway answered ${response.status}`)
    const answer = await response.json()
    const text = answer?.choices?.[0]?.message?.content
    if (typeof text !== 'string' || text === '') throw new Error('Vercel AI Gateway sent an empty answer')
    return text
  }

  /** The voice's own web lookup, through the search and page services Harness is set up with. */
  const lookUp = async (sessionId, { text, url }) => {
    const web = ctx.get('web')
    if (web === undefined) throw new Error('This Harness has no web access')
    const signal = AbortSignal.timeout(LOOKUP_MS)
    // Harness picks the search service by the chat's model provider when none is set.
    const llmProvider = ctx.get('agents')?.get(sessionId)?.model?.current()?.provider
    const route = llmProvider === undefined ? {} : { llmProvider }
    const result = url === '' ? await web.search({ query: text, maxResults: 6, ...route }, signal) : await web.fetch({ url }, signal)
    return await askModel(answerRequest({ question: text, found: foundText(result), today: new Date().toDateString() }))
  }

  const startTask = async (feed, sessionId, action, hasHistory) => {
    const others = feed.tasks.filter(task => RUNNING.has(task.state)).map(task => task.title)
    const service = subagents()
    const parent = await agentOf(sessionId)
    const task = feeds.addTask(feed, { title: action.title, brief: action.text })
    try {
      const activation = await service.startActivation({
        provider: action.needsHistory && hasHistory ? 'fork' : 'spawn',
        label: action.title,
        childId: task.sessionId,
        prompt: [{ type: 'text', text: briefFor({ text: action.text, others }) }],
        parent,
        signal: AbortSignal.timeout(30_000),
        delivery: 'parent', // the chat is told the result, so it is written there too
      })
      activation.result.catch((error) => { ctx.logger.warn(`dsh-hands-free-chat: task "${task.title}": ${String(error)}`) })
    } catch (error) {
      feeds.dropTask(feed, task)
      throw error
    }
    return task
  }

  const messageTask = async (task, text, signal) => {
    await subagents().prompt({
      requestId: randomUUID(),
      childSessionId: task.sessionId,
      delivery: RUNNING.has(task.state) ? 'steer' : 'queue',
      content: [{ type: 'text', text }],
    }, signal)
    task.brief = `${task.brief}\nThen: ${text}`.slice(-1500)
  }

  const stopTask = (task) => { subagents().interrupt(task.sessionId, { kind: 'user' }) }

  const methods = {
    async 'set-key'(body) {
      const key = typeof body.key === 'string' ? body.key.trim() : ''
      if (!/^[\x21-\x7e]{8,512}$/.test(key)) throw new ApiError('bad-key', 'That does not look like an API key')
      const credentials = ctx.get('credentials')
      if (credentials === undefined) throw new ApiError('no-store', `This Harness has no key store. Set ${KEY_REF} instead.`)
      await credentials.set(KEY_REF, key)
      return { configured: true }
    },

    /** What the page needs to open one GPT-Live connection. */
    async token() {
      return { ...await clientToken(MODEL, 'live'), model: MODEL, url: `${gateway.replace(/^http/, 'ws')}/v1/live/sessions` }
    },

    /** What the page needs to open one transcription connection, tuned to the words of this chat. */
    async hearing(body) {
      const sessionId = requireSession(body)
      const extra = (Array.isArray(body.words) ? body.words : []).map(word => String(word).trim().slice(0, 60)).filter(Boolean).slice(0, 200)
      const [{ token }, events] = await Promise.all([clientToken(HEARING_MODEL, 'transcription'), chatLog(sessionId)])
      const feed = feeds.open(sessionId)
      const customVocabulary = vocabularyFrom([
        ...recentMessages(events, { count: 60, perMessage: 3000 }).map(message => message.text), ...feed.tasks.map(task => task.title),
      ], extra)
      const url = new URL(`${gateway.replace(/^http/, 'ws')}/v4/ai/transcription-model`)
      url.searchParams.set('ai-model-id', HEARING_MODEL)
      return {
        token,
        url: url.href,
        start: {
          type: 'transcription-stream.start',
          inputAudioFormat: { type: 'audio/pcm', rate: 16000 },
          ...(body.plain === true || customVocabulary.length === 0 ? {} : { providerOptions: { google: { customVocabulary } } }),
        },
      }
    },

    /** Start following a chat; answers with where it stands. */
    async open(body) {
      const sessionId = requireSession(body)
      const feed = feeds.open(sessionId)
      const cursor = feed.next - 1
      feeds.callStarted(sessionId)
      feed.orders = []
      // Finished tasks belong to the last call; the chat's history tells how they ended.
      for (const task of feed.tasks.filter(candidate => !RUNNING.has(candidate.state))) feeds.dropTask(feed, task)
      const events = await chatLog(sessionId)
      // A turn that opened or closed while the log was read already set this.
      if (feed.next - 1 === cursor) feed.fold.running = endsRunning(events)
      return { version: VERSION, cursor, running: feed.fold.running, messages: recentMessages(events), tasks: feeds.board(feed) }
    },

    /** Lines of the call log, from the page. */
    async log(body) {
      const sessionId = requireSession(body)
      if (!Array.isArray(body.lines)) throw new ApiError('bad-request', 'lines are missing')
      await record(body.lines.slice(0, 500).map(line => ({ ...line, sessionId })), callLogPath())
      return {}
    },

    /** Where the chat stands now, for a voice that joins again after a pause. Changes nothing. */
    async recall(body) {
      const sessionId = requireSession(body)
      const feed = feeds.open(sessionId)
      return { running: feed.fold.running, messages: recentMessages(await chatLog(sessionId)), tasks: feeds.board(feed) }
    },

    /**
     * Act on what the user just said. Answers with what was done, and with the
     * text and the stop that are the chat's own, which the page delivers.
     */
    async act(body, signal) {
      const sessionId = requireSession(body)
      const words = typeof body.words === 'string' ? body.words.trim() : ''
      const second = typeof body.second === 'string' ? body.second.trim().slice(0, 6000) : ''
      if (words === '' || !Array.isArray(body.turns)) throw new ApiError('bad-request', 'Nothing was said')
      const feed = feeds.open(sessionId)
      const events = await chatLog(sessionId)
      const turns = body.turns.slice(-30).map(turn => ({
        who: turn.who === 'user' ? 'user' : 'voice', text: String(turn.text).slice(0, 1500), fresh: turn.fresh === true,
      }))
      const request = plannerRequest({ messages: recentMessages(events, { newest: 4000 }), chatRunning: feed.fold.running, tasks: feed.tasks, turns, second, orders: feed.orders })
      const said = second === '' ? words : second
      let actions
      let ask
      try {
        for (let attempt = 1; actions === undefined; attempt++) {
          try {
            const plan = readPlan(await askModel(request), feed.tasks)
            const expected = wrongLanguage(plan.actions, said)
            if (expected === undefined) ({ ask, actions } = plan)
            else {
              request.messages.push({ role: 'user', content: `That was not in the user's language. Write it again in ${expected}.` })
              throw new Error(`the order was not in ${expected}`)
            }
          } catch (error) {
            if (attempt === 2 || signal.aborted) throw error
            ctx.logger.warn(`dsh-hands-free-chat: planning again: ${String(error)}`)
          }
        }
      } catch (error) {
        // Nothing goes out that nobody phrased: the voice tells the user instead.
        ctx.logger.warn(`dsh-hands-free-chat: no order written: ${String(error)}`)
        return { done: [], stopChat: false, failed: String(error.message || error).slice(0, 200) }
      }
      // The chat shows only the order, so what it was made from is kept here.
      void record([{ time: new Date().toISOString(), sessionId, voiceHeard: words, secondHeard: second, ask, actions }])
      if (ask !== '') return { done: [], stopChat: false, ask }
      const done = []
      const chat = []
      let stopChat = false
      for (const action of actions) {
        feed.orders = [...feed.orders, `${action.kind} ${action.target || action.title}${action.text === undefined ? '' : `: ${action.text}`}`.slice(0, 600)].slice(-6)
        const entry = { kind: action.kind, title: action.title || '' }
        try {
          if (action.kind === 'start') entry.task = (await startTask(feed, sessionId, action, events.length > 0)).id
          else if (action.kind === 'timer') entry.seconds = action.seconds // kept by the page: it ends with the call
          else if (action.kind === 'lookup') {
            entry.lookup = `l${++feed.lookups}`
            const report = (update) => { feeds.publish(feed, [{ kind: 'answer', lookup: entry.lookup, title: action.title, ...update }]) }
            lookUp(sessionId, action).then(answer => report({ text: answer }), (error) => {
              ctx.logger.warn(`dsh-hands-free-chat: lookup failed: ${String(error)}`)
              report({ text: '', error: String(error.message || error).slice(0, 300) })
            })
          } else if (action.target === 'chat') {
            if (action.kind === 'stop') stopChat = true
            else chat.push(action.text)
            continue
          } else if (action.kind === 'stop' && action.target === 'all') {
            stopChat = feed.fold.running
            for (const task of feed.tasks.filter(candidate => RUNNING.has(candidate.state))) {
              stopTask(task)
              done.push({ kind: 'stop', task: task.id, title: task.title })
            }
            continue
          } else {
            const task = taskOf(feed, action.target)
            entry.task = task.id
            entry.title = task.title
            if (action.kind === 'stop') stopTask(task)
            else await messageTask(task, action.text, signal)
          }
        } catch (error) {
          ctx.logger.warn(`dsh-hands-free-chat: ${action.kind} failed: ${String(error)}`)
          entry.error = String(error.message || error).slice(0, 300)
        }
        done.push(entry)
      }
      return { done, chat: chat.length === 0 ? undefined : chat.join('\n\n'), stopChat }
    },

    /** The Stop button of one task. */
    async 'stop-task'(body) {
      stopTask(taskOf(feeds.open(requireSession(body)), body.task))
      return {}
    },

    async watch(body, signal) {
      const sessionId = requireSession(body)
      return await feeds.wait(sessionId, Number.isInteger(body.cursor) ? body.cursor : 0, signal)
    },
  }

  // During a call the chat asks in writing, so the voice can read it out. Permissions and plans
  // keep their cards: those carry an intent or a detail, which the plain question tool never sets.
  ctx.on('user-questions/request', async (request, next) => {
    const sessionId = request.agent?.session?.id
    if (sessionId === undefined || request.questions.some(item => item.intent !== undefined || item.detail !== undefined)) return await next()
    if (feeds.onCall(sessionId)) throw new Error(ASK_ALOUD)
    const takenDown = new AbortController()
    const takeDown = () => { takenDown.abort() }
    const cards = feeds.cards.get(sessionId) || new Set()
    feeds.cards.set(sessionId, cards.add(takeDown))
    request.signal = request.signal === undefined ? takenDown.signal : AbortSignal.any([request.signal, takenDown.signal])
    try { return await next() } catch (error) {
      throw takenDown.signal.aborted ? new Error(ASK_ALOUD) : error
    } finally {
      cards.delete(takeDown)
      if (cards.size === 0) feeds.cards.delete(sessionId)
    }
  }, { prepend: true })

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

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Feeds, VERSION, apply, callLogPath, recordPath, refusal } from '../index.js'
import { ASK_ALOUD, SessionFold, describeTool, endsRunning, recentMessages } from '../session-feed.js'

const assistant = text => ({ type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text }] } } })
const user = (text, kind = 'user') => ({ type: 'user/message', data: { source: { kind }, content: [{ type: 'text', text }] } })
const end = (reason = { kind: 'completed' }) => ({ type: 'turn/end', data: { turn: 1, reason } })

test('a turn becomes: started, progress, notes, one final answer', () => {
  const fold = new SessionFold()
  const updates = [
    { type: 'turn/start', data: {} }, { type: 'step/start', data: {} }, assistant('Looking first.'),
    { type: 'tool/call', data: { name: 'bash', arguments: '{"command":"npm  test"}' } },
    { type: 'step/start', data: {} }, assistant('All tests pass.'), end(),
  ].flatMap(event => fold.push(event))
  assert.deepEqual(updates, [
    { kind: 'started' }, { kind: 'tool', text: 'bash: npm test' }, { kind: 'note', text: 'Looking first.' },
    { kind: 'finished', outcome: 'completed', text: 'All tests pass.' },
  ])
  assert.equal(fold.running, false)
})

test('questions, plans, approvals and failures are told apart', () => {
  const fold = new SessionFold()
  const ask = { questions: [{ question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] }] }
  assert.equal(fold.push({ type: 'tool/call', data: { name: 'ask_user_question', arguments: JSON.stringify(ask) } })[0].text, 'Which one? Options: A; B.')
  assert.equal(fold.push({ type: 'tool/call', data: { name: 'exit_plan_mode', arguments: '{}' } })[0].what, 'plan')
  assert.equal(fold.push({ type: 'approval/asked', data: { toolName: 'bash', reason: 'writes outside' } })[0].text, 'bash: writes outside')
  assert.deepEqual(fold.push(end({ kind: 'error', error: { message: 'no  credit' } })), [{ kind: 'finished', outcome: 'error', text: '', error: 'no credit' }])
})

test('history skips injected messages, and an open turn counts as running', () => {
  const events = [user('one'), { type: 'turn/start' }, user('reminder', 'plugin'), assistant('two')]
  assert.deepEqual(recentMessages(events), [{ role: 'user', text: 'one' }, { role: 'assistant', text: 'two' }])
  assert.equal(endsRunning(events), true)
  assert.equal(endsRunning([...events, end()]), false)
  assert.equal(describeTool('read', 'not json'), 'read')
})

test('a watcher wakes on the next update and never misses one', async () => {
  const feeds = new Feeds()
  const signal = new AbortController().signal
  feeds.event('a', { type: 'turn/start', data: {} }) // not followed: ignored
  feeds.open('a')
  const waiting = feeds.wait('a', 0, signal)
  feeds.event('a', { type: 'turn/start', data: {} })
  const first = await waiting
  assert.deepEqual([first.updates.length, first.cursor, first.running], [1, 1, true])
  feeds.event('a', end())
  assert.equal((await feeds.wait('a', first.cursor, signal)).updates[0].kind, 'finished')
  assert.deepEqual((await feeds.wait('a', 2, signal, 10)).updates, [])
})

test('only the owner, from this page, may use it', () => {
  const json = { 'content-type': 'application/json', host: '127.0.0.1:3080' }
  const owner = { principal: { kind: 'owner' } }
  assert.equal(refusal({ headers: json }, owner), undefined)
  assert.equal(refusal({ headers: json }), undefined)
  assert.ok(refusal({ headers: json }, { principal: { kind: 'guest' } }))
  assert.ok(refusal({ headers: { ...json, host: 'evil.example' } }))
  assert.ok(refusal({ headers: { ...json, origin: 'https://evil.example' } }, owner))
  assert.ok(refusal({ headers: { ...json, 'sec-fetch-site': 'cross-site' } }, owner))
  assert.ok(refusal({ headers: { host: json.host, 'content-type': 'text/plain' } }, owner))
})

test('the key goes to the store and the gateway, never to the page', async (t) => {
  const seen = []
  const gateway = http.createServer((req, res) => {
    seen.push(req.headers.authorization)
    res.writeHead(req.headers.authorization === 'Bearer good-key-1' ? 200 : 401)
    res.end(JSON.stringify({ token: 'one-use', expiresAt: 1 }))
  }).listen(0)
  await new Promise(resolve => gateway.once('listening', resolve))
  process.env.DSH_HANDS_FREE_GATEWAY = `http://127.0.0.1:${gateway.address().port}`
  delete process.env.AI_GATEWAY_API_KEY
  let route
  let stored
  const credentials = { resolve: async () => (stored ? { value: stored } : undefined), set: async (_ref, value) => { stored = value } }
  apply({
    get: name => (name === 'credentials' ? credentials : undefined), on: () => {}, effect: run => run(), logger: console,
    sessionQuery: { readSession: async () => { throw new Error('new chat') } }, webServer: { register: (r) => { route = r; return () => {} } },
  })
  const host = http.createServer((req, res) => route.handler(req, res, undefined)).listen(0, '127.0.0.1')
  await new Promise(resolve => host.once('listening', resolve))
  t.after(() => { host.close(); gateway.close(); delete process.env.DSH_HANDS_FREE_GATEWAY })
  const call = async (method, body = {}) => (await fetch(`http://127.0.0.1:${host.address().port}/hands-free-chat/api/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })).json()

  assert.equal((await call('token')).error.code, 'no-key')
  assert.equal((await call('set-key', { key: 'bad key with spaces' })).error.code, 'bad-key')
  await call('set-key', { key: 'wrong-key-1' })
  assert.equal((await call('token')).error.code, 'key-refused')
  await call('set-key', { key: ' good-key-1 ' })
  const answer = await call('token')
  assert.equal(answer.value.token, 'one-use')
  assert.ok(!JSON.stringify(answer).includes('good-key-1'))
  assert.equal(seen.at(-1), 'Bearer good-key-1')
  const hearing = (await call('hearing', { sessionId: 'x', words: ['deal view', ''] })).value
  assert.match(hearing.url, /^ws:.*\/v4\/ai\/transcription-model\?ai-model-id=google%2Fgemini-transcribe-live-1$/)
  assert.deepEqual(hearing.start, { type: 'transcription-stream.start', inputAudioFormat: { type: 'audio/pcm', rate: 16000 }, providerOptions: { google: { customVocabulary: ['deal view'] } } })
  assert.equal((await call('hearing', { sessionId: 'x', words: ['deal view'], plain: true })).value.start.providerOptions, undefined)
  assert.deepEqual((await call('open', { sessionId: 'x' })).value, { version: VERSION, cursor: 0, running: false, messages: [], tasks: [] })
  assert.deepEqual((await call('recall', { sessionId: 'x' })).value, { running: false, messages: [], tasks: [] })
  assert.equal((await call('toString')).error.code, 'not-found')
})

test('orders reach the right place: chat by default, subagent, lookup, stop', async (t) => {
  let orders
  let plans = 0
  let ask = ''
  let status = 200
  const gateway = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const planning = JSON.parse(body).response_format !== undefined
    if (planning) plans++
    res.writeHead(status)
    res.end(JSON.stringify({ choices: [{ message: { content: planning ? JSON.stringify({ language: 'English', ask, actions: orders }) : 'Node 24, says nodejs.org.' } }] }))
  }).listen(0)
  await new Promise(resolve => gateway.once('listening', resolve))
  process.env.DSH_HANDS_FREE_GATEWAY = `http://127.0.0.1:${gateway.address().port}`
  process.env.AI_GATEWAY_API_KEY = 'good-key-1'
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'hands-free-'))
  let route
  let onEvent
  const log = []
  const parent = { model: { current: () => ({ provider: 'deepseek-official' }) } }
  const services = {
    agents: { get: () => parent },
    subagents: {
      startActivation: async (spec) => { log.push(spec); return { result: Promise.resolve({}) } },
      prompt: async (request) => { log.push(request) },
      interrupt: (id) => { log.push({ stopped: id }) },
    },
    web: { search: async (request) => { log.push(request); return { sources: [{ url: 'https://nodejs.org/', snippet: '24' }] } } },
  }
  apply({
    get: name => services[name], on: (_name, listener) => { onEvent = listener }, effect: run => run(), logger: { warn: () => {}, info: () => {} },
    sessionQuery: { readSession: async () => ({ events: [user('hi')] }) }, webServer: { register: (r) => { route = r; return () => {} } },
  })
  const host = http.createServer((req, res) => route.handler(req, res, undefined)).listen(0, '127.0.0.1')
  await new Promise(resolve => host.once('listening', resolve))
  t.after(async () => {
    host.close()
    gateway.close()
    await rm(process.env.DSH_HOME, { recursive: true, force: true })
    for (const name of ['DSH_HANDS_FREE_GATEWAY', 'AI_GATEWAY_API_KEY', 'DSH_HOME']) delete process.env[name]
  })
  const call = async (method, body) => (await (await fetch(`http://127.0.0.1:${host.address().port}/hands-free-chat/api/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 's', ...body }),
  })).json()).value
  const act = (...actions) => {
    orders = actions.map(action => ({ target: '', title: '', text: '', needs_history: false, seconds: 0, ...action }))
    return call('act', { words: 'raw words', turns: [{ who: 'user', text: 'raw words', fresh: true }] })
  }

  const toChat = await act({ kind: 'message', target: 'chat', text: 'Make it blue' })
  assert.equal(toChat.chat, 'Make it blue')
  assert.deepEqual([toChat.done, log.length], [[], 0])
  await new Promise(resolve => setTimeout(resolve, 50))
  await call('log', { lines: [{ event: 'paused' }, { event: 'wake', why: 'speech' }] })
  assert.deepEqual((await readFile(callLogPath(), 'utf8')).trim().split('\n').map(line => JSON.parse(line)), [{ event: 'paused', sessionId: 's' }, { event: 'wake', why: 'speech', sessionId: 's' }])
  const kept = JSON.parse(await readFile(recordPath(), 'utf8'))
  assert.deepEqual([kept.voiceHeard, kept.actions[0].text], ['raw words', 'Make it blue'])

  const started = await act({ kind: 'start', title: 'Docs', text: 'Write docs', needs_history: true })
  assert.deepEqual(started.done, [{ kind: 'start', title: 'Docs', task: 't1' }])
  assert.deepEqual([log[0].provider, log[0].parent, log[0].delivery], ['fork', parent, 'parent'])
  onEvent({ id: log[0].childId }, { type: 'turn/start', data: {} })
  onEvent({ id: log[0].childId }, assistant('Docs written.'))

  await act({ kind: 'message', target: 't1', text: 'Shorter' })
  assert.deepEqual([log[1].childSessionId, log[1].delivery], [log[0].childId, 'steer'])
  await act({ kind: 'stop', target: 'all' })
  assert.deepEqual(log[2], { stopped: log[0].childId })

  onEvent({ id: log[0].childId }, end())
  onEvent({ id: 's' }, { type: 'turn/start', data: {} })
  onEvent({ id: 's' }, { type: 'user/message', data: { source: { kind: 'subagent-settled', senderSessionId: log[0].childId } } })
  onEvent({ id: 's' }, end())
  const news = await call('watch', { cursor: 0 })
  assert.deepEqual(news.updates.map(update => `${update.task || 'chat'} ${update.kind} ${update.recap === true}`),
    ['t1 started false', 't1 finished false', 'chat started false', 'chat finished true'])
  assert.deepEqual(news.tasks, [{ id: 't1', title: 'Docs', state: 'done' }])

  assert.equal((await act({ kind: 'lookup', text: 'Node LTS' })).done[0].lookup, 'l1')
  const found = await call('watch', { cursor: news.cursor })
  assert.equal(found.updates[0].text, 'Node 24, says nodejs.org.')
  assert.equal(log[3].llmProvider, 'deepseek-official')

  // An order in a language the user did not speak is asked for again, and not sent if it stays wrong.
  const english = { words: 'I want you to check what is in the job filter and not the title', turns: [] }
  orders = [{ kind: 'message', target: 'chat', title: '', text: 'Quero que você verifique o filtro de vagas e não o título do perfil', needs_history: false, seconds: 0 }]
  plans = 0
  assert.match((await call('act', english)).failed, /not in English/)
  assert.equal(plans, 2)

  ask = 'Check it, or fix it?'
  assert.deepEqual(await act({ kind: 'message', target: 'chat', text: 'Fix it' }), { done: [], stopChat: false, ask })

  status = 500
  assert.match((await act({ kind: 'message', target: 'chat', text: 'x' })).failed, /500/)
})

// The shapes Harness logs for a question card and its answer.
test('an answer given on screen reaches the voice and the planner', () => {
  const ask = { type: 'tool/call', data: { callId: 'c1', name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ id: 'own_mcp', question: 'Which apps?', options: [{ label: 'Only our test app' }] }] }) } }
  const reply = answer => ({ type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'own_mcp', ...answer }] }) }] } } })
  const typed = reply({ selected: [], custom: 'we need to decide per mcp client' })
  const fold = new SessionFold()
  assert.equal(fold.push(ask)[0].kind, 'needs-user')
  assert.deepEqual(fold.push(typed), [{ kind: 'answered', what: 'question', text: '"Which apps?" Answer: we need to decide per mcp client' }])
  assert.deepEqual(fold.push(typed), [], 'once')
  assert.deepEqual(fold.push({ type: 'tool/result', data: { message: { toolCallId: 'other', content: [] } } }), [])
  fold.push(ask)
  assert.match(fold.push(reply({ selected: ['Only our test app'] }))[0].text, /Answer: Only our test app/)
  assert.deepEqual(recentMessages([ask, typed]).map(message => message.text), [
    '(Question on screen) Which apps? Options: Only our test app.',
    '(Answered on screen) "Which apps?" Answer: we need to decide per mcp client',
  ])
})

test('a question during a call gets no card, and the written one is what counts', async (t) => {
  const listeners = {}
  const routes = []
  const dispose = []
  apply({
    get: () => undefined, logger: { warn() {} }, on: (name, fn) => { listeners[name] = fn },
    effect: (fn) => { dispose.push(fn()) }, webServer: { register: (route) => { routes.push(route); return () => {} } },
    sessionQuery: { readSession: async () => ({ events: [] }) },
  })
  const server = http.createServer((req, res) => routes[0].handler(req, res)).listen(0)
  await new Promise(resolve => server.once('listening', resolve))
  t.after(() => { server.closeAllConnections(); server.close(); for (const fn of dispose) if (typeof fn === 'function') fn() })
  const post = (method, body, signal) => fetch(`http://127.0.0.1:${server.address().port}/hands-free-chat/api/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal })
  const ask = (next, item = {}, id = 'c') => {
    const request = { agent: { session: { id } }, questions: [{ id: 'q', question: 'Which?', ...item }] }
    return listeners['user-questions/request'](request, () => next(request))
  }
  const tapped = async () => 'tapped'
  assert.equal(await ask(tapped), 'tapped') // no call: the card as always

  const pending = ask(request => new Promise((_, reject) => { request.signal.addEventListener('abort', () => { reject(new Error('withdrawn')) }) }))
  pending.catch(() => {})
  await post('open', { sessionId: 'c' })
  await assert.rejects(pending, /No card was shown/) // a card on screen when the call starts

  const hangUp = new AbortController()
  const watching = post('watch', { sessionId: 'c', cursor: 0 }, hangUp.signal).catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 50))
  await assert.rejects(ask(tapped), /No card was shown/)
  assert.equal(await ask(tapped, {}, 'another-chat'), 'tapped')
  assert.equal(await ask(tapped, { intent: { kind: 'plan-review' } }), 'tapped')
  assert.equal(await ask(tapped, { detail: 'Computer use notice' }), 'tapped')
  hangUp.abort()
  await watching
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(await ask(tapped), 'tapped') // hung up: cards are back
})

test('a turned-down card is not reported as waiting or answered', () => {
  const call = { type: 'tool/call', data: { callId: 'q1', name: 'ask_user_question', arguments: '{"questions":[{"id":"a","question":"Which?"}]}' } }
  const result = { type: 'tool/result', data: { message: { toolCallId: 'q1', content: [{ type: 'text', text: `Error: ${ASK_ALOUD}` }] } } }
  const fold = new SessionFold()
  assert.equal(fold.push(call)[0].kind, 'needs-user') // shown before the call
  assert.deepEqual(fold.push(result), [])
  fold.cardless = true
  assert.deepEqual([...fold.push(call), ...fold.push(result)], [])
  const long = `${'x'.repeat(5000)} Which one: A or B?`
  const messages = recentMessages([call, result, assistant(long)], { newest: 4000 })
  assert.equal(messages.length, 1)
  assert.match(messages[0].text, /A or B\?$/)
})

import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'
import { Feeds, apply, refusal } from '../index.js'
import { SessionFold, describeTool, endsRunning, recentMessages } from '../session-feed.js'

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
  const answers = [await call('status'), await call('token')]
  assert.equal(answers[1].value.token, 'one-use')
  assert.ok(!JSON.stringify(answers).includes('good-key-1'))
  assert.equal(seen.at(-1), 'Bearer good-key-1')
  assert.deepEqual((await call('open', { sessionId: 'x' })).value, { cursor: 0, running: false, messages: [] })
  assert.equal((await call('toString')).error.code, 'not-found')
})

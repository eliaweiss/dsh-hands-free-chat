import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClient } from './load-client.js'

const plugin = loadClient()
const { CallController, Transcript, estimateTokens, splitForAppend, speakable, isStop, messageFor, toBase64, fromBase64 } = plugin.internals
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

test('each of the user\'s words reaches the chat once', () => {
  const said = new Transcript()
  said.add('voice', 'Which ')
  said.add('voice', 'colour?')
  said.add('user', 'Make it ')
  said.add('user', 'blue')
  assert.deepEqual({ ...said.take() }, { text: 'Make it blue', before: 'Which colour?' })
  assert.equal(said.take(), undefined)
  said.add('user', ' and bigger')
  assert.equal(said.take().text, 'and bigger')
})

test('a short answer keeps the question it answers', () => {
  const message = messageFor({ text: 'Yes, do it', before: 'Shall I delete the branch?' })
  assert.match(message, /^Yes, do it\n\n/)
  assert.match(message, /Shall I delete the branch\?/)
})

test('stop is recognised only when it is all that was said', () => {
  for (const text of ['Stop.', 'please stop it', 'OK, cancel the task', 'Para!', 'cancela isso por favor', 'תעצור', 'תפסיק עכשיו']) assert.ok(isStop(text), text)
  for (const text of ['Stop using tabs', 'add a stop button', 'cancel the subscription flow in checkout', 'para o site, use azul', 'don\'t stop']) assert.ok(!isStop(text), text)
})

test('text for the voice has no code, tables or link targets', () => {
  assert.equal(speakable('## Done\n\n**Fixed** `a.ts`, see [the docs](https://x.y/z).\n\n```js\nsecret()\n```\n| a | b |\n|---|---|'),
    'Done\nFixed a.ts, see the docs.\n (code on screen)')
})

test('every append stays under the limit and nothing is lost', () => {
  for (const text of ['word '.repeat(3000).trim(), 'שלום עולם '.repeat(400).trim(), 'x'.repeat(9000)]) {
    const pieces = splitForAppend(text)
    assert.ok(pieces.length > 1)
    for (const piece of pieces) assert.ok(estimateTokens(piece) <= 400)
    assert.equal(pieces.join('').replace(/\s/g, ''), text.replace(/\s/g, ''))
  }
  assert.equal(splitForAppend('  ').length, 0)
})

test('audio survives the trip', () => {
  const samples = fromBase64(toBase64(new Int16Array([0, 16384, -32768, 32767]).buffer))
  assert.deepEqual([...samples].map(value => Math.round(value * 100)), [0, 50, -100, 100])
})

function callOn(session, running = false) {
  const sent = []
  const controller = new CallController(() => session)
  const call = {
    sessionId: 's1', transcript: new Transcript(), started: true, delegations: [], progress: [], progressAt: 0,
    lastTalk: 0, lastInput: 0, lastOutput: 0, timers: [], socket: { readyState: 1, send: data => sent.push(JSON.parse(data)) },
  }
  controller.call = call
  controller.set({ phase: 'listening', sessionId: 's1', running })
  return { controller, call, sent }
}

test('a handoff waits for the last words, then steers a busy chat', async () => {
  const prompts = []
  const { controller, call } = callOn({ prompt: async (request) => { prompts.push(request); return { ok: true } } }, true)
  call.transcript.add('user', 'Also add ')
  call.lastInput = Date.now()
  const done = controller.delegate(call, 'd1')
  await pause(200)
  call.transcript.add('user', 'dark mode')
  call.lastInput = Date.now()
  await done
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].mode, 'steer')
  assert.match(prompts[0].content[0].text, /^Also add dark mode\n/)
  assert.deepEqual([...call.delegations], ['d1'])
})

test('two handoffs for one sentence send it once', async () => {
  const prompts = []
  const { controller, call, sent } = callOn({ prompt: async (request) => { prompts.push(request); return { ok: true } } })
  call.transcript.add('user', 'Run the tests')
  await Promise.all([controller.delegate(call, 'd1'), controller.delegate(call, 'd2')])
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].mode, 'queue')
  assert.match(sent[0].content, /Nothing new/)
})

test('a refused request is reported aloud and on screen', async () => {
  const { controller, call, sent } = callOn({ prompt: async () => ({ ok: false, error: { code: 'session/agent-busy', message: 'busy' } }) })
  call.transcript.add('user', 'Run the tests')
  await controller.delegate(call, 'd1')
  assert.equal(controller.state.problem.code, 'send')
  assert.equal(sent[0].type, 'session.commentary.append')
  assert.match(sent[0].content, /not started/)
})

test('"stop" cancels a running task instead of becoming a message', async () => {
  const calls = []
  const session = { prompt: async () => { calls.push('prompt') }, cancel: async (request) => { calls.push(request.sessionId); return { ok: true } } }
  const { controller, call, sent } = callOn(session, true)
  call.transcript.add('user', 'Stop it.')
  await controller.delegate(call, 'd1')
  controller.onUpdate(call, { kind: 'finished', outcome: 'aborted', text: '' })
  assert.deepEqual(calls, ['s1'])
  assert.equal(sent[0].delegation_id, 'd1')
  assert.match(sent[0].content, /stopped/)
})

test('a long result is known in full before it is spoken', () => {
  const { controller, call, sent } = callOn({}, true)
  call.delegations.push('d1')
  controller.onUpdate(call, { kind: 'finished', outcome: 'completed', text: 'All good. '.repeat(400) })
  assert.deepEqual(sent.map(event => event.type).slice(-2), ['session.thinking.append', 'session.commentary.append'])
  assert.ok(sent.every(event => event.delegation_id === 'd1'))
  assert.equal(controller.state.running, false)
})

test('a failure is never reported as finished', () => {
  const { controller, call, sent } = callOn({}, true)
  controller.onUpdate(call, { kind: 'finished', outcome: 'error', text: 'Almost', error: 'rate limit' })
  assert.match(sent[0].content, /failed: rate limit/)
})

test('queued speech is dropped when the user talks over it, not on "mm-hm"', () => {
  const { controller, call } = callOn({})
  let flushed = 0
  call.audio = { queued: 3, flush: () => { flushed++ } }
  call.lastOutput = 1000
  call.lastInput = 1200
  call.transcript.add('user', 'mm-hm')
  controller.unqueue(call, 1400)
  assert.equal(flushed, 0)
  call.transcript.add('user', ' wait, not that one')
  controller.unqueue(call, 1200)
  assert.equal(flushed, 0, 'the model is still sending')
  controller.unqueue(call, 1400)
  assert.equal(flushed, 1)
})

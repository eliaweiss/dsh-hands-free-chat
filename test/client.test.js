import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { loadClient } from './load-client.js'

/** Answers of the host, by method; a test sets what it needs. */
const host = {}
const asked = []
/** A WebSocket a test plays the other side of. */
class Line extends EventTarget {
  constructor(url, protocols) { super(); Object.assign(this, { url, protocols, readyState: 0, sent: [] }); Line.all.push(this) }
  send(data) { this.sent.push(data) }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')) }
  say(part) { this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(part) })) }
  close() { if (this.readyState !== 3) { this.readyState = 3; this.dispatchEvent(new Event('close')) } }
}
Line.OPEN = 1
Line.all = []
const plugin = loadClient({
  WebSocket: Line,
  fetch: async (url, { body }) => {
    const method = url.split('/').pop()
    if (method !== 'log') asked.push({ method, body: JSON.parse(body) })
    return { status: 200, json: async () => ({ ok: true, value: host[method] }) }
  },
})
const { CallController, lineState, Transcript, Downsampler, Hearing, estimateTokens, splitForAppend, speakable, isStop, toBase64, fromBase64 } = plugin.internals
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

test('each of the user\'s words reaches the chat once', () => {
  const said = new Transcript()
  said.add('voice', 'Which ')
  said.add('voice', 'colour?')
  said.add('user', 'Make it ')
  said.add('user', 'blue')
  const taken = said.take()
  assert.equal(taken.text, 'Make it blue')
  assert.deepEqual(taken.turns.map(turn => `${turn.who} ${turn.fresh}`).join(), 'voice true,user true')
  assert.equal(said.take(), undefined)
  said.add('user', ' and bigger')
  const next = said.take()
  assert.equal(next.text, 'and bigger')
  assert.deepEqual(next.turns.map(turn => turn.fresh).join(), 'false,false,true')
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
    sessionId: 's1', transcript: new Transcript(), started: true, live: true, delegations: [], taskDelegations: new Map(), progress: [], progressAt: 0, abort: new AbortController(),
    recorded: [], spoke: false, lastFrame: 0, lastTalk: 0, heard: '', lastInput: 0, lastOutput: 0, timers: [], ...lineState(), connectedAt: Date.now(), socket: { readyState: 1, send: data => sent.push(JSON.parse(data)) },
  }
  controller.call = call
  controller.set({ phase: 'listening', sessionId: 's1', running })
  return { controller, call, sent }
}

test('a handoff waits for the last words, then steers a busy chat', async () => {
  host.act = { done: [], chat: 'Add dark mode.', stopChat: false }
  asked.length = 0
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
  assert.equal(prompts[0].content[0].text, 'Add dark mode.')
  assert.equal(asked[0].body.words, 'Also add dark mode')
  assert.deepEqual([...call.delegations], ['d1'])
})

test('two handoffs for one sentence send it once', async () => {
  host.act = { done: [], stopChat: false, chat: 'Run the tests.' }
  const prompts = []
  const { controller, call, sent } = callOn({ prompt: async (request) => { prompts.push(request); return { ok: true } } })
  call.transcript.add('user', 'Run the tests')
  await Promise.all([controller.delegate(call, 'd1'), controller.delegate(call, 'd2')])
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].mode, 'queue')
  assert.equal(prompts[0].content[0].text, 'Run the tests.')
  assert.ok(sent.some(event => /Nothing new/.test(event.content)))
})

test('a refused request is reported aloud and on screen', async () => {
  host.act = { done: [], stopChat: false, chat: 'Run the tests.' }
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

test('subagents, lookups and timers never touch the chat', async () => {
  host.act = { done: [
    { kind: 'start', task: 't1', title: 'Fix login' }, { kind: 'lookup', lookup: 'l1', title: 'Node LTS' }, { kind: 'timer', title: 'Tea', seconds: 1 },
  ], stopChat: false }
  const { controller, call, sent } = callOn({ prompt: async () => { throw new Error('the chat was told') } }, true)
  call.transcript.add('user', 'Start a subagent for login, look up Node, and set a timer')
  await controller.delegate(call, 'd1')
  assert.equal(controller.state.problem, undefined)
  assert.match(sent[0].content, /Started a subagent "Fix login"\. Looking it up.*Timer set/)
  controller.onUpdate(call, { kind: 'answer', lookup: 'l1', title: 'Node LTS', text: 'It is 24.' })
  controller.onUpdate(call, { kind: 'finished', task: 't1', title: 'Fix login', outcome: 'completed', text: 'Fixed.' })
  assert.deepEqual(sent.slice(1).map(event => [event.type, event.delegation_id]), [['session.commentary.append', 'd1'], ['session.commentary.append', 'd1']])
  assert.equal(controller.state.running, true, 'the chat is still busy')
  await pause(1100)
  assert.match(sent.at(-1).content, /timer is up.*Tea/)
})

test('a timer that ends after the call is shown in its chat', async () => {
  const { controller } = callOn({})
  controller.startTimer('s1', { seconds: 0.05, title: 'Tea' })
  controller.call = undefined
  await pause(100)
  assert.deepEqual([controller.state.notice, controller.state.reminder, controller.state.sessionId], ['timer', 'Tea', 's1'])
})

test('"stop" with one subagent running stops that one', async () => {
  asked.length = 0
  const { controller, call } = callOn({})
  controller.set({ tasks: [{ id: 't1', title: 'A', state: 'done' }, { id: 't2', title: 'B', state: 'running' }] })
  call.transcript.add('user', 'Stop.')
  await controller.delegate(call, 'd1')
  assert.deepEqual(asked.map(({ method, body }) => `${method} ${body.task}`), ['stop-task t2'])
})

test('the chat writing up a reported subagent is not announced again', () => {
  const { controller, call, sent } = callOn({}, true)
  controller.onUpdate(call, { kind: 'finished', outcome: 'completed', text: 'Recap', recap: true })
  assert.equal(sent.length, 0)
  assert.equal(controller.state.running, false)
})

test('what is said before the line opens is sent first, whole and in order', () => {
  const { controller, call, sent } = callOn({})
  call.audio = { queued: 0 }
  call.live = false
  let n = 0
  const speak = (level) => { controller.onFrame(call, new Int16Array([++n]).buffer, level) }
  for (let i = 0; i < 100; i++) speak(0.001) // quiet room: frames 1-100
  for (let i = 0; i < 50; i++) speak(0.1) // speech: 101-150
  speak(0.001) // a pause is part of what was said
  assert.equal(sent.length, 0)
  call.live = true
  for (let i = 0; i < 60; i++) speak(0.1)
  const order = sent.map(event => new Int16Array(Uint8Array.from(atob(event.audio), c => c.charCodeAt(0)).buffer)[0])
  assert.deepEqual(order, Array.from({ length: n - 85 }, (_, i) => i + 86)) // from just before frame 101 to now
  assert.equal(call.recorded.length, 0, 'caught up with live speech')
})

test('the line goes live, with one beep, only when microphone, chat and voice are all ready', () => {
  const { controller, call, sent } = callOn({})
  let beeps = 0
  Object.assign(call, { live: false, started: false, mic: false, chat: undefined, audio: { blip: () => { beeps++ } } })
  controller.goLive(call)
  call.mic = true
  controller.goLive(call)
  call.chat = { messages: [{ role: 'user', text: 'hi' }], running: true, tasks: [] }
  controller.goLive(call)
  assert.deepEqual([beeps, sent.length], [0, 0])
  controller.onEvent(call, { type: 'session.started' })
  controller.goLive(call)
  for (const timer of call.timers) clearInterval(timer)
  assert.equal(beeps, 1)
  assert.match(sent[0].content, /User: hi/)
  assert.equal(controller.state.phase, 'listening')
})

test('a token fetched on hover is used once', async () => {
  asked.length = 0
  host.token = { token: 'x' }
  const controller = new CallController(() => ({}))
  controller.prepare()
  controller.prepare()
  await controller.takeGrant()
  assert.equal(asked.length, 1)
  await controller.takeGrant()
  assert.equal(asked.length, 2)
})

test('the resampler keeps speech and removes what would fold back into it', () => {
  const level = (hertz) => {
    const sampler = new Downsampler()
    const out = []
    for (let frame = 0; frame < 50; frame++) {
      out.push(...sampler.push(Int16Array.from({ length: 480 }, (_, i) => 10000 * Math.sin(2 * Math.PI * hertz * (frame * 480 + i) / 24000))))
    }
    assert.ok(Math.abs(out.length - 16000) < 40, `${out.length} samples for a second`)
    return Math.sqrt(out.slice(100).reduce((sum, value) => sum + value * value, 0) / (out.length - 100)) / (10000 / Math.SQRT2)
  }
  for (const hertz of [200, 1000, 4000]) assert.ok(Math.abs(level(hertz) - 1) < 0.03, `${hertz} Hz: ${level(hertz)}`)
  assert.ok(level(10000) < 0.03, `10 kHz: ${level(10000)}`)
})

const hearingOn = async () => {
  Line.all = []
  const finals = []
  const plains = []
  const hearing = new Hearing(async (plain) => { plains.push(plain); return { url: 'ws://x', token: 't', start: { type: 'start' } } }, text => finals.push(text))
  await hearing.open()
  return { hearing, finals, plains, line: Line.all[0] }
}

test('speech from before the line opened is transcribed too', async () => {
  const { hearing, line } = await hearingOn()
  for (let i = 0; i < 12; i++) hearing.push(new Int16Array(480).buffer)
  assert.equal(line.sent.length, 0)
  line.open()
  assert.deepEqual(JSON.parse(line.sent[0]), { type: 'start' })
  assert.ok(line.sent.length >= 2 && line.sent[1].length >= 1600)
  hearing.close()
})

test('a request waits for the whole transcription, and nothing is used twice', async () => {
  const { hearing, finals, line } = await hearingOn()
  line.open()
  line.say({ type: 'transcript-partial', id: 'a', text: 'Please che' })
  const waiting = hearing.complete(3000).then(() => hearing.take())
  await pause(200)
  line.say({ type: 'transcript-final', id: 'a', text: 'Please check if a later PR fixed it.' })
  assert.equal(await waiting, 'Please check if a later PR fixed it.')
  line.say({ type: 'transcript-partial', id: 'b', text: 'And' })
  await hearing.complete(100)
  assert.equal(hearing.take(), 'And', 'late: what there is goes')
  line.say({ type: 'transcript-final', id: 'b', text: 'And then' })
  assert.equal(hearing.take(), '')
  assert.deepEqual(finals, ['Please check if a later PR fixed it.'])
  hearing.close()
})

test('a refused connection is tried again without the word list, then given up', async () => {
  const { hearing, plains, line } = await hearingOn()
  line.open()
  line.close()
  await pause(1100)
  assert.deepEqual(plains, [false, true])
  hearing.failures = 3
  Line.all[1].close()
  assert.equal(hearing.off, true)
  const before = Date.now()
  await hearing.complete(3000)
  assert.ok(Date.now() - before < 100, 'a call without it does not wait')
})

test('the voice is hinted only when the second transcription differs', async () => {
  const { controller, call, sent } = callOn({})
  call.heard = 'check the commission view'
  controller.secondHearing(call, 'Check the commission view.')
  await pause(350)
  assert.equal(sent.length, 0)
  call.heard = 'check the commission view'
  controller.secondHearing(call, 'Check the conversation view.')
  await pause(350)
  assert.equal(sent[0].type, 'session.thinking.append')
  assert.match(sent[0].content, /conversation view.*commission view/)
})

test('when it is unclear, nothing is sent, the voice asks, and the words are kept for the answer', async () => {
  const prompts = []
  const { controller, call, sent } = callOn({ prompt: async (request) => { prompts.push(request); return { ok: true } } })
  const { hearing, line } = await hearingOn()
  call.hearing = hearing
  line.open()
  call.transcript.add('user', 'Please fix it')
  line.say({ type: 'transcript-final', id: 'a', text: 'Please check it' })
  host.act = { done: [], stopChat: false, ask: 'Check it, or fix it?' }
  asked.length = 0
  await controller.delegate(call, 'd1')
  assert.equal(prompts.length, 0)
  assert.match(sent.at(-1).content, /Check it, or fix it\?/)
  call.transcript.add('user', 'Check it')
  line.say({ type: 'transcript-final', id: 'b', text: 'Check it.' })
  host.act = { done: [], stopChat: false, chat: 'Check it.' }
  await controller.delegate(call, 'd2')
  assert.equal(prompts.length, 1)
  assert.equal(asked[1].body.second, 'Please check it\nCheck it.')
  assert.match(asked[1].body.words, /^Please fix it/)
  hearing.close()
})

test('without an order nothing is sent, and the voice says so', async () => {
  host.act = { done: [], stopChat: false, failed: 'timeout' }
  const { controller, call, sent } = callOn({ prompt: async () => { throw new Error('sent anyway') } })
  call.transcript.add('user', 'Run the tests')
  await controller.delegate(call, 'd1')
  assert.equal(controller.state.problem, undefined)
  assert.match(sent.at(-1).content, /nothing was sent.*try again/)
  assert.equal(call.transcript.take().text, 'Run the tests', 'kept for the next try')
})

test('the page and the host carry the same version', () => {
  const read = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
  assert.equal(/const VERSION = '(.*)'/.exec(read('client.js'))[1], JSON.parse(read('package.json')).version)
})

test('the voice is told what was answered on screen', () => {
  const { controller, call, sent } = callOn({}, true)
  controller.set({ needsUser: true })
  controller.onUpdate(call, { kind: 'answered', what: 'question', text: '"Which apps?" Answer: per client' })
  assert.equal(controller.state.needsUser, false)
  assert.equal(sent[0].type, 'session.thinking.append')
  assert.match(sent[0].content, /to its question.*Answer: per client/)
})

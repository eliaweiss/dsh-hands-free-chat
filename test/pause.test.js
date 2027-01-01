/** The line closes in silence and opens again: for speech, for news, and not for noise. */
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { loadClient } from './load-client.js'

const settle = () => new Promise(resolve => setTimeout(resolve, 5))

const controllers = []
// A call left open would go on dialling and keep the process alive.
afterEach(() => { for (const controller of controllers.splice(0)) controller.dispose() })

/** A call with its own page, so that no test sees another's lines or requests. */
function callOn({ running = false, hearing = false } = {}) {
  const host = { token: { url: 'ws://voice', token: 't', model: 'm' }, recall: { running, messages: [{ role: 'user', text: 'typed earlier' }], tasks: [] } }
  const asked = []
  const lines = []
  const logged = []
  class Line extends EventTarget {
    constructor(url) { super(); Object.assign(this, { url, readyState: 0, sent: [] }); lines.push(this) }
    send(data) { this.sent.push(typeof data === 'string' ? JSON.parse(data) : data) }
    open() { this.readyState = 1; this.dispatchEvent(new Event('open')) }
    say(event) { this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(event) })) }
    close() { if (this.readyState !== 3) { this.readyState = 3; this.dispatchEvent(new Event('close')) } }
    texts(type) { return this.sent.filter(event => event.type === `session.${type}.append`).map(event => event.content) }
  }
  Line.OPEN = 1
  const plugin = loadClient({
    WebSocket: Line,
    console: { info() {}, warn() {} },
    fetch: async (url, { body }) => {
      const method = url.split('/').pop()
      if (method === 'log') logged.push(...JSON.parse(body).lines)
      else asked.push({ method, body: JSON.parse(body) })
      const value = host[method]
      return { status: 200, json: async () => (value instanceof Error ? { ok: false, error: { code: 'x', message: value.message } } : { ok: true, value }) }
    },
  })
  const { CallController, lineState, Transcript, Hearing } = plugin.internals
  const controller = new CallController(() => ({}))
  controllers.push(controller)
  const first = new Line('ws://first')
  first.readyState = 1
  const call = {
    sessionId: 's1', transcript: new Transcript(), started: true, mic: true, live: true, chat: { messages: [], running, tasks: [] }, delegations: [], taskDelegations: new Map(),
    progress: [], progressAt: Date.now(), abort: new AbortController(), recorded: [], spoke: false, lastFrame: 0, lastTalk: Date.now(), heard: '', lastInput: 0, lastOutput: 0, timers: [],
    ...lineState(), startedAt: Date.now(), connectedAt: Date.now(), socket: first, audio: { queued: 0, blips: 0, blip() { this.blips++ }, close() {}, play() {}, flush() {} },
  }
  controller.call = call
  controller.set({ phase: 'listening', sessionId: 's1', running })
  let n = 0
  const frames = (count, level) => { for (let i = 0; i < count; i++) controller.onFrame(call, new Int16Array([++n]).buffer, level) }
  const quiet = (ms) => { call.lastVoice = Date.now() - ms }
  /** The newest line answers. */
  const answer = () => { lines.at(-1).open(); lines.at(-1).say({ type: 'session.started' }) }
  return { controller, call, first, logged, toBase64: plugin.internals.toBase64, lines, host, asked, frames, quiet, answer, Hearing }
}
const numbers = line => line.sent.filter(event => event.type === 'session.input_audio.append')
  .map(event => new Int16Array(Uint8Array.from(atob(event.audio), c => c.charCodeAt(0)).buffer)[0])

test('after 10 quiet seconds the line closes, the call stays, and nothing more is sent', () => {
  const { controller, call, first, quiet, frames } = callOn()
  quiet(9000)
  controller.tick(call)
  assert.equal(controller.state.phase, 'listening')
  quiet(10500)
  controller.tick(call)
  assert.equal(controller.state.phase, 'paused')
  assert.equal(first.sent.at(-1).type, 'session.close')
  assert.equal(first.readyState, 1, 'waits for the service to confirm')
  first.say({ type: 'session.closed', usage: { seconds: 20 } })
  assert.equal(first.readyState, 3)
  const sent = first.sent.length
  frames(200, 0.002)
  assert.equal(first.sent.length, sent)
  assert.equal(controller.active, true)
  assert.ok(call.recorded.length <= 30)
})

test('work in the background does not hold the line; its result reopens it', async () => {
  const { controller, call, quiet, lines, answer } = callOn({ running: true })
  controller.set({ tasks: [{ id: 't1', title: 'Docs', state: 'running' }] })
  quiet(10500); controller.tick(call)
  assert.equal(controller.state.phase, 'paused')
  controller.onUpdate(call, { kind: 'finished', task: 't1', title: 'Docs', outcome: 'completed', text: 'Written.' })
  await settle(); answer()
  assert.match(lines.at(-1).texts('commentary')[0], /"Docs" finished.*Written/)
  quiet(9000); controller.tick(call)
  assert.equal(controller.state.phase, 'listening', 'the time starts again')
})

test('the 10 seconds start when the voice has finished, also after a doubtful sound', () => {
  const { controller, call, quiet, frames, toBase64 } = callOn()
  call.waking = 'speech'
  quiet(60000)
  controller.onEvent(call, { type: 'session.output_audio.delta', delta: toBase64(new Int16Array(480).fill(3000).buffer) })
  call.audio.queued = 3
  quiet(60000); frames(1, 0.001) // still to be heard
  call.audio.queued = 0
  controller.tick(call)
  assert.notEqual(controller.state.phase, 'paused')
  quiet(9000); controller.tick(call)
  assert.notEqual(controller.state.phase, 'paused')
  quiet(10500); controller.tick(call)
  assert.equal(controller.state.phase, 'paused')
})

test('it does not close while the voice speaks, a request is prepared, or sound waits to be sent', () => {
  const { controller, call, quiet } = callOn()
  const stays = (why) => { quiet(60000); controller.tick(call); assert.equal(controller.state.phase, 'listening', why) }
  call.audio.queued = 1; stays('speaking'); call.audio.queued = 0
  call.handling = 1; stays('preparing'); call.handling = 0
  call.recorded.push(new ArrayBuffer(2)); stays('unsent'); call.recorded = []
  quiet(11000); call.lastLoud = Date.now(); controller.tick(call)
  assert.equal(controller.state.phase, 'listening', 'someone may have just begun')
  quiet(16000); controller.tick(call)
  assert.equal(controller.state.phase, 'paused', 'lasting noise does not hold it open')
})

test('speech reopens it, and every word from the first sound on is sent in order', async () => {
  const { controller, call, lines, asked, frames, answer } = callOn()
  call.transcript.add('user', 'Shall we use blue')
  controller.pause(call)
  frames(100, 0.002) // 1-100
  frames(30, 0.08) // speech: 101-130
  assert.equal(controller.state.phase, 'waking')
  await settle()
  assert.deepEqual(asked.map(({ method }) => method).sort(), ['recall', 'token'])
  frames(20, 0.08) // goes on while it connects: -150
  answer()
  assert.equal(controller.state.phase, 'listening')
  frames(80, 0.08) // -230
  const order = numbers(lines.at(-1))
  assert.ok(order[0] <= 90, `starts at ${order[0]}, before the first sound`)
  assert.deepEqual(order, Array.from({ length: 230 - order[0] + 1 }, (_, i) => i + order[0]))
  const { input } = lines.at(-1).sent[0].session
  assert.deepEqual(input.map(item => item.role), ['user', 'user', 'developer'])
  const known = input.map(item => item.content[0].text).join('\n')
  assert.match(known, /in the chat\) typed earlier\nShall we use blue/)
  assert.equal(lines.at(-1).texts('thinking').length, 0, 'told once')
  assert.match(known, /Do not greet/)
  assert.equal(call.audio.blips, 0, 'no beep over the user')
  call.transcript.add('user', 'And bigger')
  assert.equal(call.transcript.take().text, 'Shall we use blue\nAnd bigger', 'nothing unsent is forgotten')
})

test('a click, a cough-length knock and a steady fan leave it closed', () => {
  const { controller, call, frames, asked } = callOn()
  controller.pause(call)
  for (let i = 0; i < 20; i++) { frames(4, 0.3); frames(30, 0.002) }
  assert.equal(controller.state.phase, 'paused')
  call.floor = 0.02 // learnt while the line was open
  frames(500, 0.03)
  assert.equal(controller.state.phase, 'paused')
  assert.ok(!asked.some(({ method }) => method === 'recall'))
})

test('a false alarm closes again sooner and makes it harder to wake; words make it normal again', async () => {
  const { controller, call, frames, quiet, answer, lines } = callOn()
  controller.pause(call)
  frames(10, 0.02)
  await settle(); answer(); frames(40, 0.002)
  call.lastLoud = 0; quiet(8500); controller.tick(call)
  assert.equal(controller.state.phase, 'paused')
  assert.equal(call.strictness, 2)
  frames(50, 0.015)
  assert.equal(controller.state.phase, 'paused')
  frames(10, 0.1)
  await settle(); answer(); frames(40, 0.002)
  lines.at(-1).say({ type: 'session.input_transcript.delta', delta: 'Hello' })
  assert.equal(call.strictness, 1)
  call.lastLoud = 0; quiet(9000); controller.tick(call)
  assert.equal(controller.state.phase, 'listening')
})

test('pausing is on unless turned off; off, the line stays open and hangs up after 10 quiet minutes', async () => {
  const { controller, call, quiet, answer } = callOn()
  assert.equal(controller.options.pause, true)
  controller.pause(call)
  controller.setOption('pause', false) // during a pause: connects again
  assert.equal(controller.state.phase, 'waking')
  await settle(); answer()
  quiet(9 * 60000); call.lastTalk = Date.now() - 9 * 60000; controller.tick(call)
  assert.equal(controller.state.phase, 'listening')
  call.lastTalk = Date.now() - 11 * 60000; controller.tick(call)
  assert.equal(controller.state.phase, 'ending')
  assert.equal(call.notice, 'idle-open')
  const on = callOn()
  on.call.lastTalk = Date.now() - 11 * 60000; on.controller.tick(on.call)
  assert.notEqual(on.controller.state.phase, 'ending')
})

test('a voice that streams silence, and words without a word, do not keep the line open', () => {
  const { controller, call, quiet, toBase64 } = callOn()
  const played = []
  call.audio.play = (_samples, audible) => { played.push(audible) }
  quiet(10500)
  controller.onEvent(call, { type: 'session.output_audio.delta', delta: toBase64(new Int16Array(480).fill(3).buffer) })
  controller.onEvent(call, { type: 'session.input_transcript.delta', delta: ' ' })
  assert.deepEqual(played, [false])
  controller.tick(call)
  assert.equal(controller.state.phase, 'paused')
})

test('the bar counts down to the pause, and says what holds it up', () => {
  const { controller, call, quiet } = callOn()
  quiet(3000); controller.tick(call)
  assert.equal(controller.state.pauseIn, undefined)
  quiet(6500); controller.tick(call)
  assert.equal(controller.state.pauseIn, 4)
  call.handling = 1; quiet(30000); controller.tick(call)
  assert.deepEqual([controller.state.pauseIn, controller.state.held], [undefined, 'request'])
  call.handling = 0; controller.tick(call)
  assert.deepEqual([controller.state.phase, controller.state.held], ['paused', undefined])
})

test('the log tells the whole story of a call', async () => {
  const { controller, call, quiet, frames, answer, logged, lines, toBase64 } = callOn()
  controller.onEvent(call, { type: 'session.input_transcript.delta', delta: 'Run the tests' })
  quiet(5000); controller.tick(call)
  quiet(10500); controller.tick(call)
  frames(30, 0.08); await settle(); answer()
  lines.at(-1).say({ type: 'session.output_audio.delta', delta: toBase64(new Int16Array(480).fill(3000).buffer) })
  controller.fail(call, new Error('gone'))
  await settle()
  assert.deepEqual(logged.map(line => line.event), ['said', 'status', 'paused', 'wake', 'line-open', 'first-reply', 'end'])
  assert.equal(logged[0].text, 'Run the tests')
  assert.equal(logged[1].received.userWords, 1)
  assert.deepEqual([logged[2].quietSeconds >= 10, logged[3].why, logged[6].problem], [true, 'speech', 'gone'])
  assert.ok(logged[5].milliseconds >= 0)
  assert.ok(logged.every(line => line.call === call.id && line.time))
})

test('a token is ready before anyone speaks, is used once, and is replaced before it expires', async () => {
  const { controller, call, asked, host, lines, answer } = callOn()
  const tokens = () => asked.filter(({ method }) => method === 'token').length
  host.token = { url: 'ws://voice', token: 'a', expiresAt: Date.now() / 1000 + 60 }
  controller.pause(call); await settle()
  assert.equal(tokens(), 1)
  call.preparedAt = 0; controller.tick(call); await settle()
  assert.equal(tokens(), 1, 'still good')
  call.ready.until = Date.now() + 9000; call.preparedAt = 0; controller.tick(call); await settle()
  assert.equal(tokens(), 2)
  controller.resume(); await settle(); answer()
  assert.equal(tokens(), 2, 'waking did not wait for one')
  assert.equal(call.ready, undefined)
  controller.pause(call); call.preparedAt = 0; call.pausedAt = Date.now() - 11 * 60000
  await settle(); call.ready = undefined; controller.tick(call); await settle()
  assert.ok(tokens() <= 3, 'not for ever')
  assert.ok(lines.length >= 2)
})

test('silence recorded while the line opens is cut short, speech is not', async () => {
  const { controller, call, frames, answer, lines } = callOn()
  controller.pause(call)
  frames(25, 0.08); await settle() // speech
  frames(100, 0.001); frames(20, 0.08); frames(100, 0.001)
  answer(); frames(60, 0.001)
  const sent = numbers(lines.at(-1))
  const first = sent[0]
  assert.ok(sent.includes(25) && sent.includes(126) && sent.includes(145), 'all speech')
  assert.ok(sent.filter(n => n > 25 && n < 126).length <= 15)
  assert.ok(sent.filter(n => n > 145 && n <= 245).length <= 15)
  assert.deepEqual(sent, [...sent].sort((a, b) => a - b))
  assert.equal(first, 1)
})

test('the history fits the service, and the oldest is left out first', () => {
  const { seedFor } = loadClient().internals
  const turns = Array.from({ length: 80 }, (_, i) => ({ who: i % 2 ? 'voice' : 'user', text: `turn ${i} ${'שלום '.repeat(60)}` }))
  const seed = seedFor({ messages: [{ role: 'assistant', text: 'old' }], running: true, tasks: [{ title: 'Docs', state: 'running' }] }, turns)
  assert.ok(seed.length <= 128)
  assert.match(seed.at(-2).content[0].text, /^turn 79/)
  assert.match(seed.at(-1).content[0].text, /chat is working.*Docs/)
  assert.ok(!seed.some(item => /old$/.test(item.content[0].text)))
  assert.ok(seed.every(item => item.content.length === 1 && (item.role === 'assistant') === (item.content[0].type === 'output_text')))
})

test('muted, nothing wakes it', () => {
  const { controller, call, frames } = callOn()
  controller.pause(call)
  controller.toggleMute()
  frames(100, 0.2)
  assert.equal(controller.state.phase, 'paused')
})

test('news reopens it and is said, without the ids of the old line', async () => {
  const { controller, call, lines, answer } = callOn({ running: true })
  call.delegations.push('old'); call.taskDelegations.set('t1', 'old')
  controller.pause(call)
  controller.onUpdate(call, { kind: 'tool', text: 'bash: npm test' })
  controller.onUpdate(call, { kind: 'answered', what: 'question', text: 'yes' })
  assert.equal(controller.state.phase, 'paused', 'progress is no reason to speak')
  controller.onUpdate(call, { kind: 'finished', outcome: 'completed', text: 'All tests pass.' })
  controller.onUpdate(call, { kind: 'finished', task: 't1', title: 'Docs', outcome: 'completed', text: 'Written.' })
  assert.equal(controller.state.phase, 'waking')
  await settle(); answer()
  const said = lines.at(-1).sent.filter(event => event.type === 'session.commentary.append')
  assert.equal(said.length, 2)
  assert.match(said[0].content, /All tests pass/)
  assert.ok(lines.at(-1).sent.every(event => event.delegation_id == null))
  assert.match(lines.at(-1).texts('thinking').join('\n'), /got the user's answer/)
})

test('a timer reopens it', async () => {
  const { controller, call, lines, answer } = callOn()
  controller.startTimer('s1', { seconds: 0.02, title: 'Tea' })
  controller.pause(call)
  await new Promise(resolve => setTimeout(resolve, 60))
  answer()
  assert.match(lines.at(-1).texts('commentary')[0], /timer is up.*Tea/)
})

test('a failed reconnection is tried again with nothing lost, then the call ends with the reason', async () => {
  const { controller, call, lines, frames, answer } = callOn()
  controller.pause(call)
  frames(30, 0.08)
  await settle()
  lines.at(-1).close()
  assert.equal(controller.state.phase, 'waking')
  await new Promise(resolve => setTimeout(resolve, 600))
  answer()
  frames(40, 0.002)
  assert.equal(numbers(lines.at(-1)).length, 70)
  assert.equal(lines.at(-1).sent[0].session.input, undefined, 'the second try tells it afterwards')
  assert.match(lines.at(-1).texts('thinking').join(), /typed earlier/)

  const other = callOn()
  other.host.token = new Error('no network')
  other.controller.pause(other.call)
  void other.controller.resume()
  await new Promise(resolve => setTimeout(resolve, 1700))
  assert.equal(other.asked.filter(({ method }) => method === 'token').length, 4, 'one ahead and three tries')
  assert.equal(other.controller.active, false)
  assert.equal(other.controller.state.problem.message, 'no network')
})

test('the cost counts only the time a line was open, over all lines', async () => {
  const { controller, call, answer, lines } = callOn()
  call.startedAt = Date.now() - 600000
  call.connectedAt = Date.now() - 30000
  call.usage = 31
  controller.pause(call)
  controller.tick(call)
  assert.equal(Math.round(controller.state.seconds), 600)
  assert.equal(controller.state.billed, 31)
  controller.resume(); await settle(); answer()
  lines.at(-1).say({ type: 'session.usage.updated', usage: { seconds: 4 } })
  controller.tick(call)
  assert.equal(controller.state.billed, 35)
})

test('hanging up while paused or reconnecting ends the call, and the late line is not used', async () => {
  const { controller, call, lines } = callOn()
  controller.pause(call)
  controller.end()
  assert.equal(controller.active, false)
  const other = callOn()
  other.controller.pause(other.call)
  other.controller.resume()
  other.controller.end()
  await settle()
  assert.equal(other.controller.active, false)
  assert.equal(other.lines.length, 1, 'no new line was opened')
  assert.equal(lines.length, 1)
})

test('the second transcription closes too, and hears the words from before the line', async () => {
  const { controller, call, frames, lines, Hearing } = callOn()
  const heard = []
  let grants = 0
  call.hearing = new Hearing(async () => { grants++; return { url: 'ws://ears', token: 't', start: { type: 'start' } } }, text => heard.push(text))
  await call.hearing.open()
  const ears = () => lines.filter(line => line.url === 'ws://ears')
  ears()[0].open()
  ears()[0].say({ type: 'transcript-partial', id: 'a', text: 'half a word' })
  controller.pause(call)
  assert.equal(ears()[0].readyState, 3)
  assert.deepEqual(heard, ['half a word'])
  frames(50, 0.002)
  await new Promise(resolve => setTimeout(resolve, 700))
  assert.equal(grants, 1, 'a pause is not a failure to retry')
  assert.equal(call.hearing.waiting.length, 0)
  controller.onFrame = CallFrames(controller, call)
  for (let i = 0; i < 30; i++) controller.onFrame(480)
  await settle()
  assert.equal(grants, 2)
  ears()[1].open()
  assert.ok(ears()[1].sent.length >= 4, 'the first words are sent')
  assert.equal(ears()[1].sent[0].type, 'start')
  call.hearing.close()
})

/** Full-size loud frames, as the microphone gives them. */
function CallFrames(controller, call) {
  const real = Object.getPrototypeOf(controller).onFrame
  return samples => real.call(controller, call, new Int16Array(samples).fill(3000).buffer, 0.09)
}

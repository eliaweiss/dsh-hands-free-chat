/**
 * What a voice call needs to know about a chat, folded from its session log:
 * when work starts, what the agent is doing, what it wrote, when it needs the
 * user, and how each turn ended. Pure, so it is tested without a Host.
 */

const MAX_TEXT = 6000

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)
const oneLine = text => String(text).replace(/\s+/g, ' ').trim()

/** Joined text blocks of a message's content. */
export function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/** One short line for a tool call: its name plus the argument that says most. */
export function describeTool(name, rawArguments) {
  let args
  try { args = JSON.parse(rawArguments || '{}') } catch { args = undefined }
  if (args && typeof args === 'object') {
    for (const key of ['description', 'title', 'command', 'file_path', 'path', 'pattern', 'query', 'url']) {
      if (typeof args[key] === 'string' && args[key].trim() !== '') return clip(`${name}: ${oneLine(args[key])}`, 140)
    }
  }
  return name
}

/** The questions in an ask_user_question call, with their options. */
function questionText(rawArguments) {
  try {
    const args = JSON.parse(rawArguments || '{}')
    const list = Array.isArray(args.questions) ? args.questions : [args]
    return clip(list.map((item) => {
      const options = Array.isArray(item.options)
        ? item.options.map(option => (typeof option === 'string' ? option : option && option.label)).filter(Boolean)
        : []
      return `${oneLine(item.question || '')}${options.length > 0 ? ` Options: ${options.join('; ')}.` : ''}`
    }).join(' ').trim(), 900)
  } catch { return '' }
}

const ASKS = name => /ask_?user/i.test(name)

/** What the chat is told instead of getting a question card while the user is on a call. */
export const ASK_ALOUD = 'No card was shown: the user is on a voice call and answers by speaking. '
  + 'Write the question and its options in your reply, as short plain text, with nothing after them. Then end your turn and wait for the answer. '
  + 'Do not choose for the user, and do not use this tool again during the call.'
const turnedDown = content => textOf(content).includes(ASK_ALOUD.slice(0, 40))

/** Shortens from the middle: what a message asks is usually at its end. */
const clipMiddle = (text, max) => (text.length > max ? `${text.slice(0, Math.floor(max * 0.4))} … ${text.slice(text.length - Math.floor(max * 0.6))}` : text)

/** What the user answered on screen, each answer beside its question. */
function answerText(rawArguments, content) {
  const raw = textOf(content)
  try {
    const asked = JSON.parse(rawArguments || '{}').questions || []
    const answers = JSON.parse(raw).answers
    return clip(answers.map((answer) => {
      const said = [...(answer.selected || []), answer.custom].filter(Boolean).map(oneLine).join('; ') || '(skipped)'
      const question = asked.find(item => item.id === answer.id) || (asked.length === 1 ? asked[0] : undefined)
      return question === undefined ? said : `"${oneLine(question.question || '')}" Answer: ${said}`
    }).join('\n'), 900)
  } catch { return clip(oneLine(raw), 400) }
}

/** Folds one session's events into call updates. */
export class SessionFold {
  constructor() {
    this.running = false
    this.pendingText = ''
    /** What woke this turn: a person, or subagents that settled (their session ids). */
    this.human = false
    this.settled = []
    /** Questions and plans on screen, by tool call. */
    this.asked = new Map()
    /** Questions get no card now: the chat writes them instead. */
    this.cardless = false
  }

  /** @returns updates produced by one event, in order. */
  push(event) {
    const data = (event && event.data) || {}
    switch (event && event.type) {
      case 'turn/start':
        this.running = true
        this.pendingText = ''
        this.human = false
        this.settled = []
        return [{ kind: 'started' }]
      case 'user/message': {
        const source = data.source || {}
        if (source.kind === 'user') this.human = true
        else if (source.kind === 'subagent-settled') this.settled.push(source.senderSessionId)
        return []
      }
      // Text followed by another step was commentary along the way, not the answer.
      case 'step/start': return this.flushNote()
      case 'assistant/message': {
        const text = textOf(data.message && data.message.content)
        if (text !== '') this.pendingText = clip(text, MAX_TEXT)
        return []
      }
      case 'tool/call': {
        const name = String(data.name || 'tool')
        if (ASKS(name) && this.cardless) return []
        if (ASKS(name) || name === 'exit_plan_mode') this.asked.set(data.callId, { what: ASKS(name) ? 'question' : 'plan', arguments: data.arguments })
        if (ASKS(name)) return [{ kind: 'needs-user', what: 'question', text: questionText(data.arguments) }]
        if (name === 'exit_plan_mode') return [{ kind: 'needs-user', what: 'plan', text: '' }]
        return [{ kind: 'tool', text: describeTool(name, data.arguments) }]
      }
      case 'tool/result': {
        const message = data.message || {}
        const asked = this.asked.get(message.toolCallId)
        if (asked === undefined) return []
        this.asked.delete(message.toolCallId)
        if (turnedDown(message.content)) return []
        return [{ kind: 'answered', what: asked.what, text: answerText(asked.arguments, message.content) }]
      }
      case 'approval/asked':
        return [{ kind: 'needs-user', what: 'approval', text: clip(oneLine([data.toolName, data.reason].filter(Boolean).join(': ')), 400) }]
      case 'approval/decided': return [{ kind: 'answered', what: 'approval', text: String(data.outcome || '') }]
      case 'turn/end': {
        const reason = data.reason || {}
        const text = this.pendingText
        this.running = false
        this.pendingText = ''
        this.asked.clear()
        const error = reason.kind === 'error' && reason.error ? clip(oneLine(reason.error.message || ''), 300) : ''
        return [{
          kind: 'finished', outcome: reason.kind || 'completed', text,
          ...(error === '' ? {} : { error }),
          ...(this.human || this.settled.length === 0 ? {} : { settled: this.settled }),
        }]
      }
      default: return []
    }
  }

  flushNote() {
    if (this.pendingText === '') return []
    const text = this.pendingText
    this.pendingText = ''
    return [{ kind: 'note', text: clip(text, 1200) }]
  }
}

/** The last few spoken-size messages of a chat, oldest first, for the start of a call. */
export function recentMessages(events, { count = 10, perMessage = 700, newest = perMessage } = {}) {
  const messages = []
  // Walking backwards, an answer comes before the question it belongs to.
  const calls = new Map(events.filter(event => event.type === 'tool/call' && event.data && ASKS(String(event.data.name))).map(event => [event.data.callId, event.data]))
  // A question that got no card follows as text.
  for (const event of events) {
    const message = event.type === 'tool/result' && event.data && event.data.message
    if (message && calls.has(message.toolCallId) && turnedDown(message.content)) calls.delete(message.toolCallId)
  }
  for (let i = events.length - 1; i >= 0 && messages.length < count; i--) {
    const event = events[i]
    let role
    let text = ''
    if (event.type === 'user/message') {
      const source = event.data && event.data.source
      if (source && source.kind !== 'user') continue
      role = 'user'
      text = textOf(event.data && event.data.content)
    } else if (event.type === 'assistant/message') {
      role = 'assistant'
      text = textOf(event.data && event.data.message && event.data.message.content)
    } else if (event.type === 'tool/call' && event.data && calls.has(event.data.callId)) {
      role = 'assistant'
      text = `(Question on screen) ${questionText(event.data.arguments)}`
    } else if (event.type === 'tool/result' && event.data && event.data.message && calls.has(event.data.message.toolCallId)) {
      role = 'user'
      text = `(Answered on screen) ${answerText(calls.get(event.data.message.toolCallId).arguments, event.data.message.content)}`
    }
    if (role !== undefined && text !== '') messages.unshift({ role, text: clipMiddle(text, messages.length === 0 ? newest : perMessage) })
  }
  return messages
}

/** Whether the log ends inside an open turn. */
export function endsRunning(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'turn/end') return false
    if (events[i].type === 'turn/start') return true
  }
  return false
}

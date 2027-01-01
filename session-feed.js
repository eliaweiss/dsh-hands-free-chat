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

/** Folds one session's events into call updates. */
export class SessionFold {
  constructor() {
    this.running = false
    this.pendingText = ''
  }

  /** @returns updates produced by one event, in order. */
  push(event) {
    const data = (event && event.data) || {}
    switch (event && event.type) {
      case 'turn/start':
        this.running = true
        this.pendingText = ''
        return [{ kind: 'started' }]
      // Text followed by another step was commentary along the way, not the answer.
      case 'step/start': return this.flushNote()
      case 'assistant/message': {
        const text = textOf(data.message && data.message.content)
        if (text !== '') this.pendingText = clip(text, MAX_TEXT)
        return []
      }
      case 'tool/call': {
        const name = String(data.name || 'tool')
        if (/ask_?user/i.test(name)) return [{ kind: 'needs-user', what: 'question', text: questionText(data.arguments) }]
        if (name === 'exit_plan_mode') return [{ kind: 'needs-user', what: 'plan', text: '' }]
        return [{ kind: 'tool', text: describeTool(name, data.arguments) }]
      }
      case 'approval/asked':
        return [{ kind: 'needs-user', what: 'approval', text: clip(oneLine([data.toolName, data.reason].filter(Boolean).join(': ')), 400) }]
      case 'approval/decided': return [{ kind: 'answered', text: String(data.outcome || '') }]
      case 'turn/end': {
        const reason = data.reason || {}
        const text = this.pendingText
        this.running = false
        this.pendingText = ''
        const error = reason.kind === 'error' && reason.error ? clip(oneLine(reason.error.message || ''), 300) : ''
        return [{ kind: 'finished', outcome: reason.kind || 'completed', text, ...(error === '' ? {} : { error }) }]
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
export function recentMessages(events, { count = 10, perMessage = 700 } = {}) {
  const messages = []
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
    }
    if (role !== undefined && text !== '') messages.unshift({ role, text: clip(text, perMessage) })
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

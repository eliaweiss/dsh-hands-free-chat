import assert from 'node:assert/strict'
import { test } from 'node:test'
import { briefFor, foundText, plannerRequest, languageOf, publicUrl, readPlan, vocabularyFrom, wrongLanguage } from '../planner.js'

const order = (kind, rest = {}) => ({ kind, target: '', title: '', text: '', needs_history: false, seconds: 0, ...rest })
const read = (...actions) => readPlan(JSON.stringify({ language: 'English', ask: '', actions }), [{ id: 't1' }]).actions

test('the planner sees the chat, the subagents and which words are new', () => {
  const request = plannerRequest({
    messages: [{ role: 'user', text: 'Build a shop' }], chatRunning: true,
    tasks: [{ id: 't1', title: 'Fix login', state: 'running', brief: 'Fix it', latest: 'bash: test' }],
    second: 'Make it blue, not new', orders: ['message chat: Make it red'],
    turns: [{ who: 'voice', text: 'Hi', fresh: false }, { who: 'user', text: 'Make it blue', fresh: true }],
  })
  const text = request.messages[1].content
  for (const part of ['User: Build a shop', 'working now', 't1 "Fix login" [running]', 'Voice: Hi', '[new] User: Make it blue', '<second_hearing>\nMake it blue, not new', 'message chat: Make it red']) assert.ok(text.includes(part), part)
})

test('good orders pass, unusable ones refuse the whole plan', () => {
  const plan = read(
    order('message', { target: 'chat', text: 'Make it blue' }), order('start', { title: 'Docs', text: 'Write docs', needs_history: true }),
    order('lookup', { text: 'Node LTS version' }), order('timer', { text: 'Tea', seconds: 300 }), order('stop', { target: 't1' }), order('none'))
  assert.deepEqual(plan.map(action => action.kind), ['message', 'start', 'lookup', 'timer', 'stop'])
  for (const bad of [order('message', { target: 't9', text: 'x' }), order('start'), order('timer', { seconds: 0 }), order('delete', { text: 'x' })]) assert.throws(() => read(bad))
  assert.throws(() => readPlan('not json', []))
})

test('only public pages are read', () => {
  assert.equal(publicUrl('https://vercel.com/docs'), 'https://vercel.com/docs')
  for (const url of ['http://localhost:3000', 'http://127.0.0.1/', 'http://192.168.0.1/', 'http://[::1]/', 'http://2130706433/', 'http://printer/', 'http://nas.local/', 'file:///etc/passwd', 'vercel.com']) assert.equal(publicUrl(url), '', url)
})

test('search results and pages become plain text', () => {
  assert.equal(foundText({ sources: [{ url: 'https://a.b/', title: 'A', snippet: 'short' }, { url: 'https://c.d/' }] }), 'A\nhttps://a.b/\nshort\n\nhttps://c.d/\nhttps://c.d/')
  assert.equal(foundText({ url: 'https://a.b/', statusCode: 200, body: { kind: 'html', content: '<style>x{}</style><h1>Hi</h1> <script>bad()</script><p>there</p>' } }), 'https://a.b/ (status 200)\nHi there')
})

test('a subagent gets the order and its neighbours, no transcript', () => {
  const brief = briefFor({ text: 'Fix the login page.', others: ['Docs'] })
  assert.match(brief, /^Fix the login page\.\n/)
  assert.match(brief, /right now: Docs/)
})

test('a question for the user stops everything else', () => {
  const plan = readPlan(JSON.stringify({ language: 'English', ask: 'Check it, or fix it?', actions: [order('message', { target: 'chat', text: 'Fix it' })] }), [])
  assert.deepEqual(plan, { ask: 'Check it, or fix it?', actions: [] })
})

// Taken from the calls of 1 January 2027, where English speech became Portuguese and French orders.
test('an order in the wrong language is caught, whatever country is mentioned', () => {
  const said = "No, what I ask for... Because I get most of the thing I get is US only and I'm not in the US. So I'm open for remote or on site in Brazil. And this is the kind of job it needs to send me"
  const portuguese = 'Atualize especificamente as preferências de busca de empregos do LinkedIn, não o título do perfil: quero receber vagas remotas ou presenciais localizadas no Brasil.'
  const french = 'Correction: je voulais que tu vérifies l’e-mail de LinkedIn dans Gmail, pas LinkedIn lui-même. Cherche et lis l’e-mail de LinkedIn.'
  const english = 'In the LinkedIn job preferences, set the location to remote or on-site in Brazil.'
  assert.equal(languageOf(said), 'English')
  assert.equal(wrongLanguage([order('message', { text: portuguese })], said), 'English')
  assert.equal(wrongLanguage([order('message', { text: french })], said), 'English')
  assert.equal(wrongLanguage([order('message', { text: english })], said), undefined)
  assert.equal(wrongLanguage([order('message', { text: portuguese })], 'Eu quero que você mude as preferências para vagas no Brasil'), undefined)
  assert.equal(wrongLanguage([order('message', { text: 'Run the tests' })], 'yes'), undefined, 'too short to tell')
})

test('the names of the chat become the word list', () => {
  const words = vocabularyFrom(['I opened ABC-1234 for the inbox fix. We ask Orange Harbor about it. See `readmail.mjs` and getEmails. The Jira link is https://x.atlassian.net/Foo', 'Then Claude checks ABC-1234.'], ['deal view'])
  assert.deepEqual(words.slice(0, 2), ['deal view', 'ABC-1234'])
  for (const word of ['Orange Harbor', 'readmail.mjs', 'getEmails']) assert.ok(words.includes(word), `${word} in ${words}`)
  assert.ok(!words.includes('Foo') && !words.includes('The'))
})

# dsh-hands-free-chat

Talk with a DeepSeek Harness (DSH) chat while it works.

Press the sound-wave button beside Send. You speak and a voice answers out loud. When you ask for
work, it sends the chat one clear request for what you settled on, not the conversation, keeps talking
with you while the chat works, and tells you the outcome when it finishes. The orders and results are written in
the chat.

- **Both at once.** The voice listens while it speaks, and stays live while a task runs.
- **Checks what it heard.** A second model transcribes the same audio. Before a request is sent the two
  are compared, and if they disagree about what to do, the voice asks you first. Add names and terms you
  use under **Options** to help it.
- **Subagents when you ask.** "Start a subagent to fix the login" runs beside the chat without
  waiting for it. Several can run at once, and you can correct or stop each one by voice. Without
  those words, work goes to the chat.
- **Quick tools.** Web lookups, reading a public page you name, and timers need no agent, so they work
  while everything else is busy. Anything that needs your files or connected apps goes to the chat.
- **Add to running work.** "Also make it blue" joins the task that is already running.
- **Stop by voice.** Saying only "stop" (also in Portuguese or Hebrew) cancels the running
  work. With several things running, say which one, or "stop everything".
- **Move around.** The call stays with its chat when you open another one.
- **Questions are spoken.** During a call the chat shows no question cards. It writes the question in
  the chat, the voice asks you, and you answer by speaking.
- **Pauses in silence.** When nobody speaks for 10 seconds after the voice has finished, the connection closes
  and costs nothing, even while work is running.
  Just talk to go on: what you say while it reconnects is kept. It also comes back by itself to tell
  you a result, a question or a timer. If it does not notice you, press **Resume**. Turn pausing off under
  **Options** to stay connected all the time.
- **Approvals stay on screen.** The voice tells you when the chat needs a permission or has a plan
  to approve, but never approves one for you.

## Install

Needs DSH 0.4. Clone this repo:

```
git clone https://github.com/eliaweiss/dsh-hands-free-chat.git
```

Then, in DSH, run this with the full path of the cloned folder:

```
plugin_manager install_bundle target=link:/path/to/dsh-hands-free-chat
```

Refresh the page. On the first call, paste a
[Vercel AI Gateway API key](https://vercel.com/docs/ai-gateway). DSH keeps it with your other
keys as `AI_GATEWAY_API_KEY`. If DSH already has a key under that name, or it is set in the
environment, that key is used and you are not asked.

## Cost and privacy

- GPT-Live costs about $0.05 a minute, and the second transcription about $0.006, while connected. Both
  disconnect after 10 seconds without speech, even while work is running. The call bar shows the running total. A call with
  nothing running hangs up after a quiet hour, or after 10 quiet minutes with pausing turned off. The
  chat's own model and its subagents are billed as usual. Writing orders and lookup answers uses GPT-5.6
  Luna on the same Vercel key, for a fraction of a cent each.
- While connected, your microphone audio goes to OpenAI and, for the second transcription, to Google, both
  through Vercel. Names found in the chat go to Google as a word list. To OpenAI go also the last 10 messages
  of the chat (shortened), short progress notes, and the text of its answers. Code blocks are
  left out. The conversation so far also goes to GPT-5.6 Luna, through Vercel, to write each order.
  While paused, the microphone is only checked for loudness on your computer. When you speak, the
  last second or so before it noticed is sent too. After a pause, OpenAI also gets the recent spoken conversation again.
  Live sessions ask OpenAI not to store them (`store: false`).

## How it works

| File | Role |
| --- | --- |
| `client.js` | The call: microphone and speaker, the GPT-Live connection, handoffs to the chat, the call bar. |
| `planner.js` | What the planner is told, checks on its orders, and the texts the chat and subagents get. |
| `index.js` | Host routes under `/hands-free-chat/api`. Keeps the key, gets a single-use token per call, starts, corrects and stops subagents, runs lookups, follows the session logs. |
| `session-feed.js` | Turns session log events into "started", "doing X", "needs you" and "finished". |

The same microphone audio also goes, at 16 kHz, to `google/gemini-transcribe-live-1`. When its final text
differs from what GPT-Live heard, GPT-Live is told silently. The call works without it too.

GPT-Live (`openai/gpt-live-1.2`) decides when something is work and raises
`session.delegation.created`. That event has no words in it, and GPT-Live cannot write any, so the
plugin waits for both transcripts to be complete and asks a small text model (`openai/gpt-5.6-luna`) what
to do. It answers with orders: message the chat or a subagent, start or stop one, look something up, or set a
timer. It can also answer with a question for you, and then nothing is sent. If that model fails twice, nothing is sent and
the voice tells you. What both
transcribers heard, and the order made from it, is kept only on your computer, in
`~/.dsh/logs/hands-free-chat.jsonl`, to look into misunderstandings. Each call is also logged step by step in
`~/.dsh/logs/hands-free-calls.jsonl`, with what was said, pauses and what woke it. It stays on your computer too.

Subagents are ordinary DSH subagents of the chat, so the chat is told their results and writes them up.
Results return to the voice as `session.commentary.append` (spoken) and progress as
`session.thinking.append` (known, not spoken).

## Develop

No build step. `npm run check` checks syntax and `npm test` runs the tests. To run against a fake
gateway, set `DSH_HANDS_FREE_GATEWAY` to its address before starting DSH.

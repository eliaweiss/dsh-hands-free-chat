# dsh-hands-free-chat

Talk with a DeepSeek Harness (DSH) chat while it works.

Press the sound-wave button beside Send. You speak and a voice answers out loud. When you ask for
work, it sends your request to the chat as a normal message, keeps talking with you while the
chat works, and tells you the outcome when it finishes. All the work and its results are written in the
chat, exactly as if you had typed.

- **Both at once.** The voice listens while it speaks, and stays live while a task runs.
- **Add to running work.** "Also make it blue" joins the task that is already running.
- **Stop by voice.** Saying only "stop" (also in Portuguese or Hebrew) cancels the running task.
- **Move around.** The call stays with its chat when you open another one.
- **Approvals stay on screen.** The voice tells you when the chat needs a permission or an
  answer, but never gives one for you.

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

- GPT-Live costs about $0.05 a minute for as long as the call is open, including silence. The
  call bar shows the running total, and a call with nothing running hangs up after 10 quiet minutes. The
  chat's own model is billed as usual.
- During a call, your microphone audio goes to OpenAI through Vercel. So do the last 10 messages
  of the chat (shortened), short progress notes, and the text of its answers. Code blocks are
  left out. Sessions ask OpenAI not to store them (`store: false`).

## How it works

| File | Role |
| --- | --- |
| `client.js` | The call: microphone and speaker, the GPT-Live connection, handoffs to the chat, the call bar. |
| `index.js` | Host routes under `/hands-free-chat/api`. Keeps the key, gets a single-use token per call, follows the chat's session log. |
| `session-feed.js` | Turns session log events into "started", "doing X", "needs you" and "finished". |

GPT-Live (`openai/gpt-live-1.2`) decides when something is work and raises
`session.delegation.created`. That event has no words in it, so the plugin waits for the
transcript to settle and sends what you said since the last handoff. A busy chat is steered; an idle one gets a new
turn. Results return as `session.commentary.append` (spoken) and progress as
`session.thinking.append` (known, not spoken).

## Develop

No build step. `npm run check` checks syntax and `npm test` runs the tests. To run against a fake
gateway, set `DSH_HANDS_FREE_GATEWAY` to its address before starting DSH.

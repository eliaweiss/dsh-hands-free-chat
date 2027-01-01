# Changelog

## 0.6.2

- The call pauses after 10 quiet seconds instead of 20.
- A shorter wait after a pause: a token is kept ready, the new connection gets the conversation at its start, and
  silence recorded while it connects is not sent. The call log shows how long each step took.

## 0.6.1

- Fixed: the call never paused if the voice streams silence between replies, because that counted as speaking.
- A pause is easy to see: the call bar counts down to it, then shows a large "Paused" with a coloured border and
  says that nothing is charged. The call button shows the pause sign. If something holds a pause up, the bar says what.
- Every call is logged step by step in `~/.dsh/logs/hands-free-calls.jsonl`: what was said, pauses, what woke it,
  how long the first reply took, and every 5 seconds how the call stands.
- The plugin waits for the service to confirm that a connection is closed.
- Options shows the version.

## 0.6.0

- Long silences no longer cost anything. 20 seconds after the voice has finished its reply, if nobody speaks, the
  voice connection closes and the call bar says "Paused", even while work is running. Start talking and it connects again; what you say meanwhile is kept and sent.
- It reconnects by itself to give you the result when the chat, a subagent or a lookup finishes, when one of
  them needs you, or when a timer is due.
- Steady noise and short knocks do not wake it. After a false alarm it takes a louder sound. **Resume** always works.
- The cost in the call bar counts only connected time.
- A call with nothing running now ends after a quiet hour instead of 10 minutes.
- The pause can be turned off under **Options**. The connection then stays open and costs money in silence, and
  the call ends after 10 quiet minutes as before.

## 0.5.0

- During a call the chat shows no question cards. It writes the question and its options in the chat, the
  voice asks you, and you answer by speaking. A card already on screen is taken down when a call starts.
  Permissions and plans still need your tap. Without a call, cards work as before.
- The end of a long message, where its question usually is, is no longer cut off when your answer is phrased.

## 0.4.1

- Fixed: what you answer on screen to a question or a plan now reaches the voice, and is known when your next
  request is phrased.

## 0.4.0

- The chat gets only the request, phrased after both transcriptions were checked. Transcripts are no longer
  sent. The request says what you wanted at the end of the conversation, without the discussion.
- A request in another language than the one you spoke is written again, or not sent at all.
- If no request can be written, the voice tells you; nothing is sent unphrased.
- The call bar warns when Harness still runs an older version of the plugin.

## 0.3.0

- A second model, Gemini Transcribe Live 1, transcribes everything you say, and knows the names used in the
  chat. GPT-Live gets its version as a hint whenever the two differ.
- Before a request is sent, both transcriptions are completed and compared. If they disagree about what to
  do, the voice asks you and sends nothing until you answer.
- Requests stay close to what you said: same language, nothing added, a check stays a check, and a
  correction replaces the earlier request.
- Options has a field for names and terms you use.

## 0.2.1

- Fixed: the first seconds of a call were lost. What you say while the call connects is kept and sent.
- Connecting is easier to see, and a short beep tells you when you are connected.
- Connecting is faster: its steps run side by side, and the first starts when the pointer reaches the button.

## 0.2.0

- Requests are written up by a small text model, which fixes misheard words. Your own words go along
  underneath.
- Ask for a subagent and it runs beside the chat. Several can run at once; correct or stop each by voice.
- The voice can look things up on the web, read a public page and set timers by itself.

## 0.1.0

- First version: full-duplex voice calls with a chat through GPT-Live 1.2 on Vercel AI Gateway.

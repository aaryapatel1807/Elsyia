# Live Voice Conversation — Manual Test (Windows laptop)

Live real-time voice conversation in Elysia: open the overlay and just
talk — no holding a button. The mic stays open, silence ends your turn,
Elysia answers out loud, and you can talk over her to interrupt.

> This cannot be tested on the Muse VM (no mic, speakers, GUI or
> Ollama there). The automated tests cover the pipeline pieces (VAD,
> TTS chunking, barge-in, streaming handoff, WebSocket); this script is
> the first real end-to-end run. Expect rough edges — report what you
> see and it gets fixed.

## Do this first (one time)

1. **Download a model.** Ollama on the laptop currently has NO models.
   Open a terminal and run:
   ```
   ollama pull qwen2.5:1.5b
   ```
   (about 1 GB). This is the small, fast model chosen for voice. Do not
   use a big model (7b+) for live conversation — it answers too slowly.
2. **Keep port 8000 free.** The Elysia backend runs on port 8000. If
   something else uses it, close it first.
3. **(Optional, faster answers) Set up the free cloud brain.** Without
   it, the local model answers — slower but free and offline. With it,
   replies come from NVIDIA's free Nemotron model, which is much faster.
   - Go to https://build.nvidia.com and create a free account (no
     credit card, about 2 minutes).
   - Click your profile → API Keys → Create API Key. It starts with
     `nvapi-`. Copy it.
   - In Elysia's `backend/.env`, add:
     ```
     NVIDIA_API_KEY=nvapi-your-key-here
     ```
     Never commit this key or paste it anywhere public. If the key is
     missing, live conversation silently falls back to the local model
     and the overlay says so ("Brain: local Ollama").
   - The free tier allows about 40 requests a minute and up to 10,000
     a day — far more than one person talking. Trial terms say
     development/testing only, not production use.

## Which brain answers (fallback chain)

The overlay's live panel shows the brain, e.g. "Brain: Nemotron cloud
(free) → Gemini (free) → local Ollama". That is the order Elysia tries
if a brain fails *before* it starts replying:

1. **Nemotron** (if `NVIDIA_API_KEY` is set) — model
   `nvidia/nemotron-3.5-lightning-30b-a3b`, built for speed. If that
   model id is not available on your NVIDIA account, Elysia retries
   once with the Nemotron Nano model (`nvidia/nemotron-nano-9b-v2`)
   and sticks with Nano afterwards.
2. **Gemini free tier** (`gemini-2.0-flash`, needs `GOOGLE_API_KEY`) —
   used if Nemotron is unreachable or rate-limited. On a 429 Elysia
   waits 1 second and steps down instead of hammering the free tier.
3. **Local Ollama** (`qwen2.5:1.5b`) — the offline fallback. If Ollama
   has no model, the turn says the local model isn't reachable.

A brain is never switched mid-sentence — if Nemotron dies halfway
through a reply, that reply fails rather than changing voice halfway.
4. **Microphone permission.** Windows Settings → Privacy & security →
   Microphone → allow the Elysia app. Use a headset if you have one —
   it stops Elysia's own voice from being picked up by the mic.

## Start Elysia

1. Start the backend (from the `elsyia` repo folder):
   ```
   cd backend
   uv run uvicorn app.main:app --port 8000
   ```
   Wait for the "Application startup complete" line.
2. Start the Electron app as usual (`npm run dev` in `frontend`, or the
   built app).
3. Press **Ctrl+Shift+J** to open the overlay.

## Test 1 — basic conversation (English)

1. Click **"Start live conversation — mic stays open, just talk"**.
2. Say: **"Hello, what time is it?"**
3. Expected: the overlay shows your words as the transcript, then
   Elysia answers out loud with the time. The status line reads
   "Live — listening" again afterwards.
4. Ask a follow-up without pressing anything: **"And what day is it?"**
   Expected: she answers using the conversation (no need to repeat
   anything). This is session memory working.

## Test 2 — Hindi

1. Say: **"Namaste, aaj ka mausam kaisa hai?"**
   (or anything in Hindi/Hinglish)
2. Expected: she transcribes it and answers — in Hindi, Hinglish, or
   English. Language is auto-detected; she may answer in English even
   if you spoke Hindi. That is fine for now.
3. Try a mixed sentence: **"Mujhe ek timer set karo, five minutes ka."**

## Test 3 — interrupt her (barge-in)

1. Ask something that takes a long answer: **"Tell me a long story
   about a robot."**
2. While she is still speaking, say loudly: **"Stop, stop — tell me a
   joke instead."**
3. Expected: she stops mid-sentence, listens, then tells a joke.
   If she keeps talking over you, note it — barge-in needs tuning.

## Test 4 — silence ends the turn

1. Say half a sentence, pause for about 2 seconds, then finish it:
   **"What is the capital of…"** (pause) **"France?"**
2. Expected: the pause may end the turn early and she answers the
   half-question. That is the silence timeout (0.9 s) doing its job —
   it is tuned for normal pauses, not dramatic ones.

## Test 5 — stop the call, fallback still works

1. Press **Esc** once: the live call stops, the overlay stays open.
2. Press **Esc** again: the overlay closes.
3. Press **Ctrl+Shift+J**, then hold **Space** and talk: the old
   push-to-talk mode still works exactly as before.
4. Press **Esc** to close.

## Test 6 — fallback chain (optional, needs both keys)

Only if you set both `NVIDIA_API_KEY` and `GOOGLE_API_KEY`:

1. In `backend/.env`, temporarily set `NVIDIA_API_KEY=nvapi-bogus-key`
   and restart the backend.
2. Start a live conversation and ask anything.
3. Expected: the answer still arrives (from Gemini, then local Ollama
   if Gemini is also missing). The backend terminal shows a log line
   like "Live LLM provider nemotron failed before replying … trying
   next brain". Nothing crashes and the call continues.
4. Put your real key back and restart the backend.

## If something goes wrong

| Symptom | Likely cause / fix |
|---|---|
| "Live conversation failed to start" | Backend not running on port 8000, or the app cannot reach it. Check the backend terminal. |
| Clicking Start does nothing / mic error | Microphone permission (step 4 above), or another app is using the mic. |
| She never hears you | Mic is muted, wrong mic selected in Windows, or the mic is too far. Check Windows sound settings → Input. |
| She transcribes the wrong words | Whisper `tiny` model is small and fast, not the most accurate. Louder/clearer speech helps; noisy rooms hurt. |
| Answers are slow (10–30 s) | Local `qwen2.5:1.5b` on CPU is slow — this is expected. Set the free NVIDIA key (step 3) for fast cloud answers, or wait for the model to warm up (first answer is slowest). |
| She keeps answering in English to Hindi | Auto-detect picked English. Known limitation; say the first words clearly in Hindi. |
| She talks over you / barge-in fails | Mic is picking up her voice from speakers — use a headset. If it still fails, note it for tuning. |
| Overlay shows an error after a turn | Copy the exact error text from the overlay and the backend terminal. |

## Expected latency (honest numbers)

- **Local model (no NVIDIA key):** first reply 5–30 s on a laptop CPU,
  then a few seconds per sentence. Slower than a cloud assistant, but
  free and private. The first sentence starts speaking while the rest
  is still being written, so it *feels* faster than the total time.
- **With the free NVIDIA key:** replies start in about 1–3 s — close
  to a normal voice assistant.
- Whisper transcription adds about 1 s per turn. Piper speech is
  near-instant for the first sentence.

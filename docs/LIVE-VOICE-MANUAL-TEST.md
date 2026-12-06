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
   - Create a free account at https://build.nvidia.com (no credit card).
   - Create an API key there (it starts with `nvapi-`).
   - In Elysia's `backend/.env`, add:
     ```
     NVIDIA_API_KEY=nvapi-your-key-here
     ```
     Never commit this key or paste it anywhere public. If the key is
     missing, live conversation silently falls back to the local model.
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

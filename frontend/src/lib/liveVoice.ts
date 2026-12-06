/**
 * Live voice conversation — the frontend half of the continuous call.
 *
 * One WebSocket to the backend (`/api/v1/voice/live`):
 *   - mic audio is downsampled to 16 kHz mono PCM16 and streamed up
 *   - the server's VAD ends each turn, Whisper transcribes it, the LLM
 *     replies token-by-token into chunked Piper TTS, and each WAV chunk
 *     arrives as a binary WebSocket message, played in order
 *   - talking while Elysia speaks barges in: the client watches mic
 *     energy and sends a `barge_in` message (the server's own VAD does
 *     the same), which cancels the reply and clears the playback queue
 *
 * The overlay owns the session: start it from the Live toggle, stop it
 * with the same toggle or Esc. Nothing here touches the turn-based
 * push-to-talk flow in voice.ts — that stays as the fallback.
 */

import { apiBase } from "./api";
import { AudioQueue } from "./voice";

export type LiveStatus = "idle" | "listening" | "thinking" | "speaking";

export interface LiveVoiceEvents {
  /** A turn was transcribed (Hindi/English auto-detected server-side). */
  onTranscript?: (text: string) => void;
  /** Incremental reply text, as tokens stream in. */
  onReplyToken?: (text: string) => void;
  /** A reply finished (full text). */
  onReplyDone?: (reply: string) => void;
  onStatus?: (status: LiveStatus) => void;
  onError?: (message: string) => void;
  /** The server heard the user start talking. */
  onSpeechStarted?: () => void;
}

interface LiveConfig {
  sample_rate: number;
  provider: string | null;
  /** Fallback order if a brain fails before replying, e.g. Nemotron → Gemini → Ollama. */
  brain_chain: string[];
  nemotron_configured: boolean;
  stt_auto_detect: boolean;
}

/** RMS above this (float samples, -1..1) counts as the user speaking. */
const BARGE_IN_RMS = 0.02;
/** Sustained speech before we interrupt Elysia (ScriptProcessor buffers). */
const BARGE_IN_BUFFERS = 4;

export class LiveVoiceSession {
  private events: LiveVoiceEvents;
  private ws: WebSocket | null = null;
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private queue = new AudioQueue();
  private replyText = "";
  private status: LiveStatus = "idle";
  private bargeInBuffers = 0;
  private stopped = false;
  private started = false;

  constructor(events: LiveVoiceEvents) {
    this.events = events;
    this.queue.onComplete = () => {
      if (!this.stopped) this.setStatus("listening");
    };
  }

  /** Open the WebSocket and the mic. Throws on failure. */
  async start(): Promise<LiveConfig> {
    const config = (await fetch(`${apiBase()}/voice/live/config`).then((r) => {
      if (!r.ok) throw new Error(`Live voice unavailable: ${r.status}`);
      return r.json();
    })) as LiveConfig;

    const wsBase = apiBase().replace(/^http/, "ws");
    const ws = new WebSocket(`${wsBase}/voice/live`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("Could not reach the live voice channel."));
    });
    if (this.stopped) return config;

    ws.onmessage = (e) => this.handleMessage(e.data);
    ws.onclose = () => {
      if (!this.stopped) this.events.onError?.("Live conversation ended unexpectedly.");
    };
    ws.send(JSON.stringify({ type: "start" }));

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
    this.startCapture(config.sample_rate);
    this.started = true;
    this.setStatus("listening");
    return config;
  }

  /** End the call: close the socket, the mic and any queued speech. */
  stop(): void {
    this.stopped = true;
    try {
      this.ws?.send(JSON.stringify({ type: "end" }));
    } catch {
      // Socket already gone.
    }
    this.ws?.close();
    this.ws = null;
    this.processor?.disconnect();
    this.source?.disconnect();
    this.processor = null;
    this.source = null;
    void this.audioCtx?.close();
    this.audioCtx = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.queue.stop();
    this.setStatus("idle");
  }

  get isStarted(): boolean {
    return this.started && !this.stopped;
  }

  private setStatus(status: LiveStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.events.onStatus?.(status);
  }

  private handleMessage(data: string | ArrayBuffer): void {
    if (typeof data !== "string") {
      // A WAV chunk from the server — play it in order.
      const url = URL.createObjectURL(
        new Blob([data], { type: "audio/wav" })
      );
      this.setStatus("speaking");
      this.queue.enqueue(url);
      return;
    }
    let event: { type?: string; text?: string; reply?: string; state?: string };
    try {
      event = JSON.parse(data) as typeof event;
    } catch {
      return;
    }
    switch (event.type) {
      case "state":
        if (event.state === "listening") this.setStatus("listening");
        break;
      case "speech_started":
        this.events.onSpeechStarted?.();
        this.setStatus("thinking");
        break;
      case "transcript":
        this.replyText = "";
        this.events.onTranscript?.(event.text ?? "");
        break;
      case "token":
        this.replyText += event.text ?? "";
        this.events.onReplyToken?.(event.text ?? "");
        break;
      case "reply_done":
        this.events.onReplyDone?.(event.reply ?? this.replyText);
        this.setStatus("listening");
        break;
      case "no_speech":
        this.setStatus("listening");
        break;
      case "interrupted":
        this.queue.stop();
        this.setStatus("listening");
        break;
      case "error":
        this.events.onError?.(event.text ?? "Live conversation error.");
        break;
      default:
        break;
    }
  }

  /** Capture mic audio, downsample to the server's rate, stream PCM16. */
  private startCapture(targetRate: number): void {
    if (!this.stream) return;
    const Ctx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;
    const ctx = new Ctx();
    this.audioCtx = ctx;
    const inputRate = ctx.sampleRate;
    const ratio = Math.max(1, Math.round(inputRate / targetRate));
    this.source = ctx.createMediaStreamSource(this.stream);
    // ScriptProcessor is deprecated but is the simplest reliable path in
    // Electron/Chromium and needs no extra build step (no AudioWorklet).
    this.processor = ctx.createScriptProcessor(4096, 1, 1);
    this.processor.onaudioprocess = (e) => {
      if (this.stopped || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return;
      }
      const input = e.inputBuffer.getChannelData(0);
      this.watchBargeIn(input);
      const pcm = new Int16Array(Math.floor(input.length / ratio));
      for (let i = 0; i < pcm.length; i++) {
        // Average each group of input samples (gentler than decimation).
        let sum = 0;
        for (let j = 0; j < ratio; j++) sum += input[i * ratio + j] ?? 0;
        const sample = sum / ratio;
        pcm[i] = Math.max(-1, Math.min(1, sample)) * 32767;
      }
      this.ws.send(pcm.buffer);
    };
    this.source.connect(this.processor);
    this.processor.connect(ctx.destination);
  }

  /** Client-side barge-in: sustained mic energy while Elysia speaks. */
  private watchBargeIn(samples: Float32Array): void {
    let sumSq = 0;
    for (let i = 0; i < samples.length; i++) sumSq += samples[i] * samples[i];
    const rms = Math.sqrt(sumSq / samples.length);
    if (rms > BARGE_IN_RMS) {
      this.bargeInBuffers += 1;
    } else {
      this.bargeInBuffers = 0;
    }
    if (this.bargeInBuffers >= BARGE_IN_BUFFERS && this.status === "speaking") {
      this.bargeInBuffers = 0;
      this.queue.stop();
      try {
        this.ws?.send(JSON.stringify({ type: "barge_in" }));
      } catch {
        // Socket already gone.
      }
      this.setStatus("listening");
    }
  }
}

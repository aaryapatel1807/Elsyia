import { useCallback, useEffect, useRef, useState } from "react";
import { apiBase } from "@/lib/api";

/**
 * Elsyia Hands — talk, it clicks.
 * Screen-acting engine: Freefall (MIT), vendored in the backend and
 * driven through /api/v1/hands. Dry-run is the default: Elsyia plans
 * and shows every click it would make, and touches nothing. Live mode
 * is an explicit per-task opt-in with its own confirmation.
 */

interface HandsStatus {
  vendored: boolean;
  version?: string | null;
  planner?: string;
  current_task?: HandsTask | null;
}
interface HandsTask {
  id: string;
  text: string;
  mode: "dry-run" | "live";
  provider: string;
  status: "running" | "done" | "failed" | "stopped";
  exit_code?: number | null;
  log: string[];
}

interface Props {
  open: boolean;
  onClose: () => void;
  preset?: string;
}

export default function HandsPanel({ open, onClose, preset }: Props) {
  const [status, setStatus] = useState<HandsStatus | null>(null);
  const [text, setText] = useState("");
  const [live, setLive] = useState(false);
  const [liveConfirmed, setLiveConfirmed] = useState(false);
  const [task, setTask] = useState<HandsTask | null>(null);
  const [error, setError] = useState<string | null>(null);
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    if (preset) setText(preset);
    void fetch(`${apiBase()}/hands/status`)
      .then((r) => (r.ok ? r.json() : null))
      .then((s) => { if (s) { setStatus(s); if (s.current_task) setTask(s.current_task); } })
      .catch(() => setStatus(null));
  }, [open, preset]);

  useEffect(() => {
    if (!open || !task || task.status !== "running") return;
    const id = setInterval(() => {
      void fetch(`${apiBase()}/hands/task/${task.id}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((t) => { if (t) setTask(t); })
        .catch(() => undefined);
    }, 1500);
    return () => clearInterval(id);
  }, [open, task?.id, task?.status]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [task?.log.length]);

  const run = useCallback(async () => {
    setError(null);
    try {
      const res = await fetch(`${apiBase()}/hands/task`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: text.trim(), live }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.detail || `Hands failed to start (${res.status})`);
      setTask(body as HandsTask);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Hands failed to start");
    }
  }, [text, live]);

  const stop = useCallback(async () => {
    await fetch(`${apiBase()}/hands/stop`, { method: "POST" }).catch(() => undefined);
    if (task) {
      const t = await fetch(`${apiBase()}/hands/task/${task.id}`)
        .then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (t) setTask(t);
    }
  }, [task]);

  if (!open) return null;
  const running = task?.status === "running";
  const canRun = text.trim().length > 0 && !running && (!live || liveConfirmed);

  return (
    <aside className="fixed right-5 top-5 z-30 flex h-[calc(100vh-40px)] w-[min(460px,calc(100vw-40px))] flex-col overflow-hidden rounded-2xl border border-cyan-200/25 bg-slate-950/95 p-5 text-slate-100 shadow-2xl shadow-cyan-950/40 backdrop-blur-xl">
      <div className="flex items-start justify-between">
        <div>
          <h2 className="text-sm font-bold uppercase tracking-[0.22em] text-cyan-100">Elsyia Hands</h2>
          <p className="mt-1 text-xs text-cyan-100/60">
            Talk, it clicks. Powered by Freefall{status?.version ? ` v${status.version}` : ""} (MIT)
            {status?.planner ? ` · planner ${status.planner}` : ""}
          </p>
        </div>
        <button onClick={onClose} aria-label="Close Hands panel"
          className="rounded-lg border border-cyan-200/20 px-2.5 py-1 text-cyan-100/80 hover:bg-cyan-300/10">✕</button>
      </div>

      {status && !status.vendored && (
        <p className="mt-4 rounded-lg border border-red-300/30 bg-red-950/50 p-3 text-xs text-red-200">
          Hands engine not found in the backend (vendor/freefall missing).
        </p>
      )}
      {!status && (
        <p className="mt-4 rounded-lg border border-amber-300/30 bg-amber-950/40 p-3 text-xs text-amber-200">
          Backend offline — start Elsyia's backend, then Hands can plan and click.
        </p>
      )}

      <label className="mt-5 text-[10px] uppercase tracking-[0.22em] text-cyan-100/70">
        What should Elsyia do on screen?
      </label>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={3}
        placeholder="e.g. Open the Downloads folder and sort by date"
        className="mt-2 w-full resize-none rounded-xl border border-cyan-200/20 bg-slate-900/80 p-3 text-sm text-cyan-50 outline-none placeholder:text-cyan-100/35 focus:border-cyan-300/60"
      />

      <div className="mt-4 grid grid-cols-2 gap-2">
        <button onClick={() => setLive(false)}
          className={`rounded-xl border px-3 py-2.5 text-xs font-bold uppercase tracking-[0.14em] ${!live ? "border-cyan-300/70 bg-cyan-400/20 text-white" : "border-cyan-200/20 text-cyan-100/60 hover:bg-cyan-300/10"}`}>
          Dry-run · safe
        </button>
        <button onClick={() => setLive(true)}
          className={`rounded-xl border px-3 py-2.5 text-xs font-bold uppercase tracking-[0.14em] ${live ? "border-red-300/70 bg-red-500/25 text-white" : "border-cyan-200/20 text-cyan-100/60 hover:bg-cyan-300/10"}`}>
          Live · real clicks
        </button>
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-cyan-100/55">
        {live
          ? "Live mode moves your real mouse and keyboard. Esc twice or Emergency Stop halts it."
          : "Dry-run plans every step and shows where Elsyia would click. Nothing is touched."}
      </p>
      {live && (
        <label className="mt-2 flex cursor-pointer items-start gap-2 text-xs text-red-200/90">
          <input type="checkbox" checked={liveConfirmed} onChange={(e) => setLiveConfirmed(e.target.checked)} className="mt-0.5" />
          I understand Elsyia will click and type on my screen for real.
        </label>
      )}

      <div className="mt-4 flex gap-2">
        <button onClick={() => void run()} disabled={!canRun}
          className="flex-1 rounded-xl border border-cyan-300/60 bg-cyan-500/25 px-4 py-3 text-sm font-bold uppercase tracking-[0.16em] text-white shadow-[0_0_16px_rgba(47,201,255,0.35)] hover:bg-cyan-400/35 disabled:cursor-not-allowed disabled:opacity-40">
          {running ? "Working…" : live ? "Take control" : "Plan it (dry-run)"}
        </button>
        {running && (
          <button onClick={() => void stop()}
            className="rounded-xl border border-red-300/60 bg-red-600/80 px-4 py-3 text-sm font-bold uppercase tracking-[0.16em] text-white hover:bg-red-500">
            Stop
          </button>
        )}
      </div>
      {error && <p className="mt-3 text-xs text-red-300">{error}</p>}

      <div className="mt-5 flex items-center justify-between">
        <span className="text-[10px] uppercase tracking-[0.22em] text-cyan-100/70">Hands log</span>
        {task && (
          <span className={`text-[11px] font-bold uppercase tracking-[0.14em] ${task.status === "running" ? "text-cyan-300" : task.status === "done" ? "text-emerald-300" : "text-red-300"}`}>
            {task.mode} · {task.status}
          </span>
        )}
      </div>
      <div ref={logRef} className="mt-2 min-h-0 flex-1 overflow-y-auto rounded-xl border border-cyan-200/15 bg-black/50 p-3 font-mono text-[11px] leading-relaxed text-cyan-100/80">
        {task?.log.length
          ? task.log.map((line, i) => <div key={i} className="whitespace-pre-wrap break-words">{line}</div>)
          : <span className="text-cyan-100/40">No task yet. Describe one above — dry-run first, always.</span>}
      </div>
    </aside>
  );
}

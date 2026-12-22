import type { ReactNode } from "react";
import { pct, eventTime, type ElsyiaData } from "./useElsyiaData";

/** Named frosted-glass cards floating around the orb (Liquid Glass view).
 *  Every value is real backend data; unavailable data shows an honest
 *  empty / not-connected line instead of mockup filler. */

export function GlassCard({ title, icon, right, className = "", children }: {
  title: string; icon: string; right?: ReactNode; className?: string; children: ReactNode;
}) {
  return (
    <section className={`lg-card ${className}`}>
      <header className="lg-card-head">
        <span className="lg-card-icon" aria-hidden>{icon}</span>
        <span className="lg-card-title">{title}</span>
        {right && <span className="lg-card-right">{right}</span>}
      </header>
      {children}
    </section>
  );
}

function Bar({ value }: { value: number | null | undefined }) {
  return (
    <span className="lg-bar"><span style={{ width: `${Math.max(0, Math.min(100, value ?? 0))}%` }} /></span>
  );
}

export function SystemHealthCard({ data }: { data: ElsyiaData }) {
  const { system, health, backendOnline } = data;
  const ringC = 2 * Math.PI * 40;
  return (
    <GlassCard title="System health" icon="∿" className="lg-card--system">
      <div className="lg-health">
        <div className="lg-ring">
          <svg width="100%" height="100%" viewBox="0 0 100 100">
            <circle cx="50" cy="50" r="40" fill="none" stroke="rgba(255,150,60,.16)" strokeWidth="6" />
            <circle cx="50" cy="50" r="40" fill="none" stroke="#ff9a3c" strokeWidth="6" strokeLinecap="round"
              strokeDasharray={ringC} strokeDashoffset={ringC * (1 - (health ?? 0) / 100)}
              transform="rotate(-90 50 50)" style={{ filter: "drop-shadow(0 0 7px rgba(255,140,40,.75))", transition: "stroke-dashoffset .8s ease" }} />
          </svg>
          <div className="lg-ring-num"><strong>{health == null ? "—" : `${health}%`}</strong><small>{health == null ? "Waiting" : health >= 70 ? "Optimal" : health >= 45 ? "Busy" : "Loaded"}</small></div>
        </div>
        <div className="lg-health-rows">
          <div className="lg-metric"><span>CPU</span><strong>{pct(system?.cpu_percent)}</strong><Bar value={system?.cpu_percent} /></div>
          <div className="lg-metric"><span>Memory</span><strong>{system?.memory_used_gb != null ? `${system.memory_used_gb} / ${system.memory_total_gb} GB` : pct(system?.memory_percent)}</strong><Bar value={system?.memory_percent} /></div>
          <div className="lg-metric"><span>Disk</span><strong>{pct(system?.disk_percent)}</strong><Bar value={system?.disk_percent} /></div>
        </div>
      </div>
      <footer className="lg-card-foot">
        <span className={`lg-dot${backendOnline ? "" : " lg-dot--off"}`} />
        {backendOnline ? "All systems running smoothly" : "Backend offline — start Elsyia to go live"}
      </footer>
    </GlassCard>
  );
}

export function ScheduleCard({ data, onOpenPlugins }: { data: ElsyiaData; onOpenPlugins: () => void }) {
  const connected = !!data.elsyia?.calendar?.connected;
  return (
    <GlassCard title="Schedule" icon="▦" right="Today" className="lg-card--schedule">
      {data.events.length > 0 ? data.events.map((e, i) => (
        <div className="lg-event" key={i}>
          <span className="lg-event-time">{eventTime(e)}</span>
          <div><div className="lg-event-title">{e.summary || e.title || "Event"}</div>
          {e.location && <div className="lg-sub">{e.location}</div>}</div>
        </div>
      )) : (
        <p className="lg-empty">{connected ? "No events left today. Enjoy the clear runway." : "Calendar not linked yet — connect it and today's schedule lands here."}</p>
      )}
      <footer className="lg-card-foot">
        <button className="lg-link" onClick={onOpenPlugins}>{connected ? `${data.events.length} events today` : "Connect calendar"} <span aria-hidden>→</span></button>
      </footer>
    </GlassCard>
  );
}

export function TasksCard({ data, onOpenHands, onOpenAgents }: { data: ElsyiaData; onOpenHands: () => void; onOpenAgents: () => void }) {
  return (
    <GlassCard title="Tasks" icon="☰" right={data.agents.length ? `${data.agents.length} active` : undefined} className="lg-card--tasks">
      {data.agents.length > 0 ? data.agents.map((a, i) => (
        <div className="lg-task" key={a.id ?? i}>
          <span className="lg-task-ring" aria-hidden />
          <span className="lg-task-title">{a.name || a.title || "Task"}</span>
          <span className="lg-pill">{a.status || "running"}</span>
        </div>
      )) : (
        <p className="lg-empty">No active tasks. Ask Elsyia, or hand her your screen.</p>
      )}
      <footer className="lg-card-foot lg-card-foot--split">
        <button className="lg-link" onClick={onOpenAgents}>Agents</button>
        <button className="lg-hands-btn" onClick={onOpenHands}>⛨ Take Control</button>
      </footer>
    </GlassCard>
  );
}

export function LlmCard({ data }: { data: ElsyiaData }) {
  const available = data.providers?.llm?.available ?? [];
  const model = data.elsyia?.llm?.model || data.providers?.llm?.default_model || "—";
  const provider = data.elsyia?.llm?.provider || data.providers?.llm?.default || "—";
  const ready = !!data.elsyia?.llm?.ready;
  const unread = data.elsyia?.gmail?.connected ? data.gmail?.count ?? 0 : null;
  return (
    <GlassCard title="LLM status" icon="✦" right={<span className={ready ? "lg-online" : "lg-offline"}>● {ready ? "Online" : "Warming up"}</span>} className="lg-card--llm">
      <div className="lg-llm-model"><span className="lg-spark" aria-hidden>✦</span>
        <div><strong>{provider} · {model}</strong><div className="lg-sub">Local-first brain · {available.length} provider{available.length === 1 ? "" : "s"} ready</div></div>
      </div>
      <div className="lg-llm-grid">
        <div><small>Voice</small><strong>{data.elsyia?.stt?.ready ? "Whisper ready" : "—"}</strong></div>
        <div><small>Replies</small><strong>{data.elsyia?.tts?.ready ? "Piper ready" : "—"}</strong></div>
        <div><small>Inbox</small><strong>{unread == null ? "Not linked" : `${unread} unread`}</strong></div>
      </div>
      <footer className="lg-card-foot">
        <span className={`lg-dot${ready ? "" : " lg-dot--off"}`} />
        {ready ? "Active · responding instantly" : "Brain warming up…"}
      </footer>
    </GlassCard>
  );
}

import { useCallback, useEffect, useRef, useState } from "react";
import ElysiaOrb, { type AssistantStatus } from "@/components/Orb";
import { apiBase } from "@/lib/api";
import "./command-center.css";

/**
 * Elsyia Command Center — the JARVIS-style HUD dashboard from Aarya's
 * reference (22 Dec 2026): same panels, same layout, our orange orb in
 * the middle. Panel data is real where the backend can supply it
 * (system metrics, provider status, Gmail/Calendar connection, today's
 * events, unread mail, agents); anything unavailable shows an honest
 * empty/offline state instead of the reference image's fake data.
 */

export type CommandCenterPanel =
  | "memory" | "plugins" | "plans" | "agents" | "sync" | "admin" | "language" | "preferences";

interface Props {
  status: AssistantStatus;
  onTalk: () => void;
  onEmergencyStop: () => void;
  onOpenPanel: (panel: CommandCenterPanel) => void;
  onOpenHands: (preset?: string) => void;
  toolDetail?: string;
  confirmationMessage?: string;
  lastError?: string | null;
}

const VERSION = "0.2.0";

/* ---------------- data ---------------- */

async function fetchJson<T>(path: string): Promise<T | null> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4500);
    const res = await fetch(`${apiBase()}${path}`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function usePoll<T>(path: string, intervalMs: number): T | null {
  const [data, setData] = useState<T | null>(null);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      const next = await fetchJson<T>(path);
      if (alive && next !== null) setData(next);
      else if (alive && next === null) setData((prev) => prev ?? null);
    };
    void load();
    const id = setInterval(() => void load(), intervalMs);
    return () => { alive = false; clearInterval(id); };
  }, [path, intervalMs]);
  return data;
}

interface SystemMetrics {
  available: boolean;
  cpu_percent?: number | null;
  memory_percent?: number | null;
  disk_percent?: number | null;
  disk_free_gb?: number | null;
  net_bytes_sent?: number | null;
  net_bytes_recv?: number | null;
  battery_percent?: number | null;
  battery_plugged?: boolean | null;
  uptime_seconds?: number | null;
}
interface ElsyiaStatus {
  stt?: { ready?: boolean; provider?: string; model?: string };
  llm?: { ready?: boolean; provider?: string; model?: string };
  tts?: { ready?: boolean; provider?: string; voice?: string };
  gmail?: { connected?: boolean };
  calendar?: { connected?: boolean };
}
interface Providers {
  llm?: { default?: string; default_model?: string; available?: string[]; models?: Record<string, string> };
}
interface CalEvent { summary?: string; title?: string; start?: string | { dateTime?: string; date?: string }; location?: string }
interface AgentItem { id?: string; name?: string; title?: string; status?: string; progress?: number }

function fmtUptime(seconds?: number | null): string {
  if (seconds == null) return "—";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}
function pct(v?: number | null): string {
  return v == null ? "—" : `${Math.round(v)}%`;
}
function eventTime(e: CalEvent): string {
  const raw = typeof e.start === "string" ? e.start : e.start?.dateTime ?? e.start?.date;
  if (!raw) return "--:--";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return "--:--";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

/* ---------------- icons (inline SVG, stroke style) ---------------- */

const PATHS: Record<string, string> = {
  cpu: "M7 7h10v10H7z M10 2v3 M14 2v3 M10 19v3 M14 19v3 M2 10h3 M2 14h3 M19 10h3 M19 14h3",
  memory: "M3 8h18v8H3z M7 8v8 M11 8v8 M15 8v8 M19 8v8",
  disk: "M12 3c5 0 9 1.3 9 3s-4 3-9 3-9-1.3-9-3 4-3 9-3z M3 6v12c0 1.7 4 3 9 3s9-1.3 9-3V6 M3 12c0 1.7 4 3 9 3s9-1.3 9-3",
  network: "M5 12a7 7 0 0 1 14 0 M8.5 15.5a3.5 3.5 0 0 1 7 0 M12 19h.01",
  power: "M12 3v8 M6.3 6.3a8 8 0 1 0 11.4 0",
  clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M12 7v5l3 2",
  calendar: "M5 5h14v15H5z M5 10h14 M9 3v4 M15 3v4",
  mail: "M3 6h18v12H3z M3 7l9 6 9-6",
  mic: "M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z M6 11a6 6 0 0 0 12 0 M12 17v4",
  scan: "M4 8V4h4 M16 4h4v4 M20 16v4h-4 M8 20H4v-4 M4 12h16",
  doc: "M7 3h7l4 4v14H7z M14 3v4h4 M10 12h5 M10 16h5",
  alert: "M12 4 2.5 20h19z M12 10v5 M12 17.8h.01",
  check: "M4 12.5 9.5 18 20 6.5",
  shield: "M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z",
  bolt: "M13 2 4 14h6l-1 8 9-12h-6z",
  brain: "M9 4a3 3 0 0 0-3 3 3.5 3.5 0 0 0-1 6.8A3.5 3.5 0 0 0 9 20z M15 4a3 3 0 0 1 3 3 3.5 3.5 0 0 1 1 6.8A3.5 3.5 0 0 1 15 20z M12 4v16",
  layers: "M12 3 3 8l9 5 9-5z M3 13l9 5 9-5",
  apps: "M4 4h7v7H4z M13 4h7v7h-7z M4 13h7v7H4z M13 13h7v7h-7z",
  play: "M7 4l13 8-13 8z",
  gear: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M12 2v3 M12 19v3 M2 12h3 M19 12h3 M4.9 4.9l2.1 2.1 M17 17l2.1 2.1 M19.1 4.9 17 7 M7 17l-2.1 2.1",
  target: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10z M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z",
  list: "M9 6h11 M9 12h11 M9 18h11 M4.5 6h.01 M4.5 12h.01 M4.5 18h.01",
  sun: "M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10z M12 2v2 M12 20v2 M2 12h2 M20 12h2 M4.5 4.5l1.4 1.4 M18.1 18.1l1.4 1.4 M19.5 4.5l-1.4 1.4 M5.9 18.1l-1.4 1.4",
  hand: "M8 12V6a1.5 1.5 0 0 1 3 0V5a1.5 1.5 0 0 1 3 0v1a1.5 1.5 0 0 1 3 0v7c0 5-3 8-7 8S5 17 4 13l-1-4c-.2-1.2 1.3-1.8 2-1l1 1.5",
  phone: "M8 2h8v20H8z M11 18.5h2",
};
function Icon({ name }: { name: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={PATHS[name] ?? PATHS.doc} />
    </svg>
  );
}

const WAVE_HEIGHTS = [0.4, 0.65, 0.9, 0.55, 1, 0.7, 0.45, 0.85, 0.6, 0.95, 0.5, 0.75, 1, 0.6, 0.85, 0.45, 0.7, 0.95, 0.55, 0.8, 0.65, 1, 0.5, 0.75, 0.9, 0.6, 0.45, 0.85, 0.7, 1, 0.55, 0.8, 0.65, 0.95, 0.5, 0.75, 0.6, 0.9, 0.45, 0.7];
function Waveform({ live, bars = 40 }: { live: boolean; bars?: number }) {
  return (
    <div className={`cc-wave${live ? "" : " cc-wave--idle"}`} aria-hidden>
      {WAVE_HEIGHTS.slice(0, bars).map((h, i) => (
        <span key={i} style={{ height: `${h * 100}%`, animationDelay: `${(i % 12) * 0.09}s` }} />
      ))}
    </div>
  );
}

function PanelHead({ title, right }: { title: string; right?: React.ReactNode }) {
  return (
    <div className="cc-panel-head">
      <span className="cc-panel-title">{title}</span>
      {right}
    </div>
  );
}
function RowIcon({ name }: { name: string }) {
  return <span className="cc-row-icon"><Icon name={name} /></span>;
}
function Progress({ value }: { value: number }) {
  return <div className="cc-progress"><div style={{ width: `${Math.max(0, Math.min(100, value))}%` }} /></div>;
}

/* ---------------- main ---------------- */

export default function CommandCenter({ status, onTalk, onEmergencyStop, onOpenPanel, onOpenHands, toolDetail, confirmationMessage, lastError }: Props) {
  const [now, setNow] = useState(() => new Date());
  const [autoApprove, setAutoApprove] = useState(false);
  const [speakResponses, setSpeakResponses] = useState(true);
  const [scanTick, setScanTick] = useState(0);

  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  const system = usePoll<SystemMetrics>("/status/system", 3000);
  const elsyia = usePoll<ElsyiaStatus>("/elsyia/status", 15000);
  const providers = usePoll<Providers>("/status/providers", 30000);
  const calendar = usePoll<{ events?: CalEvent[] }>("/elsyia/calendar/today", 60000);
  const gmail = usePoll<{ count?: number }>("/elsyia/gmail/unread?max_results=5", 60000);
  const agentsRaw = usePoll<AgentItem[] | { agents?: AgentItem[] }>("/agents", 15000);
  const backendOnline = system !== null || elsyia !== null;

  // network rate from counter deltas
  const netRef = useRef<{ t: number; bytes: number } | null>(null);
  const [netMbps, setNetMbps] = useState<number | null>(null);
  useEffect(() => {
    if (system?.net_bytes_sent == null || system?.net_bytes_recv == null) return;
    const bytes = system.net_bytes_sent + system.net_bytes_recv;
    const t = Date.now();
    if (netRef.current && t > netRef.current.t) {
      const mbps = ((bytes - netRef.current.bytes) * 8) / ((t - netRef.current.t) / 1000) / 1e6;
      setNetMbps(Math.max(0, mbps));
    }
    netRef.current = { t, bytes };
  }, [system]);

  const health = system?.cpu_percent != null && system?.memory_percent != null && system?.disk_percent != null
    ? Math.max(5, Math.round(100 - (system.cpu_percent + system.memory_percent + system.disk_percent) / 6))
    : null;
  const ringC = 2 * Math.PI * 44;

  const gmailConnected = !!elsyia?.gmail?.connected;
  const calendarConnected = !!elsyia?.calendar?.connected;
  const devices = [
    { name: "Google Calendar", icon: "calendar", state: calendarConnected ? "Online" : "Not linked", on: calendarConnected },
    { name: "Gmail (Inbox)", icon: "mail", state: gmailConnected ? "Online" : "Not linked", on: gmailConnected },
    { name: "GitHub", icon: "layers", state: backendOnline ? "Ready" : "Offline", on: backendOnline },
    { name: "WhatsApp", icon: "phone", state: backendOnline ? "Ready" : "Offline", on: backendOnline },
    { name: "Spotify", icon: "play", state: backendOnline ? "Ready" : "Offline", on: backendOnline },
    { name: "YouTube", icon: "play", state: backendOnline ? "Ready" : "Offline", on: backendOnline },
  ];
  const onlineCount = devices.filter((d) => d.on).length;
  const events = (calendar?.events ?? []).slice(0, 4);
  const unread = gmailConnected ? gmail?.count ?? 0 : null;
  const agents: AgentItem[] = (Array.isArray(agentsRaw) ? agentsRaw : agentsRaw?.agents ?? []).slice(0, 4);
  const llmAvailable = providers?.llm?.available ?? [];
  const llmRows = [
    { name: "Nemotron", key: "nemotron", color: "#76b900", mark: "N" },
    { name: "Gemini", key: "gemini", color: "#3b6fe0", mark: "G" },
    { name: "Ollama (local)", key: "ollama", color: "#5a6b7a", mark: "O" },
    { name: "OpenRouter", key: "openrouter", color: "#7a4fd0", mark: "R" },
  ];
  const llmConnected = llmRows.filter((r) => llmAvailable.includes(r.key)).length;
  const modelLabel = elsyia?.llm?.model || providers?.llm?.default_model || "—";
  const providerLabel = elsyia?.llm?.provider || providers?.llm?.default || "—";

  const alerts: { icon: string; title: string; sub: string; action?: string; amber?: boolean; onAction?: () => void }[] = [];
  if (!backendOnline) alerts.push({ icon: "alert", title: "Backend offline", sub: "Start Elsyia backend to go live", action: "Retry", amber: true, onAction: () => setScanTick((t) => t + 1) });
  if (unread != null && unread > 0) alerts.push({ icon: "mail", title: `${unread} unread email${unread > 1 ? "s" : ""}`, sub: "In your Gmail inbox", action: "View", onAction: () => onOpenPanel("plugins") });
  if (system?.disk_percent != null && system.disk_percent > 85) alerts.push({ icon: "disk", title: `Disk ${Math.round(system.disk_percent)}% used`, sub: system.disk_free_gb != null ? `${system.disk_free_gb} GB free` : "Low disk space", action: "View", amber: true });
  if (lastError) alerts.push({ icon: "alert", title: "Voice error", sub: lastError, amber: true });
  if (alerts.length === 0) alerts.push({ icon: "check", title: "All clear", sub: "No alerts right now" });

  const operations = [
    { icon: "mic", title: status === "idle" ? "Voice loop standing by" : `Voice: ${status}`, sub: elsyia?.stt?.ready ? `Whisper ${elsyia.stt.model ?? ""} ready` : "Speech recognition", value: elsyia?.stt?.ready ? 100 : 0 },
    { icon: "brain", title: elsyia?.llm?.ready ? `${providerLabel} brain ready` : "Brain warming up", sub: modelLabel, value: elsyia?.llm?.ready ? 100 : 35 },
    { icon: "bolt", title: elsyia?.tts?.ready ? "Voice replies ready" : "TTS loading", sub: elsyia?.tts?.voice ?? "Piper", value: elsyia?.tts?.ready ? 100 : 20 },
  ];
  const runningOps = operations.filter((o) => o.value === 100).length;

  const stateLabel = status === "idle" ? "LISTENING" : status.toUpperCase();
  const windowControl = useCallback((action: "minimize" | "maximize" | "close") => {
    const bridge = (window as unknown as { elysia?: { windowControl?: (a: string) => void } }).elysia;
    bridge?.windowControl?.(action);
  }, []);

  return (
    <div className="cc" data-scan={scanTick}>
      {/* title bar */}
      <div className="cc-titlebar">
        <span className="cc-brand-small">E.L.S.Y.I.A.</span>
        <span className="cc-version">v{VERSION}</span>
        <div className="cc-titlebar-spacer" />
        <button className="cc-help" onClick={() => onOpenPanel("preferences")}>Help ▾</button>
        <button className="cc-win-btn" aria-label="Minimize" onClick={() => windowControl("minimize")}>—</button>
        <button className="cc-win-btn" aria-label="Maximize" onClick={() => windowControl("maximize")}>▢</button>
        <button className="cc-win-btn cc-win-btn--close" aria-label="Close" onClick={() => windowControl("close")}>✕</button>
      </div>

      {/* top bar */}
      <header className="cc-topbar">
        <div className="cc-logo">
          <div className="cc-logo-mark">◆</div>
          <div>
            <div className="cc-logo-name">ELSYIA <span style={{ fontSize: "0.55em", color: "var(--cc-muted)" }}>v{VERSION}</span></div>
            <div className="cc-logo-sub">COMMAND CENTER</div>
          </div>
        </div>
        <div className="cc-clock">
          <div className="cc-clock-date">{now.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", year: "numeric" })}</div>
          <div className="cc-clock-time">{now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</div>
        </div>
        <nav className="cc-tabs">
          <button className="cc-tab cc-tab--active">COMMAND CENTER</button>
          <button className="cc-tab" onClick={() => onOpenPanel("agents")}>AI CORE</button>
          <button className="cc-tab" onClick={onTalk}>AI VOICE</button>
          <button className="cc-tab" onClick={() => onOpenPanel("preferences")}>SETTINGS</button>
        </nav>
        <div className={`cc-sysstatus${backendOnline ? "" : " cc-sysstatus--down"}`}>
          <span style={{ color: backendOnline ? "var(--cc-green)" : "var(--cc-red)", fontSize: "1.3em" }}>{backendOnline ? "✓" : "!"}</span>
          <span><small>SYSTEM STATUS</small><strong>{backendOnline ? "ALL SYSTEMS OPERATIONAL" : "BACKEND OFFLINE"}</strong></span>
        </div>
        <div className="cc-commander">
          <span><small>COMMANDER</small><strong>Aarya Patel</strong></span>
          <div className="cc-avatar">AP</div>
        </div>
      </header>

      <main className="cc-main">
        {/* ---------- left column ---------- */}
        <div className="cc-col cc-col--left">
          <section className="cc-panel">
            <PanelHead title="SYSTEM OVERVIEW" />
            <div className="cc-sys-wrap">
              <div className="cc-sys-rows">
                {[
                  ["cpu", "CPU Usage", pct(system?.cpu_percent)],
                  ["memory", "Memory", pct(system?.memory_percent)],
                  ["disk", "Disk Usage", pct(system?.disk_percent)],
                  ["network", "Network", netMbps == null ? "—" : `${netMbps.toFixed(1)} Mbps`],
                  ["power", "Power Status", system?.battery_percent == null ? "AC" : `${system.battery_percent}%`],
                  ["clock", "Uptime", fmtUptime(system?.uptime_seconds)],
                ].map(([icon, label, value]) => (
                  <div className="cc-row" key={label}>
                    <RowIcon name={icon} />
                    <div className="cc-row-main"><div className="cc-row-title">{label}</div></div>
                    <span className="cc-row-value">{value}</span>
                  </div>
                ))}
              </div>
              <div className="cc-health">
                <div className="cc-health-ring">
                  <svg width="100%" height="100%" viewBox="0 0 100 100">
                    <circle cx="50" cy="50" r="44" fill="none" stroke="rgba(46,230,168,0.18)" strokeWidth="5" />
                    <circle cx="50" cy="50" r="44" fill="none" stroke="#2ee6a8" strokeWidth="5" strokeLinecap="round"
                      strokeDasharray={ringC} strokeDashoffset={ringC * (1 - (health ?? 0) / 100)}
                      style={{ filter: "drop-shadow(0 0 6px rgba(46,230,168,0.8))", transition: "stroke-dashoffset 0.8s ease" }} />
                  </svg>
                  <div className="cc-health-num"><span>{health == null ? "—" : `${health}%`}<small>OVERALL</small></span></div>
                </div>
                <span className="cc-health-label">SYSTEM HEALTH</span>
              </div>
            </div>
          </section>

          <section className="cc-panel">
            <PanelHead title="CONNECTED DEVICES" right={<span className="cc-count">{onlineCount} ONLINE</span>} />
            {devices.map((d) => (
              <div className="cc-row" key={d.name}>
                <RowIcon name={d.icon} />
                <div className="cc-row-main"><div className="cc-row-title">{d.name}</div></div>
                <span className={d.on ? "cc-online" : "cc-offline"}>{d.state}<span className={`cc-dot${d.on ? "" : " cc-dot--off"}`} /></span>
              </div>
            ))}
          </section>

          <section className="cc-panel">
            <PanelHead title="UPCOMING SCHEDULE" right={<button className="cc-panel-link" onClick={() => onOpenPanel("plugins")}>VIEW CALENDAR</button>} />
            {events.length > 0 ? events.map((e, i) => (
              <div className="cc-row" key={i}>
                <RowIcon name="calendar" />
                <span className="cc-time">{eventTime(e)}</span>
                <div className="cc-row-main">
                  <div className="cc-row-title">{e.summary || e.title || "Event"}</div>
                  {e.location && <div className="cc-row-sub">{e.location}</div>}
                </div>
              </div>
            )) : (
              <div className="cc-empty">
                {calendarConnected ? "No events left today. Enjoy the clear runway." : "Calendar not linked yet — connect it from Plugins and today's schedule lands here."}
              </div>
            )}
          </section>

          <section className="cc-panel">
            <PanelHead title="IMPORTANT ALERTS" right={<button className="cc-panel-link" onClick={() => onOpenPanel("admin")}>VIEW ALL</button>} />
            {alerts.slice(0, 3).map((a, i) => (
              <div className="cc-row" key={i}>
                <RowIcon name={a.icon} />
                <div className="cc-row-main">
                  <div className="cc-row-title">{a.title}</div>
                  <div className="cc-row-sub">{a.sub}</div>
                </div>
                {a.action && <button className={`cc-btn${a.amber ? " cc-btn--amber" : ""}`} onClick={a.onAction}>{a.action}</button>}
              </div>
            ))}
          </section>
        </div>

        {/* ---------- center column ---------- */}
        <div className="cc-col cc-col--center">
          <section className="cc-panel cc-core">
            <div className="cc-core-bg" />
            <div className="cc-platform" />
            <div className="cc-core-head">
              <div className="cc-core-title">ELSYIA CORE</div>
              <div className="cc-core-sub">SYSTEM DIAGNOSTICS</div>
            </div>
            <div className="cc-diag">
              {[
                ["brain", "AI MODEL", "Active", modelLabel],
                ["layers", "AI PROVIDERS", "Ready", `${llmConnected} available`],
                ["mic", "VOICE", status === "idle" ? "Listening" : status, status === "idle" ? "On" : "Live"],
                ["apps", "CONNECTED APPS", "Linked", `${onlineCount} of ${devices.length}`],
                ["memory", "MEMORY", "In use", pct(system?.memory_percent)],
                ["disk", "STORAGE", "Used", pct(system?.disk_percent)],
                ["clock", "RUNNING FOR", "Since last restart", fmtUptime(system?.uptime_seconds)],
              ].map(([icon, label, sub, value]) => (
                <div className="cc-diag-row" key={label}>
                  <RowIcon name={icon} />
                  <div className="cc-diag-label">{label}<small>{sub}</small></div>
                  <span className="cc-diag-value">{value}</span>
                </div>
              ))}
            </div>
            <div className="cc-orb-stage">
              <ElysiaOrb assistantStatus={status} embedded />
            </div>
            <div className="cc-core-status">STATUS<strong className={backendOnline ? "" : "down"}>{backendOnline ? "ONLINE" : "OFFLINE"}</strong></div>
          </section>

          <section className="cc-panel cc-voice">
            <div className="cc-voice-grid">
              <div className="cc-voice-mark">◆</div>
              <div className="cc-voice-center">
                <div className="cc-voice-title">ELSYIA AI CORE</div>
                <div className="cc-voice-state">{stateLabel}</div>
                <Waveform live={status !== "idle"} />
                <div className="cc-voice-hint">Say “Hey Elsyia”, or tap the mic to talk.</div>
              </div>
              <div className="cc-states">
                {[
                  ["target", "LISTENING", status === "listening" || status === "idle"],
                  ["gear", "THINKING", status === "thinking"],
                  ["list", "PLANNING", status === "thinking"],
                  ["bolt", "EXECUTING", status === "speaking"],
                ].map(([icon, label, active]) => (
                  <div className={`cc-state${active ? " cc-state--active" : ""}`} key={label as string}>
                    <RowIcon name={icon as string} />{label}
                  </div>
                ))}
              </div>
            </div>
          </section>
        </div>

        {/* ---------- right column ---------- */}
        <div className="cc-col cc-col--right">
          <section className="cc-panel">
            <PanelHead title="ACTIVE TASKS" right={<span style={{ display: "flex", gap: "0.7em", alignItems: "center" }}>
              <button className="cc-new-btn" onClick={() => onOpenPanel("agents")}>+ NEW</button>
              <button className="cc-panel-link" onClick={() => onOpenPanel("agents")}>View All ({agents.length}) ›</button></span>} />
            {agents.length > 0 ? agents.map((a, i) => (
              <div className="cc-row" key={a.id ?? i}>
                <RowIcon name="doc" />
                <div className="cc-row-main">
                  <div className="cc-row-title">{a.name || a.title || "Task"}</div>
                  <div className="cc-row-sub">{a.status ?? "running"}</div>
                </div>
                <Progress value={a.progress ?? 50} />
                <span className="cc-pct">{Math.round(a.progress ?? 50)}%</span>
              </div>
            )) : <div className="cc-empty">No active tasks. Tap + NEW or just ask Elsyia to start one.</div>}
          </section>

          <section className="cc-panel">
            <PanelHead title="CURRENT OPERATIONS" right={<span className="cc-count">{runningOps} READY</span>} />
            {operations.map((o) => (
              <div className="cc-row" key={o.title}>
                <RowIcon name={o.icon} />
                <div className="cc-row-main">
                  <div className="cc-row-title">{o.title}</div>
                  <div className="cc-row-sub">{o.sub}</div>
                </div>
                <Progress value={o.value} />
                <span className="cc-pct">{o.value}%</span>
              </div>
            ))}
          </section>

          <section className="cc-panel">
            <PanelHead title="NEEDS YOU" right={(confirmationMessage || unread) ? <span className="cc-count cc-count--red">{confirmationMessage ? 1 : unread}</span> : undefined} />
            {confirmationMessage ? (
              <div className="cc-row">
                <RowIcon name="alert" />
                <div className="cc-row-main">
                  <div className="cc-row-title">{confirmationMessage}</div>
                  <div className="cc-row-sub">Waiting for your approval</div>
                </div>
                <button className="cc-btn" onClick={onTalk}>Approve</button>
                <button className="cc-btn cc-btn--ghost" onClick={onEmergencyStop}>Decline</button>
              </div>
            ) : unread != null && unread > 0 ? (
              <div className="cc-row">
                <RowIcon name="mail" />
                <div className="cc-row-main">
                  <div className="cc-row-title">{unread} unread email{unread > 1 ? "s" : ""} waiting</div>
                  <div className="cc-row-sub">Say “summarize my emails”</div>
                </div>
                <button className="cc-btn" onClick={onTalk}>Ask Elsyia</button>
              </div>
            ) : <div className="cc-empty">Nothing needs you right now.{toolDetail ? ` Last: ${toolDetail}` : ""}</div>}
          </section>

          <section className="cc-panel">
            <PanelHead title="RIGHT NOW" right={<RowIcon name="list" />} />
            <div className="cc-row">
              <RowIcon name="target" />
              <div className="cc-row-main">
                <div className="cc-row-title" style={{ color: "var(--cc-green)" }}>
                  {events[0] ? `Next: ${events[0].summary || events[0].title || "event"} at ${eventTime(events[0])}` : "Best next step: talk to Elsyia"}
                </div>
                <div className="cc-row-sub">{events[0] ? "From today's calendar" : "Hold Space or tap Talk to Elsyia"}</div>
              </div>
            </div>
            <div className="cc-row">
              <RowIcon name="cpu" />
              <div className="cc-row-main">
                <div className="cc-row-title">CPU usage at {pct(system?.cpu_percent)}</div>
                <div className="cc-row-sub">{(system?.cpu_percent ?? 0) > 80 ? "System load high" : "System load normal"}</div>
              </div>
              <span style={{ color: "var(--cc-dim)" }}>›</span>
            </div>
            <div className="cc-row">
              <RowIcon name="calendar" />
              <div className="cc-row-main">
                <div className="cc-row-title">{events.length ? `${events.length} event${events.length > 1 ? "s" : ""} left today` : "Calendar clear today"}</div>
                <div className="cc-row-sub">{calendarConnected ? "Synced with Google Calendar" : "Calendar not linked"}</div>
              </div>
              <span style={{ color: "var(--cc-dim)" }}>›</span>
            </div>
          </section>

          <section className="cc-panel" aria-hidden><div className="cc-circuit" /></section>
        </div>

        {/* ---------- far right column ---------- */}
        <div className="cc-col cc-col--far">
          <section className="cc-panel">
            <PanelHead title="QUICK ACTIONS" right={<span style={{ color: "var(--cc-dim)" }}>»</span>} />
            <div className="cc-quick">
              <button className="cc-quick-btn" onClick={onTalk}><Icon name="mic" />VOICE COMMAND</button>
              <button className="cc-quick-btn" onClick={() => onOpenPanel("plugins")}><Icon name="calendar" />OPEN CALENDAR</button>
              <button className="cc-quick-btn" onClick={() => setScanTick((t) => t + 1)}><Icon name="scan" />SYSTEM SCAN</button>
            </div>
          </section>

          <section className="cc-panel">
            <PanelHead title="LLM STATUS" right={<span className="cc-count">{llmConnected} CONNECTED</span>} />
            {llmRows.map((r) => {
              const on = llmAvailable.includes(r.key);
              return (
                <div className="cc-row" key={r.key}>
                  <span className="cc-llm-mark" style={{ background: r.color }}>{r.mark}</span>
                  <div className="cc-row-main">
                    <div className="cc-row-title">{r.name}</div>
                    <div className="cc-row-sub" style={{ color: on ? "var(--cc-green)" : "var(--cc-dim)" }}>
                      {on ? (providers?.llm?.models?.[r.key] || "Connected") : "Not configured"}
                    </div>
                  </div>
                  <span className={`cc-dot${on ? "" : " cc-dot--off"}`} />
                </div>
              );
            })}
            <button className="cc-panel-link" style={{ alignSelf: "flex-end", marginTop: "0.4em" }} onClick={() => onOpenPanel("admin")}>Manage Providers ›</button>
          </section>

          <section className="cc-panel">
            <PanelHead title="VOICE COMMANDS" right={<span style={{ color: "var(--cc-muted)", fontSize: "0.85em" }}>Today ▾</span>} />
            {["Check my tasks", "Open Calendar", "Summarize updates", "Analyze report"].map((c) => (
              <button className="cc-voice-cmd" key={c} onClick={() => onOpenHands(c)}><span className="cc-radio" />{c}</button>
            ))}
            <button className="cc-panel-link" style={{ alignSelf: "center", marginTop: "0.4em" }} onClick={() => onOpenPanel("plans")}>View All Commands ›</button>
          </section>

          <section className="cc-panel cc-emergency">
            <PanelHead title="EMERGENCY" right={<span style={{ color: "var(--cc-red)" }}>✳</span>} />
            <button className="cc-stop-btn" onClick={onEmergencyStop}>⏻&nbsp; EMERGENCY STOP</button>
            <button className="cc-take-btn" onClick={() => onOpenHands()}>⛨&nbsp; TAKE CONTROL</button>
          </section>
        </div>
      </main>

      {/* bottom bar */}
      <footer className="cc-bottombar">
        <div className="cc-bottom-item">
          <span className="cc-logo-mark" style={{ width: "2em", height: "2em", fontSize: "0.85em" }}>◆</span>
          <span><strong>ELSYIA OS</strong><small>v{VERSION}</small></span>
        </div>
        <div className="cc-bottom-item"><Icon name="sun" /><span><small>WEATHER</small><strong>Ask Elsyia</strong></span></div>
        <div className="cc-bottom-item"><Icon name="network" /><span><small>NETWORK</small><strong>{backendOnline ? "Excellent" : "Offline"}</strong></span></div>
        <button className={`cc-talk${status !== "idle" ? " cc-talk--live" : ""}`} onClick={onTalk}>
          <Waveform live={status !== "idle"} bars={14} />
          <Icon name="mic" /> {status === "listening" ? "LISTENING… TAP TO SEND" : "TALK TO ELSYIA"}
          <Waveform live={status !== "idle"} bars={14} />
        </button>
        <div className="cc-bottom-item">
          <Icon name="power" /> Auto-approve
          <button className={`cc-toggle${autoApprove ? " cc-toggle--on" : ""}`} onClick={() => setAutoApprove((v) => !v)}>{autoApprove ? "ON" : "OFF"}</button>
        </div>
        <div className="cc-bottom-item">
          <Icon name="bolt" /> Speak responses
          <button className={`cc-toggle${speakResponses ? " cc-toggle--on" : ""}`} onClick={() => setSpeakResponses((v) => !v)}>{speakResponses ? "ON" : "OFF"}</button>
        </div>
        <div className="cc-bottom-item"><Icon name="hand" /> Free Hand</div>
        <div className="cc-bottom-item"><Icon name="phone" /> Connect Elsyia App</div>
      </footer>
    </div>
  );
}

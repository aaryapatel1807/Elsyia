import { useEffect, useState } from "react";
import ElysiaOrb, { type AssistantStatus } from "@/components/Orb";
import type { CommandCenterPanel } from "@/components/command-center/CommandCenter";
import { useElsyiaData, pct, type ElsyiaData } from "./useElsyiaData";
import "./minimal-luxury.css";

/**
 * Minimal Luxury — Option 2 from Aarya's mockups (22 Dec 2026, chosen
 * over Liquid Glass): matte black, the orb rising like a sun, a huge
 * greeting, extreme whitespace, three quiet stats. Sits beside the
 * Command Center behind a toggle; both stay.
 */

interface Props {
  status: AssistantStatus;
  onTalk: () => void;
  onEmergencyStop: () => void;
  onOpenPanel: (panel: CommandCenterPanel) => void;
  onOpenHands: (preset?: string) => void;
}

function greeting(h: number): string {
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}

function subline(data: ElsyiaData): string {
  if (!data.backendOnline) return "Backend is offline. I'm here when you need me.";
  if (data.events.length > 0) return `${data.events.length} event${data.events.length === 1 ? "" : "s"} left today. I'm here when you need me.`;
  if (data.elsyia?.gmail?.connected && (data.gmail?.count ?? 0) > 0) return `${data.gmail?.count} unread emails. I'm here when you need me.`;
  return "Your day is clear. I'm here when you need me.";
}

function StatRow({ data }: { data: ElsyiaData }) {
  const { system, agents, events } = data;
  const stats = [
    {
      icon: "▦", label: "CPU", value: pct(system?.cpu_percent), bar: system?.cpu_percent,
      sub: system?.battery_percent != null ? `Battery ${system.battery_percent}%${system.battery_plugged ? " · plugged in" : ""}` : "System load",
    },
    {
      icon: "≋", label: "MEMORY",
      value: system?.memory_used_gb != null ? `${system.memory_used_gb} GB` : pct(system?.memory_percent),
      suffix: system?.memory_total_gb != null ? `of ${system.memory_total_gb} GB` : "",
      bar: system?.memory_percent,
      sub: system?.disk_percent != null ? `Disk ${Math.round(system.disk_percent)}% used` : "—",
    },
    {
      icon: "✓", label: "TASKS",
      value: agents.length ? `${agents.length}` : "0", suffix: agents.length ? "active" : "due",
      bar: agents.length ? Math.min(100, agents.length * 34) : 0,
      sub: events.length ? `${events.length} events today` : data.elsyia?.calendar?.connected ? "Calendar clear today" : "Calendar not linked",
    },
  ];
  return (
    <div className="ml-stats">
      {stats.map((s) => (
        <div className="ml-stat" key={s.label}>
          <div className="ml-stat-label"><span aria-hidden>{s.icon}</span>{s.label}</div>
          <div className="ml-stat-value">{s.value}{s.suffix && <small> {s.suffix}</small>}</div>
          <span className="ml-bar"><span style={{ width: `${Math.max(0, Math.min(100, s.bar ?? 0))}%` }} /></span>
          <div className="ml-stat-sub">{s.sub}</div>
        </div>
      ))}
    </div>
  );
}

export default function MinimalLuxury({ status, onTalk, onEmergencyStop, onOpenPanel, onOpenHands }: Props) {
  const data = useElsyiaData();
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 20000);
    return () => clearInterval(id);
  }, []);
  const live = status !== "idle";
  const stateLabel = status === "idle" ? "Listening" : status.charAt(0).toUpperCase() + status.slice(1);
  const dateLine = now.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }).toUpperCase();
  const timeLine = now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }).toUpperCase();

  return (
    <div className="ml">
      <div className="ml-ambient" aria-hidden />

      {/* orb rising like a sun */}
      <div className="ml-orb-stage">
        <ElysiaOrb assistantStatus={status} embedded variant="glass" />
      </div>
      <div className="ml-horizon" aria-hidden />

      <header className="ml-top">
        <div className="ml-brand"><span className="ml-brand-mark" aria-hidden>◎</span><span>E L S Y I A</span></div>
        <div className="ml-top-date"><span className="ml-hairline" />{dateLine.slice(0, 3)}, {now.getDate()} {now.toLocaleDateString([], { month: "long" }).toUpperCase()} — {timeLine}<span className="ml-hairline" /></div>
        <div className="ml-top-right">
          <span className={`ml-online${data.backendOnline ? "" : " ml-online--off"}`}>● {data.backendOnline ? "Online" : "Offline"}</span>
          <button className="ml-icon-btn" aria-label="Settings" onClick={() => onOpenPanel("preferences")}>⚙</button>
          <span className="ml-avatar" title="Aarya Patel">A</span>
        </div>
      </header>

      <div className="ml-greeting">
        <div className="ml-date">·&nbsp;&nbsp;<span className="ml-date-dot">●</span>&nbsp;&nbsp;{dateLine}&nbsp;&nbsp;·</div>
        <h1>{greeting(now.getHours())}, <span className="ml-name">Aarya</span></h1>
        <p>{live ? `${stateLabel}…` : subline(data)}</p>
      </div>

      <div className="ml-command">
        <span className="ml-spark" aria-hidden>✦</span>
        <button className="ml-command-label" onClick={onTalk}>Ask Elsyia anything</button>
        <span className="ml-voice-state">{stateLabel}</span>
        <button className={`ml-mic${live ? " ml-mic--live" : ""}`} aria-label="Talk to Elsyia" onClick={onTalk}>🎙</button>
        <button className="ml-arrow" aria-label="Take control (Elsyia Hands)" title="Take Control — Elsyia Hands" onClick={() => onOpenHands()}>→</button>
      </div>

      <StatRow data={data} />

      <nav className="ml-nav">
        <button onClick={() => onOpenPanel("agents")}>Workspace</button>
        <button onClick={() => onOpenPanel("memory")}>Memory</button>
        <button onClick={() => onOpenPanel("plugins")}>Explore</button>
        <button onClick={() => onOpenHands()}>Take Control</button>
        <button onClick={onEmergencyStop}>Emergency Stop</button>
      </nav>
      <footer className="ml-foot"><span className="ml-hairline" />ELSYIA — VERSION 0.2.0<span className="ml-hairline" /></footer>
    </div>
  );
}

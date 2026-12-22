import ElysiaOrb, { type AssistantStatus } from "@/components/Orb";
import type { CommandCenterPanel } from "@/components/command-center/CommandCenter";
import { useElsyiaData } from "./useElsyiaData";
import { SystemHealthCard, ScheduleCard, TasksCard, LlmCard } from "./GlassCards";
import "./liquid-glass.css";

/**
 * Liquid Glass — Option 1 from Aarya's mockups (22 Dec 2026): the orb is
 * the main character, huge and centered over concentric platform rings on
 * deep charcoal, with frosted-glass cards floating around it. Sits beside
 * the Command Center behind a toggle; both stay.
 */

interface Props {
  status: AssistantStatus;
  onTalk: () => void;
  onEmergencyStop: () => void;
  onOpenPanel: (panel: CommandCenterPanel) => void;
  onOpenHands: (preset?: string) => void;
}

const WAVE = [0.25,0.4,0.6,0.45,0.8,0.55,1,0.7,0.4,0.9,0.6,0.35,0.75,0.5,0.95,0.65,0.4,0.85,0.55,0.3,0.7,0.45,0.9,0.6,0.4,0.75,0.5,0.35,0.65,0.45,0.8,0.55,0.3,0.6,0.4,0.5,0.35,0.45,0.3,0.25];

function greeting(): string {
  const h = new Date().getHours();
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}

export default function LiquidGlass({ status, onTalk, onEmergencyStop, onOpenPanel, onOpenHands }: Props) {
  const data = useElsyiaData();
  const live = status !== "idle";
  const stateLabel = status === "idle" ? "Listening" : status.charAt(0).toUpperCase() + status.slice(1);

  return (
    <div className="lg">
      <div className="lg-ambient" aria-hidden />

      {/* orb — main character */}
      <div className="lg-orb-stage">
        <ElysiaOrb assistantStatus={status} embedded variant="glass" />
      </div>
      <div className="lg-platform" aria-hidden>
        <span /><span /><span /><span />
      </div>

      {/* top bar */}
      <header className="lg-top">
        <div className="lg-brand">
          <span className="lg-brand-mark" aria-hidden>◎</span>
          <span className="lg-brand-name">E L S Y I A<small>AI ASSISTANT</small></span>
        </div>
        <nav className="lg-nav">
          <button className="lg-nav-item lg-nav-item--active">⌂ Home</button>
          <button className="lg-nav-item" onClick={() => onOpenPanel("agents")}>Workspace</button>
          <button className="lg-nav-item" onClick={() => onOpenPanel("memory")}>Memory</button>
          <button className="lg-nav-item" onClick={() => onOpenPanel("plugins")}>Explore</button>
        </nav>
        <div className="lg-top-right">
          <span className={`lg-status-dot${data.backendOnline ? "" : " lg-status-dot--off"}`} title={data.backendOnline ? "Backend online" : "Backend offline"} />
          <button className="lg-icon-btn" aria-label="Settings" onClick={() => onOpenPanel("preferences")}>⚙</button>
          <div className="lg-user"><span className="lg-avatar">AP</span><span className="lg-user-name">Aarya Patel<small>v0.2.0</small></span></div>
        </div>
      </header>

      {/* floating glass cards */}
      <SystemHealthCard data={data} />
      <TasksCard data={data} onOpenHands={() => onOpenHands()} onOpenAgents={() => onOpenPanel("agents")} />
      <ScheduleCard data={data} onOpenPlugins={() => onOpenPanel("plugins")} />
      <LlmCard data={data} />

      {/* greeting + voice bar */}
      <div className="lg-greeting">
        <h1>{greeting()}, Aarya</h1>
        <p>{live ? `${stateLabel}…` : "I'm here when you need me."}</p>
      </div>
      <div className="lg-voicebar">
        <button className="lg-voice-plus" aria-label="Take control (Elsyia Hands)" onClick={() => onOpenHands()}>+</button>
        <button className="lg-voice-label" onClick={onTalk}>Talk to Elsyia</button>
        <div className={`lg-wave${live ? " lg-wave--live" : ""}`} aria-hidden>
          {WAVE.map((h, i) => <span key={i} style={{ height: `${h * 100}%`, animationDelay: `${(i % 10) * 0.08}s` }} />)}
        </div>
        <span className="lg-voice-state">{stateLabel}</span>
        <button className={`lg-mic${live ? " lg-mic--live" : ""}`} aria-label="Talk to Elsyia" onClick={onTalk}>🎙</button>
        <button className="lg-icon-btn" aria-label="Emergency stop" title="Emergency stop" onClick={onEmergencyStop}>⏻</button>
      </div>
      <footer className="lg-foot">
        <span>v0.2.0&nbsp;&nbsp;|&nbsp;&nbsp;🔒 Local · Secure</span>
        <span>ELSYIA listens only when you speak · Press Space</span>
        <span className="lg-foot-right">● Spatial Interface</span>
      </footer>
    </div>
  );
}

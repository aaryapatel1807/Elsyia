import { useEffect, useState } from "react";
import LanguagePanel from "@/components/LanguagePanel";
import { getStoredLocale, translate, type Locale } from "@/i18n";
import CommandCenter, { type CommandCenterPanel } from "@/components/command-center/CommandCenter";
import { apiBase } from "@/lib/api";
import MemoryPanel from "@/components/MemoryPanel";
import PluginPanel from "@/components/PluginPanel";
import PlanPanel from "@/components/PlanPanel";
import AgentPanel from "@/components/AgentPanel";
import DropZone from "@/components/DropZone";
import SyncPanel from "@/components/SyncPanel";
import AdminPanel from "@/components/AdminPanel";
import PreferencesPanel from "@/components/PreferencesPanel";
import { useVoiceAssistant } from "@/hooks/useVoiceAssistant";
import ElsyiaOverlay from "@/components/ElsyiaOverlay";
import SeeSelect from "@/components/SeeSelect";
import HandsPanel from "@/components/HandsPanel";
import MinimalLuxury from "@/components/minimal-luxury/MinimalLuxury";

const isElsyiaOverlay =
  typeof window !== "undefined" &&
  new URLSearchParams(window.location.search).get("overlay") === "elsyia";

const isSeeSelect =
  typeof window !== "undefined" &&
  new URLSearchParams(window.location.search).get("overlay") === "see";

export default function App() {
  if (isSeeSelect) {
    return <SeeSelect />;
  }
  if (isElsyiaOverlay) {
    return <ElsyiaOverlay />;
  }
  const { status, toolResult, lastError, startListening, stopListeningAndRespond, forceResetToIdle, isRecording } = useVoiceAssistant();
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [pluginsOpen, setPluginsOpen] = useState(false);
  const [plansOpen, setPlansOpen] = useState(false);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const [adminOpen, setAdminOpen] = useState(false);
  const [languageOpen, setLanguageOpen] = useState(false);
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const [handsOpen, setHandsOpen] = useState(false);
  // Minimal Luxury (Option 2 mockup) beside the Command Center — both stay.
  const [view, setView] = useState<"luxury" | "command">(
    () => (localStorage.getItem("elsyia-view") === "command" ? "command" : "luxury"),
  );
  const switchView = (v: "luxury" | "command") => {
    setView(v);
    localStorage.setItem("elsyia-view", v);
  };
  const [handsPreset, setHandsPreset] = useState<string | undefined>(undefined);
  const [locale, setLocale] = useState<Locale>(getStoredLocale());
  const toolPayload = toolResult?.result as
    | { summary?: string; draft?: string; message?: string; matches?: Array<{ path?: string }> }
    | undefined;
  const toolDetail =
    toolPayload?.summary ||
    toolPayload?.draft ||
    toolPayload?.message ||
    (toolPayload?.matches ? `${toolPayload.matches.length} matching local files` : undefined);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        e.preventDefault();
        if (!e.repeat && status === "idle") void startListening();
      }
      if (e.code === "Escape") {
        e.preventDefault();
        if (status !== "idle") void forceResetToIdle();
      }
      if (e.key.toLowerCase() === "m" && !e.repeat) {
        e.preventDefault();
        setMemoryOpen((open) => !open);
      }
      if (e.key.toLowerCase() === "p" && !e.repeat) {
        e.preventDefault();
        setPluginsOpen((open) => !open);
      }
      if (e.key.toLowerCase() === "l" && !e.repeat) {
        e.preventDefault();
        setPlansOpen((open) => !open);
      }
      if (e.key.toLowerCase() === "a" && !e.repeat) {
        e.preventDefault();
        setAgentsOpen((open) => !open);
      }
      if (e.key.toLowerCase() === "s" && !e.repeat) {
        e.preventDefault();
        setSyncOpen((open) => !open);
      }
      if (e.key.toLowerCase() === "e" && !e.repeat) {
        e.preventDefault();
        setAdminOpen((open) => !open);
      }
      if (e.key.toLowerCase() === "i" && !e.repeat) {
        e.preventDefault();
        setLanguageOpen((open) => !open);
      }
      if (e.key.toLowerCase() === "o" && !e.repeat) {
        e.preventDefault();
        setPreferencesOpen((open) => !open);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        e.preventDefault();
        if (isRecording()) void stopListeningAndRespond();
      }
    };
    const onLocaleChange = (event: Event) => {
      const value = (event as CustomEvent<Locale>).detail;
      setLocale(value);
    };
    const onBlur = () => {
      if (isRecording()) void stopListeningAndRespond();
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    window.addEventListener("elysia-locale-change", onLocaleChange);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("elysia-locale-change", onLocaleChange);
    };
  }, [startListening, stopListeningAndRespond, isRecording, status]);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const openPanel = (panel: CommandCenterPanel) => {
    const openers = {
      memory: setMemoryOpen, plugins: setPluginsOpen, plans: setPlansOpen,
      agents: setAgentsOpen, sync: setSyncOpen, admin: setAdminOpen,
      language: setLanguageOpen, preferences: setPreferencesOpen,
    } as const;
    openers[panel](true);
  };
  const handleTalk = () => {
    if (status === "idle") void startListening();
    else if (isRecording()) void stopListeningAndRespond();
    else void forceResetToIdle();
  };
  const handleEmergencyStop = () => {
    void forceResetToIdle();
    void fetch(`${apiBase()}/agents/emergency-stop`, { method: "POST" }).catch(() => undefined);
    void fetch(`${apiBase()}/hands/stop`, { method: "POST" }).catch(() => undefined);
  };

  return (
    <div className="w-screen h-screen overflow-hidden bg-void">
      {view === "luxury" ? (
        <MinimalLuxury
          status={status}
          onTalk={handleTalk}
          onEmergencyStop={handleEmergencyStop}
          onOpenPanel={openPanel}
          onOpenHands={(preset) => { setHandsPreset(preset); setHandsOpen(true); }}
        />
      ) : (
        <CommandCenter
          status={status}
          onTalk={handleTalk}
          onEmergencyStop={handleEmergencyStop}
          onOpenPanel={openPanel}
          onOpenHands={(preset) => { setHandsPreset(preset); setHandsOpen(true); }}
          toolDetail={toolDetail}
          confirmationMessage={toolResult?.confirmation_required ? toolResult.confirmation_message ?? undefined : undefined}
          lastError={lastError}
        />
      )}
      <div
        style={{
          position: "fixed", left: 14, bottom: 14, zIndex: 60, display: "flex", gap: 2, opacity: 0.5, transition: "opacity .25s",
          padding: 3, borderRadius: 999, backdropFilter: "blur(16px)",
          background: "rgba(20,14,8,.55)", border: "1px solid rgba(255,196,140,.28)",
          boxShadow: "0 12px 32px rgba(0,0,0,.5)",
        }}
        role="group" aria-label="View"
        onMouseEnter={(e) => { e.currentTarget.style.opacity = "1"; }}
        onMouseLeave={(e) => { e.currentTarget.style.opacity = "0.5"; }}
      >
        {(["luxury", "command"] as const).map((v) => (
          <button
            key={v}
            onClick={() => switchView(v)}
            style={{
              border: 0, cursor: "pointer", borderRadius: 999, padding: "4px 11px",
              fontSize: 11, letterSpacing: ".04em",
              color: view === v ? "#fff3e2" : "#cbb493",
              background: view === v ? "linear-gradient(180deg, rgba(255,170,90,.4), rgba(255,130,40,.22))" : "transparent",
            }}
          >
            {v === "luxury" ? "Minimal" : "Command"}
          </button>
        ))}
      </div>
      <LanguagePanel open={languageOpen} onClose={() => setLanguageOpen(false)} />
      <PreferencesPanel open={preferencesOpen} onClose={() => setPreferencesOpen(false)} />
      <MemoryPanel open={memoryOpen} onClose={() => setMemoryOpen(false)} />
      <PluginPanel open={pluginsOpen} onClose={() => setPluginsOpen(false)} />
      <PlanPanel open={plansOpen} onClose={() => setPlansOpen(false)} />
      <AgentPanel open={agentsOpen} onClose={() => setAgentsOpen(false)} />
      <SyncPanel open={syncOpen} onClose={() => setSyncOpen(false)} />
      <AdminPanel open={adminOpen} onClose={() => setAdminOpen(false)} />
      <HandsPanel open={handsOpen} onClose={() => setHandsOpen(false)} preset={handsPreset} />
      <DropZone hideButton={view === "luxury"} />
      {toolResult && (
        <div className="fixed bottom-24 left-1/2 -translate-x-1/2 text-xs text-cyan-100 bg-black/60 px-3 py-2 rounded-lg backdrop-blur border border-cyan-300/20">
          {toolResult.confirmation_required
            ? toolResult.confirmation_message || translate(locale, "app.confirmationRequired")
            : toolResult.status === "completed"
              ? toolDetail || translate(locale, "app.completed", { tool: toolResult.tool_name })
              : toolResult.error || translate(locale, "app.actionFailed")}
        </div>
      )}
      {lastError && (
        <div className="fixed bottom-24 left-1/2 -translate-x-1/2 text-xs text-red-300 bg-black/50 px-3 py-2 rounded-lg backdrop-blur">
          {lastError}
        </div>
      )}
    </div>
  );
}

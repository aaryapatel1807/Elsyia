import { useEffect, useState } from "react";
import { apiBase } from "@/lib/api";

/** Real-data polling shared by the Minimal Luxury view (same endpoints
 *  the Command Center uses; anything unavailable stays null and the
 *  cards render an honest empty / not-connected state). */

export interface SystemMetrics {
  available: boolean;
  cpu_percent?: number | null;
  memory_percent?: number | null;
  memory_used_gb?: number | null;
  memory_total_gb?: number | null;
  disk_percent?: number | null;
  disk_free_gb?: number | null;
  battery_percent?: number | null;
  battery_plugged?: boolean | null;
  uptime_seconds?: number | null;
}
export interface ElsyiaStatus {
  stt?: { ready?: boolean; model?: string };
  llm?: { ready?: boolean; provider?: string; model?: string };
  tts?: { ready?: boolean; voice?: string };
  gmail?: { connected?: boolean };
  calendar?: { connected?: boolean };
}
export interface Providers {
  llm?: { default?: string; default_model?: string; available?: string[]; models?: Record<string, string> };
}
export interface CalEvent { summary?: string; title?: string; start?: string | { dateTime?: string; date?: string }; location?: string }
export interface AgentItem { id?: string; name?: string; title?: string; status?: string; progress?: number }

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
    };
    void load();
    const id = setInterval(() => void load(), intervalMs);
    return () => { alive = false; clearInterval(id); };
  }, [path, intervalMs]);
  return data;
}

export function useElsyiaData() {
  const system = usePoll<SystemMetrics>("/status/system", 3000);
  const elsyia = usePoll<ElsyiaStatus>("/elsyia/status", 15000);
  const providers = usePoll<Providers>("/status/providers", 30000);
  const calendar = usePoll<{ events?: CalEvent[]; connected?: boolean }>("/elsyia/calendar/today", 60000);
  const gmail = usePoll<{ count?: number; connected?: boolean }>("/elsyia/gmail/unread?max_results=5", 60000);
  const agentsRaw = usePoll<AgentItem[] | { agents?: AgentItem[] }>("/agents", 15000);
  const hands = usePoll<{ planner?: string; default_mode?: string; current_task?: unknown }>("/hands/status", 15000);

  const backendOnline = system !== null || elsyia !== null;
  const health =
    system?.cpu_percent != null && system?.memory_percent != null && system?.disk_percent != null
      ? Math.max(5, Math.round(100 - (system.cpu_percent + system.memory_percent + system.disk_percent) / 6))
      : null;
  const agents: AgentItem[] = (Array.isArray(agentsRaw) ? agentsRaw : agentsRaw?.agents ?? []).slice(0, 3);
  const events = (calendar?.events ?? []).slice(0, 3);

  return { system, elsyia, providers, calendar, gmail, agents, events, hands, backendOnline, health };
}

export type ElsyiaData = ReturnType<typeof useElsyiaData>;

export function pct(v?: number | null): string {
  return v == null ? "—" : `${Math.round(v)}%`;
}
export function eventTime(e: CalEvent): string {
  const raw = typeof e.start === "string" ? e.start : e.start?.dateTime ?? e.start?.date;
  if (!raw) return "--:--";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return "--:--";
  return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

import { canSee, type Principal } from "../access/policy.ts";
import { STATE_RANK, worst, type State } from "../model.ts";
import type { Engine } from "./engine.ts";

// The meta-board: one tile per client (or tag) with an overall state from its services.
// Built only from services the viewer can see, so a tile never reveals a hidden service,
// and a client whose services are all hidden doesn't appear at all.

export interface RollupService { id: string; name: string; label: string | null; state: State; summary: string }
export interface Rollup {
  key: string | null;          // client name or tag; null = services with no client ("In-house")
  state: State;                // worst state among services that count
  services: number;
  counts: Partial<Record<State, number>>;
  /** Services that aren't green, worst first. Parked ones are left out: they're explained. */
  attention: RollupService[];
  /** When the worst service entered its state; when all are green, the latest change. */
  since: number;
}

export function rollup(engine: Engine, p: Principal, by: "client" | "tag" = "client"): Rollup[] {
  const buckets = new Map<string | null, { state: State; since: number; s: RollupService; parked: boolean }[]>();
  for (const row of engine.checks()) {
    const c = row.connector;
    if (!row.enabled || !canSee(p, c)) continue;
    const st = engine.state(c.id); if (!st) continue;
    const item = { state: st.state as State, since: st.since, parked: !!st.parked,
      s: { id: c.id, name: c.name, label: c.label ?? null, state: st.state as State, summary: st.summary || "" } };
    const keys: (string | null)[] = by === "client" ? [c.client ?? null] : (c.tags ?? []);
    for (const k of keys) {
      const list = buckets.get(k) ?? []; list.push(item); buckets.set(k, list);
    }
  }
  return [...buckets].map(([key, items]) => {
    const counting = items.filter(i => !i.parked);
    const state = worst(counting.map(i => i.state));
    const counts: Partial<Record<State, number>> = {};
    for (const i of items) counts[i.state] = (counts[i.state] ?? 0) + 1;
    const attention = counting.filter(i => i.state !== "ok").sort((a, b) => STATE_RANK[b.state] - STATE_RANK[a.state] || a.since - b.since).map(i => i.s);
    const since = state === "ok" ? Math.max(0, ...counting.map(i => i.since)) : Math.min(...counting.filter(i => i.state === state).map(i => i.since));
    return { key, state, services: items.length, counts, attention, since };
  }).sort((a, b) => STATE_RANK[b.state] - STATE_RANK[a.state] || (a.key === null ? -1 : b.key === null ? 1 : a.key.localeCompare(b.key)));
}

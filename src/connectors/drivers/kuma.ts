import { z } from "zod";
import type { Issue, Observation } from "../../model.ts";
import { defineDriver } from "./types.ts";

// An existing Uptime Kuma instance: read one of its status pages. Each monitor becomes a
// part of a platform card, so Kuma keeps doing the pinging and this board shows the result.
const Options = z.object({
  base: z.url().describe("Your Uptime Kuma address, e.g. https://kuma.example.edu"),
  slug: z.string().min(1).describe("The status page slug (the part after /status/)"),
  pending_as: z.enum(["warn", "ignore"]).default("warn"),
});

interface Page { publicGroupList?: { name: string; monitorList: { id: number; name: string }[] }[] }
interface Beats { heartbeatList?: Record<string, { status: number; time?: string; msg?: string }[]> }

export function parseKuma(page: Page, beats: Beats, o: z.output<typeof Options>): Observation {
  const monitors = (page.publicGroupList ?? []).flatMap(g => g.monitorList.map(m => ({ ...m, group: g.name })));
  const issues: Issue[] = [];
  for (const m of monitors) {
    const list = beats.heartbeatList?.[String(m.id)] ?? [];
    const last = list[list.length - 1];
    if (!last || last.status === 1) continue;
    const state = last.status === 0 ? "crit" : last.status === 3 ? "maint" : o.pending_as === "warn" ? "warn" : null;
    if (!state) continue;
    issues.push({ key: `mon:${m.id}`, state, summary: `${m.name}: ${last.msg || (last.status === 0 ? "down" : last.status === 3 ? "maintenance" : "pending")}`, components: [m.name], startedAt: Date.parse(last.time ?? "") || undefined });
  }
  return { issues, okSummary: `${monitors.length} monitors up` };
}

export const kuma = defineDriver({
  name: "uptime-kuma",
  kind: "poll",
  summary: "An Uptime Kuma status page; each monitor becomes a part of one platform card.",
  options: Options,
  example: `id: kuma-campus
name: Campus monitors
group: Infrastructure
icon: { mono: UK, color: "#5cdd8b" }
sensitivity: viewer
driver: uptime-kuma
every: 1m
platform: true
options: { base: https://kuma.example.edu, slug: campus }
`,
  async poll(o, ctx) {
    const b = o.base.replace(/\/$/, "");
    const [p, h] = await Promise.all([ctx.fetch(`${b}/api/status-page/${encodeURIComponent(o.slug)}`), ctx.fetch(`${b}/api/status-page/heartbeat/${encodeURIComponent(o.slug)}`)]);
    if (!p.ok || !h.ok) throw new Error(`Uptime Kuma answered HTTP ${p.ok ? h.status : p.status}. Check the address and that the status page is published.`);
    return parseKuma(p.json<Page>(), h.json<Beats>(), o);
  },
});

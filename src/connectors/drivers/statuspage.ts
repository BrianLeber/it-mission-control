import { z } from "zod";
import type { Issue, IssueState, Observation } from "../../model.ts";
import { defineDriver } from "./types.ts";

// Atlassian Statuspage public API (/api/v2/summary.json). Used by a large share of SaaS
// vendors, so one driver covers GitHub, Zoom, Atlassian, Cloudflare, Dropbox and many more.

const Impact = z.enum(["crit", "warn", "maint", "ignore"]);
const Options = z.object({
  url: z.url().describe("The page's /api/v2/summary.json URL"),
  components: z.array(z.string()).default([]).describe("Only watch these component names (empty = all)"),
  impact_map: z.object({ none: Impact, minor: Impact, major: Impact, critical: Impact, maintenance: Impact })
    .partial().default({}),
  include_maintenance: z.boolean().default(true),
  /** Only components in these groups (by group name, e.g. "Cloudflare Sites and Services"). */
  groups: z.array(z.string()).default([]).describe("Only components in these groups (empty = all)"),
  /** Never count components in these groups, e.g. a vendor's per-city data centers. */
  ignore_groups: z.array(z.string()).default([]).describe("Ignore components in these groups"),
  /**
   * Noise control: when more than this many components in one group are unhappy with no
   * incident posted, they become one issue for the group ("Europe: 12 of 85 degraded").
   */
  rollup_over: z.number().int().min(1).max(1000).default(3),
});

interface Ref { id: string; name: string }
interface Summary {
  status?: { indicator?: string; description?: string };
  components?: { id: string; name: string; status: string; group?: boolean; group_id?: string | null }[];
  incidents?: { id: string; name: string; status: string; impact: string; shortlink?: string; created_at?: string; components?: Ref[];
    incident_updates?: { status?: string; body?: string; created_at?: string }[] }[];
  scheduled_maintenances?: { id: string; name: string; status: string; shortlink?: string; scheduled_for?: string; components?: Ref[] }[];
}

const IMPACT: Record<string, IssueState | "ignore"> = { none: "warn", minor: "warn", major: "crit", critical: "crit", maintenance: "maint" };
const COMPONENT: Record<string, IssueState> = {
  degraded_performance: "warn", partial_outage: "warn", major_outage: "crit", under_maintenance: "maint",
};
const PRETTY: Record<string, string> = {
  degraded_performance: "degraded performance", partial_outage: "partial outage",
  major_outage: "major outage", under_maintenance: "under maintenance",
};
const CLOSED = new Set(["resolved", "postmortem", "completed"]);
const cap = (s?: string) => s ? s[0].toUpperCase() + s.slice(1) : "Update";

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const RANK: Record<string, number> = { maint: 1, warn: 2, crit: 3 };

export function parseStatuspage(s: Summary, o: z.output<typeof Options>): Observation {
  // Which group each component sits in, by id and by name (incidents list components by name).
  const groupName = new Map<string, string>();
  for (const c of s.components ?? []) if (c.group) groupName.set(c.id, c.name);
  // A filter that matches nothing would show a false green forever: say so instead (NO SIGNAL).
  const names = (s.components ?? []).map(c => c.name);
  const missingGroups = o.groups.filter(g => ![...groupName.values()].some(n => eq(n, g)));
  if (o.groups.length && missingGroups.length === o.groups.length)
    throw new Error(`None of the watched groups (${o.groups.join(", ")}) are on this page. Its groups: ${[...groupName.values()].slice(0, 30).join("; ") || "none"}`);
  if (o.components.length && !o.components.some(c => names.some(n => eq(n, c))))
    throw new Error(`None of the watched components (${o.components.join(", ")}) are on this page. Some of its components: ${names.filter(n => !groupName.has(n)).slice(0, 30).join("; ")}`);
  const groupOf = new Map<string, string | null>();
  for (const c of s.components ?? []) if (!c.group) { const g = c.group_id ? groupName.get(c.group_id) ?? null : null; groupOf.set(c.id, g); groupOf.set(c.name.toLowerCase(), g); }
  const groupOk = (g: string | null | undefined) => (o.groups.length === 0 || (!!g && o.groups.some(x => eq(x, g)))) && !(g && o.ignore_groups.some(x => eq(x, g)));
  const want = (name: string) => (o.components.length === 0 || o.components.some(c => eq(c, name))) && groupOk(groupOf.get(name.toLowerCase()));
  const filtered = o.components.length > 0 || o.groups.length > 0 || o.ignore_groups.length > 0;
  const touches = (refs?: Ref[]) => !filtered || !refs?.length || refs.some(r => want(r.name));
  const map: Record<string, IssueState | "ignore"> = { ...IMPACT };
  for (const [k, v] of Object.entries(o.impact_map)) if (v) map[k] = v;
  const issues: Issue[] = [];
  const covered = new Set<string>();

  for (const i of s.incidents ?? []) {
    if (CLOSED.has(i.status) || !touches(i.components)) continue;
    const st = map[i.impact] ?? "warn";
    i.components?.forEach(c => covered.add(c.id));
    if (st === "ignore") continue;
    issues.push({
      key: `inc:${i.id}`, state: st, summary: i.name, url: i.shortlink, startedAt: Date.parse(i.created_at ?? "") || undefined,
      components: i.components?.length ? i.components.map(c => c.name) : undefined,
      updates: (i.incident_updates ?? []).map(u => ({ t: Date.parse(u.created_at ?? ""), text: `${cap(u.status)}: ${u.body ?? ""}`.trim() }))
        .filter(u => u.t && u.text).sort((a, b) => a.t - b.t),
    });
  }
  if (o.include_maintenance) {
    for (const m of s.scheduled_maintenances ?? []) {
      if (!["in_progress", "verifying"].includes(m.status) || !touches(m.components)) continue;
      m.components?.forEach(c => covered.add(c.id));
      const st = map.maintenance ?? "maint";
      if (st !== "ignore") issues.push({ key: `mnt:${m.id}`, state: st, summary: `Maintenance: ${m.name}`, url: m.shortlink, components: m.components?.length ? m.components.map(c => c.name) : undefined });
    }
  }
  // Components that are unhappy without a posted incident still count, but a crowd of them
  // in one group (a vendor's data centers re-routing) is one issue for the group, not dozens.
  const loose = new Map<string, NonNullable<Summary["components"]>>();
  const size = new Map<string, number>();
  for (const c of s.components ?? []) {
    if (c.group) continue;
    const g = c.group_id ?? "";
    size.set(g, (size.get(g) ?? 0) + 1);
    if (!COMPONENT[c.status] || covered.has(c.id) || !want(c.name)) continue;
    loose.set(g, [...(loose.get(g) ?? []), c]);
  }
  for (const [gid, list] of loose) {
    const g = groupName.get(gid);
    if (g && list.length > o.rollup_over) {
      const top = list.reduce((w, c) => RANK[COMPONENT[c.status]] > RANK[COMPONENT[w.status]] ? c : w);
      const st = COMPONENT[top.status];
      const shown = list.slice(0, 5).map(c => c.name).join("; ");
      // The count lives in the detail so a drifting number doesn't log a change every poll.
      issues.push({ key: `grp:${gid}`, state: st, summary: `${g}: several components ${st === "maint" ? "under maintenance" : "not operational"}`,
        detail: `${list.length} of ${size.get(gid)}: ${shown}${list.length > 5 ? `; and ${list.length - 5} more` : ""}`, components: [g] });
      continue;
    }
    for (const c of list) issues.push({ key: `cmp:${c.id}`, state: COMPONENT[c.status], summary: `${c.name}: ${PRETTY[c.status]}`, components: [c.name] });
  }
  // The page's own headline describes the whole page; a filtered card speaks only for its part.
  return { issues, okSummary: filtered ? "Watched components operational" : s.status?.description || "All systems operational" };
}

export default defineDriver({
  name: "statuspage",
  kind: "poll",
  summary: "Atlassian Statuspage pages (summary.json): incidents, maintenance and component status.",
  options: Options,
  example: `id: github
name: GitHub
group: Public SaaS
icon: { mono: GH, color: "#24292f" }
link: https://www.githubstatus.com/
sensitivity: public
driver: statuspage
every: 1h
options:
  url: https://www.githubstatus.com/api/v2/summary.json
  components: [Actions, Git Operations]   # optional
`,
  async poll(o, ctx) {
    const r = await ctx.fetch(o.url);
    if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(o.url).host}`);
    return parseStatuspage(r.json<Summary>(), o);
  },
});

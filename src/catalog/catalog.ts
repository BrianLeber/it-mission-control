import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { audit } from "../db/index.ts";
import { levelIndex, LEVELS, type Principal } from "../access/policy.ts";
import { validateConnector } from "../connectors/registry.ts";
import type { Connector } from "../connectors/schema.ts";
import { formatZodError } from "../connectors/schema.ts";
import { DRIVERS } from "../connectors/drivers/index.ts";
import { UserError, type Engine } from "../engine/engine.ts";
import { secretRefs, type Vault } from "../secrets/vault.ts";

// The source library: vetted, documented templates people add from the web UI or over MCP.
// Adding one makes an instance (with a descriptor and client, for MSPs); the same entry can
// be added many times. Credentials go straight to the vault and never back out.

export const PATTERNS = {
  statuspage: "Vendor status page (Atlassian Statuspage API)",
  "vendor-api": "Vendor's own status API or feed",
  "tenant-api": "Your tenant's admin API (needs credentials)",
  rss: "RSS or Atom feed",
  http: "HTTP check from this server",
  tcp: "TCP port check from this server",
  ping: "ICMP ping from this server",
  dns: "DNS lookup from this server",
  tls: "TLS certificate check from this server",
  heartbeat: "Heartbeat: your job pings us",
  webhook: "Webhook: your system pushes to us",
  kuma: "Uptime Kuma status page",
  social: "Social account (advisory)",
  manual: "Reported by people",
} as const;

const Param = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,30}$/),
  label: z.string().min(1),
  help: z.string().optional(),
  placeholder: z.string().optional(),
  secret: z.boolean().default(false),
  required: z.boolean().default(true),
  default: z.string().optional(),
});
const Entry = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  name: z.string().min(1),
  category: z.string().min(1),
  pattern: z.enum(Object.keys(PATTERNS) as [keyof typeof PATTERNS, ...(keyof typeof PATTERNS)[]]),
  how: z.string().min(1).describe("One line: what it reads"),
  docs: z.string().default("").describe("Setup notes shown before adding"),
  link: z.string().optional(),
  icon: z.object({ mono: z.string().max(4), color: z.string() }).optional(),
  verified: z.enum(["pending", "verified"]).default("pending"),
  params: z.array(Param).default([]),
  connector: z.record(z.string(), z.unknown()),
});
export type CatalogEntry = z.output<typeof Entry>;

const GROUP_BY_CATEGORY: Record<string, string> = {
  "Network & internet": "Network", "Your systems": "Infrastructure", "Device management": "Our platforms", "Social & community": "Network",
};

export function loadCatalog(dir: string): { entries: CatalogEntry[]; problems: string[] } {
  const entries: CatalogEntry[] = [], problems: string[] = [], seen = new Set<string>();
  for (const f of readdirSync(dir).filter(f => /\.ya?ml$/.test(f)).sort()) {
    const doc = parseYaml(readFileSync(join(dir, f), "utf8")) as { category?: string; entries?: unknown[] };
    for (const raw of doc.entries ?? []) {
      const r = Entry.safeParse({ category: doc.category, ...(raw as object) });
      if (!r.success) { problems.push(`${f}: ${(raw as { id?: string }).id ?? "?"}: ${formatZodError(r.error).join("; ")}`); continue; }
      if (seen.has(r.data.id)) { problems.push(`${f}: duplicate id ${r.data.id}`); continue; }
      if (!DRIVERS[String(r.data.connector.driver)]) { problems.push(`${f}: ${r.data.id}: unknown driver ${r.data.connector.driver}`); continue; }
      seen.add(r.data.id); entries.push(r.data);
    }
  }
  return { entries, problems };
}

/** What people and assistants see: no template internals beyond the driver. */
export const publicEntry = (e: CatalogEntry) => ({
  id: e.id, name: e.name, category: e.category, pattern: e.pattern, pattern_label: PATTERNS[e.pattern], how: e.how, docs: e.docs,
  link: e.link, icon: e.icon, verified: e.verified, driver: e.connector.driver, platform: !!e.connector.platform,
  params: e.params.map(p => ({ key: p.key, label: p.label, help: p.help, placeholder: p.placeholder, secret: p.secret, required: p.required, default: p.default })),
});

const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
function uniqueId(engine: Engine, base: string): string {
  const b = slug(base).slice(0, 56) || "service";
  const taken = new Set(engine.checks().map(c => c.id));
  if (!taken.has(b)) return b;
  for (let i = 2; ; i++) if (!taken.has(`${b}-${i}`)) return `${b}-${i}`;
}
const slot = (id: string, key: string) => `${id}_${key}`.replace(/[^a-z0-9_]/g, "_").slice(0, 64);

function fill(v: unknown, values: Record<string, string>): unknown {
  // A field that is exactly one placeholder takes a number when the value is numeric (ports, days).
  const whole = typeof v === "string" ? v.match(/^\{\{\s*([a-z0-9_]+)\s*\}\}$/) : null;
  if (whole && /^\d+(\.\d+)?$/.test(values[whole[1]] ?? "")) return Number(values[whole[1]]);
  if (typeof v === "string") return v.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/g, (_, k: string) => values[k] ?? "");
  if (Array.isArray(v)) return v.map(x => fill(x, values));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, values)]));
  return v;
}

export interface AddInput {
  label?: string; client?: string; params?: Record<string, string>; tags?: string[];
  sensitivity?: string; criticality?: string;
}

/**
 * Creates a connector instance from a library entry. Secrets: when `allowSecrets` (web UI),
 * values are stored in the vault; otherwise (MCP) empty slots are requested for a person to fill.
 */
export function addFromCatalog(engine: Engine, vault: Vault, e: CatalogEntry, input: AddInput, by: Principal, opts: { allowSecrets: boolean }) {
  const params = input.params ?? {};
  for (const p of e.params) {
    if (p.secret && params[p.key] && !opts.allowSecrets) throw new UserError(`Don't send ${p.label} here. Add it under Settings → Credentials; a slot will be waiting.`);
    if (!p.secret && p.required && !(params[p.key] ?? p.default)?.trim()) throw new UserError(`${p.label} is required`);
  }
  const label = input.label?.trim() || undefined, client = input.client?.trim() || undefined;
  const id = uniqueId(engine, [e.id, client, label].filter(Boolean).join("-"));
  const values: Record<string, string> = {};
  for (const p of e.params) values[p.key] = p.secret ? `\${secret:${slot(id, p.key)}}` : (params[p.key] ?? p.default ?? "").trim();
  const t = fill(e.connector, values) as Record<string, unknown>;
  const sensitivity = input.sensitivity && (LEVELS as readonly string[]).includes(input.sensitivity) ? input.sensitivity : (t.sensitivity as string | undefined) ?? "viewer";
  if (levelIndex(sensitivity as never) > levelIndex(by.clearance)) throw new UserError(`You can't add a service above your own clearance (${by.clearance}).`);
  const def = {
    group: GROUP_BY_CATEGORY[e.category] ?? "Public SaaS", ...t,
    id, name: e.name, ...(label ? { label } : {}), ...(client ? { client } : {}), catalog: e.id,
    ...(e.icon ? { icon: e.icon } : {}), ...(e.link ? { link: fill(e.link, values) } : {}),
    sensitivity, ...(input.criticality ? { criticality: input.criticality } : {}),
    ...(Array.isArray(input.tags) && input.tags.length ? { tags: input.tags } : {}),
  };
  const v = validateConnector(def);
  if (!v.ok) throw new UserError(`That doesn't make a valid connector: ${v.errors.join("; ")}`);
  engine.syncConnectors([v.connector], "custom");
  engine.db.prepare("UPDATE check_state SET next_due = 0 WHERE check_id = ?").run(id);
  const missing: string[] = [];
  for (const p of e.params.filter(p => p.secret)) {
    const name = slot(id, p.key), val = params[p.key];
    if (opts.allowSecrets && val) vault.set(name, val, by.name);
    else { vault.request(name, `${p.label} for ${e.name}${label ? ` · ${label}` : ""}${client ? ` (${client})` : ""}`, by.name); missing.push(name); }
  }
  audit(engine.db, `${by.kind}:${by.name}`, "catalog.add", id, { entry: e.id, label, client });
  return { connector: v.connector, missing_credentials: missing };
}

/**
 * Copies an existing card for another tenant or client ("Microsoft 365 · Students").
 * By default the copy gets its own empty credential slots; shared credentials are opt-in.
 */
export function duplicateConnector(engine: Engine, vault: Vault, sourceId: string, input: { label?: string; client?: string; tags?: string[]; share_credentials?: boolean }, by: Principal) {
  const src = engine.connector(sourceId);
  if (!src) throw new UserError(`No connector "${sourceId}"`);
  const label = input.label?.trim() || undefined, client = input.client?.trim() || src.client;
  if (!label && client === src.client) throw new UserError("Give the copy a descriptor or a different client so the two cards can be told apart.");
  const id = uniqueId(engine, [src.catalog ?? src.id.replace(/-\d+$/, ""), client, label].filter(Boolean).join("-"));
  let options = src.options;
  const missing: string[] = [];
  if (!input.share_credentials) {
    let json = JSON.stringify(options);
    for (const name of secretRefs(options)) {
      const fresh = slot(id, name.replace(new RegExp(`^${src.id.replace(/-/g, "_")}_`), ""));
      json = json.split(`\${secret:${name}}`).join(`\${secret:${fresh}}`);
      vault.request(fresh, `Same kind as ${name}, for ${src.name}${label ? ` · ${label}` : ""}${client ? ` (${client})` : ""}`, by.name);
      missing.push(fresh);
    }
    options = JSON.parse(json);
  }
  const copy: Connector = { ...src, id, label, client, options, ...(Array.isArray(input.tags) ? { tags: input.tags } : {}) };
  const v = validateConnector(copy);
  if (!v.ok) throw new UserError(v.errors.join("; "));
  engine.syncConnectors([v.connector], "custom");
  engine.db.prepare("UPDATE check_state SET next_due = 0 WHERE check_id = ?").run(id);
  audit(engine.db, `${by.kind}:${by.name}`, "connector.duplicate", id, { from: sourceId, label, client, shared: !!input.share_credentials });
  return { connector: v.connector, missing_credentials: missing };
}

export function searchCatalog(entries: CatalogEntry[], q?: string, category?: string) {
  const t = q?.trim().toLowerCase();
  return entries.filter(e => (!category || e.category.toLowerCase() === category.toLowerCase())
    && (!t || [e.name, e.category, e.how, e.pattern, e.id].some(x => x.toLowerCase().includes(t))));
}

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { stringify as toYaml } from "yaml";
import { audit } from "../db/index.ts";
import { can, canSee, levelIndex, type Permission, type Principal } from "../access/policy.ts";
import { DRIVERS } from "../connectors/drivers/index.ts";
import { parseConnectorYaml } from "../connectors/registry.ts";
import { redact } from "../connectors/fetch.ts";
import { secretRefs, type Vault } from "../secrets/vault.ts";
import type { Engine } from "../engine/engine.ts";
import type { Runner } from "../engine/runner.ts";
import { rollup } from "../engine/rollup.ts";
import { normTag } from "../connectors/schema.ts";
import { getIncident, incidentMarkdown, listIncidents } from "../engine/incidents.ts";
import { addFromCatalog, duplicateConnector, publicEntry, searchCatalog, type CatalogEntry } from "../catalog/catalog.ts";

// MCP tools for building connectors with any LLM client.
// The assistant can read docs, validate, dry-run and save DRAFTS, and ask for credential slots.
// It can never read a credential value or enable a connector: a person does that in the web UI.

export interface ToolContext { engine: Engine; runner: Runner; vault: Vault; principal: Principal; catalog?: CatalogEntry[] }

const text = (v: unknown) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }] });
const fail = (msg: string) => ({ content: [{ type: "text" as const, text: msg }], isError: true });

export function buildMcpServer(ctx: ToolContext): McpServer {
  const { engine, runner, vault, principal: p } = ctx;
  const server = new McpServer(
    { name: "it-mission-control", version: "0.1.0" },
    { instructions: "Tools for authoring Mission Control connectors. Start with list_drivers and describe_driver, write a connector as YAML, run validate_connector and test_connector, then save_connector_draft. Put credentials in YAML only as ${secret:name}; use request_credential to create the slot, and tell the user to paste the value under Settings → Credentials. An admin enables drafts in the web UI." },
  );
  const need = (perm: Permission) => can(p, perm) ? null : fail(`This token lacks the "${perm}" permission.`);

  server.registerTool("list_drivers", {
    title: "List connector drivers",
    description: "Built-in drivers a connector can use, with what each one reads.",
  }, async () => text(Object.values(DRIVERS).map(d => ({ name: d.name, kind: d.kind, summary: d.summary }))));

  server.registerTool("describe_driver", {
    title: "Describe a driver",
    description: "Options schema (JSON Schema) and a complete example connector file for one driver.",
    inputSchema: { name: z.string() },
  }, async ({ name }) => {
    const d = DRIVERS[name];
    if (!d) return fail(`Unknown driver "${name}". Use list_drivers.`);
    return text({ name: d.name, kind: d.kind, summary: d.summary, options_schema: z.toJSONSchema(d.options, { io: "input", unrepresentable: "any" }), example_yaml: d.example });
  });

  server.registerTool("list_connectors", {
    title: "List connectors",
    description: "Connectors you are cleared to see, with driver, source (repo/custom/draft), enabled flag, client, tags and current state. Optionally only one client or tag.",
    inputSchema: { client: z.string().optional(), tag: z.string().optional() },
  }, async ({ client, tag }) => text(engine.checks()
    .filter(r => canSee(p, r.connector))
    .filter(r => !client || r.connector.client?.toLowerCase() === client.toLowerCase())
    .filter(r => !tag || (r.connector.tags ?? []).includes(normTag(tag)))
    .map(r => ({ id: r.id, name: r.connector.name, label: r.connector.label, client: r.connector.client, tags: r.connector.tags ?? [], driver: r.connector.driver, source: r.source, enabled: !!r.enabled, state: engine.state(r.id)?.state, sensitivity: r.connector.sensitivity }))));

  server.registerTool("tag_connector", {
    title: "Set a service's client and tags",
    description: "Sets the client (organization) and/or tags on a service. Boards that show a client or tag pick it up straight away. Tags are short lowercase words such as \"animas\", \"campus-north\" or \"tier-1\". Omitted fields stay as they are; pass client \"\" to clear it. add_tags/remove_tags edit the list instead of replacing it.",
    inputSchema: { id: z.string(), client: z.string().max(60).optional(), tags: z.array(z.string()).max(20).optional(), add_tags: z.array(z.string()).optional(), remove_tags: z.array(z.string()).optional() },
  }, async ({ id, client, tags, add_tags, remove_tags }) => {
    const denied = need("manage_connectors"); if (denied) return denied;
    const c = engine.connector(id);
    if (!c || !canSee(p, c)) return fail(`No connector "${id}".`);
    let next = tags ?? c.tags ?? [];
    if (add_tags) next = [...next, ...add_tags];
    if (remove_tags) { const drop = remove_tags.map(normTag); next = next.filter(t => !drop.includes(normTag(t))); }
    try {
      engine.setMeta(id, { client: client === undefined ? c.client ?? null : client || null, tags: next }, `${p.kind}:${p.name}`);
      audit(engine.db, `${p.kind}:${p.name}`, "check.meta", id);
      const after = engine.connector(id)!;
      return text({ id, client: after.client ?? null, tags: after.tags });
    } catch (err) { return fail((err as Error).message); }
  });

  server.registerTool("client_overview", {
    title: "Overall status per client or tag",
    description: "One line per client (or per tag): the worst current state of its services, how many there are, and which need attention. Services without a client are grouped as key null (in-house).",
    inputSchema: { by: z.enum(["client", "tag"]).optional() },
  }, async ({ by }) => text(rollup(engine, p, by ?? "client")));

  server.registerTool("get_connector", {
    title: "Get a connector",
    description: "The connector definition as YAML. Credentials appear only as ${secret:name} references.",
    inputSchema: { id: z.string() },
  }, async ({ id }) => {
    const c = engine.connector(id);
    if (!c || !canSee(p, c)) return fail(`No connector "${id}".`); // same answer whether hidden or absent
    return text(toYaml(c));
  });

  server.registerTool("validate_connector", {
    title: "Validate a connector",
    description: "Checks a connector YAML against the envelope and driver schema. Reports credentials it references that aren't set yet.",
    inputSchema: { yaml: z.string() },
  }, async ({ yaml }) => {
    const r = parseConnectorYaml(yaml);
    if (!r.ok) return text({ valid: false, errors: r.errors });
    const set = new Set(vault.list().filter(s => s.set).map(s => s.name));
    return text({ valid: true, id: r.connector.id, driver: r.connector.driver, missing_credentials: secretRefs(r.connector.options).filter(n => !set.has(n)) });
  });

  server.registerTool("test_connector", {
    title: "Dry-run a connector",
    description: "Polls the source once using stored credentials and returns the state and issues it would produce. Nothing is saved.",
    inputSchema: { yaml: z.string() },
  }, async ({ yaml }) => {
    const denied = need("manage_connectors"); if (denied) return denied;
    const r = parseConnectorYaml(yaml);
    if (!r.ok) return text({ valid: false, errors: r.errors });
    const result = await runner.dryRun(r.connector);
    if (!result.ok) return text({ valid: true, ran: false, error: result.error, missing_credentials: result.missing ?? [] });
    const issues = result.observation.issues;
    const state = issues.length ? issues.map(i => i.state).sort((a, b) => ["crit", "warn", "stale", "maint"].indexOf(a) - ["crit", "warn", "stale", "maint"].indexOf(b))[0] : "ok";
    // Belt and braces: scrub any credential that a source echoed back into a summary.
    const used = vault.resolve(r.connector.options).used;
    return text(JSON.parse(redact(JSON.stringify({ valid: true, ran: true, ms: result.ms, state, ok_summary: result.observation.okSummary, issues }), used)));
  });

  server.registerTool("save_connector_draft", {
    title: "Save a connector draft",
    description: "Stores the connector as a disabled draft. A dashboard or instance admin reviews and enables it in the web UI.",
    inputSchema: { yaml: z.string() },
  }, async ({ yaml }) => {
    const denied = need("manage_connectors"); if (denied) return denied;
    const r = parseConnectorYaml(yaml);
    if (!r.ok) return text({ saved: false, errors: r.errors });
    const c = r.connector;
    if (levelIndex(c.sensitivity) > levelIndex(p.clearance)) return fail(`You can't create a connector above your own clearance (${p.clearance}).`);
    const existing = engine.checks().find(x => x.id === c.id);
    if (existing && existing.source !== "draft") return fail(`"${c.id}" already exists and isn't a draft. Pick another id.`);
    engine.syncConnectors([c], "draft");
    audit(engine.db, `${p.kind}:${p.name}`, "connector.draft", c.id);
    return text({ saved: true, id: c.id, status: "draft (disabled)", next: "Ask an admin to review it under Connectors and enable it. Add any missing credentials under Settings → Credentials." });
  });

  // ----- the source library: vetted templates, so adding from it is live straight away -----
  server.registerTool("search_catalog", {
    title: "Search the source library",
    description: "Documented, ready-made sources (status pages, tenant APIs, ping/TCP/DNS/TLS checks, heartbeats, Uptime Kuma, social). Filter by text or category.",
    inputSchema: { q: z.string().optional(), category: z.string().optional() },
  }, async ({ q, category }) => text(searchCatalog(ctx.catalog ?? [], q, category).map(publicEntry)));

  server.registerTool("add_from_catalog", {
    title: "Add a service from the library",
    description: "Creates a live card from a library entry. Give a label (descriptor, e.g. \"Students tenant\") and a client for MSP use. Pass only non-secret params; secret params become empty credential slots for a person to fill in the web UI.",
    inputSchema: { entry: z.string(), label: z.string().optional(), client: z.string().optional(), params: z.record(z.string(), z.string()).optional(), tags: z.array(z.string()).max(20).optional(),
      sensitivity: z.enum(["public", "guest", "viewer", "sensitive", "secret"]).optional(), criticality: z.enum(["high", "normal", "low"]).optional() },
  }, async ({ entry, ...input }) => {
    const denied = need("manage_connectors"); if (denied) return denied;
    const e = (ctx.catalog ?? []).find(x => x.id === entry);
    if (!e) return fail(`No library entry "${entry}". Use search_catalog.`);
    try {
      const r = addFromCatalog(engine, vault, e, input, p, { allowSecrets: false });
      return text({ added: r.connector.id, name: r.connector.name, label: r.connector.label, client: r.connector.client,
        missing_credentials: r.missing_credentials,
        next: r.missing_credentials.length ? `The card shows "waiting for credentials" until someone fills ${r.missing_credentials.join(", ")} under Settings → Credentials.` : "It polls within a few seconds." });
    } catch (err) { return fail((err as Error).message); }
  });

  server.registerTool("duplicate_connector", {
    title: "Duplicate a card for another tenant or client",
    description: "Copies an existing connector with a new descriptor and/or client, e.g. a second Microsoft 365 tenant. The copy gets its own empty credential slots unless share_credentials is true.",
    inputSchema: { id: z.string(), label: z.string().optional(), client: z.string().optional(), tags: z.array(z.string()).max(20).optional(), share_credentials: z.boolean().optional() },
  }, async ({ id, ...input }) => {
    const denied = need("manage_connectors"); if (denied) return denied;
    const c = engine.connector(id);
    if (!c || !canSee(p, c)) return fail(`No connector "${id}".`);
    try {
      const r = duplicateConnector(engine, vault, id, input, p);
      return text({ added: r.connector.id, label: r.connector.label, client: r.connector.client, tags: r.connector.tags, missing_credentials: r.missing_credentials });
    } catch (err) { return fail((err as Error).message); }
  });

  server.registerTool("list_incidents", {
    title: "List incidents",
    description: "Incidents you are cleared to see. Filter by status (open, closed, tracked, archived, all), check id, or text such as a vendor reference (SP1489449).",
    inputSchema: { status: z.enum(["open", "closed", "tracked", "archived", "all"]).optional(), check: z.string().optional(), q: z.string().optional() },
  }, async ({ status, check, q }) => text(listIncidents(engine, p, { status, check, q, limit: 100 })));

  server.registerTool("get_incident", {
    title: "Get an incident",
    description: "One incident's full record as Markdown: service, status, impact, and the timeline of vendor updates, state changes, actions and notes.",
    inputSchema: { id: z.number().int() },
  }, async ({ id }) => {
    const i = getIncident(engine, p, id);
    return i ? text(incidentMarkdown(i)) : fail(`No incident ${id}.`);
  });

  server.registerTool("list_credentials", {
    title: "List credential slots",
    description: "Names of stored credentials and whether each has a value. Values are never returned.",
  }, async () => {
    const denied = need("manage_connectors"); if (denied) return denied;
    return text(vault.list().map(s => ({ name: s.name, has_value: s.set, description: s.description })));
  });

  server.registerTool("request_credential", {
    title: "Request a credential",
    description: "Creates an empty credential slot with a description so a person can paste the value in the web UI. Never send the value itself here.",
    inputSchema: { name: z.string().regex(/^[a-z0-9_]{2,64}$/), description: z.string().max(300) },
  }, async ({ name, description }) => {
    const denied = need("manage_connectors"); if (denied) return denied;
    vault.request(name, description, `${p.kind}:${p.name}`);
    return text({ requested: name, next: `Ask the user to paste the value under Settings → Credentials → ${name}. Reference it in YAML as \${secret:${name}}.` });
  });

  return server;
}

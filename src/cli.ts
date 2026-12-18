import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { boot, loadKey } from "./app.ts";
import { config } from "./config.ts";
import { loadConnectorDir, parseConnectorYaml } from "./connectors/registry.ts";
import { createApiToken, createUser } from "./access/identity.ts";
import { isLevel, isRole, type Principal } from "./access/policy.ts";
import { worst } from "./model.ts";
import { wrapUi } from "./http/server.ts";
import { addFromCatalog, loadCatalog, publicEntry, PATTERNS } from "./catalog/catalog.ts";
import { DRIVERS } from "./connectors/drivers/index.ts";

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name: string) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
const positional = rest.filter((a, i) => !a.startsWith("--") && !rest[i - 1]?.startsWith("--"));
const key = () => loadKey({ env: config.secretKeyEnv, file: config.secretKeyFile });

const HELP = `Mission Control CLI

  validate [dir]                       Check every connector file, template and library entry
  catalog:export [file]                Write the library as JSON (default prototype/catalog.json)
  catalog:docs                         Regenerate the library table in docs/SOURCES.md
  poll <id | file.yaml>                Poll one connector once and print what it would show
  snapshot [--out site/status.json]    Poll all public connectors once; writes the public demo feed
  live-check [--json out.json] [--md out.md]
                                       Poll every source that needs no credentials (library and
                                       connectors/public) against the real endpoints; report only
  user:add <username> --role <role> [--clearance <level>] [--groups a,b]
                                       Password comes from IMC_PASSWORD, or one is generated
  token:add <username> [--name "Claude"] [--scopes view,manage_connectors]
                                       API token for an MCP client, printed once
  secret:set <name>                    Reads the value from stdin
`;

async function main() {
  switch (cmd) {
    case "validate": {
      const dir = positional[0] ?? config.connectorsDir;
      let bad = 0, good = 0;
      for (const sub of ["", "templates"]) {
        const d = sub ? join(dir, sub) : dir;
        if (!existsSync(d)) continue;
        for (const f of loadConnectorDir(d)) {
          if (f.result.ok) { good++; continue; }
          bad++; console.error(`✗ ${join(sub, f.file)}\n    ${f.result.errors.join("\n    ")}`);
        }
      }
      console.log(`${good} connector file(s) valid, ${bad} with problems`);
      const cat = loadCatalog(config.catalogDir);
      for (const p of cat.problems) console.error(`✗ catalog: ${p}`);
      console.log(`${cat.entries.length} library entries valid, ${cat.problems.length} with problems`);
      process.exit(bad || cat.problems.length ? 1 : 0);
    }
    case "catalog:export": {
      const out = positional[0] ?? join(config.root, "prototype/catalog.json");
      const { entries } = loadCatalog(config.catalogDir);
      writeFileSync(out, JSON.stringify({ patterns: PATTERNS, entries: entries.map(publicEntry) }, null, 1));
      console.log(`Wrote ${entries.length} entries to ${out}`);
      return;
    }
    case "catalog:docs": {
      const file = join(config.root, "docs/SOURCES.md");
      const { entries } = loadCatalog(config.catalogDir);
      const start = "<!-- library:start -->", end = "<!-- library:end -->";
      const cats = [...new Set(entries.map(e => e.category))];
      const table = cats.map(cat => [`### ${cat}`, "", "| Source | Pattern | Reads | Asks for |", "|---|---|---|---|",
        ...entries.filter(e => e.category === cat).map(e => `| **${e.name}** (\`${e.id}\`) | ${PATTERNS[e.pattern]} | ${e.how.replace(/\|/g, "\\|")} | ${e.params.map(p => p.secret ? `${p.label} 🔒` : p.label).join(", ") || "nothing"} |`), ""].join("\n")).join("\n");
      const doc = readFileSync(file, "utf8");
      writeFileSync(file, doc.slice(0, doc.indexOf(start) + start.length) + "\n\n" + table + "\n" + doc.slice(doc.indexOf(end)));
      console.log(`Updated ${file} with ${entries.length} entries`);
      return;
    }
    case "poll": {
      const target = positional[0]; if (!target) throw new Error("poll needs a connector id or a YAML file");
      const { engine, runner } = boot({ db: config.db, connectorsDir: config.connectorsDir, key: key() });
      let c = engine.connector(target);
      if (!c && existsSync(target)) {
        const r = parseConnectorYaml(readFileSync(target, "utf8"));
        if (!r.ok) throw new Error(r.errors.join("\n"));
        c = r.connector;
      }
      if (!c) throw new Error(`No connector "${target}"`);
      const r = await runner.dryRun(c);
      console.log(JSON.stringify(r, null, 2));
      process.exit(r.ok ? 0 : 1);
    }
    case "snapshot": {
      // Public demo feed: only connectors marked public, polled once, no database writes.
      const out = flag("out") ?? join(config.root, "site/status.json");
      const { engine, runner } = boot({ db: ":memory:", connectorsDir: config.connectorsDir, key: randomBytes(32) });
      const pub = engine.checks().filter(r => r.enabled && r.connector.sensitivity === "public");
      const checks = await Promise.all(pub.map(async ({ connector: c }) => {
        const r = await runner.dryRun(c);
        const issues = r.ok ? r.observation.issues : [];
        return {
          id: c.id, name: c.name, group: c.group, icon: c.icon ?? null, link: c.link ?? null, driver: c.driver,
          platform: c.platform, components: c.components,
          state: r.ok ? worst(issues.map(i => i.state)) : "stale",
          summary: r.ok ? (issues[0]?.summary ?? r.observation.okSummary ?? "Operational") : `Can't read source: ${r.error}`,
          issues,
        };
      }));
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify({ generated_at: Date.now(), checks }, null, 2));
      // The page that reads it: the same UI in public (read-only, browser-history) mode.
      writeFileSync(join(dirname(out), "index.html"), wrapUi(readFileSync(config.uiFile, "utf8"), "public"));
      console.log(`Wrote ${checks.length} checks to ${out} and the page to ${join(dirname(out), "index.html")}`);
      return;
    }
    case "live-check": {
      // Each library entry is built exactly as "+ Add service" would build it, in a throwaway
      // database, then polled once. Reports what each source says; never fails on a vendor outage.
      const { engine, runner, vault } = boot({ db: ":memory:", connectorsDir: config.connectorsDir, key: randomBytes(32) });
      const admin: Principal = { kind: "user", id: "0", name: "live-check", role: "instance_admin", clearance: "secret", groups: [] };
      const targets: { source: string; id: string }[] = [];
      for (const r of engine.checks()) if (r.connector.sensitivity === "public") targets.push({ source: "connectors/public", id: r.id });
      for (const e of loadCatalog(config.catalogDir).entries) {
        if (!DRIVERS[String(e.connector.driver)]?.poll) continue;                      // push sources: nothing to poll
        if (e.params.some(p => p.secret || (p.required && p.default === undefined))) continue; // needs something from you
        targets.push({ source: "library", id: addFromCatalog(engine, vault, e, { label: "live-check" }, admin, { allowSecrets: false }).connector.id });
      }
      const rows = await Promise.all(targets.map(async t => {
        const c = engine.connector(t.id)!;
        const r = await runner.dryRun(c);
        const issues = r.ok ? r.observation.issues : [];
        return {
          source: t.source, id: c.catalog ?? c.id, name: c.name, driver: c.driver, url: String(c.options.url ?? c.options.resolver ?? c.options.host ?? ""),
          ok: r.ok, ms: r.ok ? r.ms : null, state: r.ok ? worst(issues.map(i => i.state)) : "stale",
          summary: r.ok ? (issues[0] ? `${issues[0].ref ? issues[0].ref + ": " : ""}${issues[0].summary}` : r.observation.okSummary ?? "Operational") : r.error,
          issues: issues.length, components: r.ok ? [...new Set(issues.flatMap(i => i.components ?? []))].length : 0,
          detail: issues.slice(0, 12).map(i => ({ key: i.key, state: i.state, summary: i.summary, detail: i.detail?.slice(0, 160), components: i.components ?? [] })),
        };
      }));
      rows.sort((a, b) => Number(a.ok) - Number(b.ok) || a.source.localeCompare(b.source) || a.name.localeCompare(b.name));
      const read = rows.filter(r => r.ok).length;
      const md = [`# Live source check`, "", `${new Date().toISOString()} · ${read} of ${rows.length} sources read`, "",
        "| | Source | From | Driver | State | Issues | ms | What it said |", "|---|---|---|---|---|---|---|---|",
        ...rows.map(r => `| ${r.ok ? "✅" : "❌"} | **${r.name}** (\`${r.id}\`) | ${r.source} | ${r.driver} | ${r.state} | ${r.issues} | ${r.ms ?? ""} | ${r.summary.replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 140)} |`), "",
        "## Sources that couldn't be read", "", ...rows.filter(r => !r.ok).map(r => `- **${r.name}** (\`${r.id}\`, ${r.url}): ${r.summary}`), "",
        // What each source is reporting right now, so noisy ones can be tuned.
        "## Open issues by source", "",
        ...[...new Map(rows.filter(r => r.issues).map(r => [r.id, r])).values()].flatMap(r => [`### ${r.name} (${r.issues})`, "",
          ...r.detail.map(d => `- \`${d.key}\` ${d.state}: ${d.summary}${d.components.length ? ` [${d.components.join(", ")}]` : ""}${d.detail ? ` — ${d.detail}` : ""}`.replace(/\s+/g, " ")), ""])].join("\n");
      if (flag("json")) writeFileSync(flag("json")!, JSON.stringify({ checked_at: Date.now(), rows }, null, 2));
      if (flag("md")) writeFileSync(flag("md")!, md);
      console.log(md);
      return;
    }
    case "user:add": {
      const username = positional[0], role = flag("role"), clearance = flag("clearance");
      if (!username || !isRole(role)) throw new Error("Usage: user:add <username> --role <global_admin|instance_admin|dashboard_admin|technician|viewer|guest>");
      if (clearance && !isLevel(clearance)) throw new Error("Unknown clearance");
      const password = process.env.IMC_PASSWORD ?? randomBytes(12).toString("base64url");
      const { db } = boot({ db: config.db, key: key() });
      await createUser(db, { username, password, role, clearance: clearance as never, groups: flag("groups")?.split(",").filter(Boolean) });
      console.log(`Created ${username} (${role}).${process.env.IMC_PASSWORD ? "" : `\nPassword: ${password}\nChange it after first sign-in.`}`);
      return;
    }
    case "token:add": {
      const { db } = boot({ db: config.db, key: key() });
      const u = db.prepare("SELECT id, username, role, clearance FROM users WHERE username = ?").get(positional[0] ?? "") as
        { id: number; username: string; role: never; clearance: never } | undefined;
      if (!u) throw new Error("token:add needs an existing username");
      const by: Principal = { kind: "user", id: String(u.id), name: u.username, role: u.role, clearance: u.clearance, groups: [] };
      const t = createApiToken(db, by, flag("name") ?? "MCP client", (flag("scopes") ?? "view,manage_connectors").split(",") as never);
      console.log(`Token (shown once): ${t.token}\nMCP endpoint: ${config.publicUrl}/mcp  (Authorization: Bearer <token>)`);
      return;
    }
    case "secret:set": {
      const name = positional[0]; if (!name) throw new Error("secret:set needs a name");
      const value = readFileSync(0, "utf8").replace(/\r?\n$/, "");
      const { vault } = boot({ db: config.db, key: key() });
      vault.set(name, value, "cli");
      console.log(`Stored ${name}.`);
      return;
    }
    default:
      console.log(HELP);
      process.exit(cmd ? 1 : 0);
  }
}

main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

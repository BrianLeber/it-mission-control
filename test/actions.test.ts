import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, min } from "./helpers.ts";
import { getIncident, incidentMarkdown, listIncidents } from "../src/engine/incidents.ts";
import { visibleChecks } from "../src/engine/views.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIGRATIONS, openDb } from "../src/db/index.ts";
import type { Principal } from "../src/access/policy.ts";

// "Do we need to take action?" Every incident says whose move it is: ours, the vendor's,
// or nobody's. Defaults come from the kind of source; a person's choice always stands.

const tech: Principal = { kind: "user", id: "1", name: "tech", role: "technician", clearance: "viewer", groups: [] };
const anon: Principal = { kind: "anonymous", id: "", name: "anonymous", role: "guest", clearance: "public", groups: [] };
const open = (engine: Parameters<typeof listIncidents>[0], check?: string) => listIncidents(engine, tech, { status: "open", check });

test("defaults: vendor feeds are the vendor's, our own checks are ours, maintenance is nobody's", () => {
  const { engine } = setup(
    { id: "zoom", driver: "statuspage" },
    { id: "web", driver: "http", options: { url: "https://web.test/" } },
    { id: "backup", driver: "heartbeat", options: {} },
    { id: "kb", driver: "statuspage", action: "ours" }, // a vendor page for something we run ourselves
  );
  engine.observe("zoom", { issues: [{ key: "i1", state: "crit", summary: "Meetings failing" }] }, "Statuspage API", min(1));
  engine.observe("zoom", { issues: [{ key: "m1", state: "maint", summary: "Phone maintenance" }, { key: "i1", state: "crit", summary: "Meetings failing" }] }, "Statuspage API", min(2));
  engine.observe("web", { issues: [{ key: "status", state: "crit", summary: "HTTP 503" }] }, "HTTP check", min(1));
  engine.push("backup", { state: "crit", summary: "Job failed" }, "Heartbeat", min(1));
  engine.observe("kb", { issues: [{ key: "x", state: "warn", summary: "Slow" }] }, "Statuspage API", min(1));

  const by = (check: string, key?: string) => open(engine, check).find(i => !key || i.title === key)!.action;
  assert.equal(by("zoom", "Meetings failing"), "vendor");
  assert.equal(by("zoom", "Phone maintenance"), "none");
  assert.equal(by("web"), "ours");
  assert.equal(by("backup"), "ours");
  assert.equal(by("kb"), "ours", "the connector file can say whose move it is");
});

test("can't read a vendor's feed: that's ours to look at; so is anything a person reports", () => {
  const { engine } = setup({ id: "zoom", driver: "statuspage" });
  engine.fail("zoom", "ENOTFOUND", "Statuspage API", min(1), { immediate: true });
  assert.equal(open(engine)[0].action, "ours");
  const id = engine.reportIssue("zoom", { state: "warn", title: "Recordings not saving" }, "tech", min(2));
  assert.equal(getIncident(engine, tech, id)!.action, "ours");
});

test("maintenance that turns into an outage becomes the vendor's move, unless a person already decided", () => {
  const { engine } = setup({ id: "zoom", driver: "statuspage" });
  engine.observe("zoom", { issues: [{ key: "m1", state: "maint", summary: "Upgrade" }] }, "Statuspage API", min(1));
  const id = open(engine)[0].id;
  engine.observe("zoom", { issues: [{ key: "m1", state: "crit", summary: "Upgrade went wrong" }] }, "Statuspage API", min(2));
  let inc = getIncident(engine, tech, id)!;
  assert.equal(inc.action, "vendor");
  assert.equal(inc.actionBy, null, "still the automatic default");
  assert.ok(inc.updates.some(u => u.kind === "action" && u.text === "Action: Vendor's" && u.by === "Mission Control"));

  engine.setAction(id, { action: "ours", owner: "Dana", nextStep: "Move today's classes to Teams" }, "tech", min(3));
  engine.observe("zoom", { issues: [{ key: "m1", state: "maint", summary: "Back in maintenance" }] }, "Statuspage API", min(4));
  inc = getIncident(engine, tech, id)!;
  assert.equal(inc.action, "ours", "a person's choice stands");
  assert.deepEqual(inc.actionBy, { by: "tech", at: min(3) });
});

test("setAction: partial updates, clearing, one timeline line per change, validation", () => {
  const { engine } = setup({ id: "zoom", driver: "statuspage" });
  engine.observe("zoom", { issues: [{ key: "i1", state: "crit", summary: "Down" }] }, "Statuspage API", min(1));
  const id = open(engine)[0].id;

  engine.setAction(id, { owner: "  Dana   R. " }, "tech", min(2));
  let inc = getIncident(engine, tech, id)!;
  assert.equal(inc.action, "vendor", "untouched fields keep their value");
  assert.equal(inc.owner, "Dana R.", "whitespace tidied");

  engine.setAction(id, { action: "ours", nextStep: "Call the account rep" }, "tech", min(3));
  engine.setAction(id, { action: "ours", nextStep: "Call the account rep" }, "tech", min(4)); // no change, no timeline noise
  engine.setAction(id, { owner: "" }, "tech", min(5));
  inc = getIncident(engine, tech, id)!;
  assert.equal(inc.owner, null);
  assert.deepEqual(inc.updates.filter(u => u.kind === "action").map(u => u.text),
    ["Owner: Dana R.", "Action: Ours · Next step: Call the account rep", "Owner cleared"]);

  assert.throws(() => engine.setAction(id, { action: "someone" }, "tech"), /Action must be/);
  assert.throws(() => engine.setAction(999, { action: "ours" }, "tech"), /No such incident/);
  engine.observe("zoom", { issues: [] }, "Statuspage API", min(6));
  engine.observe("zoom", { issues: [] }, "Statuspage API", min(7));
  assert.throws(() => engine.setAction(id, { action: "none" }, "tech"), /closed/);
});

test("the card's action is the most demanding counted one; ignored parts don't count", () => {
  const { engine } = setup({ id: "m365", driver: "statuspage", platform: true, components: [{ name: "Teams", relevance: "ignore" }] });
  engine.observe("m365", { issues: [
    { key: "a", state: "warn", summary: "Mail slow", components: ["Exchange"] },
    { key: "b", state: "crit", summary: "Teams down", components: ["Teams"] },
  ] }, "Statuspage API", min(1));
  const view = () => visibleChecks(engine, tech, {}, min(2)).find(c => c.id === "m365")!;
  assert.equal(view().action, "vendor");
  const teams = open(engine, "m365").find(i => i.title === "Teams down");
  assert.equal(teams, undefined, "ignored incidents aren't in the Open list");
  const mail = open(engine, "m365")[0];
  engine.setAction(mail.id, { action: "ours", owner: "Sam" }, "tech", min(2));
  assert.equal(view().action, "ours");
  assert.equal(view().issues.find(i => i.id === mail.id)!.owner, "Sam");
  engine.observe("m365", { issues: [] }, "Statuspage API", min(3));
  engine.observe("m365", { issues: [] }, "Statuspage API", min(4));
  assert.equal(view().action, null, "nothing open, no action");
});

test("our queue: filter by action, ours listed first; owner stays internal", () => {
  const { engine } = setup({ id: "zoom", driver: "statuspage", sensitivity: "public" }, { id: "web", driver: "http", options: { url: "https://web.test/" }, sensitivity: "public" });
  engine.observe("zoom", { issues: [{ key: "i1", state: "crit", summary: "Zoom down" }] }, "Statuspage API", min(1));
  engine.observe("web", { issues: [{ key: "s", state: "warn", summary: "Web slow" }] }, "HTTP check", min(0));
  assert.deepEqual(listIncidents(engine, tech, { status: "open" }).map(i => i.title), ["Web slow", "Zoom down"], "ours first, even though older");
  assert.deepEqual(listIncidents(engine, tech, { status: "open", action: "ours" }).map(i => i.title), ["Web slow"]);

  const id = listIncidents(engine, tech, { action: "ours" })[0].id;
  engine.setAction(id, { owner: "Dana", nextStep: "Restart app pool" }, "tech", min(2));
  const pub = getIncident(engine, anon, id)!;
  assert.equal(pub.action, "ours", "whose move is fine to show");
  assert.equal(pub.owner, null);
  assert.equal(pub.nextStep, null);
  engine.addNote(id, "Dana is on it", "tech", min(2));
  assert.ok(!pub.updates.concat(getIncident(engine, anon, id)!.updates).some(u => /Dana/.test(u.text)), "not in the timeline either");
  assert.ok(getIncident(engine, anon, id)!.updates.some(u => u.kind === "opened"), "the source's own entries stay");
  assert.ok(getIncident(engine, tech, id)!.updates.some(u => u.kind === "note"), "staff still see everything");
  assert.equal(visibleChecks(engine, anon, { internal: false }, min(3)).find(c => c.id === "web")!.issues[0].owner, null);

  const md = incidentMarkdown(getIncident(engine, tech, id)!, min(3));
  assert.match(md, /- \*\*Action:\*\* Ours · owner: Dana · next: Restart app pool/);
});

test("migration: open incidents get a sensible action from their source", () => {
  // A database at the previous schema version, upgraded by openDb the way a deployment would be.
  const path = join(mkdtempSync(join(tmpdir(), "imc-mig-")), "old.db");
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE schema_version (v INTEGER NOT NULL); INSERT INTO schema_version VALUES (" + (MIGRATIONS.length - 1) + ")");
  for (const m of MIGRATIONS.slice(0, -1)) old.exec(m);
  const now = Date.now();
  const chk = old.prepare("INSERT INTO checks (id, def, source, enabled, created_at, updated_at) VALUES (?, ?, 'repo', 1, ?, ?)");
  chk.run("zoom", JSON.stringify({ driver: "statuspage" }), now, now);
  chk.run("web", JSON.stringify({ driver: "http" }), now, now);
  const ins = old.prepare("INSERT INTO issues (check_id, key, state, worst, summary, opened_at, last_seen_at, manual, closed_at) VALUES (?, ?, ?, ?, 'x', ?, ?, ?, ?)");
  ins.run("zoom", "i1", "crit", "crit", now, now, 0, null);
  ins.run("zoom", "m1", "maint", "maint", now, now, 0, null);
  ins.run("web", "s", "warn", "warn", now, now, 0, null);
  ins.run("zoom", "_signal", "stale", "stale", now, now, 0, null);
  ins.run("zoom", "manual:1", "warn", "warn", now, now, 1, null);
  ins.run("zoom", "old", "crit", "crit", now, now, 0, now); // closed: left as "none"
  old.close();

  const db = openDb(path);
  const rows = db.prepare("SELECT key, action FROM issues ORDER BY id").all() as { key: string; action: string }[];
  assert.deepEqual(rows.map(r => `${r.key}:${r.action}`), ["i1:vendor", "m1:none", "s:ours", "_signal:ours", "manual:1:ours", "old:none"]);
  db.close();
});

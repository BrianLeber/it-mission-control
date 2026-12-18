import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { boot } from "../src/app.ts";
import { createApp } from "../src/http/server.ts";
import { createUser } from "../src/access/identity.ts";
import type { SafeFetch } from "../src/connectors/fetch.ts";

// End to end over real HTTP: three people with different clearance, a board, a webhook, MCP.

const dir = mkdtempSync(join(tmpdir(), "imc-"));
writeFileSync(join(dir, "github.yaml"), `id: github\nname: GitHub\nsensitivity: public\nlink: https://www.githubstatus.com/\ndriver: statuspage\noptions: { url: "https://status.test/api/v2/summary.json" }\n`);
writeFileSync(join(dir, "jamf.yaml"), `id: jamf\nname: Jamf Pro\nsensitivity: viewer\ndriver: json\noptions:\n  url: https://jamf.test/healthCheck.html\n  headers: { Authorization: "Bearer \${secret:jamf_token}" }\n  rules: [{ path: "$.length", op: ">", value: 0, state: crit, summary: "Jamf unhealthy" }]\n`);
writeFileSync(join(dir, "payroll.yaml"), `id: payroll\nname: Payroll gateway\nsensitivity: secret\ngroups: [finance]\ndriver: http\noptions: { url: "https://payroll.test/health" }\n`);
writeFileSync(join(dir, "fs01.yaml"), `id: fs01\nname: FS01\nsensitivity: viewer\ndriver: webhook\n`);

const seen: { url: string; headers: Record<string, string> }[] = [];
const fakeFetch: SafeFetch = async (url, opts = {}) => {
  seen.push({ url, headers: opts.headers ?? {} });
  const body = url.includes("status.test")
    ? { status: { description: "Minor issue" }, components: [], incidents: [{ id: "i1", name: "Actions delayed", status: "investigating", impact: "minor" }] }
    : url.includes("jamf.test") ? [] : "OK";
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { status: 200, ok: true, headers: new Headers(), ms: 5, text, json: () => JSON.parse(text) };
};

let server: Server, base = "";
const app = boot({ db: ":memory:", connectorsDir: dir, catalogDir: join(import.meta.dirname, "..", "catalog"), key: randomBytes(32), fetch: fakeFetch });

before(async () => {
  await createUser(app.db, { username: "admin", password: "admin-password-123", role: "instance_admin" });
  await createUser(app.db, { username: "tech", password: "tech-password-123", role: "technician" });
  await createUser(app.db, { username: "fin", password: "fin-password-1234", role: "viewer", clearance: "secret", groups: ["finance"] });
  server = createApp({ ...app, config: { uiFile: join(import.meta.dirname, "..", "prototype", "index.html"), publicUrl: "http://imc.test", secureCookies: false } });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  app.vault.set("jamf_token", "jamf-secret-xyz", "test");
  await app.runner.tick();
});
after(() => server.close());

async function call(path: string, opts: { method?: string; body?: unknown; cookie?: string; csrf?: boolean; headers?: Record<string, string> } = {}) {
  const res = await fetch(base + path, {
    method: opts.method ?? "GET",
    headers: { "content-type": "application/json", ...(opts.cookie ? { cookie: opts.cookie } : {}), ...(opts.csrf === false ? {} : { "x-imc-request": "1" }), ...opts.headers },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const cookie = res.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
  const ct = res.headers.get("content-type") ?? "";
  return { status: res.status, cookie, data: ct.includes("json") ? await res.json() : await res.text() };
}
const signIn = async (u: string, p: string) => (await call("/api/login", { method: "POST", body: { username: u, password: p } })).cookie;
const ids = (d: any) => d.checks.map((c: any) => c.id).sort();

test("anonymous gets nothing until the public board is switched on", async () => {
  assert.equal((await call("/api/checks")).status, 401);
});

test("each person sees exactly what their clearance and groups allow", async () => {
  assert.deepEqual(ids((await call("/api/checks", { cookie: await signIn("tech", "tech-password-123") })).data), ["fs01", "github", "jamf"]);
  assert.deepEqual(ids((await call("/api/checks", { cookie: await signIn("admin", "admin-password-123") })).data), ["fs01", "github", "jamf"], "admins don't see secret checks by default");
  assert.deepEqual(ids((await call("/api/checks", { cookie: await signIn("fin", "fin-password-1234") })).data), ["fs01", "github", "jamf", "payroll"]);
});

test("polls ran with credentials resolved server-side", async () => {
  const jamf = seen.find(s => s.url.includes("jamf.test"));
  assert.equal(jamf?.headers.Authorization, "Bearer jamf-secret-xyz");
  const { data } = await call("/api/checks", { cookie: await signIn("tech", "tech-password-123") });
  const gh = data.checks.find((c: any) => c.id === "github");
  assert.equal(gh.state, "warn");
  assert.equal(gh.msg, "Actions delayed");
  assert.equal(gh.src, "poll 1h");
  assert.equal(gh.via, "Statuspage API");
});

test("hidden checks are indistinguishable from missing ones", async () => {
  const tech = await signIn("tech", "tech-password-123");
  const hidden = await call("/api/checks/payroll/snooze", { method: "POST", cookie: tech, body: { minutes: 15 } });
  const missing = await call("/api/checks/nope/snooze", { method: "POST", cookie: tech, body: { minutes: 15 } });
  assert.equal(hidden.status, 404);
  assert.deepEqual(hidden.data, missing.data);
});

test("cookie-authenticated writes need the CSRF header", async () => {
  const tech = await signIn("tech", "tech-password-123");
  assert.equal((await call("/api/checks/github/snooze", { method: "POST", cookie: tech, csrf: false, body: { minutes: 15 } })).status, 403);
  assert.equal((await call("/api/checks/github/snooze", { method: "POST", cookie: tech, body: { minutes: 15, note: "watching" } })).status, 200);
  const gh = (await call("/api/checks", { cookie: tech })).data.checks.find((c: any) => c.id === "github");
  assert.equal(gh.state, "ack");
  assert.equal(gh.snooze.note, "watching");
});

test("technicians can't manage boards, credentials or users", async () => {
  const tech = await signIn("tech", "tech-password-123");
  assert.equal((await call("/api/boards/codes", { method: "POST", cookie: tech, body: { name: "x" } })).status, 403);
  assert.equal((await call("/api/secrets", { cookie: tech })).status, 403);
  assert.equal((await call("/api/users", { cookie: tech })).status, 403);
});

test("share board: private services block sharing; a screen sees exactly its board", async () => {
  const admin = await signIn("admin", "admin-password-123");
  // The default IT board shows everything, which includes the secret Payroll gateway.
  const blocked = await call("/api/boards/codes", { method: "POST", cookie: admin, body: { name: "Lobby TV", view_id: "it" } });
  assert.equal(blocked.status, 400);
  assert.match(blocked.data.error, /^Sharing not allowed: IT board includes private services\.$/, "names stay hidden from someone who can't see them");
  const views = (await call("/api/views", { cookie: admin })).data.views;
  assert.equal(views.find((v: any) => v.id === "it").shareable, false);

  const { data: lobby } = await call("/api/views", { method: "POST", cookie: admin, body: { name: "Lobby board", checks: ["github", "jamf"] } });
  const { data: code } = await call("/api/boards/codes", { method: "POST", cookie: admin, body: { name: "Lobby TV", view_id: lobby.id } });
  assert.match(code.code, /^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
  const redeem = await call("/api/boards/redeem", { method: "POST", body: { code: code.code } });
  assert.equal(redeem.status, 200);
  assert.equal((await call("/api/boards/redeem", { method: "POST", body: { code: code.code } })).status, 400, "code is spent");
  const board = redeem.cookie;
  assert.deepEqual(ids((await call("/api/checks", { cookie: board })).data), ["github", "jamf"], "only the board's services");
  assert.equal((await call("/api/checks/github/clear", { method: "POST", cookie: board })).status, 403, "screens can't operate");
  const session = (await call("/api/session", { cookie: board })).data;
  assert.equal(session.principal.kind, "board");
  assert.equal(session.principal.view_name, "Lobby board");

  const list = (await call("/api/boards", { cookie: admin })).data.boards;
  assert.equal(list[0].view_name, "Lobby board");
  assert.equal((await call(`/api/views/${lobby.id}`, { method: "DELETE", cookie: admin })).status, 400, "can't delete a board screens still show");
  app.db.prepare("UPDATE boards SET expires_at = ?").run(Date.now() - 1);
  const expired = (await call("/api/session", { cookie: board })).data;
  assert.equal(expired.board_expired.name, "Lobby TV");
  assert.equal((await call(`/api/boards/${list[0].id}/reauthorize`, { method: "POST", cookie: admin })).status, 200);
  assert.equal((await call("/api/checks", { cookie: board })).status, 200, "back without re-pairing");
  // The finance viewer can see Payroll, so for them the block names it. (They can't share boards anyway.)
  const fin = await signIn("fin", "fin-password-1234");
  assert.deepEqual((await call("/api/views", { cookie: fin })).data.views.find((v: any) => v.id === "it").blocked_by, ["Payroll gateway"]);
});

test("public board shows public checks to anyone", async () => {
  const admin = await signIn("admin", "admin-password-123");
  await call("/api/settings", { method: "PATCH", cookie: admin, body: { public_board: true } });
  assert.deepEqual(ids((await call("/api/checks")).data), ["github"]);
  await call("/api/settings", { method: "PATCH", cookie: admin, body: { public_board: false } });
});

test("public board hides who snoozed or parked a check, and why", async () => {
  const admin = await signIn("admin", "admin-password-123"), tech = await signIn("tech", "tech-password-123");
  const anonGitHub = async () => {
    const r = await call("/api/checks");
    assert.equal(r.status, 200);
    return r.data.checks.find((c: any) => c.id === "github");
  };
  const assertNoOperatorDetail = (gh: any) => {
    const json = JSON.stringify(gh);
    for (const secret of ["tech", "Vendor ETA 3pm per Dana", "Waiting on renewal PO 4471"]) assert.ok(!json.includes(secret), `public view leaks ${secret}: ${json}`);
    assert.ok(gh.log.every((e: any) => e.o !== "Mission Control"), "operator lines stay off the public log");
    assert.ok(gh.log.some((e: any) => /Actions delayed/.test(e.m)), "source events still show");
  };
  await call("/api/settings", { method: "PATCH", cookie: admin, body: { public_board: true } });
  try {
    assert.equal((await call("/api/checks/github/snooze", { method: "POST", cookie: tech, body: { minutes: 30, note: "Vendor ETA 3pm per Dana" } })).status, 200);
    const snoozed = await anonGitHub();
    assert.equal(snoozed.state, "ack");
    assert.deepEqual(Object.keys(snoozed.snooze), ["until"]);
    assert.ok(snoozed.snooze.until > Date.now());
    assertNoOperatorDetail(snoozed);

    const until = new Date(Date.now() + 7 * 864e5).toISOString();
    assert.equal((await call("/api/checks/github/park", { method: "POST", cookie: tech, body: { reason: "Waiting on renewal PO 4471", until } })).status, 200);
    const parked = await anonGitHub();
    assert.equal(parked.parked.reason, "Known issue");
    assert.equal(parked.parked.by, undefined);
    assert.equal(parked.parked.until, Date.parse(until));
    assert.ok(parked.parked.untilLabel && parked.parked.untilLabel !== "unparked");
    assertNoOperatorDetail(parked);

    // The team still sees everything.
    const internal = (await call("/api/checks", { cookie: tech })).data.checks.find((c: any) => c.id === "github");
    assert.equal(internal.parked.by, "tech");
    assert.equal(internal.parked.reason, "Waiting on renewal PO 4471");
    assert.ok(internal.log.some((e: any) => e.m === 'Snoozed 30m by tech: "Vendor ETA 3pm per Dana"'));
  } finally {
    await call("/api/checks/github/unpark", { method: "POST", cookie: tech });
    await call("/api/settings", { method: "PATCH", cookie: admin, body: { public_board: false } });
  }
});

test("credentials are write-only", async () => {
  const admin = await signIn("admin", "admin-password-123");
  assert.equal((await call("/api/secrets/front_api_token", { method: "PUT", cookie: admin, body: { value: "tok-123456" } })).status, 200);
  const list = await call("/api/secrets", { cookie: admin });
  assert.ok(!JSON.stringify(list.data).includes("tok-123456"));
  assert.ok(list.data.some((s: any) => s.name === "front_api_token" && s.set));
});

test("webhooks need the derived token", async () => {
  assert.equal((await call("/api/ingest/fs01", { method: "POST", body: { state: "warn" }, headers: { authorization: "Bearer wrong" } })).status, 404);
  const admin = await signIn("admin", "admin-password-123");
  const ep = (await call("/api/connectors/fs01/endpoints", { cookie: admin })).data;
  const r = await call("/api/ingest/fs01", { method: "POST", body: { key: "disk", state: "warn", summary: "Disk D: 92%" }, headers: { authorization: ep.authorization } });
  assert.equal(r.status, 200);
  const fs = (await call("/api/checks", { cookie: admin })).data.checks.find((c: any) => c.id === "fs01");
  assert.equal(fs.state, "warn");
  assert.equal(fs.msg, "Disk D: 92%");
});

test("MCP: an assistant can draft and test connectors but not read credentials or enable them", async () => {
  const admin = await signIn("admin", "admin-password-123");
  const { data: tok } = await call("/api/tokens", { method: "POST", cookie: admin, body: { name: "Claude", scopes: ["view", "manage_connectors"] } });
  const rpc = async (method: string, params: unknown, id = 1) => {
    const res = await fetch(base + "/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${tok.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    return res.json() as Promise<any>;
  };
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(init.result.serverInfo.name, "it-mission-control");
  const tools = (await rpc("tools/list", {})).result.tools.map((t: any) => t.name);
  assert.ok(tools.includes("save_connector_draft") && tools.includes("test_connector"));
  assert.ok(!tools.some((t: string) => /secret_value|reveal|get_credential/.test(t)));

  const yaml = `id: intranet\nname: Intranet\ndriver: http\noptions: { url: "https://intranet.test/health", headers: { X-Key: "\${secret:jamf_token}" } }\n`;
  const tested = JSON.parse((await rpc("tools/call", { name: "test_connector", arguments: { yaml } })).result.content[0].text);
  assert.equal(tested.ran, true);
  assert.equal(tested.state, "ok");
  assert.ok(!JSON.stringify(tested).includes("jamf-secret-xyz"));

  const saved = JSON.parse((await rpc("tools/call", { name: "save_connector_draft", arguments: { yaml } })).result.content[0].text);
  assert.equal(saved.saved, true);
  assert.equal(app.engine.checks().find(c => c.id === "intranet")?.enabled, 0, "drafts start disabled");

  const tooHigh = await rpc("tools/call", { name: "save_connector_draft", arguments: { yaml: yaml.replace("id: intranet", "id: vault-x\nsensitivity: secret") } });
  assert.equal(tooHigh.result.isError, true);

  const creds = JSON.parse((await rpc("tools/call", { name: "list_credentials", arguments: {} })).result.content[0].text);
  assert.ok(creds.every((c: any) => !("value" in c)));
  assert.equal((await call("/api/connectors/intranet/enable", { method: "POST", cookie: admin })).status, 200);
  assert.equal(app.engine.checks().find(c => c.id === "intranet")?.source, "custom", "a person enabling it promotes the draft");
});

test("the UI is served with a strict CSP", async () => {
  const res = await fetch(base + "/");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.match(await res.text(), /^<!doctype html>/);
});

test("incidents API: find by vendor reference, track, note, export; hidden ones stay hidden", async () => {
  const tech = await signIn("tech", "tech-password-123");
  const found = (await call("/api/incidents?status=open&q=actions", { cookie: tech })).data.incidents;
  assert.equal(found.length, 1);
  const id = found[0].id;
  assert.equal((await call(`/api/incidents/${id}/track`, { method: "POST", cookie: tech, body: { on: true } })).status, 200);
  assert.equal((await call(`/api/incidents/${id}/notes`, { method: "POST", cookie: tech, body: { text: "Builds queued; told devs." } })).status, 200);
  const detail = (await call(`/api/incidents/${id}`, { cookie: tech })).data;
  assert.equal(detail.tracked.by, "tech");
  assert.ok(detail.updates.some((u: any) => u.kind === "note" && u.by === "tech"));
  const md = await call(`/api/incidents/${id}/export`, { cookie: tech });
  assert.match(md.data, /^# Actions delayed/);
  const gh = (await call("/api/checks", { cookie: tech })).data.checks.find((c: any) => c.id === "github");
  assert.equal(gh.issues[0].tracked, true);

  const fin = await signIn("fin", "fin-password-1234");
  const payroll = (await call("/api/incidents?check=payroll", { cookie: fin })).data.incidents;
  if (payroll.length) assert.equal((await call(`/api/incidents/${payroll[0].id}`, { cookie: tech })).status, 404);
  const board = await call("/api/incidents/" + id + "/track", { method: "POST", body: { on: false } });
  assert.notEqual(board.status, 200, "anonymous can't operate");
});

test("public board: incidents show what happened, not who did what or their notes", async () => {
  const admin = await signIn("admin", "admin-password-123"), tech = await signIn("tech", "tech-password-123");
  const secrets = ["tech", "Paged Dana at 2am", "Vendor ETA 3pm per Dana", "Waiting on renewal PO 4471", "Restarted the runner"];
  const assertClean = (what: string, body: unknown) => {
    const s = typeof body === "string" ? body : JSON.stringify(body);
    for (const x of secrets) assert.ok(!s.includes(x), `${what} leaks ${x}: ${s}`);
  };
  const gh = (await call("/api/incidents?status=open&q=actions", { cookie: tech })).data.incidents[0];
  assert.equal((await call(`/api/incidents/${gh.id}/track`, { method: "POST", cookie: tech, body: { on: true } })).status, 200);
  assert.equal((await call(`/api/incidents/${gh.id}/notes`, { method: "POST", cookie: tech, body: { text: "Paged Dana at 2am" } })).status, 200);
  assert.equal((await call("/api/checks/github/snooze", { method: "POST", cookie: tech, body: { minutes: 15, note: "Vendor ETA 3pm per Dana" } })).status, 200);
  assert.equal((await call("/api/checks/github/park", { method: "POST", cookie: tech, body: { reason: "Waiting on renewal PO 4471" } })).status, 200);
  assert.equal((await call("/api/checks/github/unpark", { method: "POST", cookie: tech })).status, 200);
  const rep = (await call("/api/checks/github/report", { method: "POST", cookie: tech, body: { state: "warn", title: "Pages builds failing" } })).data;
  assert.equal((await call(`/api/incidents/${rep.id}/resolve`, { method: "POST", cookie: tech, body: { note: "Restarted the runner" } })).status, 200);

  await call("/api/settings", { method: "PATCH", cookie: admin, body: { public_board: true } });
  try {
    const list = await call("/api/incidents");
    assert.equal(list.status, 200);
    assertClean("incident list", list.data);
    const pub = list.data.incidents.find((i: any) => i.id === gh.id);
    assert.ok(pub.tracked && pub.tracked.at && pub.tracked.by === undefined);

    const detail = (await call(`/api/incidents/${gh.id}`)).data;
    assertClean("incident detail", detail);
    assert.ok(!detail.updates.some((u: any) => u.kind === "note"), "notes are internal");
    assert.ok(detail.updates.every((u: any) => u.kind !== "action" || u.by === "Mission Control"), "people's actions are internal");
    assert.ok(detail.updates.some((u: any) => u.kind === "opened" && /Actions delayed/.test(u.text)), "what happened still shows");
    assertClean("incident export", (await call(`/api/incidents/${gh.id}/export`)).data);

    const reported = (await call(`/api/incidents/${rep.id}`)).data;
    assertClean("reported incident", reported);
    assert.ok(reported.updates.some((u: any) => u.kind === "opened" && u.by === "Reported by our team"));
    assert.ok(reported.updates.some((u: any) => u.kind === "closed" && u.by === "Our team"));
    assertClean("reported incident export", (await call(`/api/incidents/${rep.id}/export`)).data);

    // The team still sees everything.
    const internal = (await call(`/api/incidents/${gh.id}`, { cookie: tech })).data;
    assert.equal(internal.tracked.by, "tech");
    assert.ok(internal.updates.some((u: any) => u.kind === "note" && u.text === "Paged Dana at 2am" && u.by === "tech"));
    assert.ok(internal.updates.some((u: any) => u.kind === "action" && u.by === "tech" && /PO 4471/.test(u.text)));
  } finally {
    await call(`/api/incidents/${gh.id}/track`, { method: "POST", cookie: tech, body: { on: false } });
    await call("/api/settings", { method: "PATCH", cookie: admin, body: { public_board: false } });
  }
});

test("check now re-polls immediately; push-based checks say why they can't", async () => {
  const tech = await signIn("tech", "tech-password-123");
  const before = seen.length;
  const r = await call("/api/checks/github/poll", { method: "POST", cookie: tech });
  assert.equal(r.status, 200);
  assert.ok(seen.length > before, "the source was asked again");
  const push = await call("/api/checks/fs01/poll", { method: "POST", cookie: tech });
  assert.equal(push.status, 400);
  assert.match(push.data.error, /push-based/);
});

test("report, resolve and relevance over HTTP, with the right permissions", async () => {
  const tech = await signIn("tech", "tech-password-123");
  const r = await call("/api/checks/jamf/report", { method: "POST", cookie: tech, body: { state: "warn", title: "Self Service slow to load", detail: "Confirmed on 3 Macs" } });
  assert.equal(r.status, 200);
  const jamf = (await call("/api/checks", { cookie: tech })).data.checks.find((c: any) => c.id === "jamf");
  assert.equal(jamf.state, "warn");
  assert.equal((await call(`/api/incidents/${r.data.id}/resolve`, { method: "POST", cookie: tech, body: { note: "Cleared after restart" } })).status, 200);
  assert.equal((await call("/api/checks/github/components/Actions", { method: "PUT", cookie: tech, body: { relevance: "ignore" } })).status, 403, "technicians can't decide what we use");
  const admin = await signIn("admin", "admin-password-123");
  assert.equal((await call("/api/checks/github/components/Actions", { method: "PUT", cookie: admin, body: { relevance: "ignore" } })).status, 200);
});

test("card size is shared and needs operate; demo connectors say so", async () => {
  const tech = await signIn("tech", "tech-password-123");
  assert.equal((await call("/api/checks/github/display", { method: "PUT", cookie: tech, body: { size: "logo" } })).status, 200);
  assert.equal((await call("/api/checks/github/display", { method: "PUT", cookie: tech, body: { size: "huge" } })).status, 400);
  const gh = (await call("/api/checks", { cookie: await signIn("admin", "admin-password-123") })).data.checks.find((c: any) => c.id === "github");
  assert.equal(gh.size, "logo", "everyone sees the same size");
  assert.equal(gh.demo, false);
  const board = await call("/api/checks/github/display", { method: "PUT", body: { size: "full" } });
  assert.notEqual(board.status, 200);
});

test("MSP over MCP: add a client's Microsoft 365 from the library, duplicate a card, scope a board to the client", async () => {
  const admin = await signIn("admin", "admin-password-123");
  const { data: tok } = await call("/api/tokens", { method: "POST", cookie: admin, body: { name: "Claude", scopes: ["view", "manage_connectors"] } });
  const rpc = async (name: string, args: unknown) => {
    const res = await fetch(base + "/mcp", { method: "POST", headers: { authorization: `Bearer ${tok.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const j = await res.json() as any;
    return { error: j.result.isError, data: j.result.isError ? j.result.content[0].text : JSON.parse(j.result.content[0].text) };
  };
  const found = (await rpc("search_catalog", { q: "microsoft 365" })).data;
  assert.equal(found[0].id, "microsoft-365");
  assert.ok(found[0].params.some((p: any) => p.key === "client_secret" && p.secret));
  const added = (await rpc("add_from_catalog", { entry: "microsoft-365", client: "Animas", label: "Main tenant", params: { tenant_id: "t-animas", client_id: "c-animas" } })).data;
  assert.equal(added.added, "microsoft-365-animas-main-tenant");
  assert.deepEqual(added.missing_credentials, ["microsoft_365_animas_main_tenant_client_secret"]);
  assert.match((await rpc("add_from_catalog", { entry: "microsoft-365", client: "X", params: { tenant_id: "t", client_id: "c", client_secret: "nope" } })).data, /Don't send/);
  const dup = (await rpc("duplicate_connector", { id: "github", client: "Animas" })).data;
  assert.equal(dup.client, "Animas");

  // The added card waits for its credential, visibly.
  await call(`/api/checks/${added.added}/poll`, { method: "POST", cookie: admin });
  const card = (await call("/api/checks", { cookie: admin })).data.checks.find((c: any) => c.id === added.added);
  assert.equal(card.state, "stale");
  assert.match(card.msg, /waiting for credentials/);
  assert.deepEqual([card.label, card.client], ["Main tenant", "Animas"]);

  // An Animas-only board, shared to a screen, shows only Animas services.
  const { data: v } = await call("/api/views", { method: "POST", cookie: admin, body: { name: "Animas board", clients: ["Animas"] } });
  const { data: code } = await call("/api/boards/codes", { method: "POST", cookie: admin, body: { name: "Animas TV", view_id: v.id } });
  const screen = (await call("/api/boards/redeem", { method: "POST", body: { code: code.code } })).cookie;
  assert.deepEqual(ids((await call("/api/checks", { cookie: screen })).data), [dup.added, added.added].sort());

  // From the web UI, credentials typed at add time go straight to the vault.
  const ui = await call("/api/catalog/microsoft-365/add", { method: "POST", cookie: admin, body: { client: "TKU", params: { tenant_id: "t", client_id: "c", client_secret: "typed-in-ui" } } });
  assert.deepEqual(ui.data.missing_credentials, []);
  assert.equal(app.vault.reveal("microsoft_365_tku_client_secret"), "typed-in-ui");
  assert.equal((await call("/api/catalog", { cookie: await signIn("tech", "tech-password-123") })).status, 403);
});

test("tags and the client roll-up: admins tag, boards follow tags, everyone sees only their own services", async () => {
  const admin = await signIn("admin", "admin-password-123"), tech = await signIn("tech", "tech-password-123");
  assert.equal((await call("/api/checks/jamf/meta", { method: "PUT", cookie: tech, body: { tags: ["campus"] } })).status, 403, "technicians can't change scope");
  assert.equal((await call("/api/checks/payroll/meta", { method: "PUT", cookie: admin, body: { tags: ["campus"] } })).status, 404, "a service you can't see can't be tagged");
  const set = await call("/api/checks/jamf/meta", { method: "PUT", cookie: admin, body: { client: "TKU", tags: ["Campus", "tier-1"] } });
  assert.deepEqual(set.data, { client: "TKU", tags: ["campus", "tier-1"] });
  assert.equal((await call("/api/checks/jamf/meta", { method: "PUT", cookie: admin, body: { tags: ["a b/c"] } })).status, 400);
  const card = (await call("/api/checks", { cookie: tech })).data.checks.find((c: any) => c.id === "jamf");
  assert.deepEqual([card.client, card.tags], ["TKU", ["campus", "tier-1"]]);

  const roll = (await call("/api/rollup", { cookie: tech })).data.rollup;
  assert.ok(roll.some((r: any) => r.key === "TKU" && r.services >= 1));
  assert.ok(!JSON.stringify(roll).includes("payroll"), "secret services never reach the roll-up for people who can't see them");
  assert.deepEqual((await call("/api/rollup?by=tag", { cookie: tech })).data.rollup.map((r: any) => r.key), ["campus", "tier-1"]);

  // A board by tag, laid out as client tiles, shared to a screen.
  const { data: v } = await call("/api/views", { method: "POST", cookie: admin, body: { name: "Campus", tags: ["campus"], layout: "clients" } });
  assert.deepEqual([v.tags, v.layout], [["campus"], "clients"]);
  assert.equal((await call("/api/views", { method: "POST", cookie: admin, body: { name: "Bad", layout: "pie" } })).status, 400);
  const { data: code } = await call("/api/boards/codes", { method: "POST", cookie: admin, body: { name: "Campus TV", view_id: v.id } });
  const screen = (await call("/api/boards/redeem", { method: "POST", body: { code: code.code } })).cookie;
  assert.deepEqual(ids((await call("/api/checks", { cookie: screen })).data), ["jamf"]);
  assert.equal((await call("/api/session", { cookie: screen })).data.principal.view_layout, "clients");
  assert.deepEqual((await call("/api/rollup", { cookie: screen })).data.rollup.map((r: any) => r.key), ["TKU"]);

  // Tagging a secret service into a shared board would make it unshareable.
  const fin = await signIn("fin", "fin-password-1234");
  assert.equal((await call("/api/checks/payroll/meta", { method: "PUT", cookie: fin, body: { tags: ["campus"] } })).status, 403, "fin is a viewer");
  app.engine.setMeta("payroll", { client: null, tags: ["campus"] }, "test");
  assert.equal((await call("/api/views", { cookie: admin })).data.views.find((x: any) => x.id === v.id).shareable, false);
  assert.deepEqual(ids((await call("/api/checks", { cookie: screen })).data), ["jamf"], "the screen's clearance still hides it");
  app.engine.setMeta("payroll", { client: null, tags: [] }, "test");

  // Over MCP.
  const { data: tok } = await call("/api/tokens", { method: "POST", cookie: admin, body: { name: "Claude", scopes: ["view", "manage_connectors"] } });
  const rpc = async (name: string, args: unknown) => {
    const res = await fetch(base + "/mcp", { method: "POST", headers: { authorization: `Bearer ${tok.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const j = await res.json() as any;
    return j.result.isError ? j.result.content[0].text : JSON.parse(j.result.content[0].text);
  };
  assert.deepEqual(await rpc("tag_connector", { id: "github", add_tags: ["campus"] }), { id: "github", client: null, tags: ["campus"] });
  assert.deepEqual((await rpc("list_connectors", { tag: "Campus" })).map((c: any) => c.id).sort(), ["github", "jamf"]);
  assert.match(await rpc("tag_connector", { id: "payroll", tags: ["x"] }), /No connector/);
  assert.ok((await rpc("client_overview", {})).some((r: any) => r.key === "TKU"));
});

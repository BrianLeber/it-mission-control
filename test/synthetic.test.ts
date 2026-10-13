import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer as tcpServer, type Server } from "node:net";
import { createServer as tlsServer } from "node:tls";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { tcp, checkDns, dns, tlsCert, parsePing, ping } from "../src/connectors/drivers/synthetic.ts";
import { parseKuma, kuma } from "../src/connectors/drivers/kuma.ts";
import { parseBluesky, bluesky } from "../src/connectors/drivers/bluesky.ts";
import { safeFetch } from "../src/connectors/fetch.ts";

const ctx = { fetch: safeFetch, now: Date.now() };
let open: Server, port = 0;
before(async () => { open = tcpServer(s => s.end()); await new Promise<void>(r => open.listen(0, "127.0.0.1", r)); port = (open.address() as AddressInfo).port; });
after(() => open.close());

test("tcp: open port is OK, closed port is DOWN", async () => {
  const ok = await tcp.poll!(tcp.options.parse({ host: "127.0.0.1", port }), ctx);
  assert.equal(ok.issues.length, 0);
  assert.match(ok.okSummary!, /open in \d+ ms/);
  const closed = await tcp.poll!(tcp.options.parse({ host: "127.0.0.1", port: 1, timeout_ms: 1000 }), ctx);
  assert.equal(closed.issues[0].state, "crit");
});

test("tcp: cloud metadata addresses are refused", async () => {
  await assert.rejects(tcp.poll!(tcp.options.parse({ host: "169.254.169.254", port: 80 }), ctx), /link-local/);
});

test("dns: answers, missing records, wrong answers, dead resolvers", async () => {
  const o = dns.options.parse({ name: "example.edu", resolver: "1.1.1.1", expect: "203.0.113.10" });
  assert.equal((await checkDns(o, async () => ["203.0.113.10"])).issues.length, 0);
  assert.match((await checkDns(o, async () => ["198.51.100.1"])).issues[0].summary, /expected 203\.0\.113\.10/);
  const nx = await checkDns(o, async () => { throw Object.assign(new Error("x"), { code: "ENOTFOUND" }); });
  assert.match(nx.issues[0].summary, /no such record/);
  const dead = await checkDns(o, async () => { throw Object.assign(new Error("x"), { code: "ETIMEOUT" }); });
  assert.match(dead.issues[0].summary, /via 1\.1\.1\.1: resolver not answering/);
});

test("tls-cert: a certificate 5 days from expiry is DOWN at the default 7-day limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "imc-tls-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "5", "-subj", "/CN=localhost"], { stdio: "ignore" });
  const srv = tlsServer({ key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) }, s => s.end());
  await new Promise<void>(r => srv.listen(0, "127.0.0.1", r));
  const p = (srv.address() as AddressInfo).port;
  try {
    const internal = await tlsCert.poll!(tlsCert.options.parse({ host: "127.0.0.1", port: p, servername: "localhost", trust: "any" }), ctx);
    assert.equal(internal.issues[0].state, "crit");
    assert.match(internal.issues[0].summary, /expires in [45] day/);
    const pub = await tlsCert.poll!(tlsCert.options.parse({ host: "127.0.0.1", port: p, servername: "localhost" }), ctx);
    assert.match(pub.issues[0].summary, /not trusted/, "a self-signed certificate fails public trust");
    const roomy = await tlsCert.poll!(tlsCert.options.parse({ host: "127.0.0.1", port: p, servername: "localhost", trust: "any", warn_days: 3, crit_days: 1 }), ctx);
    assert.equal(roomy.issues.length, 0);
  } finally { srv.close(); }
});

test("ping: parses Linux output; a missing ping binary is explained", async () => {
  const out = "3 packets transmitted, 3 received, 0% packet loss, time 2003ms\nrtt min/avg/max/mdev = 11.2/12.5/14.0/1.1 ms";
  assert.deepEqual(parsePing(out), { loss: 0, avg: 12.5 });
  assert.deepEqual(parsePing("3 packets transmitted, 0 received, 100% packet loss, time 2040ms"), { loss: 100, avg: null });
  await ping.poll!(ping.options.parse({ host: "127.0.0.1", count: 1 }), ctx).then(
    r => assert.ok(r.okSummary || r.issues.length),
    e => assert.match(e.message, /ping isn't installed/),
  );
  await assert.rejects(ping.poll!(ping.options.parse({ host: "a;rm -rf /" }), ctx), /Host may contain only/);
});

test("uptime kuma: each monitor is a part; down, pending and maintenance map to states", () => {
  const page = { publicGroupList: [{ name: "Core", monitorList: [{ id: 1, name: "Router" }, { id: 2, name: "DC01" }, { id: 3, name: "Printer" }, { id: 4, name: "SAN" }] }] };
  const beats = { heartbeatList: { "1": [{ status: 1 }], "2": [{ status: 1 }, { status: 0, msg: "timeout" }], "3": [{ status: 2 }], "4": [{ status: 3 }] } };
  const o = kuma.options.parse({ base: "https://kuma.test", slug: "campus" });
  const r = parseKuma(page, beats, o);
  assert.deepEqual(r.issues.map(i => [i.components![0], i.state]), [["DC01", "crit"], ["Printer", "warn"], ["SAN", "maint"]]);
  assert.equal(r.issues[0].summary, "DC01: timeout");
  assert.equal(parseKuma(page, beats, kuma.options.parse({ base: "https://kuma.test", slug: "x", pending_as: "ignore" })).issues.length, 2);
});

test("bluesky: outage posts count, chatter doesn't, resolved closes, yellow at most by default", () => {
  const now = Date.parse("2026-10-13T12:00:00Z");
  const post = (id: string, text: string, at: string) => ({ post: { uri: `at://did:plc:x/app.bsky.feed.post/${id}`, record: { text, createdAt: at } } });
  const feed = { feed: [
    post("a", "We're investigating a fiber outage affecting Durango customers.", "2026-10-13T11:30:00Z"),
    post("b", "Happy Friday! New plans available.", "2026-10-13T11:00:00Z"),
    post("c", "Earlier issue with email is now resolved.", "2026-10-13T10:00:00Z"),
  ] };
  const r = parseBluesky(feed, bluesky.options.parse({ handle: "isp.example" }), now);
  assert.deepEqual(r.issues.map(i => i.state), ["warn"]);
  assert.match(r.issues[0].url!, /bsky\.app\/profile\/isp\.example\/post\/a$/);
  assert.equal(parseBluesky(feed, bluesky.options.parse({ handle: "isp.example", max_state: "crit" }), now).issues[0].state, "crit");
});

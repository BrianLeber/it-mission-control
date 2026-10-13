import { z } from "zod";
import { connect as tcpConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { Resolver } from "node:dns/promises";
import { spawn } from "node:child_process";
import type { Issue, Observation } from "../../model.ts";
import { assertSafeHost } from "../fetch.ts";
import { defineDriver } from "./types.ts";

// Uptime-Kuma-style checks run from this server: is the port open, does the name resolve,
// is the certificate about to expire, does it answer ping. Unreachable is DOWN, not NO SIGNAL,
// because reaching the target is the thing being measured.

// ---------- TCP port ----------
const TcpOptions = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  timeout_ms: z.number().int().positive().max(30_000).default(5000),
  slow_ms: z.number().int().positive().optional(),
});
export function tcpProbe(host: string, port: number, timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const sock = tcpConnect({ host, port });
    const done = (err?: Error) => { sock.destroy(); err ? reject(err) : resolve(Date.now() - t0); };
    sock.setTimeout(timeoutMs, () => done(new Error(`no answer within ${timeoutMs} ms`)));
    sock.once("connect", () => done());
    sock.once("error", e => done(e));
  });
}
export const tcp = defineDriver({
  name: "tcp",
  kind: "poll",
  summary: "Is a TCP port open? Servers, printers, databases, VPN concentrators, anything with a port.",
  options: TcpOptions,
  example: `id: vpn-gateway
name: VPN gateway
group: Infrastructure
icon: { mono: VPN, color: "#2f4f6f" }
sensitivity: viewer
driver: tcp
every: 5m
options: { host: vpn.example.edu, port: 443, slow_ms: 500 }
`,
  async poll(o) {
    await assertSafeHost(o.host);
    const where = `${o.host}:${o.port}`;
    try {
      const ms = await tcpProbe(o.host, o.port, o.timeout_ms);
      const issues: Issue[] = o.slow_ms && ms > o.slow_ms ? [{ key: "slow", state: "warn", summary: `${where} slow to connect: ${ms} ms` }] : [];
      return { issues, okSummary: `${where} open in ${ms} ms` };
    } catch (e) {
      return { issues: [{ key: "closed", state: "crit", summary: `${where} not reachable: ${(e as Error).message}` }] };
    }
  },
});

// ---------- DNS record ----------
const DnsOptions = z.object({
  name: z.string().min(1),
  type: z.enum(["A", "AAAA", "CNAME", "MX", "TXT", "NS"]).default("A"),
  resolver: z.string().optional().describe("Ask this server, e.g. 1.1.1.1 or your ISP's resolver; default: the system's"),
  expect: z.string().optional().describe("An answer must contain this text, e.g. an IP or MX host"),
  timeout_ms: z.number().int().positive().max(30_000).default(4000),
  slow_ms: z.number().int().positive().optional(),
});
type DnsOpts = z.output<typeof DnsOptions>;
export type DnsLookup = (o: DnsOpts) => Promise<string[]>;
const realLookup: DnsLookup = async o => {
  const r = new Resolver({ timeout: o.timeout_ms, tries: 2 });
  if (o.resolver) r.setServers([o.resolver]);
  const ans = await r.resolve(o.name, o.type) as unknown[];
  return ans.map(a => typeof a === "string" ? a : Array.isArray(a) ? a.join("") : (a as { exchange?: string }).exchange ?? JSON.stringify(a));
};
export async function checkDns(o: DnsOpts, lookup: DnsLookup = realLookup): Promise<Observation> {
  const what = `${o.name} ${o.type}${o.resolver ? ` via ${o.resolver}` : ""}`;
  const t0 = Date.now();
  let answers: string[];
  try { answers = await lookup(o); }
  catch (e) {
    const code = (e as { code?: string }).code ?? "";
    const why = code === "ENOTFOUND" || code === "ENODATA" ? "no such record" : code === "ETIMEOUT" || code === "ECONNREFUSED" ? "resolver not answering" : (e as Error).message;
    return { issues: [{ key: "resolve", state: "crit", summary: `${what}: ${why}` }] };
  }
  const ms = Date.now() - t0;
  if (o.expect && !answers.some(a => a.toLowerCase().includes(o.expect!.toLowerCase()))) {
    return { issues: [{ key: "expect", state: "crit", summary: `${what} answered ${answers.slice(0, 3).join(", ") || "nothing"}, expected ${o.expect}` }] };
  }
  if (o.slow_ms && ms > o.slow_ms) return { issues: [{ key: "slow", state: "warn", summary: `${what} slow: ${ms} ms` }] };
  return { issues: [], okSummary: `${what} → ${answers.slice(0, 2).join(", ")} in ${ms} ms` };
}
export const dns = defineDriver({
  name: "dns",
  kind: "poll",
  summary: "Does a name resolve, through a given resolver, to what you expect? Domains, MX, public resolvers.",
  options: DnsOptions,
  example: `id: cloudflare-dns
name: Cloudflare DNS (1.1.1.1)
group: Network
icon: { mono: "1.1", color: "#c35a00" }
sensitivity: public
driver: dns
every: 5m
options: { name: example.com, type: A, resolver: 1.1.1.1 }
`,
  async poll(o) { return checkDns(o); },
});

// ---------- TLS certificate ----------
const TlsOptions = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).default(443),
  servername: z.string().optional(),
  warn_days: z.number().int().min(1).default(21),
  crit_days: z.number().int().min(0).default(7),
  trust: z.enum(["public", "any"]).default("public").describe('"any" skips chain trust, for internal CAs'),
  timeout_ms: z.number().int().positive().max(30_000).default(8000),
});
export interface CertInfo { validTo: number; subject: string; issuer: string; trustError: string | null }
export function readCert(host: string, port: number, servername: string, timeoutMs: number): Promise<CertInfo> {
  return new Promise((resolve, reject) => {
    const s = tlsConnect({ host, port, servername, rejectUnauthorized: false });
    s.setTimeout(timeoutMs, () => { s.destroy(); reject(new Error(`no TLS handshake within ${timeoutMs} ms`)); });
    s.once("secureConnect", () => {
      const c = s.getPeerCertificate();
      const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
      const info = { validTo: Date.parse(c.valid_to), subject: one(c.subject?.CN), issuer: one(c.issuer?.O) || one(c.issuer?.CN), trustError: s.authorized ? null : String(s.authorizationError ?? "untrusted") };
      s.end(); resolve(info);
    });
    s.once("error", e => reject(e));
  });
}
export function judgeCert(o: z.output<typeof TlsOptions>, c: CertInfo, now: number): Observation {
  const days = Math.floor((c.validTo - now) / 86400e3);
  const where = `${o.servername ?? o.host}`;
  if (o.trust === "public" && c.trustError && !/CERT_HAS_EXPIRED/.test(c.trustError)) return { issues: [{ key: "trust", state: "crit", summary: `${where} certificate not trusted: ${c.trustError}` }] };
  if (days < 0) return { issues: [{ key: "expiry", state: "crit", summary: `${where} certificate expired ${-days} day(s) ago` }] };
  if (days <= o.crit_days) return { issues: [{ key: "expiry", state: "crit", summary: `${where} certificate expires in ${days} day(s)` }] };
  if (days <= o.warn_days) return { issues: [{ key: "expiry", state: "warn", summary: `${where} certificate expires in ${days} days` }] };
  return { issues: [], okSummary: `${where} certificate valid for ${days} days (${c.issuer})` };
}
export const tlsCert = defineDriver({
  name: "tls-cert",
  kind: "poll",
  summary: "Days until a TLS certificate expires, and whether it's trusted. Websites, mail, VPN, SSO.",
  options: TlsOptions,
  example: `id: sso-cert
name: SSO certificate
group: Infrastructure
icon: { mono: TLS, color: "#3d5a3d" }
sensitivity: viewer
driver: tls-cert
every: 12h
options: { host: sso.example.edu, warn_days: 30, crit_days: 7 }
`,
  async poll(o, ctx) {
    await assertSafeHost(o.host);
    try { return judgeCert(o, await readCert(o.host, o.port, o.servername ?? o.host, o.timeout_ms), ctx.now); }
    catch (e) { return { issues: [{ key: "connect", state: "crit", summary: `${o.host}:${o.port} TLS failed: ${(e as Error).message}` }] }; }
  },
});

// ---------- ICMP ping ----------
const PingOptions = z.object({
  host: z.string().min(1),
  count: z.number().int().min(1).max(10).default(3),
  warn_loss: z.number().min(1).max(99).default(34).describe("Packet loss % that counts as DEGRADED"),
  slow_ms: z.number().int().positive().optional(),
});
export function parsePing(out: string): { loss: number; avg: number | null } | null {
  const loss = out.match(/([\d.]+)% packet loss/);
  if (!loss) return null;
  const rtt = out.match(/= [\d.]+\/([\d.]+)\/[\d.]+/);
  return { loss: Number(loss[1]), avg: rtt ? Number(rtt[1]) : null };
}
function runPing(host: string, count: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn("ping", ["-n", "-c", String(count), "-W", "2", host], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", d => out += d); p.stderr.on("data", d => out += d);
    p.once("error", e => reject((e as NodeJS.ErrnoException).code === "ENOENT" ? new Error("ping isn't installed on this server (the Docker image includes it); use a tcp check instead") : e));
    p.once("close", () => resolve(out));
  });
}
export const ping = defineDriver({
  name: "ping",
  kind: "poll",
  summary: "ICMP ping: packet loss and round-trip time. ISP gateways, firewalls, switches, anything that answers ping.",
  options: PingOptions,
  example: `id: isp-gateway
name: ISP gateway
group: Network
icon: { mono: ISP, color: "#5a4a2a" }
sensitivity: viewer
driver: ping
every: 1m
fast_every: 1m
options: { host: 203.0.113.1, slow_ms: 40 }
`,
  async poll(o) {
    if (!/^[\w.:-]+$/.test(o.host)) throw new Error("Host may contain only letters, digits, dots, dashes and colons");
    await assertSafeHost(o.host);
    const r = parsePing(await runPing(o.host, o.count));
    if (!r) return { issues: [{ key: "ping", state: "crit", summary: `${o.host} unknown host or no answer` }] };
    if (r.loss >= 100) return { issues: [{ key: "ping", state: "crit", summary: `${o.host} not answering ping (100% loss)` }] };
    if (r.loss >= o.warn_loss) return { issues: [{ key: "loss", state: "warn", summary: `${o.host} ${r.loss}% packet loss` }] };
    if (o.slow_ms && r.avg !== null && r.avg > o.slow_ms) return { issues: [{ key: "slow", state: "warn", summary: `${o.host} slow: ${r.avg} ms average` }] };
    return { issues: [], okSummary: `${o.host} ${r.avg ?? "?"} ms, ${r.loss}% loss` };
  },
});

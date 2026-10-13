import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { loadCatalog, addFromCatalog, duplicateConnector } from "../src/catalog/catalog.ts";
import { setup } from "./helpers.ts";
import type { Principal } from "../src/access/policy.ts";

const { entries, problems } = loadCatalog(join(import.meta.dirname, "..", "catalog"));
const admin: Principal = { kind: "user", id: "1", name: "brian", role: "instance_admin", clearance: "sensitive", groups: [] };
const bot: Principal = { kind: "token", id: "t", name: "Claude", role: "dashboard_admin", clearance: "sensitive", groups: [], scopes: ["view", "manage_connectors"] };
const sample = (key: string) => ({ port: "443", host: "203.0.113.5", url: "https://status.example.com", name: "example.com", type: "A", resolver: "1.1.1.1",
  instance: "example.jamfcloud.com", org: "example.okta.com", every: "24h", base: "https://kuma.example.edu", slug: "campus", handle: "example.bsky.social",
  tenant_id: "tenant", client_id: "client" } as Record<string, string>)[key] ?? "x";

test("the library loads cleanly and is broad", () => {
  assert.deepEqual(problems, []);
  assert.ok(entries.length >= 50);
  for (const cat of ["Collaboration & productivity", "Network & internet", "Your systems", "Social & community"]) assert.ok(entries.some(e => e.category === cat), cat);
});

test("every entry makes a valid connector with sample values", () => {
  const { engine, vault } = setup();
  for (const e of entries) {
    const params = Object.fromEntries(e.params.map(p => [p.key, p.secret ? "s3cret" : sample(p.key)]));
    const r = addFromCatalog(engine, vault, e, { label: "Test", params }, admin, { allowSecrets: true });
    assert.equal(r.connector.catalog, e.id);
  }
});

test("MSP instances: same service, different clients and descriptors, separate credentials", () => {
  const { engine, vault } = setup();
  const m365 = entries.find(e => e.id === "microsoft-365")!;
  const a = addFromCatalog(engine, vault, m365, { label: "Staff", client: "TKU", params: { tenant_id: "t1", client_id: "c1", client_secret: "secret-one" } }, admin, { allowSecrets: true });
  const b = addFromCatalog(engine, vault, m365, { label: "Students", client: "TKU", params: { tenant_id: "t2", client_id: "c2", client_secret: "secret-two" } }, admin, { allowSecrets: true });
  assert.notEqual(a.connector.id, b.connector.id);
  assert.equal(a.connector.id, "microsoft-365-tku-staff");
  assert.deepEqual([a.connector.label, a.connector.client], ["Staff", "TKU"]);
  assert.equal(vault.reveal("microsoft_365_tku_staff_client_secret"), "secret-one");
  assert.equal(vault.reveal("microsoft_365_tku_students_client_secret"), "secret-two");
  assert.equal(a.connector.platform, true);
});

test("assistants can add from the library, but credentials only ever come from people", () => {
  const { engine, vault } = setup();
  const m365 = entries.find(e => e.id === "microsoft-365")!;
  assert.throws(() => addFromCatalog(engine, vault, m365, { client: "Animas", params: { tenant_id: "t", client_id: "c", client_secret: "leak" } }, bot, { allowSecrets: false }), /Don't send Client secret here/);
  const r = addFromCatalog(engine, vault, m365, { client: "Animas", params: { tenant_id: "t", client_id: "c" } }, bot, { allowSecrets: false });
  assert.deepEqual(r.missing_credentials, ["microsoft_365_animas_client_secret"]);
  assert.equal(vault.list().find(s => s.name === "microsoft_365_animas_client_secret")?.set, false);
  assert.throws(() => addFromCatalog(engine, vault, entries.find(e => e.id === "website")!, { params: {} }, bot, { allowSecrets: false }), /Address is required/);
});

test("duplicating a card for another client gets fresh credential slots unless shared", () => {
  const { engine, vault } = setup();
  const m365 = entries.find(e => e.id === "microsoft-365")!;
  const a = addFromCatalog(engine, vault, m365, { client: "TKU", params: { tenant_id: "t", client_id: "c", client_secret: "one" } }, admin, { allowSecrets: true });
  const copy = duplicateConnector(engine, vault, a.connector.id, { client: "Animas" }, bot);
  assert.equal(copy.connector.client, "Animas");
  assert.deepEqual(copy.missing_credentials, ["microsoft_365_animas_client_secret"]);
  assert.equal(copy.connector.options.client_secret, "${secret:microsoft_365_animas_client_secret}");
  const shared = duplicateConnector(engine, vault, a.connector.id, { label: "Second view" }, admin);
  assert.equal(shared.connector.label, "Second view");
  const both = duplicateConnector(engine, vault, a.connector.id, { label: "Shared creds", share_credentials: true }, admin);
  assert.equal(both.connector.options.client_secret, a.connector.options.client_secret);
  assert.throws(() => duplicateConnector(engine, vault, a.connector.id, {}, admin), /descriptor or a different client/);
});

test("you can't add above your own clearance", () => {
  const { engine, vault } = setup();
  const viewerBot: Principal = { ...bot, clearance: "viewer" };
  assert.throws(() => addFromCatalog(engine, vault, entries.find(e => e.id === "tcp-port")!, { params: { host: "h", port: "22" }, sensitivity: "secret" }, viewerBot, { allowSecrets: false }), /above your own clearance/);
});

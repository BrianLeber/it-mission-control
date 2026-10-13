import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, min } from "./helpers.ts";
import { validateConnector } from "../src/connectors/registry.ts";
import { canSee, type Principal } from "../src/access/policy.ts";
import { rollup } from "../src/engine/rollup.ts";
import { UserError } from "../src/engine/engine.ts";

const viewer: Principal = { kind: "user", id: "1", name: "v", role: "viewer", clearance: "viewer", groups: [] };
const screen = (board: Principal["board"]): Principal => ({ kind: "board", id: "b", name: "TV", role: "guest", clearance: "viewer", groups: [], board });
const warn = { key: "a", state: "warn" as const, summary: "Slow" };
const crit = { key: "a", state: "crit" as const, summary: "Down" };

test("tags in a connector file are normalized, and bad ones are refused", () => {
  const ok = validateConnector({ id: "x1", name: "X", driver: "manual", tags: ["Campus North", "tier-1", "tier-1"] });
  assert.ok(ok.ok);
  assert.deepEqual(ok.ok && ok.connector.tags, ["campus-north", "tier-1"]);
  assert.equal(validateConnector({ id: "x2", name: "X", driver: "manual", tags: ["<script>"] }).ok, false);
  const none = validateConnector({ id: "x3", name: "X", driver: "manual" });
  assert.deepEqual(none.ok && none.connector.tags, []);
});

test("client and tags set in the UI override the file, and board scope follows them", () => {
  const { engine } = setup({ id: "m365", name: "Microsoft 365", client: "TKU", tags: ["email"] }, { id: "zoom", name: "Zoom" });
  const tv = screen({ checks: [], groups: [], tags: ["animas"] });
  assert.equal(canSee(tv, engine.connector("zoom")!), false);
  engine.setMeta("zoom", { client: "Animas", tags: ["Animas", "video"] }, "admin", min(1));
  const z = engine.connector("zoom")!;
  assert.deepEqual([z.client, z.tags], ["Animas", ["animas", "video"]]);
  assert.equal(canSee(tv, z), true, "tagging a service puts it on the tag's board");
  assert.equal(canSee(screen({ checks: [], groups: [], clients: ["animas"] }), z), true, "client match ignores case");
  engine.setMeta("m365", { client: null, tags: [] }, "admin", min(2));
  assert.deepEqual([engine.connector("m365")!.client, engine.connector("m365")!.tags], [undefined, []], "an override can clear the file's values");
});

test("tag validation in setMeta", () => {
  const { engine } = setup();
  engine.setMeta("svc", { client: null, tags: ["no way"] }, "admin"); // becomes no-way
  assert.deepEqual(engine.connector("svc")!.tags, ["no-way"]);
  assert.throws(() => engine.setMeta("svc", { client: null, tags: ["bad/tag"] }, "admin"), UserError);
  assert.throws(() => engine.setMeta("svc", { client: null, tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }, "admin"), UserError);
  assert.throws(() => engine.setMeta("nope", { client: null, tags: [] }, "admin"), UserError);
});

test("roll-up: worst state per client, parked services explained, hidden services never counted", () => {
  const { engine } = setup(
    { id: "a-m365", name: "Microsoft 365", client: "Animas", tags: ["email"] },
    { id: "a-zoom", name: "Zoom", client: "Animas" },
    { id: "a-ap", name: "Lobby AP", client: "Animas" },
    { id: "b-gw", name: "Gmail", client: "Basin", tags: ["email"] },
    { id: "b-vault", name: "Payroll", client: "Basin", sensitivity: "secret" },
    { id: "c-secret", name: "Hidden", client: "Cortez", sensitivity: "secret" },
    { id: "slack", name: "Slack" },
  );
  for (const id of ["a-m365", "a-zoom", "a-ap", "b-gw", "b-vault", "c-secret", "slack"]) engine.observe(id, { issues: [] }, "test", min(1));
  engine.observe("a-zoom", { issues: [warn] }, "test", min(2));
  engine.observe("a-ap", { issues: [crit] }, "test", min(3));
  engine.park("a-ap", "Waiting for break", null, "admin", min(4));
  engine.observe("b-vault", { issues: [crit] }, "test", min(5));

  const r = rollup(engine, viewer);
  assert.deepEqual(r.map(x => [x.key, x.state, x.services]), [["Animas", "warn", 3], [null, "ok", 1], ["Basin", "ok", 1]],
    "Cortez is absent and Basin's secret outage doesn't colour its tile for a viewer");
  assert.deepEqual(r[0].attention.map(s => s.id), ["a-zoom"], "the parked AP is explained, not attention");

  const admin: Principal = { ...viewer, clearance: "secret" };
  assert.equal(rollup(engine, admin).find(x => x.key === "Basin")!.state, "crit");
  assert.deepEqual(rollup(engine, viewer, "tag").map(x => [x.key, x.services]), [["email", 2]]);
  assert.deepEqual(rollup(engine, screen({ checks: [], groups: [], clients: ["Basin"] })).map(x => x.key), ["Basin"], "a screen sees only its board");
});

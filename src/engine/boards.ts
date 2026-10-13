import { randomBytes } from "node:crypto";
import { audit, type DB } from "../db/index.ts";
import { PRIVATE_LEVELS, canSee, inBoard, type Principal } from "../access/policy.ts";
import type { Engine } from "./engine.ts";
import { UserError } from "./engine.ts";
import { TAG_RE, normTag } from "../connectors/schema.ts";

// A board is a named view: which groups and services it shows. People switch between
// boards; "Share board" pairs a screen to the one you're looking at.

/** services: the usual cards. clients: one tile per client (or tag) with its overall state. */
export const LAYOUTS = ["services", "clients"] as const;
export type Layout = (typeof LAYOUTS)[number];
export interface BoardView { id: string; name: string; groups: string[]; checks: string[]; clients: string[]; tags: string[]; layout: Layout; created_by: string | null; created_at: number }

const row = (r: Record<string, unknown>): BoardView => ({ ...(r as unknown as BoardView), groups: JSON.parse(r.groups as string), checks: JSON.parse(r.checks as string),
  clients: JSON.parse((r.clients as string) ?? "[]"), tags: JSON.parse((r.tags as string) ?? "[]"), layout: (r.layout as Layout) ?? "services" });

export function listViews(db: DB): BoardView[] {
  return db.prepare("SELECT * FROM board_views ORDER BY created_at").all().map(r => row(r as Record<string, unknown>));
}
export function getView(db: DB, id: string): BoardView | undefined {
  const r = db.prepare("SELECT * FROM board_views WHERE id = ?").get(id);
  return r ? row(r as Record<string, unknown>) : undefined;
}
/** Every instance starts with one board showing everything. */
export function ensureDefaultView(db: DB) {
  if ((db.prepare("SELECT COUNT(*) AS n FROM board_views").get() as { n: number }).n) return;
  db.prepare("INSERT INTO board_views (id, name, created_at) VALUES ('it', 'IT board', ?)").run(Date.now());
}
export interface ViewInput { id?: string; name: string; groups?: unknown; checks?: unknown; clients?: unknown; tags?: unknown; layout?: unknown }
const strings = (v: unknown, max: number) => (Array.isArray(v) ? v : []).map(x => String(x).trim().slice(0, 80)).filter(Boolean).slice(0, max);

export function saveView(db: DB, by: Principal, input: ViewInput): BoardView {
  const name = String(input.name ?? "").trim().slice(0, 60);
  if (!name) throw new UserError("Name the board, e.g. IT board or IR board");
  const groups = strings(input.groups, 50), checks = strings(input.checks, 500), clients = strings(input.clients, 100);
  const tags = [...new Set(strings(input.tags, 50).map(normTag))];
  const badTag = tags.find(t => !TAG_RE.test(t)); if (badTag) throw new UserError(`"${badTag}" isn't a tag`);
  const layout = (input.layout ?? "services") as Layout;
  if (!LAYOUTS.includes(layout)) throw new UserError("Layout must be services or clients");
  const id = input.id ?? randomBytes(6).toString("base64url");
  if (input.id && !getView(db, input.id)) throw new UserError("No such board");
  db.prepare(`INSERT INTO board_views (id, name, groups, checks, clients, tags, layout, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, groups = excluded.groups, checks = excluded.checks, clients = excluded.clients, tags = excluded.tags, layout = excluded.layout`)
    .run(id, name, JSON.stringify(groups), JSON.stringify(checks), JSON.stringify(clients), JSON.stringify(tags), layout, by.name, Date.now());
  audit(db, by.name, input.id ? "view.update" : "view.create", id, { name, groups, checks, clients, tags, layout });
  return getView(db, id)!;
}
export function deleteView(db: DB, by: Principal, id: string) {
  if ((db.prepare("SELECT COUNT(*) AS n FROM boards WHERE view_id = ? AND revoked_at IS NULL").get(id) as { n: number }).n)
    throw new UserError("Screens still show this board. Revoke them first.");
  db.prepare("DELETE FROM board_views WHERE id = ?").run(id);
  audit(db, by.name, "view.delete", id);
}

/** Private (sensitive or secret) services on a board. Any of them means it can't be shared. */
export function privateChecks(engine: Engine, v: BoardView) {
  return engine.checks().filter(r => r.enabled && inBoard(v, r.connector) && PRIVATE_LEVELS.includes(r.connector.sensitivity)).map(r => r.connector);
}
/** Board list for a person: shareability, and the blocking services named only if they can see them. */
export function viewsFor(engine: Engine, p: Principal) {
  return listViews(engine.db).map(v => {
    const priv = privateChecks(engine, v);
    const named = priv.filter(c => canSee(p, c)).map(c => c.name);
    return { ...v, shareable: priv.length === 0, blocked_by: priv.length ? (named.length ? named : ["a service you can't see"]) : [] };
  });
}

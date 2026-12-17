import { z } from "zod";
import { LEVELS } from "../access/policy.ts";
import { parseDuration } from "../util/duration.ts";

const duration = z.union([z.string(), z.number()]).transform((v, ctx) => {
  try { return parseDuration(v); }
  catch (e) { ctx.addIssue({ code: "custom", message: (e as Error).message }); return z.NEVER; }
});

/** Tags are short lowercase words: "animas", "campus-north", "tier-1". Spaces become dashes. */
export const TAG_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const normTag = (t: string) => t.trim().toLowerCase().replace(/\s+/g, "-");
export const TagList = z.array(z.string().transform(normTag).refine(t => TAG_RE.test(t), "tags are 1-32 letters, digits, dots, dashes or underscores"))
  .max(20).transform(ts => [...new Set(ts)]);

/** The common envelope every connector file shares. `options` is checked by the driver. */
export const ConnectorSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, "lowercase letters, digits and dashes, 2-63 chars"),
  name: z.string().min(1).max(80),
  /** Which instance this is when the same service is watched more than once, e.g. "Students tenant". */
  label: z.string().min(1).max(60).optional(),
  /** MSP use: the organization this belongs to. Boards can show one client. */
  client: z.string().min(1).max(60).optional(),
  /** Free tags for quick-look filtering and boards: site, tier, team, contract… */
  tags: TagList.default([]),
  /** The library entry it was added from, if any. */
  catalog: z.string().max(80).optional(),
  group: z.string().min(1).max(40).default("Other"),
  icon: z.object({
    mono: z.string().min(1).max(4),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  }).optional(),
  /** Where "Open source" goes: the vendor status page, console or runbook. */
  link: z.url().optional(),
  /** Who may know this check exists. Defaults to registered viewers, never public. */
  sensitivity: z.enum(LEVELS).default("viewer"),
  /** Selective access: only members of at least one of these groups can see it. */
  groups: z.array(z.string().min(1)).default([]),
  enabled: z.boolean().default(true),
  driver: z.string().min(1),
  /** Normal poll interval, and the faster one used while the check isn't operational. */
  every: duration.default(3600e3),
  fast_every: duration.default(300e3),
  /** Consecutive polls an issue must be gone before it clears (attack fast, release slow). */
  release: z.number().int().min(1).max(10).default(2),
  /** NO SIGNAL after this many intervals without a good reading. */
  grace: z.number().min(1).max(20).default(2),
  options: z.record(z.string(), z.unknown()).default({}),
  /** Sample or test data: the card says "demo" after the name so nobody mistakes it for real. */
  demo: z.boolean().default(false),
  /** How much it matters when green: high stays large and near the top; low shrinks first. */
  criticality: z.enum(["high", "normal", "low"]).default("normal"),
  /** Card size. auto: full while it needs attention, compact once quiet for a while. logo: mostly hidden. */
  size: z.enum(["auto", "full", "compact", "logo"]).default("auto"),
  /** A broad service with parts (Microsoft 365, Google Workspace): gets its own page with a card per component. */
  platform: z.boolean().default(false),
  /** Known parts and how much we care. Parts seen in incidents but not listed here are added automatically. */
  components: z.array(z.object({
    name: z.string().min(1).max(80),
    relevance: z.enum(["normal", "ignore"]).default("normal"),
    note: z.string().max(200).optional(),
  })).default([]),
  /**
   * Whose move a new incident is. Default: "vendor" for vendor status feeds, "ours" for
   * checks of our own systems. Planned maintenance is always "none".
   */
  action: z.enum(["ours", "vendor", "none"]).optional(),
  notes: z.string().max(2000).optional(),
});

export type ConnectorInput = z.input<typeof ConnectorSchema>;
export type Connector = z.output<typeof ConnectorSchema>;

export const formatZodError = (e: z.ZodError) =>
  e.issues.map(i => `${i.path.join(".") || "(root)"}: ${i.message}`);

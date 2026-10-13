import { z } from "zod";
import type { Observation } from "../../model.ts";
import { parseRss } from "./rss.ts";
import { defineDriver } from "./types.ts";

// A provider's Bluesky account, read through the free public API. Social posts are a weaker
// signal than a status page, so by default the most they can do is turn a card yellow.
const Options = z.object({
  handle: z.string().min(3).describe("e.g. support.example.com or example.bsky.social"),
  match: z.string().default("\\b(outage|down|disruption|degraded|issue|investigating|maintenance|service interruption)\\b")
    .describe("Only posts matching this count; everything else is chatter"),
  window: z.string().default("6h"),
  max_state: z.enum(["warn", "crit"]).default("warn"),
  api: z.url().default("https://public.api.bsky.app"),
});

interface Feed { feed?: { post: { uri: string; record: { text?: string; createdAt?: string } } }[] }

export function parseBluesky(f: Feed, o: z.output<typeof Options>, now: number): Observation {
  const rx = new RegExp(o.match, "i");
  const items = (f.feed ?? []).map(({ post }) => {
    const text = post.record.text ?? "";
    const rkey = post.uri.split("/").pop();
    return { id: post.uri, title: text.split("\n")[0].slice(0, 140), link: `https://bsky.app/profile/${o.handle}/post/${rkey}`, date: Date.parse(post.record.createdAt ?? "") || null, text };
  }).filter(i => rx.test(i.text));
  const obs = parseRss(items, { url: "https://bsky.app", window: o.window, resolved_match: "\\b(resolved|restored|fixed|back up|operating normally)\\b", crit_match: "\\b(outage|down)\\b", maint_match: "\\b(maintenance|scheduled)\\b" }, now);
  for (const i of obs.issues) if (o.max_state === "warn" && i.state === "crit") i.state = "warn";
  return { issues: obs.issues, okSummary: `No outage posts from @${o.handle} in ${o.window}` };
}

export const bluesky = defineDriver({
  name: "bluesky",
  kind: "poll",
  summary: "A provider's Bluesky posts about outages (free public API). Advisory: yellow at most by default.",
  options: Options,
  example: `id: isp-social
name: ISP announcements
group: Network
icon: { mono: BS, color: "#1185fe" }
sensitivity: public
driver: bluesky
every: 15m
options: { handle: example.bsky.social }
`,
  async poll(o, ctx) {
    const r = await ctx.fetch(`${o.api.replace(/\/$/, "")}/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(o.handle)}&limit=30&filter=posts_no_replies`);
    if (!r.ok) throw new Error(`Bluesky answered HTTP ${r.status} for @${o.handle}`);
    return parseBluesky(r.json<Feed>(), o, ctx.now);
  },
});

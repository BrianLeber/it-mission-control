import type { Driver } from "./types.ts";
import statuspage from "./statuspage.ts";
import slack from "./slack.ts";
import google from "./google.ts";
import rss from "./rss.ts";
import json from "./json.ts";
import http from "./http.ts";
import msgraph from "./msgraph.ts";
import { heartbeat, manual, webhook } from "./push.ts";
import { dns, ping, tcp, tlsCert } from "./synthetic.ts";
import { kuma } from "./kuma.ts";
import { bluesky } from "./bluesky.ts";

export const DRIVERS: Record<string, Driver> = Object.fromEntries(
  [statuspage, slack, google, rss, json, http, msgraph, tcp, dns, tlsCert, ping, kuma, bluesky, heartbeat, webhook, manual].map(d => [d.name, d as unknown as Driver]),
);

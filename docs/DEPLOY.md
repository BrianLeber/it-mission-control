# Going live

A checklist for getting a live feed on a real network: one small server, a first admin,
a handful of sources, a TV. Allow about an hour, most of it in the Microsoft admin portal.

## 1. Pick a host

Anything that can run Docker or Node 22.18+, with outbound HTTPS to the vendors' status
pages and line of sight to the internal systems you want to ping. A small Linux VM is
plenty: the server is one process, and SQLite sits in a single file.

**Docker (recommended)**

```sh
git clone https://github.com/brianleber/it-mission-control && cd it-mission-control
IMC_PUBLIC_URL=https://status.example.edu docker compose up -d --build
docker compose exec mission-control npm run cli -- user:add admin --role instance_admin
```

The last command prints a generated password once. The image includes `ping`, and
`/data` (database plus credential key) lives on the `imc-data` volume.

**Node, no Docker**

```sh
npm ci --omit=dev
IMC_PASSWORD='a-long-password' npm run cli -- user:add admin --role instance_admin
IMC_PUBLIC_URL=https://status.example.edu npm start
```

Run it under systemd, pm2 or NSSM (Windows) so it restarts with the machine.

## 2. HTTPS and the public address

Put it behind whatever you already use for TLS (Caddy, nginx, IIS with ARR, a Cloudflare
Tunnel) and set `IMC_PUBLIC_URL` to the address people type. It matters for two things:
the heartbeat and webhook URLs it hands out, and `https://` switches on Secure cookies.

Caddy, the shortest version:

```
status.example.edu {
  reverse_proxy localhost:8080
}
```

Keep the response unbuffered for `/api/stream` (Server-Sent Events): Caddy does this by
default; for nginx add `proxy_buffering off;` on that location.

**Outbound proxy.** If the server can only reach the internet through a proxy, allow at
least the status hosts in [SOURCES.md](SOURCES.md), `login.microsoftonline.com` and
`graph.microsoft.com`. Anything the server can't reach shows grey (NO SIGNAL) with the
reason, rather than green.

## 3. Back it up

Everything is in `/data` (or `data/` without Docker):

| File | Why |
|---|---|
| `imc.db` | Checks, incidents, notes, users, boards |
| `secret.key` | Decrypts stored credentials. **Without it, every credential must be re-entered.** |

Copy both nightly. Or set `IMC_SECRET_KEY` (32 bytes, base64) from your secret manager
and back up only the database.

## 4. First sources (in this order)

The 15 public status pages (Slack, Zoom, Google Workspace, GitHub, Cloudflare…) start
polling as soon as the server is up. Then, from **+ Add service** in the web UI:

1. **Your network edge.** *ISP gateway* (ping your WAN gateway), *ISP DNS*, and
   *Internet reachability*. Together they tell "our circuit is down" from "the vendor is
   down". Add one per site or circuit, with the site as the descriptor.
2. **Cellular / backup link.** *Cellular backup* is a heartbeat: a small job on the
   router or a Pi on the LTE link calls its URL every few minutes. Silence turns it grey.
3. **Your website and certificate.** *Website* (HTTP status and keyword) and
   *TLS certificate* (warns at 21 days, alerts at 7).
4. **Microsoft 365**, one card per tenant (next section).
5. **Uptime Kuma**, if you already run it: publish a status page in Kuma and add it with
   *Uptime Kuma*. Each monitor becomes a part on one platform card, so the board stays
   tidy and Kuma keeps doing the pinging.

Credentials typed into the add form are stored encrypted and never shown again. A card
added by the assistant (MCP) shows *waiting for credentials* until someone fills them under
**Settings → Credentials**. To see exactly what a card reads, run
`npm run cli -- poll <id>` on the server.

## 5. Microsoft 365 service health (per tenant)

Microsoft publishes no keyless feed for tenant health, so each tenant needs an app
registration. For TKU's two tenants, do this twice.

1. **Entra admin center → App registrations → New registration.** Name it
   "Mission Control (read service health)". Single tenant. No redirect URI.
2. **API permissions → Add → Microsoft Graph → Application permissions →
   `ServiceHealth.Read.All`.** Then **Grant admin consent**.
3. **Certificates & secrets → New client secret.** Note when it expires: put a reminder
   in, or add a manual note to the card.
4. In Mission Control: **+ Add service → Microsoft 365**, descriptor "Staff tenant",
   and paste tenant ID, client ID and secret. For the second tenant, open the first card
   and **Duplicate** with "Students tenant", then fill its own three credentials.
5. On the card's platform page, mark parts you don't use (*Teams → Not used here*).

**One card or two?** Microsoft reports health per tenant, but most incidents hit a
service region, so two tenants in the same region usually light up together. Start with
both; if they never differ after a month, hide one (Logo only) rather than deleting it,
so its history is kept.

Google Workspace's public status dashboard covers every tenant, so one card is enough
unless you want each tenant's admin alerts (a later email or webhook source).

## 6. Boards and the TV

1. **Clients and tags:** give each client's services a client name (and any tags, e.g.
   `tier-1`, `campus-north`) from the card panel's *Client and tags*, or ask the assistant
   to tag them. The **Clients** view then shows one tile per client.
2. **Boards:** the IT board shows everything you can see. Add more (IR, one per client, a
   client overview for the NOC TV) with `POST /api/views`, e.g.
   `{"name": "Animas board", "clients": ["Animas"]}` or
   `{"name": "Clients overview", "layout": "clients"}`; a board editor in the UI is next.
3. **TV:** open `https://status.example.edu/pair` on the TV, then on your laptop pick the
   board and click **Share board**. Type the code (like `K7Q-4MZ`, valid 10 minutes, one use) on the TV. The screen
   stays signed in for 30 days, and **Screens** lists it with a *Reauthorize* button. Boards that include
   sensitive or secret services can't be shared to a screen.
4. Browser on the TV: full screen (`F`), sleep off, and set it to open `/board` on start.

## 7. Build sources with an AI assistant (MCP)

```sh
docker compose exec mission-control npm run cli -- token:add admin --name "Claude"
claude mcp add --transport http mission-control https://status.example.edu/mcp \
  --header "Authorization: Bearer imct_..."
```

Then ask for things like "add the Front status page", "duplicate Microsoft 365 for
Animas with the descriptor *Animas tenant*", or "write a connector for our Jamf health
endpoint". The assistant can search the library, add cards, duplicate them for another
client or tenant, and save tested drafts. It can't see credential values or enable a
draft: a person does both in the web UI.

## 8. Before the demo, check

- [ ] Every card is green, yellow or explained. Grey cards say why they can't read their source.
- [ ] `npm run cli -- poll <id>` on any card you're unsure of shows what it reads.
- [ ] The TV shows the board at 1080p without scrolling.
- [ ] `imc.db` and `secret.key` are in the backup.

## Demo script (10 minutes)

For a room that has lived with alert noise in Slack and Front.

1. **The problem (1 min).** Slack and Front show what happened, as a stream. Nobody can
   tell at a glance what is *still* wrong, or when something cleared.
2. **The board (2 min).** One screen, every service. The border is the current state;
   the bar is the history, recent on the right and compressed going back. Quiet services
   shrink, so whatever needs attention is large.
3. **An incident (2 min).** Open a yellow card: the vendor reference (e.g. SP1489449),
   the timeline, when it started. *Track* keeps the record. Snooze it and it turns
   orange: acknowledged, not forgotten, and it comes back if it gets worse.
4. **Noise control (1 min).** "We don't use Teams": Teams incidents are still logged but
   never light the board. *False alarm* on the flaky access point.
5. **What vendors don't tell you (1 min).** *Report issue* for something users see that
   no status page admits (the Sway example). It stays lit until IT resolves it.
6. **MSP view (2 min).** The **Clients** view: one tile per client, coloured by its worst
   service. Click Animas to see only its services; type `/` and a vendor reference or
   `#tier-1` to find anything. Then the library, adding a card for a client, duplicating a
   tenant card, and Share board to a TV with a code.
7. **What's next (1 min).** Ticket and device snapshots, email sources, a weekly summary.

If the network won't cooperate on the day, the [public demo](../prototype/index.html)
runs the same interface on simulated data in any browser.

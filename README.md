# it-mission-control

**North Star: support organizational health by surfacing signal and suppressing noise.**
Clear, timely, actionable data for IT, in the moment, in retrospect and for analysis.

A quick-look IT status board. It shows the **current state** of public SaaS, your own
platforms and internal infrastructure, with peak-hold status borders, a compressed-time
history, and a springboard to each source. Alerts open an incident and keep it lit until
the clear arrives, so you never have to line up "FAILED" and "RESOLVED" messages yourself.

- **Design and decisions:** [`docs/DESIGN.md`](docs/DESIGN.md)
- **Going live** (Docker, HTTPS, Microsoft 365 tenants, TV, demo script): [`docs/DEPLOY.md`](docs/DEPLOY.md)
- **Source library and monitoring strategy** (60 sources by pattern): [`docs/SOURCES.md`](docs/SOURCES.md)
- **Connectors** (what to watch, and how to add more): [`connectors/README.md`](connectors/README.md)
- **Prototype:** open [`prototype/index.html`](prototype/index.html) in a browser. It runs on
  simulated data. Keys `1` `2` `3` switch views, and `F` goes fullscreen on the board.

## Run it

With Docker: `IMC_PUBLIC_URL=https://status.example.edu docker compose up -d --build`, then
`docker compose exec mission-control npm run cli -- user:add admin --role instance_admin`.
See [`docs/DEPLOY.md`](docs/DEPLOY.md).

Without Docker, it needs Node 22.18 or newer. There is no build step, and SQLite is built into Node.

```sh
npm install
IMC_PASSWORD='choose-a-long-password' npm run cli -- user:add admin --role instance_admin
npm start                       # http://localhost:8080
```

Sign in, and the 15 public connectors start polling within 30 seconds. To add your own,
copy a file from `connectors/templates/`, then store any credentials it references:

```sh
printf '%s' 'token-value' | npm run cli -- secret:set front_api_token
npm run cli -- poll connectors/templates/front-queue.yaml    # see what it would show
```

| Setting | Default | |
|---|---|---|
| `IMC_PORT` / `IMC_HOST` | `8080` / `0.0.0.0` | |
| `IMC_PUBLIC_URL` | `http://localhost:8080` | Used in ping and webhook URLs. `https://` turns on Secure cookies |
| `IMC_DB` | `data/imc.db` | |
| `IMC_CONNECTORS` | `connectors/` | Point it at a private folder for your own connectors |
| `IMC_SECRET_KEY` | (generated into `data/secret.key`) | 32 bytes, base64. Back it up: credentials can't be decrypted without it |

## Pieces

| | |
|---|---|
| **Source library** | **+ Add service** opens 60 documented sources: SaaS status pages, ISP and DNS checks, cellular heartbeats, Cloudflare, websites and certificates, ping/TCP, Uptime Kuma, Bluesky and Mastodon. Pick one, fill in its few fields, and it's live. |
| **Instances and clients** | Any card can carry a descriptor ("Students tenant"), a client ("Animas") and tags (`tier-1`, `campus-north`). *Duplicate* copies a card for another tenant or client with its own credentials. Boards can show clients or tags; the **Clients** view (key `5`) is a meta-board with one tile per client, and a TV can show it too. |
| **Quick look** | The magnifier (or `/`) filters the current view as you type: names, vendor references, `@client`, `#tag`. Chips under the header do the same in one click. **Show all** widens the filter past the current board. |
| **Incidents** | Each alert is a record with the vendor's reference (e.g. SP1489449), timeline and notes. Track an open one, and it's archived automatically when it closes; archive closed ones to keep them past 90 days. The **Log** view (key `4`) searches them all. |
| **Card sizes** | Auto-focus gives attention full cards. Services quiet for 7 days shrink to small cards with uptime; *Logo only* tucks one into a tray. Anything that needs attention comes back full size. Density adapts to how many services you watch. |
| **Platforms** | Microsoft 365, Google Workspace and similar get a page with a card per part. Mark parts you don't use (e.g. Teams) and their incidents stop lighting the board but are still recorded. |
| **Whose move** | Every open incident is *Ours* (we need to act), *Vendor's* (wait and keep people informed) or *None*, with an optional owner and next step. Vendor feeds default to the vendor, our own checks to us; a person's choice always stands. Cards show **OURS · owner**, Needs attention puts our move first, and the Log's **Ours** filter is the team's queue (`GET /api/incidents?status=open&action=ours`). |
| **Reported issues** | *Report issue* adds what no source shows (e.g. Sway not saving, confirmed by IT). It counts until a person resolves it. |
| **Boards and screens** | Named boards (IT, IR…) pick which services show. *Share board* puts the current board on a TV with a one-time code (the TV opens `/pair`); boards with private services can't be shared. Screens are read-only, last 30 days, and can be reauthorized without re-pairing. The TV board fits one screen and rotates the quietest services if it must. |
| **AI-assisted connectors** | `POST /mcp` with an API token (`npm run cli -- token:add admin`). The assistant searches the library, adds and duplicates cards (e.g. a second tenant for a client), and drafts and tests new connectors; a person adds credentials and enables drafts. |
| **Public demo** | `npm run cli -- snapshot` writes `site/index.html` and `site/status.json`: a static, read-only status page. The *Public demo* workflow publishes it to GitHub Pages. |
| **Webhooks and heartbeats** | `POST /api/ingest/<id>` and `/api/ping/<id>/<token>`. An admin gets the URLs from `GET /api/connectors/<id>/endpoints`. |

```sh
npm test            # unit and end-to-end tests
npm run typecheck
npm run validate    # every connector file and template
```

# Signed-in sources: connection plan

Public status pages are live (see the **Live sources** workflow). This page plans the
sources that need us to sign in: what each reads, how it authenticates, the least privilege
that works, and what is built today. Nothing here is turned on until someone creates the
credential and stores it under **Settings → Credentials**.

## Principles

1. **Read-only, least privilege.** Every credential can read status and nothing else. No
   source here needs write access.
2. **App credentials, not a person's.** Service principals, API clients and bot tokens, so a
   staff change never breaks the board, and audit logs on the vendor side say "Mission
   Control".
3. **Secrets live in the vault** (encrypted with `IMC_SECRET_KEY`), referenced from connector
   files as `${secret:name}`. They are never shown again, never sent to the browser, and
   scrubbed from error text.
4. **Prefer push where the vendor offers it** (webhooks, Socket Mode), and poll where it
   doesn't. Polls default to 15 minutes for core platforms (design gap 3).
5. **A broken credential is NO SIGNAL, never green.** Missing credentials already show NO
   SIGNAL at once; an expired one fails the poll and does the same.

## By source

| Source | Reads | Auth | Least privilege | Push or poll | Built? |
|---|---|---|---|---|---|
| **Microsoft 365 service health** | Incidents and advisories for our tenant, per service (Exchange, SharePoint, Teams…) | Entra ID app registration, client credentials | Graph application permission `ServiceHealth.Read.All`, admin consent | Poll, 15 min | ✅ Driver built and tested (`ms-graph-service-health`), template in `connectors/templates/` |
| **Microsoft 365 message center** (optional) | Planned changes and retirements, for a "coming up" list, not status | Same app | `ServiceMessage.Read.All` | Poll, daily | Planned |
| **Alert mailbox** (Veeam, UPS, vendor email) | One shared mailbox | Same or a second app | Graph `Mail.Read` (application), **restricted to that one mailbox** with Exchange RBAC for Applications. Without the restriction it can read every mailbox: not acceptable | Poll, 2–5 min (or Graph change notifications later) | Planned (design §5, chunk 5) |
| **Google Workspace** | Public incidents feed: live today. Tenant alerts (suspicious login, outages affecting us) via the Alert Center API | Service account with domain-wide delegation, impersonating a read-only admin | Scope `https://www.googleapis.com/auth/apps.alerts` only | Poll, 15 min | Public feed ✅; Alert Center planned |
| **Jamf Pro** | Health check (unauthenticated) ✅. Device inventory for the device card: counts by type and OS, last check-in, OS currency | Jamf Pro **API Roles and Clients**: an API client (client credentials) with a read-only API role | Read Computers, Read Mobile Devices (inventory only) | Poll, 15 min; webhooks for instant events later | Health ✅; inventory planned (device management) |
| **NinjaOne** | Devices and their health, open alerts | OAuth 2 client-credentials app in NinjaOne. Regional base URL (US, US2, EU, OC, CA) is part of the setup | `monitoring` scope, read-only | Webhook for alerts (generic webhook driver ✅), poll devices 15 min | Alerts via webhook ✅; device API planned |
| **Front** | Queue snapshot: open, past SLA, oldest; tickets opened per hour | Front API token | Token scoped to read the IT inbox only | Poll, 5–15 min | Template ✅ (`front-queue.yaml`, JSON driver) |
| **Slack alert channels** | Messages in `#it-alerts` and similar; thread replies close what the first post opened | Slack app with a bot token, added only to those channels | `channels:history` (`groups:history` for private channels) | **Socket Mode** (no inbound URL needed; app-level token with `connections:write`), or the Events API if the instance has a public HTTPS address | Planned (chunk 4) |
| **Okta** (if used) | Org-level status: public page for platform incidents; System Log for our org's sign-in failures | Okta API service app, OAuth 2 client credentials | `okta.logs.read` | Poll, 15 min | Planned; library has a public HTTP check |

## Cross-cutting work this needs

- **Credential expiry.** Entra client secrets expire (24 months at most), and Jamf and Okta
  clients can too. Plan: store an optional expiry date with each secret, and turn the card
  yellow 30 days before with "Credential expires …". This is the most likely cause of a
  board quietly going grey a year from now.
- **Certificates instead of secrets** for Entra apps, as a follow-up: no shared secret to
  leak, and the same expiry tracking applies.
- **One app per tenant** (MSP clients): *Duplicate* already gives each copy its own empty
  credential slots.
- **Network reach.** The instance must reach `login.microsoftonline.com`,
  `graph.microsoft.com`, `oauth2.googleapis.com`, `alertcenter.googleapis.com`, your Jamf
  and NinjaOne hosts, `api2.frontapp.com` and `wss-*.slack.com` (Socket Mode). Firewalls with
  egress rules need these listed.
- **Token caching.** OAuth access tokens last about an hour; cache them per connector in
  memory, so a 15-minute poll doesn't fetch a new token every time.

## Suggested order

1. Microsoft 365 service health: the driver exists; it needs an app registration and 15
   minutes. Highest value: it's the platform people use all day.
2. Jamf Pro inventory and NinjaOne devices: they feed the device-management card (mockup in
   the prototype).
3. Front snapshot: template exists; needs a token.
4. Slack alert channels, then the alert mailbox: the text-ingest pipeline (rules, follow-ups,
   review queue).
5. Google Alert Center and Okta, if wanted.

## Questions for us

- Who can create the Entra app registration and grant admin consent (a Global Admin or
  Privileged Role Admin)?
- Which Microsoft 365 services matter, and which should be marked not used (Teams)?
- Jamf Pro cloud URL, and whether NinjaOne is on the US, US2 or another region.
- Which Slack channels carry alerts today, and is Socket Mode acceptable?
- Which shared mailbox should receive alert email?

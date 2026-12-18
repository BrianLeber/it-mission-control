# Source library and monitoring strategy

Mission Control watches anything through a handful of **patterns**. Every source in the
library is one of them, so once you know the patterns you know how any card gets its
color.

## The patterns

| Pattern | How it works | Good for | Watch out for | Typical cadence |
|---|---|---|---|---|
| **Vendor status page** (Statuspage API) | Reads `/api/v2/summary.json`: incidents, maintenance, components | Most SaaS (Zoom, GitHub, Canvas, Cloudflare…) | Says what the vendor admits, when they admit it | 15 min |
| **Vendor status API / feed** | The vendor's own format (Slack, Google) | Slack, Google Workspace and Cloud | Global, not per tenant | 15 min |
| **Tenant admin API** | Your tenant's health, with credentials | Microsoft 365 (Graph), later Jamf, NinjaOne | Needs an app registration and a secret | 15 min |
| **RSS / Atom** | Recent posts that don't read as resolved | AWS, Azure, Mastodon accounts, smaller vendors | Feeds describe events, not state; tune the wording rules | 15 min |
| **HTTP check** | Status code, page text, response time, from this server | Your sites, SSO pages, anything with a URL | Measures from where this server sits | 1–5 min |
| **TCP port** | Can we open the port? | Servers, VPN, databases, printers | Open isn't the same as working | 1–5 min |
| **Ping** | ICMP loss and latency | ISP gateways, firewalls, switches, APs | Some hosts block ICMP; use TCP then | 1 min |
| **DNS** | Resolves through a chosen resolver, optionally checks the answer | Public resolvers, ISP resolvers, your domains, MX | Caching hides short blips | 5–15 min |
| **TLS certificate** | Days to expiry, and trust | Websites, SSO, mail, VPN | Internal CAs: use `trust: any` | 12 h |
| **Heartbeat** | Your job or device pings us; silence goes grey, then red | Backups, cron jobs, cellular links, remote sites | The job must call the URL every time | job's own interval |
| **Webhook** | Your system pushes JSON to us | NinjaOne, UniFi, scripts, Zapier | Needs the sender to send clears too | event-driven |
| **Uptime Kuma** | Reads a Kuma status page; each monitor becomes a part | Reusing an existing Kuma | Only what the status page publishes | 1 min |
| **Social (advisory)** | Outage posts from a provider's account | ISPs and carriers that only post socially | Yellow at most by default; never the sole source for red | 15 min |
| **Reported by people** | A person reports and resolves | Anything nothing else watches | Depends on people | — |
| **Email** *(planned)* | Alert mail opens, follow-up mail closes | Veeam, UPS, vendors that only email | Needs a parser per sender | event-driven |

## Strategy by kind of service

**SaaS you depend on.** Start with the vendor's status page. For the few that matter
most (Microsoft 365, Google Workspace), add your **tenant's** view where one exists: it is
specific to you and often earlier. If a vendor has neither, check its sign-in page from
here (the Okta entry does this) and report issues by hand when users confirm them.

**Several tenants, or several clients (MSP).** Add the same library entry once per
tenant or client. Each instance has a **descriptor** ("Students tenant") and a **client**
("Animas"), and its own credentials. Global feeds such as Google's are not per tenant,
so two Workspace accounts in the same region share one card. Boards can be scoped to a
client, and the client's screen then shows only that client's services.

**Internet and ISP.** Providers rarely publish machine-readable status, so measure from
your side and layer the checks so the card says *where* it broke:
1. **Ping the ISP gateway** (first hop past your firewall): your circuit.
2. **TCP to a public anchor** (1.1.1.1:443): the internet beyond it.
3. **DNS through the ISP's resolver and through 1.1.1.1 / 8.8.8.8**: resolution, separately
   from connectivity.
4. **The provider's status page or RSS, if any, and its social account**: their side, as
   advisory signal.

If 1 fails, it's your link. If 1 passes and 2 fails, it's upstream. If 2 passes and 3 fails,
it's DNS.

**Cellular.** Carriers publish no status API. The dependable signal is a **heartbeat sent
over the cellular path**: a router, Pi or hotspot runs a scheduled `curl` to its ping URL.
Silence means the link is down. Carriers' social accounts can add advisory context.

**Your own systems.** Use HTTP for anything with a page, TCP for anything with a port, ping
for network gear, TLS for every certificate that would hurt to expire, and heartbeats
for jobs. If you already run **Uptime Kuma**, publish a status page and import it: each
monitor becomes a part of one platform card.

**Social media.** X (Twitter) requires a paid API plan, so it isn't built in. **Bluesky** has
a free public API and is supported. **Mastodon** accounts publish RSS
(`https://instance/@account.rss`), so the RSS entry covers them. Social posts are advisory:
yellow at most unless you raise it per source.

## Verification

Library entries follow each vendor's documented endpoint. They are marked **pending**
until confirmed by a live poll from a real deployment. Even before that it's safe: a wrong
address shows as **NO SIGNAL** with the error on the card, never as a false OK. When an entry
is confirmed in production, mark it `verified: verified` in its file.

**Live check.** `npm run cli -- live-check` builds every source that needs no credentials
exactly as **+ Add service** would, polls it once against the real endpoint, and prints what
each said: state, open issues, and full errors for any it couldn't read. The **Live sources**
workflow runs it on every push and posts the table to the run summary. It only reports: a
vendor outage never fails the build.

As of December 2026: all 15 default public connectors and 36 of 42 library sources read
live and are marked verified. Six need new addresses: Bitwarden (404), Calendly and Loom
(page no longer serves the Statuspage API), Datadog (403), Mailchimp (404) and Panopto (the
host no longer exists). They stay `pending` and show NO SIGNAL with the error until fixed.

**Noise on big pages.** Statuspage connectors can limit themselves to `groups:` or skip
`ignore_groups:`, and a crowd of unhappy components in one group (more than `rollup_over`,
default 3) becomes one issue for the group. Cloudflare ignores its regional data-center
groups (re-routing is invisible to users): 65 issues became the 3 real product incidents.
A `groups` or `components` filter that matches nothing on the page is an error (NO SIGNAL,
listing the page's real groups), never a silent green.

## Adding a source to the library

1. Pick the pattern. Most vendors are a Statuspage: try `https://their-status-page/api/v2/summary.json`.
2. Add an entry to the right file in `catalog/`: id, name, pattern, a one-line `how`, setup
   `docs`, fields people fill in (`params`; mark credentials `secret: true`), and the
   connector template using `{{field}}` placeholders.
3. Run `npm run validate`. CI adds every entry with sample values, so a broken template
   can't merge.
4. Run `npm run cli -- catalog:docs` to refresh the table below, and
   `npm run cli -- catalog:export` for the prototype.

Assistants can do steps 1–2 over MCP for one-off sources (`save_connector_draft`), and
`search_catalog` / `add_from_catalog` / `duplicate_connector` for library ones.

## The library

<!-- library:start -->

### Developer & cloud

| Source | Pattern | Reads | Asks for |
|---|---|---|---|
| **GitHub** (`github`) | Vendor status page (Atlassian Statuspage API) | GitHub's public status page: incidents, maintenance and components. | nothing |
| **AWS** (`aws`) | RSS or Atom feed | AWS Health Dashboard RSS: recent posts that don't read as resolved. | nothing |
| **Microsoft Azure** (`azure`) | RSS or Atom feed | Azure status RSS: active incidents across regions. | nothing |
| **Google Cloud** (`google-cloud`) | Vendor's own status API or feed | Google Cloud incident feed, per product. | nothing |
| **DigitalOcean** (`digitalocean`) | Vendor status page (Atlassian Statuspage API) | DigitalOcean's public status page: incidents, maintenance and components. | nothing |
| **Datadog** (`datadog`) | Vendor status page (Atlassian Statuspage API) | Datadog's public status page: incidents, maintenance and components. | nothing |
| **Netlify** (`netlify`) | Vendor status page (Atlassian Statuspage API) | Netlify's public status page: incidents, maintenance and components. | nothing |
| **Vercel** (`vercel`) | Vendor status page (Atlassian Statuspage API) | Vercel's public status page: incidents, maintenance and components. | nothing |
| **npm** (`npm`) | Vendor status page (Atlassian Statuspage API) | npm's public status page: incidents, maintenance and components. | nothing |
| **Claude** (`claude`) | Vendor status page (Atlassian Statuspage API) | Claude's public status page: incidents, maintenance and components. | nothing |
| **Discord** (`discord`) | Vendor status page (Atlassian Statuspage API) | Discord's public status page: incidents, maintenance and components. | nothing |

### Collaboration & productivity

| Source | Pattern | Reads | Asks for |
|---|---|---|---|
| **Microsoft 365** (`microsoft-365`) | Your tenant's admin API (needs credentials) | Service health for your tenant from Microsoft Graph: incidents and advisories per service, with Microsoft's IDs (e.g. SP1489449). | Tenant ID, Application (client) ID, Client secret 🔒 |
| **Google Workspace** (`google-workspace`) | Vendor's own status API or feed | Google's public Workspace incident feed, per product (Gmail, Drive, Meet…). | nothing |
| **Slack** (`slack`) | Vendor's own status API or feed | Slack's status API: active incidents, outages and notices. | nothing |
| **Zoom** (`zoom`) | Vendor status page (Atlassian Statuspage API) | Zoom's public status page: incidents, maintenance and components. | nothing |
| **Dropbox** (`dropbox`) | Vendor status page (Atlassian Statuspage API) | Dropbox's public status page: incidents, maintenance and components. | nothing |
| **Box** (`box`) | Vendor status page (Atlassian Statuspage API) | Box's public status page: incidents, maintenance and components. | nothing |
| **Atlassian · Jira** (`atlassian-jira`) | Vendor status page (Atlassian Statuspage API) | Atlassian · Jira's public status page: incidents, maintenance and components. | nothing |
| **Atlassian · Confluence** (`atlassian-confluence`) | Vendor status page (Atlassian Statuspage API) | Atlassian · Confluence's public status page: incidents, maintenance and components. | nothing |
| **Miro** (`miro`) | Vendor status page (Atlassian Statuspage API) | Miro's public status page: incidents, maintenance and components. | nothing |
| **Smartsheet** (`smartsheet`) | Vendor status page (Atlassian Statuspage API) | Smartsheet's public status page: incidents, maintenance and components. | nothing |
| **Figma** (`figma`) | Vendor status page (Atlassian Statuspage API) | Figma's public status page: incidents, maintenance and components. | nothing |
| **Notion** (`notion`) | Vendor status page (Atlassian Statuspage API) | Notion's public status page: incidents, maintenance and components. | nothing |
| **Loom** (`loom`) | Vendor status page (Atlassian Statuspage API) | Loom's public status page: incidents, maintenance and components. | nothing |
| **Calendly** (`calendly`) | Vendor status page (Atlassian Statuspage API) | Calendly's public status page: incidents, maintenance and components. | nothing |

### Communications

| Source | Pattern | Reads | Asks for |
|---|---|---|---|
| **Twilio** (`twilio`) | Vendor status page (Atlassian Statuspage API) | Twilio's public status page: incidents, maintenance and components. | nothing |
| **SendGrid** (`sendgrid`) | Vendor status page (Atlassian Statuspage API) | SendGrid's public status page: incidents, maintenance and components. | nothing |
| **Mailchimp** (`mailchimp`) | Vendor status page (Atlassian Statuspage API) | Mailchimp's public status page: incidents, maintenance and components. | nothing |
| **HubSpot** (`hubspot`) | Vendor status page (Atlassian Statuspage API) | HubSpot's public status page: incidents, maintenance and components. | nothing |
| **Dialpad** (`dialpad`) | Vendor status page (Atlassian Statuspage API) | Dialpad's public status page: incidents, maintenance and components. | nothing |

### Device management

| Source | Pattern | Reads | Asks for |
|---|---|---|---|
| **Jamf Cloud** (`jamf-cloud`) | Vendor status page (Atlassian Statuspage API) | Jamf Cloud's public status page: incidents, maintenance and components. | nothing |
| **Jamf Pro health check** (`jamf-pro-health`) | HTTP check from this server | Your Jamf Pro instance's built-in health check (/healthCheck.html): empty when healthy, problems listed otherwise. | Jamf Pro address |
| **Kandji** (`kandji`) | Vendor status page (Atlassian Statuspage API) | Kandji's public status page: incidents, maintenance and components. | nothing |
| **NinjaOne alerts** (`ninjaone-alerts`) | Webhook: your system pushes to us | NinjaOne pushes alerts here by webhook; each alert opens, and its reset clears. | nothing |

### Education

| Source | Pattern | Reads | Asks for |
|---|---|---|---|
| **Canvas (Instructure)** (`canvas`) | Vendor status page (Atlassian Statuspage API) | Canvas (Instructure)'s public status page: incidents, maintenance and components. | nothing |
| **Panopto** (`panopto`) | Vendor status page (Atlassian Statuspage API) | Panopto's public status page: incidents, maintenance and components. | nothing |

### Identity & security

| Source | Pattern | Reads | Asks for |
|---|---|---|---|
| **1Password** (`1password`) | Vendor status page (Atlassian Statuspage API) | 1Password's public status page: incidents, maintenance and components. | nothing |
| **Bitwarden** (`bitwarden`) | Vendor status page (Atlassian Statuspage API) | Bitwarden's public status page: incidents, maintenance and components. | nothing |
| **Duo Security** (`duo`) | Vendor status page (Atlassian Statuspage API) | Duo Security's public status page: incidents, maintenance and components. | nothing |
| **Cloudflare** (`cloudflare`) | Vendor status page (Atlassian Statuspage API) | Cloudflare's public status page: incidents, maintenance and components. | nothing |
| **Okta** (`okta-org`) | HTTP check from this server | Reachability and response time of your Okta sign-in page, checked from this server. | Okta org address |

### Network & internet

| Source | Pattern | Reads | Asks for |
|---|---|---|---|
| **Cloudflare DNS (1.1.1.1)** (`dns-cloudflare`) | DNS lookup from this server | Resolves a name through 1.1.1.1 from this server. | Name to look up |
| **Google Public DNS (8.8.8.8)** (`dns-google`) | DNS lookup from this server | Resolves a name through 8.8.8.8 from this server. | Name to look up |
| **Quad9 DNS (9.9.9.9)** (`dns-quad9`) | DNS lookup from this server | Resolves a name through 9.9.9.9 from this server. | Name to look up |
| **Internet reachability** (`internet-reachability`) | TCP port check from this server | Opens a connection to a well-known anchor (default 1.1.1.1:443). If this fails while internal checks pass, the internet link is the problem. | Anchor host, Port |
| **ISP gateway** (`isp-gateway`) | ICMP ping from this server | Pings your ISP's next hop (or your edge router's WAN gateway): packet loss and latency. | Gateway address |
| **ISP DNS resolver** (`isp-dns`) | DNS lookup from this server | Resolves a name through your ISP's resolver, so a resolver outage shows separately from a link outage. | Resolver address, Name to look up |
| **Cellular backup link** (`cellular-backup`) | Heartbeat: your job pings us | A small device on the cellular link (router, Pi, hotspot) pings us every few minutes; silence means the link is down. | nothing |
| **Provider status page** (`provider-statuspage`) | Vendor status page (Atlassian Statuspage API) | Any provider whose status page is hosted on Atlassian Statuspage (look for /api/v2/summary.json). | Status page address |
| **Provider status feed (RSS)** (`provider-rss`) | RSS or Atom feed | Any provider that publishes outages as RSS or Atom. Recent posts that don't read as resolved count. | Feed address |

### Social & community

| Source | Pattern | Reads | Asks for |
|---|---|---|---|
| **Bluesky account** (`bluesky-account`) | Social account (advisory) | Outage posts from a provider's Bluesky account (free public API). Yellow at most: social posts are advisory. | Handle |

### Your systems

| Source | Pattern | Reads | Asks for |
|---|---|---|---|
| **Website** (`website`) | HTTP check from this server | Status code, optional text on the page, and response time, checked from this server. | Address, Page must contain (optional) |
| **TCP port** (`tcp-port`) | TCP port check from this server | Is a port open? Servers, databases, VPN, printers. | Host, Port |
| **Ping** (`ping-host`) | ICMP ping from this server | ICMP ping: packet loss and latency. Switches, firewalls, APs, anything that answers. | Host or address |
| **DNS record** (`dns-record`) | DNS lookup from this server | Does a record resolve to what you expect? Domains, MX, SPF. | Name, Record type, Answer must contain (optional) |
| **TLS certificate** (`tls-certificate`) | TLS certificate check from this server | Days until a certificate expires, and whether it's trusted. | Host, Port |
| **Scheduled job (heartbeat)** (`heartbeat-job`) | Heartbeat: your job pings us | Your backup, sync or cron job pings us when it runs; a missed ping turns grey, then red. | How often it runs |
| **Any system (webhook)** (`webhook-any`) | Webhook: your system pushes to us | Anything that can POST JSON: {"state":"warn","summary":"…","key":"…"}. | nothing |
| **Uptime Kuma** (`uptime-kuma`) | Uptime Kuma status page | An existing Uptime Kuma status page; every monitor becomes a part of one platform card. | Kuma address, Status page slug |
| **Something nothing watches** (`manual`) | Reported by people | No automatic source: people report issues on it. Printers, door access, AV, anything. | nothing |

<!-- library:end -->

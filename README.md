# pi-warmer

Clustering for Pi-hole: keep several Pi-hole v6 resolvers in sync and watch them all from one neon control plane.

- **Clusters.** Each cluster has one authoritative **master** and any number of **slaves**. You can run as many clusters as you like.
- **Drift detection.** Slaves are compared with their master on groups, adlists, domains, clients and selected config keys.
- **Sync.** Drift is fixed with Pi-hole's Teleporter (gravity tables) and the config API (selected `pihole.toml` keys). Choose **manual** (detect only) or **auto** (heal drift automatically) per cluster.
- **Safety.** Every slave is backed up as a Teleporter archive before it is changed, and the result is checked after each sync.
- **Backups and restore.** Masters can be backed up daily, weekly or fortnightly, and any Pi-hole can be backed up on demand. Any snapshot can be restored with one click, onto its own Pi-hole or (lists and clients only) onto another.
- **Connection watchdog.** If the pi-warmer server stops or can't be reached, the page says so, greys out the figures it is still showing, and reconnects by itself.
- **Live topology.** Animated site/subnet → Pi-hole → upstream flows. Brighter, thicker pathways mean more DNS traffic.
- **Sites.** Organised as cluster › sites › networks. Each cluster lists the sites it serves (LAN, Wi-Fi, IoT, guest, VPN, offsite, cloud…) and their subnets, so you can see where queries come from. Subnets that aren't mapped are grouped automatically (/24 for IPv4, /64 for IPv6) and listed under the cluster they reach, ready to assign.
- **Self-contained.** It has its own login and its own SQLite database (`node:sqlite`). It has **no npm dependencies** and runs anywhere Node 22.13+ runs, a Raspberry Pi included.

## Quick start

```bash
npm start                 # http://localhost:8420
```

On first visit you create the administrator account. A setup wizard then walks you through adding your Pi-holes, creating a cluster, mapping sites and scheduling backups. Every step can be skipped, and you can run the wizard again from **Settings**.

### Try it without real Pi-holes

```bash
npm run mock              # 5 fake Pi-hole v6 APIs on :8081-8085 (password "mock")
npm run seed:demo         # registers them in 2 clusters plus demo sites (skips anything that already exists)
npm start
```

The mock simulates traffic and adds a domain on its first node every 3 minutes, so you can watch drift appear and get synced.

## Configuration

Set these as environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8420` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `PIWARMER_DATA` | `./data` | Database, encryption key and backups |
| `PIWARMER_SECRET` | *(generated)* | Key used to encrypt stored Pi-hole passwords. Without it, a random key is written to `data/secret.key`. |
| `PIWARMER_SECURE_COOKIES` | `0` | Set to `1` when served over HTTPS (for example behind a reverse proxy) |
| `PIWARMER_SESSION_HOURS` | `168` | Login session lifetime |

Back up `data/` as a whole: the database is useless without `secret.key` (or the same `PIWARMER_SECRET`).

## How sync works

1. **Fingerprint.** pi-warmer reads `/api/groups`, `/api/lists`, `/api/domains`, `/api/clients` and `/api/config` on the master and every slave. It normalises the data (group IDs become group names, timestamps and IDs are dropped) and hashes each part.
2. **Diff.** Only slaves whose hashes differ are touched. "Force push" skips this check.
3. **Gravity parts.** These are adlists, domains and clients, plus groups, which always travel with them.
   1. The master's Teleporter ZIP is exported once.
   2. Each slave is backed up, then the ZIP is imported with an **explicit import selection** of only the chosen tables.
   3. FTL restarts after an import, and pi-warmer waits for it to come back.
   4. If adlists changed, gravity is rebuilt so new lists download straight away.
4. **Config keys.** These are local DNS records, CNAMEs, upstreams, conditional forwarding, DNSSEC and custom dnsmasq lines. They are applied with `PATCH /api/config`, and only the keys you select are copied.
5. **Verify.** The slave is fingerprinted again. Anything still different is reported as a warning.

> **Why not import the whole Teleporter archive?** When a Teleporter upload carries no import selection, Pi-hole restores *everything*, `pihole.toml` included. That file holds host-specific settings (interfaces, DHCP, the web password hash), so a full restore would give every slave the master's password and network settings. pi-warmer always sends an explicit selection with `config: false`.

## Backups and restore

Every backup is a Pi-hole Teleporter ZIP, stored under `data/backups/` and listed on the **Backups** page. Each entry records what it contained (adlist, domain, client and group counts) and is marked **= current** when the Pi-hole still matches it.

| Type | Taken when | Kept |
|---|---|---|
| scheduled | A cluster's master on its schedule (daily, weekly or fortnightly, at a chosen hour) | The cluster's "keep" count |
| manual | You press **Back up now** | Until you delete it |
| pre-sync / sync export | Before a slave is changed, and the master export used for the sync | "Automatic safety backups" in Settings |
| pre-restore | Before a restore overwrites a Pi-hole | Same as above |

**Pin** a backup to keep it out of automatic clean-up, and give it a note ("known good before VLAN change").

**Restoring** has two modes:

- **Lists & clients** imports groups, adlists, domains and clients. It is safe on any Pi-hole, so a master's backup can also seed a new slave.
- **Everything** also restores `pihole.toml`. It is only allowed onto the Pi-hole the backup came from, because that file holds host-specific network settings and the web password.

A safety backup of the target is always taken first, so a restore can itself be undone. Restoring a master can sync the cluster straight afterwards.

**Fixing drift safely:** if a bad change reached the master, restore the master's last good snapshot, then sync. The slaves follow it back. Restores and scheduled backups are listed on the **Activity** page next to syncs.

## Pi-hole updates

pi-warmer reads each Pi-hole's installed and latest versions from `/api/info/version` every 10 minutes. The "latest" figures come from Pi-hole's own update checker, which runs about once a day.

- **⬆ update** appears on any instance that is behind: in the Instances list, the network side panel, and the cluster views. A dot on the Instances tab means at least one update is waiting. Docker installs are compared by image tag; non-master branches are not flagged.
- **Mixed versions** appears on a cluster whose members run different Core, Web or FTL releases (or Docker images). Sync works best when every member runs the same release.

pi-warmer does not run updates itself: Pi-hole's API has no update action. Run `pihole -up` on the host, or pull the new image for Docker installs.

## When the server is unreachable

The page expects a live update every poll interval. If the event stream drops, a request fails, or nothing arrives for three poll intervals (at least 15 s), a red banner shows the time of the last good data. The figures and the topology are greyed out and the animation stops. The page keeps retrying, and it refreshes itself and confirms once the server is back.

## Sites and subnets

Client traffic comes from each Pi-hole's top-clients list (up to 250 clients per instance). Each client IP is matched to the most specific site subnet that contains it. Unmatched clients fall into automatic /24 (IPv4) or /64 (IPv6) groups under **Unmapped**. Any traffic beyond the top-client lists is shown as **Unattributed**.

The network view draws the 18 busiest subnets; quieter ones are folded into one "+N more subnets" node per site. Hover a subnet to see its busiest clients and which Pi-holes it uses.

## Performance

The topology is drawn on a single canvas, with glows from pre-rendered sprites and the backing store capped at 1.5× device pixels. If frames start taking longer than about 26 ms (very large or high-DPI screens, or slow GPUs), it switches to reduced quality: fewer particles, no wide glows, and 1× pixels. It switches back once frames are fast again. Open `/?perf` to show a frame-rate readout in the corner.

## Pi-hole requirements

- **Pi-hole v6** (FTL with the `/api` REST API). v5 is not supported.
- Use the web interface password, or an **app password** with `webserver.api.app_sudo = true`. Without that, app passwords cannot use Teleporter, so the instance can be monitored but not synced. **Test connection** checks this for you.
- pi-warmer keeps one API session per instance and logs out on shutdown, to stay within Pi-hole's session limit (`webserver.api.max_sessions`).
- Self-signed HTTPS certificates are accepted unless you enable "Verify TLS" for that instance.

## Project layout

```
server.js            HTTP server, auth gate, CSRF check, graceful shutdown
src/db.js            SQLite schema (node:sqlite)
src/store.js         instances / clusters / sync log repositories, sync scope definitions
src/auth.js          admin users (scrypt), sessions, login rate limiting
src/crypto.js        AES-256-GCM for stored Pi-hole passwords
src/pihole.js        Pi-hole v6 API client (session reuse, Teleporter import/export, gravity)
src/monitor.js       poller + live topology snapshot (flows, rates, totals, site/subnet mapping)
src/cidr.js          IPv4/IPv6 CIDR parsing and matching
src/sync.js          fingerprints, drift checks, sync engine, scheduler
src/backups.js       backup catalogue: storage, metadata, retention, pinning
src/backup-jobs.js   on-demand and scheduled backups, restore
src/versions.js      Pi-hole version comparison: updates available, mixed versions
src/routes.js        REST API + Server-Sent Events stream
public/              single-page UI (vanilla JS, canvas topology, onboarding wizard)
mock/mock-pihole.js  fake Pi-hole v6 fleet for development
```

## Security notes

- Pi-hole passwords are encrypted at rest. The admin password is hashed with scrypt, and session tokens are stored hashed.
- Cookies are `HttpOnly` and `SameSite=Strict`. State-changing requests also need an `X-PiWarmer` header.
- A strict Content-Security-Policy is applied (no inline scripts or styles).
- pi-warmer holds admin credentials for every Pi-hole, so expose it only on a trusted network or behind HTTPS.

## Logo and trademarks

The pi-warmer logo is original artwork: a bakery pie warmer keeping a glowing hexagonal berry warm. The Pi-hole name and logo are trademarks of Pi-hole LLC. pi-warmer is not affiliated with or endorsed by Pi-hole. In the topology view, Pi-hole's own icon appears only to label nodes that are Pi-hole servers.

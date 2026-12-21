# pi-warmer

pi-warmer keeps several Pi-hole v6 servers in sync and monitors them from one web interface.

- **Clusters.** A cluster has one primary and any number of replicas. pi-warmer copies the primary's settings to the replicas.
- **Sync.** It detects drift and fixes it automatically or on request.
- **Backups.** It backs up Pi-holes on a schedule and before every change, and pauses scheduled backups when the disk is nearly full.
- **Monitoring.** It shows live traffic, probes DNS, and sends alerts.
- **No dependencies.** It uses Node.js 22.13 or later and a built-in SQLite database. It runs on a Raspberry Pi.

## Requirements

- Pi-hole v6. Version 5 is not supported.
- A web interface password, or an app password with `webserver.api.app_sudo = true` on the Pi-hole. Without `app_sudo`, an app password can't use Teleporter, so the Pi-hole can be monitored but not synced. **Test connection** in the Pi-hole form checks this.
- Network access from pi-warmer to each Pi-hole's web port (API) and DNS port (probes).

## Quick start

Install pi-warmer as a service on Linux, or run it from a checkout. The first time you open it, you create the administrator account. A setup wizard then helps you add Pi-holes, create a cluster, add sites, and schedule backups. You can skip any step and rerun the wizard from **Settings**.

### Install on Linux

The install script sets up pi-warmer as a systemd service that starts at boot. It works on Debian, Ubuntu, Raspberry Pi OS, Fedora, and similar distributions, on x86_64, arm64, and 32-bit ARM (armv7). Run it on any machine that can reach your Pi-holes. It doesn't have to be one of them.

```bash
curl -fsSL https://raw.githubusercontent.com/jpuren/pi-warmer/main/scripts/install.sh | sudo bash
```

To read the script before you run it:

```bash
curl -fsSLO https://raw.githubusercontent.com/jpuren/pi-warmer/main/scripts/install.sh
less install.sh
sudo bash install.sh
```

The script:

1. Installs `git`, `curl`, `tar`, and `xz` with your package manager, if they're missing.
2. Uses the Node.js 22.13 or later already on the machine. Otherwise it downloads the official Node.js 22 build from nodejs.org into `/opt/nodejs` and checks its SHA-256 checksum. It doesn't change your system Node.js.
3. Clones pi-warmer into `/opt/pi-warmer`.
4. Creates a `piwarmer` user with no login shell. The service runs as this user and can write only to `/var/lib/pi-warmer`.
5. Writes the settings file `/etc/pi-warmer.env` and the service `/etc/systemd/system/pi-warmer.service`, then enables and starts the service.
6. Installs the updater, which applies updates you start from **Settings** (see [Updates](#updates)).

When it finishes, open `http://<machine address>:8420` and create the administrator account.

| Task | Command |
|---|---|
| View logs | `journalctl -u pi-warmer -f` |
| Restart | `sudo systemctl restart pi-warmer` |
| Change settings | Edit `/etc/pi-warmer.env`, then restart. The variables are in [Configuration](#configuration). |
| Update | **Settings > Updates > Update now**, or `sudo /opt/pi-warmer/scripts/install.sh update` |
| Uninstall | `sudo /opt/pi-warmer/scripts/install.sh uninstall` |
| Uninstall and delete all data | `sudo /opt/pi-warmer/scripts/install.sh uninstall --purge` |

Updating keeps your settings and data, and stays on the branch and repository you installed from. Uninstalling without `--purge` keeps `/var/lib/pi-warmer` (the database, backups, and encryption key) and `/etc/pi-warmer.env`.

To install a different branch, tag, or fork, or to change the install directory or port, set `PIWARMER_REF`, `PIWARMER_REPO`, `PIWARMER_DIR`, or `PORT` before the command, for example `curl ... | sudo PIWARMER_REF=v1.0.0 bash`.

pi-warmer listens on all interfaces and holds administrator credentials for your Pi-holes. Restrict access with a firewall, or set `HOST=127.0.0.1` in `/etc/pi-warmer.env` and put an HTTPS reverse proxy in front (and set `PIWARMER_SECURE_COOKIES=1`).

#### Updates

pi-warmer checks GitHub once a day for new commits on the branch it was installed from. When there are some, the **Settings** tab gets a dot, and **Settings > Updates** lists them. You can turn the daily check off there.

**Update now** downloads the update and restarts pi-warmer. The service can't change its own files, so it doesn't update itself: it writes the request file `/var/lib/pi-warmer/update-request`, and the `pi-warmer-update.path` systemd unit sees it and runs `install.sh self-update` as root. The updater ignores what the file says and always updates from the checkout's own repository and branch. Its last result is in `/var/lib/pi-warmer-updater/status.json` and its output in `/var/lib/pi-warmer-updater/last.log` and `journalctl -u pi-warmer-update`.

To have updates installed without a click, turn on **Settings > Updates > Install updates automatically** (off by default). pi-warmer then requests the update within an hour of finding it, waiting until no sync is running. It never updates a copy with local changes automatically, doesn't try a version again after it was rolled back, and waits a day after any failed update. The update shows as requested by `automatic`.

Before asking for an update, pi-warmer copies its database to `/var/lib/pi-warmer/update-backups/` (the newest three are kept). If the new version doesn't start and keep answering, the updater goes back to the previous commit, restores that copy, and starts pi-warmer again. **Settings** then shows the update as rolled back.

On a machine installed before the updater existed, run `sudo /opt/pi-warmer/scripts/install.sh update` once to add it. When pi-warmer runs from a checkout, **Settings** shows that an update is available, and you update with `git pull` and a restart.

### Run from a checkout

```bash
npm start    # http://localhost:8420
```

### Try it without real Pi-holes

```bash
npm run mock         # five fake Pi-holes on ports 8081-8085 (password "mock")
npm run seed:demo    # adds them to pi-warmer in two clusters, with sample sites
npm start
```

The mock Pi-holes answer DNS on UDP ports 5301-5305. One of them gains a new domain every three minutes, so you can watch drift appear and get fixed.

To test alerts, call these URLs on a mock Pi-hole. Use `off` instead of `on` to undo the first two, and `on` instead of `off` to undo the third.

| URL | Effect |
|---|---|
| `localhost:8082/__throttle/on` | One client is rate-limited. |
| `localhost:8083/__refuse/on` | The server refuses most queries. |
| `localhost:8084/__dns/off` | DNS stops answering. |

## Configuration

Set these environment variables:

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8420` | HTTP port. |
| `HOST` | `0.0.0.0` | Address to bind to. |
| `PIWARMER_DATA` | `./data` | Directory for the database, encryption key, and backups. |
| `PIWARMER_SECRET` | generated | Key that encrypts stored passwords. If unset, pi-warmer writes a random key to `data/secret.key`. |
| `PIWARMER_SECURE_COOKIES` | `0` | Set to `1` when you serve pi-warmer over HTTPS. |
| `PIWARMER_SESSION_HOURS` | `168` | Login session lifetime. |

Back up the whole `data` directory. The database can't be read without `secret.key` or the same `PIWARMER_SECRET`.

## Clusters and sync

Each cluster has one primary, where you make changes. Replicas are compared with the primary and changed to match.

### What is synced

You choose the scope for each cluster:

- **Gravity tables:** adlists, domains, and clients. Groups are always included with them.
- **Config keys:** local DNS records, CNAME records, upstream servers, conditional forwarding, DNSSEC, and custom dnsmasq lines.

Settings that belong to one host, such as interfaces, DHCP, and the web password, are never copied.

### How a sync runs

1. pi-warmer reads groups, adlists, domains, clients, and config from the primary and each replica, normalizes them, and hashes each part.
2. It skips replicas whose hashes match the primary. **Full sync** skips this check.
3. For each replica that differs, it takes a backup, then copies the changed gravity tables through Teleporter and the changed config keys through `PATCH /api/config`.
4. FTL restarts after a Teleporter import. pi-warmer waits for it, and rebuilds gravity if adlists changed.
5. It reads the replica again and reports a warning if anything still differs.

A cluster syncs either **manually** (pi-warmer reports differences and you select **Sync now**) or **automatically** (pi-warmer syncs when it finds differences). It checks at the interval you set.

pi-warmer always sends Teleporter an explicit import selection with `config: false`. Without a selection, Pi-hole restores everything, including `pihole.toml`, which would give every replica the primary's password and network settings.

### Pairing clusters

A cluster's primary can copy from another cluster's primary. Edit the cluster and choose the other cluster under **Copy from another cluster**.

- A pairing has its own scope, separate from the cluster's sync scope. For example, two sites can share adlists and domains and keep their own local DNS records.
- On each sync, pi-warmer first updates the paired primary from its source, after a backup. The replicas then follow their primary as usual.
- Anything in the pairing scope is overwritten on the paired primary. Edit those items on the source cluster.
- A cluster has at most one source. One source can feed several clusters. pi-warmer rejects loops.
- Differences between the two primaries appear on the cluster card and raise the *Cluster drift* alert.

## Backups and restore

Each backup is a Teleporter ZIP file in `data/backups/`. The **Backups** page lists them with item counts, and marks the one that matches the Pi-hole's current state.

| Type | When it is taken | How long it is kept |
|---|---|---|
| Scheduled | On the cluster's schedule (daily, weekly, or fortnightly) | The **Keep** number for the cluster |
| Manual | When you select **Back up now** | Until you delete it |
| Before sync, Sync source | Before a sync changes a replica, and for the primary's export that the sync copies | **Automatic backups to keep per Pi-hole** in **Settings** |
| Before restore | Before a restore | Same as above |
| Before DNS edit | Before the DNS records editor changes a Pi-hole | Same as above |

Pin a backup to keep it out of automatic cleanup.

A restore has two modes:

- **Lists and clients** restores groups, adlists, domains, and clients. You can use it on any Pi-hole, for example to set up a new replica from a primary's backup.
- **Everything** also restores `pihole.toml`. It works only on the Pi-hole that the backup came from, because the file holds host-specific settings.

pi-warmer backs up the target before every restore, so you can undo it. To recover from a bad change that reached the primary, restore the primary's last good backup, then sync.

### Disk space

The **Backups** page and **Settings** show how much space is free on the disk that holds the data directory, and how much the backups use. A marker on the bar shows the pause limit.

When free space drops below **Pause backups when free space is below (%)** in **Settings** (10% by default), pi-warmer pauses scheduled and manual backups:

- Scheduled backups are skipped until there is enough space again, and then run as usual.
- **Back up now** is turned off, and the API refuses manual backups with HTTP 507.
- Backups taken before a sync, restore, or DNS edit still run. They're small, old ones are removed automatically, and they're what let you undo those changes.
- The *Backups paused (low disk space)* alert opens.

Set the limit to 0 to never pause.

## Monitoring

### Alerts

The **Alerts** page shows current problems, notification channels, rules, and history.

A problem must last for the rule's delay before an alert opens, and must be gone for two checks before it resolves. pi-warmer sends a message when an alert opens and when it resolves.

| Alert | Level | Condition |
|---|---|---|
| Pi-hole unreachable | critical | The API doesn't answer. |
| Refusing queries | critical | Most new queries get a REFUSED reply, usually from overload or rate limiting. |
| DNS not answering | critical | The API works, but the DNS probe gets no answer. |
| Client rate-limited | warning | Pi-hole's rate limit (`dns.rateLimit`) is refusing a client, or a few clients get REFUSED while the Pi-hole answers others. |
| Upstream resolution failing | warning | Cached names resolve, but new lookups fail. |
| Sync problem | warning | A replica (or a paired primary) couldn't be synced, or its primary couldn't be read. Clusters with nothing to sync never raise it. |
| Cluster drift | warning | A replica, or a paired primary, differs from its source. |
| Backup failed | warning | A cluster's latest scheduled backup failed. It clears when the next one succeeds. pi-warmer tries again every 30 minutes. |
| Backup overdue | warning | A scheduled backup didn't succeed within 6 hours of when it was due. |
| Backups paused (low disk space) | warning | Free space is below the limit in **Settings**, so scheduled and manual backups are paused. See [Disk space](#disk-space). |
| Mixed versions | warning | Cluster members run different Pi-hole releases. |
| Blocking disabled | warning | Blocking is off on a Pi-hole. |
| Gravity not updated | warning | Blocklists are more than 10 days old. |
| Update available | info | A newer Pi-hole release exists. |

**Refused queries.** Pi-hole keeps only running totals of reply types, so pi-warmer measures how fast the REFUSED total grows compared with all new queries over one minute. If it grows fast, pi-warmer reads the recent REFUSED entries from the query log to see which clients are affected. If one client accounts for nearly all of them and the DNS probe still works, pi-warmer reports that client as rate-limited. Otherwise it reports that the Pi-hole is refusing queries, and the Pi-hole turns red in the network view. pi-warmer reads the query log only while refusals are happening.

**Rate limiting.** Pi-hole refuses queries from a client that exceeds its rate limit (`dns.rateLimit`, 1000 queries per 60 seconds by default) before it records them, so they never appear in the counters or the query log. Pi-hole notes in its own log (FTL.log) when a limit starts, every interval it continues, and when it ends. pi-warmer reads that log through the API every 10 seconds and raises **Client rate-limited** for as long as the limit lasts.

**Channels.** pi-warmer can send alerts to ntfy, Discord, Slack (and compatible services such as Mattermost), Microsoft Teams (Workflows webhook, sent as an Adaptive Card), or any URL that accepts a JSON POST. It encrypts webhook URLs and tokens and never sends them back to the browser. Use **Send test** to check a channel.

### DNS probes

The API can work while DNS doesn't, so pi-warmer also sends DNS queries to each Pi-hole, by default every 30 seconds. Each round has two queries:

- A fixed name, which the Pi-hole usually answers from cache. It shows whether DNS works and how fast.
- A unique name that can't be cached. It shows whether the Pi-hole can reach its upstream servers. A "no such domain" reply counts as success.

By default pi-warmer queries the host in the Pi-hole's URL on port 53. To change this, edit the Pi-hole and set **DNS address** and **DNS port**. Set the interval and the domain under **Settings > DNS checks**.

### Query insights

The **Insights** page merges each Pi-hole's top 50 domains and clients into one list, for one cluster or for all of them. It shows permitted and blocked domains, clients, and query types. Point at a row to see each Pi-hole's share. Results are cached for one minute.

### DNS records

The **DNS records** page edits local DNS records and CNAME records for a cluster. To make a change:

1. Edit the records. pi-warmer validates IP addresses and host names, and rejects a name that is both a record and a CNAME.
2. Review the diff and confirm.
3. pi-warmer backs up each Pi-hole, writes the records to the primary, and writes them to each replica whose cluster scope includes them. It then reads the records back to confirm.

The change appears on the **Activity** page. If a cluster doesn't sync these records, only the primary changes, and the page tells you so.

### Updates

pi-warmer reads each Pi-hole's installed and latest versions every 10 minutes. The latest version comes from Pi-hole's own update check, which runs about daily.

- An **Update available** badge marks a Pi-hole that is behind. Docker installs are compared by image tag. Pi-holes on non-release branches are not flagged.
- A **Mixed versions** badge marks a cluster whose members run different releases. Sync works best when all members match.

pi-warmer can't install updates, because the Pi-hole API has no update action. Run `pihole -up` on the host, or pull a new image for Docker.

## Network view

The network view draws traffic as site, then subnet, then Pi-hole, then upstream. Thicker, brighter lines mean more traffic.

- **Nodes.** Each Pi-hole is a server icon inside a hexagon. See [Pi-hole icons](#pi-hole-icons).
- **Sites.** Each cluster lists the sites it serves and their subnets. pi-warmer matches each client to the most specific subnet that contains it. Clients that match no subnet are grouped by /24 (IPv4) or /64 (IPv6) under **Unmapped**, where you can assign them to a site. A subnet belongs to one site, and which cluster a site is listed under does not affect matching. When you delete a cluster you can move its sites to another cluster, for example when migrating to new Pi-holes. Otherwise they stay in pi-warmer, outside any cluster.
- **Client data.** pi-warmer uses each Pi-hole's top 250 clients. Other traffic shows as **Unattributed**.
- **Limits.** The view shows the 18 busiest subnets and folds the rest into a "+N more subnets" node for each site.
- **Connection loss.** If updates stop for three poll intervals (at least 15 seconds), a banner appears, the data turns gray, and the page reconnects on its own.
- **Performance.** The view is a single canvas. If frames take longer than about 26 ms, it reduces visual quality until performance recovers. Add `?perf` to the URL to show the frame rate.

### Pi-hole icons

Each Pi-hole's server icon has two lights. The top light shows overall health. The bottom light shows whether the Pi-hole answers the DNS probe.

| Icon | Top / bottom | Meaning |
| :---: | --- | --- |
| <img src="docs/icons/healthy.svg" width="72" alt="Green top light, green bottom light"> | Green / green | Healthy. It answers DNS and its upstream resolvers answer too. |
| <img src="docs/icons/warning.svg" width="72" alt="Amber top light, green bottom light"> | Amber / green | DNS works, but something needs attention: sync drift, a sync error, rate limiting, or blocking turned off. |
| <img src="docs/icons/upstream-failing.svg" width="72" alt="Amber top light, amber bottom light"> | Amber / amber | It answers queries, but its upstream resolvers don't. |
| <img src="docs/icons/dns-failing.svg" width="72" alt="Amber top light, red bottom light"> | Amber / red | Its API is reachable, but it fails the DNS probe. |
| <img src="docs/icons/no-probe.svg" width="72" alt="Green top light, grey bottom light"> | Green / grey | Healthy, but no DNS probe result yet. |
| <img src="docs/icons/refusing.svg" width="72" alt="Red server with red lights"> | Red server | Refusing queries. The label shows the share refused, such as `REFUSING 40%`. |
| <img src="docs/icons/offline.svg" width="72" alt="Red server, crossed out"> | Red, crossed out | Offline: pi-warmer can't reach it. The label says `OFFLINE`, or `DISABLED` if you turned off monitoring for it. |

A badge on the top-right corner of the hexagon shows the Pi-hole's role.

| Badge | Meaning |
| :---: | --- |
| <img src="docs/icons/crown.svg" width="32" alt="Gold crown"> | Primary. Its hexagon also has a thicker double outline. |
| <img src="docs/icons/slave-lime.svg" width="32" alt="Green down-arrow badge"> | Replica, in sync with its primary. |
| <img src="docs/icons/slave-amber.svg" width="32" alt="Amber down-arrow badge"> | Replica with drift: its settings differ from the primary's. |
| <img src="docs/icons/slave-red.svg" width="32" alt="Red down-arrow badge"> | Replica whose last sync check failed. |
| <img src="docs/icons/slave-grey.svg" width="32" alt="Grey down-arrow badge"> | Replica that hasn't been checked yet. |

The hexagon is outlined in the cluster's color. It turns red and flickers when the Pi-hole is offline or refusing queries. The magenta arc around it shows the share of queries blocked.

## Mobile site

pi-warmer has a phone layout at `http://<machine address>:8420/m/`. Phones go there automatically. It shares the desktop site's sign-in and live data, and it has a tab bar with these tabs:

- **Home:** traffic totals, a list of what needs attention (alerts, offline or failing Pi-holes, clusters out of sync, and available updates), and a cluster map. The map draws each cluster as a card that reads top to bottom. Client traffic fans out from the top to each Pi-hole, and a thicker, brighter line means more queries. Dashed links run from the primary to each replica: green when the replica is in sync, amber when it differs, red on an error, and white while a sync is running. Tap a Pi-hole for its details, or a cluster's name to open it.
- **Clusters:** each cluster's members and sync state, with **Sync now**, **Check**, **Full sync**, and **Back up primary**.
- **Pi-holes:** the status of each Pi-hole. Tap one to see its details, make it the primary, back it up, or open its admin page.
- **Alerts:** active alerts and the alert history.
- **More:** Insights, Backups (back up, restore, pin, add notes, download, delete), Activity, and Updates (check for and install pi-warmer updates).

Setup and editing screens stay on the desktop site, because they don't fit well on a phone. These are the full network view (sites, upstreams, and animated traffic), DNS records, adding and editing Pi-holes, clusters, and sites, alert rules and channels, backup schedules, settings, and the setup wizard. **More > Open the desktop site** switches a phone to the desktop site and remembers that choice. The **Mobile site** button on the desktop site switches back.

On a phone you can add the mobile site to the home screen. It then opens full screen, like an app.

## Security

- Pi-hole passwords are encrypted with AES-256-GCM. The administrator password is hashed with scrypt. Session tokens are stored hashed.
- Cookies are `HttpOnly` and `SameSite=Strict`. Requests that change data also need an `X-PiWarmer` header.
- The content security policy blocks inline scripts and styles.
- pi-warmer holds an administrator credential for every Pi-hole. Run it only on a trusted network or behind HTTPS.
- pi-warmer uses one API session per Pi-hole, to stay within `webserver.api.max_sessions`, and logs out when it stops.
- It accepts self-signed HTTPS certificates unless you turn on **Verify TLS certificate** for the Pi-hole.

## Project layout

```
server.js            HTTP server, authentication, CSRF check, shutdown
src/db.js            SQLite schema and settings
src/store.js         Instances, clusters, and sync scope
src/auth.js          Users, sessions, login rate limit
src/crypto.js        Password encryption
src/pihole.js        Pi-hole v6 API client
src/monitor.js       Polling, traffic snapshot, refusal detection
src/probe.js         DNS probes
src/alerts.js        Alert rules, engine, channels, history
src/notify.js        ntfy, Discord, Slack, Teams, and webhook senders
src/insights.js      Merged top domains and clients
src/dns-records.js   Local DNS and CNAME editor
src/sync.js          Drift checks, sync, pairing, scheduler
src/backups.js       Backup storage and retention
src/backup-jobs.js   Manual and scheduled backups, restore
src/disk.js          Free disk space and the backup pause
src/versions.js      Update and mixed-version checks
src/cidr.js          IP and CIDR matching
src/routes.js        REST API and event stream
public/              Web interface (plain JavaScript)
public/m/            Mobile site
mock/mock-pihole.js  Fake Pi-holes for development
scripts/install.sh   Linux installer (systemd service)
scripts/readme-icons.mjs  Draws the README's network view icons
docs/icons/          Network view icons shown in this README
```

## Trademarks

The Pi-hole name and logo are trademarks of Pi-hole LLC. pi-warmer is not affiliated with or endorsed by Pi-hole, and does not use the Pi-hole logo.

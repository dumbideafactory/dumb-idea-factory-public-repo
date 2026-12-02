# Hosting your server

Your team's server has to run on the internet, so that the phones in the car and the public can
reach it. This page sets one up on Render, a hosting company, from the example in
`deploy/render.example.yaml`. The last section says what any other host must give.

## What you set up

- **One web service.** It runs the server from the `server/` folder: `npm ci` to install, then
  `npm start`.
- **One persistent disk**, mounted at `/var/data`. A persistent disk is storage that outlives
  a restart and a deploy.
- **Your keys and your run's settings**, in Render's dashboard. Never in the code.

One server follows one car. For a second car, set up a second service, with its own disk, its
own keys and its own settings.

## Why a disk

The server keeps the tracker's files in the folder that `DATA_DIR` names
(`server/src/liveStore.ts`):

| File | What it holds |
| --- | --- |
| `track/fixes.ndjson` | Every batch of positions the phones sent. A position from GPS is called a fix. |
| `track/state.json` | The phones and their approvals, and the operator's settings. |
| `track/fixes-<time>.ndjson` | Logs that a reset set aside. |

The data services keep files there too, such as the saved routes.

The server writes each batch to `fixes.ndjson` before it tells the phone "ok". The phone then
deletes the batch, and cannot send it again. At every start, the server reads the whole log again
to rebuild the run. So with the disk, a restart loses nothing. Without it, every deploy and every
restart loses the run on the page, the approvals and everything else.

On Render, a disk needs a paid instance type.

## The keys

| Setting | What it opens | Who holds it |
| --- | --- | --- |
| `TRACK_ADMIN_KEY` | The operator page and tools, preview links, and the check of the provider keys. Nothing else. | The operator. Never a phone. |
| `TRACK_INGEST_KEY` | Uploads, and nothing else. | Phones on OwnTracks or Traccar Client. Optionally, builds of the app that only send positions. |
| `API_ACCESS_KEY` | The API, with its paid look-ups, and uploads. | Route Manager, which has it built in. Anyone who has the app can read it out. |

Make each key with this command, once per key:

```
openssl rand -hex 32
```

Each run prints 64 random letters and digits. The rules for the keys, and what the server does when
one is broken (`server/src/access.ts`):

- `TRACK_ADMIN_KEY` needs 32 characters or more. A shorter key counts as no key: then every
  operator request gets 404.
- `TRACK_INGEST_KEY` needs 32 characters or more, and must differ from the operator key. If not,
  the server ignores it, and its start-up log says why. Use letters and digits only: Traccar
  Client carries this key in its server address. Make it differ from `API_ACCESS_KEY` too, or it
  opens the paid look-ups as well.
- `API_ACCESS_KEY` needs a value of its own. Anyone who has the app can read this key out of it:
  if it were the operator key, they would hold the operator key too. The server does not refuse
  the same value; its start-up log only warns.
- The server takes spaces off both ends of every key, as Node does with the header that carries
  it, and its start-up log names any key it had to trim.

Which keys you need:

| You use | Set |
| --- | --- |
| Any tracker | `TRACK_ADMIN_KEY` |
| Phones on OwnTracks or Traccar Client | `TRACK_INGEST_KEY` |
| Route Manager | `API_ACCESS_KEY`, the same value the app is built with ([route-manager.md](route-manager.md)) |

A deployed server with neither `API_ACCESS_KEY` nor `TRACK_INGEST_KEY` refuses every upload
with 503. The phones then keep their positions until it has a key.

Keep the keys in Render's dashboard and in a password manager. Never put one in the code, an
issue, a pull request or a chat ([SECURITY.md](../SECURITY.md)).

The keys for the paid data services are optional. [providers.md](providers.md) explains them.

## The quick way: the Deploy to Render button

[start-here.md](start-here.md) uses a button that makes the server from `render.yaml`, at the
root of this repository. That file is short on purpose: one service and one disk, the operator
key made by Render (`generateValue`), the upload key asked for, and no automatic deploys
(`autoDeployTrigger: "off"`), so a change to this repository never restarts your server. The
service runs this repository's code as it was when you pressed the button. You take a newer
version with **Manual Deploy**. `tools/deploy-button.test.mjs` holds the file to its rules.

For anything more (the data services' keys, your own copy of the code, another name), set it up
by hand, as below.

## Set it up on Render by hand

You need your own copy of the code in a git repository that Render can read, such as a fork,
and a Render account.

1. Copy the example to the root of your copy of the code, as `render.yaml`. Render reads a file
   of that name at the root of a repository. The example does nothing where it is.

   ```
   cp deploy/render.example.yaml render.yaml
   ```

2. Read every line of `render.yaml`, and change what you need, such as the service's name.
3. Commit `render.yaml` and push it.
4. In Render's dashboard, create a Blueprint from your repository. Render reads `render.yaml`
   and asks for each entry marked `sync: false`.
5. Enter your keys. Leave an entry empty when you do not use that service: the server reads an
   empty key as no key. Leave the run's settings (`TRACK_DEPART` and the others) empty for now.
6. Wait for the first deploy to finish. Then check it, as the next section says.

What the example sets, and why:

| Line | Why |
| --- | --- |
| `rootDir: server` | The server lives in `server/`. |
| `buildCommand: npm ci` | Installs exactly the versions in `server/package-lock.json`. |
| `startCommand: npm start` | Starts the server (`tsx src/index.ts`). |
| `plan: starter` | A paid instance type. A disk needs one. |
| `healthCheckPath: /api/health` | The plain health check. See below. |
| `disk:` with `mountPath: /var/data` and `sizeGB: 1` | The persistent disk. |
| `NODE_ENV` = `production` | Marks a hosted server. With no key set, its API and uploads stay shut (503). |
| `DATA_DIR` = `/var/data` | Puts the server's files on the disk. It must be the same path as `mountPath`. |

Render takes the Node version from `engines` in `server/package.json`: 26.13.1. It sets `PORT`
itself.

Every other setting the server reads has a default. Add one only to change it, and always with
a value: some settings read an empty value as 0. The comments at the end of `render.yaml` list
them all by name.

### The health check

Render asks the health check path regularly, and restarts the server when the answer is not a
good one. `/api/health` answers 200 with `{"ok":true}` as long as the server runs. It answers on
every hostname of the service, with no key and no rate limit.

Never point the health check at a tracker path such as `/track/health`. That one answers 503
when a run on the page has gone quiet for five minutes, as a car in a dead zone does. Render
would then restart the only server in the middle of the run.

`/track/health` is meant for you. It answers `{"ok":true}`, or 503 with the problems it found:
`store`, `engine`, `silent` or `plan`. Point an uptime monitor of your own at it, or run
`node server/scripts/track-watch.mjs` on a computer during the run.

## Check the deploy

1. Open `https://<your service>/api/health`. It shows `{"ok":true}`.
2. Read the start-up log in Render's dashboard. Look for:
   - `Mode:` deployment, "nothing answers without a key";
   - `Operator key:` set;
   - `Live tracker:` on, with who may upload, and `OwnTracks and Traccar Client: on` if you set
     an upload key;
   - the `[track] plan:` lines. They say `SAMPLE PLAN` until you set a departure.
3. Open `https://<your service>/track/`. The page says WAITING FOR THE START, with a **Sample
   plan** tag.
4. Ask the operator's status from your own computer. Put the operator key and the server's
   address in `server/.env` on your computer, a file that git ignores:

   ```
   TRACK_ADMIN_KEY=<the operator key>
   TRACK_BASE=https://tracker.example.org
   ```

   Then, from the repository's root folder:

   ```
   node server/scripts/track-admin.mjs status
   ```

   ```
   node server/scripts/track-preflight.mjs --phase deployed
   ```

The tools never guess a server. With no `--base`, `--local` or `TRACK_BASE`, they stop and say
so. Every command first prints which server it acts on.

## Set your run

Set the run's settings in the dashboard: `TRACK_DEPART`, `TRACK_PLAN_ROUTE`,
`TRACK_PLAN_HOURS`, `TRACK_STOPS`, and what the page shows. Try them on your own computer first:

```
node server/scripts/track-plan.mjs TRACK_DEPART=2030-05-01T01:30:00-04:00 TRACK_PLAN_HOURS=36:30 "TRACK_STOPS=466:12, 942:12"
```

A value the tracker cannot use stops the tracker. The page then says it is not set up yet, and
the phones keep their positions. [settings.md](settings.md) explains every setting.

The server reads its settings when it starts. A change takes effect at the next deploy or
restart.

## An address of the page's own: TRACK_HOST

The page is always at `/track/` on every address of the server. You can also give it an
address of its own, such as `https://track.example.org/`, where it sits at the root.

1. Add the hostname to the service in Render as a custom domain, and point its DNS records
   where Render says.
2. Set `TRACK_HOST` to the hostname alone: `track.example.org`, with no `https://` and no
   slash.
3. Deploy again. The start-up log then says: `/track/ on every host, and the root of
   https://track.example.org/`.

On that hostname only the tracker answers:

- The page and its files are at the root. A `/track/...` link there goes to the same page at
  the root.
- Uploads work there too: `POST /api/track/ingest` and the doors for OwnTracks and Traccar
  Client.
- `/api/health` answers there as well, for Render's health check.
- The rest of the API answers 404. Keep the app on another address of the service, such as the
  one Render gave it.

`TRUST_PROXY` tells the server how many proxies stand in front of it. The default, 1, is right
for Render on its own. Put a CDN in front of Render, and it becomes 2. [settings.md](settings.md)
says what goes wrong with a wrong value.

## Deploys and restarts

- A service with a disk runs as one instance. A deploy stops the old server before the new one
  starts. The phones keep their positions meanwhile, and send them afterwards.
- Before the run, turn off auto-deploy in Render's dashboard, so that a push cannot restart the
  server on the day.
- A restart loses nothing that is on the disk.

[runbook.md](runbook.md) lists the rest of what to do before the day.

## What it costs

You pay the host for two things:

- **An instance that runs all the time.** The example uses Render's `starter` plan, because a
  disk needs a paid instance type.
- **The persistent disk.** The example asks for 1 GB.

In 2026 Render listed the `starter` plan at $7 a month and disks at $0.25 per GB a month, so
this setup came to about $7.25 a month, billed by the second while the service exists. Prices
change: see Render's current price list at <https://render.com/pricing>. Deleting the service
stops the bill, and takes the public page, with its results, down with it.

The paid data services cost extra, each under its own terms ([providers.md](providers.md)). The
tracker needs none of them. Route Manager also needs the Apple Developer Program, $99 a year
([route-manager.md](route-manager.md)).

## Other hosts

Any host will do if it gives the server four things. **Node.js** in the version that `engines`
in `server/package.json` names, to run `npm ci` and `npm start` in `server/`. **A persistent
disk**, with `DATA_DIR` pointing into it. **HTTPS** with a valid certificate, because the app
needs an `https://` address for a server on the internet, and the phones send keys. And
**exactly one instance**: the tracker keeps the run in one process and one log file, so it
cannot be shared between instances. Point the host's health check at `/api/health`, never at a
tracker path. Set `TRUST_PROXY` to the number of proxies in front of the server, or to 0 when it
is reached directly. The server listens on `PORT`, or on 8787 when that is not set.

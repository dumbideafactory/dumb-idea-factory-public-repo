# Settings

Every setting a team sets for its run, grouped by what it is for. For each one: what it does, its
default, an example, and what happens when it is wrong.

## How the server reads its settings

The server reads its settings from environment variables when it starts. An environment
variable is a named value that a program is given when it starts.

- **On your own computer**, the server also reads `server/.env`. Copy `server/.env.example` to
  start one: it explains the main settings. Git ignores `.env`.
- **On a host**, set them in the host's dashboard ([hosting.md](hosting.md)).
- **After a change**, restart the server. One exception: `WAZE_ENABLED` is read on every
  request ([providers.md](providers.md)).

The settings of the run and of the page are read with some care (`server/src/livePlan.ts`,
`server/src/livePublic.ts`). Spaces at either end are dropped. One pair of matching quotes round
the whole value is removed, because a dashboard keeps quotes that a `.env` file would strip. An
empty value counts as not set.

## When a setting of the run or the page is wrong

A value the tracker cannot use stops the tracker. It never shows another plan instead. This holds
for `TRACK_DEPART`, `TRACK_PLAN_ROUTE`, `TRACK_PLAN_HOURS`, `TRACK_STOPS`, `TRACK_PLAN_FILE`,
`TRACK_SHOW_DEPARTURE`, `TRACK_SHOW_STOPS`, `TRACK_STOP_DETAIL` and `TRACK_SHOW_SPEED`. The
tracker is then "not configured" (`notConfigured` in `server/src/liveHttp.ts`):

| Who asks | What they get |
| --- | --- |
| The public page, `/track/` | 503, and a page that says "This tracker is not set up yet." |
| `feed.json`, `path.json`, `plan.json` | 503, `{"ok":false,"error":"not configured"}` |
| `/track/health` | 503, `{"ok":false,"problems":["plan"]}` |
| A phone's upload | 503, `tracker not configured`. The phone keeps its positions and sends them later. |
| The operator's tools and page | 503, `not configured:` and the first problem. `track-admin.mjs` prints every problem on a line of its own. |
| The start-up log | `[track] NOT CONFIGURED:` and the problem, once for each problem. |

The rest of the server, the API included, works as before.

### Try settings before you save them

`server/scripts/track-plan.mjs` works out the plan your settings make, with the server's own
code. It reads the settings from the environment, else from `server/.env`. `NAME=value` words
go on top, so you can try a value first. It writes nothing and sends nothing. From the
repository's root folder:

```
node server/scripts/track-plan.mjs TRACK_DEPART=2030-05-01T01:30:00-04:00 TRACK_PLAN_HOURS=36:30 "TRACK_STOPS=466:12, 942:12, 1418:12"
```

It prints the plan in words: the route, the departure, the plan time, every stop with its time,
the finish, the other routes, the public window, and what the page shows. Or it prints every
problem at once. For example, this command:

```
node server/scripts/track-plan.mjs TRACK_DEPART=2030-05-01T01:30 TRACK_PLAN_HOURS=20 "TRACK_STOPS=466:12, 2900:12"
```

prints:

```
These settings cannot be used. The tracker would not start:
  TRACK_DEPART: "2030-05-01T01:30" is not a time with its zone. Write it like 2030-05-01T01:30:00-04:00 (the clock time, then the zone's offset from UTC), or end it with Z for UTC.
  TRACK_STOPS: stop 2 is at mile 2900, but the central route is 2,817 miles long. A stop lies between mile 1 and mile 2,807.
  TRACK_PLAN_HOURS: 20 hours means driving the central route at 143.7 mph. With these stops a plan time from 24:19 to 60:00 fits.
```

It ends with 0 when the settings can be used, 1 when they cannot, and 2 when the command is
wrong. `--json` prints the answer as JSON. A running server tells the plan it runs:
`node server/scripts/track-admin.mjs plan`.

## Keys, and who may use the server

`server/src/access.ts` holds these rules. [hosting.md](hosting.md) says how to make the keys.

| Setting | What it does | Default | Example |
| --- | --- | --- | --- |
| `API_ACCESS_KEY` | The app's key. The app sends it in the `X-API-Key` header, and gets it from `EXPO_PUBLIC_API_KEY` when it is built. Once it is set, every API request and every upload must carry it. Anyone who has the app can read it out: it keeps strangers off your paid look-ups, and the hourly caps limit the bill. | None | The output of `openssl rand -hex 32` |
| `TRACK_ADMIN_KEY` | The operator key, sent in the `X-Track-Admin` header. It opens the operator page and tools (`POST /api/track/admin`), preview links, and the check of the provider keys (`GET /api/monitor/diag`). Nothing else. 32 characters or more. | None | The output of `openssl rand -hex 32` |
| `TRACK_INGEST_KEY` | The upload key. It opens uploads and nothing else. It is the only key that OwnTracks and Traccar Client take ([phones.md](phones.md)). An app built with it as `EXPO_PUBLIC_API_KEY` can send positions, but its flight map will not load. 32 characters or more. Use letters and digits only: Traccar Client carries the key in its address. | None | The output of `openssl rand -hex 32` |
| `NODE_ENV` | Decides what a server with no key does. `development` or `test`: it answers anyone who can reach it. Anything else, or not set: the API and the uploads answer 503 until a key is set. A key that is set is always required, whatever `NODE_ENV` says. | Not set, which counts as a deployment. `npm run dev` sets `development`. | `production` |

| Setting | When it is wrong |
| --- | --- |
| `API_ACCESS_KEY` | Not set on a deployment: every `/api` request but `/api/health` answers 503, `{"error":"not configured"}`. A request with another key gets 401, `unauthorized`. The app keeps its positions and tries again. Spaces at either end are taken off, as for the other two keys, and the start-up log names each key it had to trim (never its value). A key of only spaces counts as not set. The same value as `TRACK_ADMIN_KEY`: the start-up log warns. |
| `TRACK_ADMIN_KEY` | Not set, or shorter than 32 characters: every operator request answers 404, and the operator page says "the admin endpoint is off on this server". A wrong key gets 401. After ten wrong keys within a minute, every wrong key gets 429 for a minute. The right key always gets in. |
| `TRACK_INGEST_KEY` | Not set: the doors for OwnTracks and Traccar Client answer 503, `bridge not configured`, and those phones keep their positions. Shorter than 32 characters, or the same as `TRACK_ADMIN_KEY`: ignored, and the start-up log says why. The same as `API_ACCESS_KEY`: it works, but opens the paid look-ups too, and the log warns. A character other than letters, digits, `.`, `_`, `~` and `-`: the log warns that Traccar Client cannot carry it. |
| `NODE_ENV` | `development` on a hosted server with no key: anyone can use your paid look-ups and send positions. The start-up log's `Mode:` line says which mode runs. |

## The run

These settings turn the plan that ships, `server/data/track-plan.json`, into your own run. The
plan has three routes from New York to Los Angeles: central, northern and southern. For another
start, finish or routes, make a plan of your own with one command ([your-route.md](your-route.md))
and set `TRACK_PLAN_FILE`; these settings then work on it the same way.

| Setting | What it does | Default | Example |
| --- | --- | --- | --- |
| `TRACK_DEPART` | When you leave: the clock time, then the zone's offset from UTC. New York is `-04:00` from March to early November, and `-05:00` in winter. You may end it with `Z` for UTC instead. | None. The page shows the plan that ships, marked "Sample plan", and shows no run. | `2030-05-01T01:30:00-04:00` |
| `TRACK_PLAN_ROUTE` | The route you plan to drive, by its short name: `central`, `northern` or `southern` in the plan that ships, your own in a plan of your own. In any case. | The plan file's own plan route: central in the plan that ships. | `northern` |
| `TRACK_PLAN_HOURS` | Your plan time, door to door, stops included: hours (`36.5`) or hours and minutes (`36:30`). | The plan file's own. | `36:30` |
| `TRACK_STOPS` | Your planned stops on the plan route, as `mile:minutes`, separated by commas. `none` means no stops. The towns of the three routes that ship, with their miles, are in [start-here.md](start-here.md#the-three-routes-mile-by-mile). | The plan file's own stops. | `466:12, 942:12, 1418:12` |
| `TRACK_PLAN_FILE` | A whole plan file of your own, instead of the one that ships: your own start, finish and routes ([your-route.md](your-route.md)). A path, or one relative to the `server/` folder. | `server/data/track-plan.json` | `data/team-plan.json` |

| Setting | When it is wrong |
| --- | --- |
| `TRACK_DEPART` | Not configured: a time without its zone, a day that does not exist (such as February 30), or a year outside 2001 to 2099. |
| `TRACK_PLAN_ROUTE` | Not configured: a name that is not a route of the plan. |
| `TRACK_PLAN_HOURS` | Not configured: not a number of hours, more than 60 hours, no time left to drive after the stops, or a speed outside the limits below. The message gives the range of plan times that fit your stops. |
| `TRACK_STOPS` | Not configured: not `mile:minutes`, or outside the limits below. |
| `TRACK_PLAN_FILE` | Not configured: the file cannot be read, is not JSON, or is not a plan the tracker can use. The tracker does not fall back to the plan that ships. |

### The limits

Every plan keeps to these limits, a plan file of your own included (`server/src/livePlan.ts`):

| Limit | Value | Why |
| --- | --- | --- |
| Plan time | 60 hours at most | The public page follows a run for 72 hours after the planned departure. |
| Speed | Each route's average while moving: 40 to 120 mph | A slower plan is a slip, such as 3.6 written for 36. |
| Number of stops | 20 at most | |
| Where a stop lies | From mile 1 to 10 miles short of the finish | |
| Space between stops | 1 mile or more, written in the order they come | So that no two round to the same whole mile. On the other routes too, where the same stops lie closer together on a shorter route. |
| Length of a stop | 1 minute to 12 hours | |
| Departure | The years 2001 to 2099, with its zone | |

### How your settings change the plan

- **The plan time** scales the moving time of every route by one factor. The other routes keep
  their pace against the plan route.
- **The stops** lie at their miles on the plan route. On the other routes they lie at the same
  share of the route's length.
- **A stop's name** comes from the nearest town on its route: "Planned stop near St. Louis"
  within 12 miles of it, or "Planned stop about 35 miles short of Oklahoma City" further away.
  A route with no named towns gives "Planned stop at mile 466".

### Notes that do not stop the tracker

The dry run and the start-up log add a note when:

- the departure was more than 72 hours ago: the public page shows no new run;
- the departure is more than a year away: check the year;
- the offset you wrote is not New York's on that day: the note says what time that is in New
  York;
- a stop lasts under 4 minutes: it is too short for the tracker to tick off as it happens. Its
  time stays in the estimate for 120 miles.

### The public window

The page follows a run only from 3 hours before the planned departure until 72 hours after it.
Outside this public window it shows no car. The operator can move the window with
`node server/scripts/track-admin.mjs set liveFrom=<time> liveUntil=<time>`.

### A plan file of your own

`TRACK_PLAN_FILE` must name a file that passes the same checks as the plan that ships
(`validateTrackPlan` in `server/src/livePlan.ts`). `server/scripts/team-route.mjs` makes one from
a short file of your start, finish and towns ([your-route.md](your-route.md)). Its route lines
must come from OpenStreetMap data, drawn with that script or `server/scripts/route-geometry.mjs`,
never from a commercial directions service ([CONTRIBUTING.md](../CONTRIBUTING.md), rule 4). A
route's id is 1 to 24 lower-case letters, digits and dashes, starting with a letter. The start
and the finish may each name a `label` (the short name on the route bar, 12 characters at most)
and a `zone` (the time zone the page tells that end's times in, such as `America/Chicago`).

## What the page shows

By default the page shows nothing that tells when the car leaves, or where it stops, before the
run is on the page (`REVEAL_DEFAULTS` in `server/src/livePublic.ts`).

| Setting | What it does | Default | Example |
| --- | --- | --- | --- |
| `TRACK_SHOW_DEPARTURE` | `true` shows the planned departure before the run starts, with a countdown (STARTS IN), and ANY MINUTE NOW once it has passed. `false` shows WAITING FOR THE START. Never shown for the sample plan. | `false` | `true` |
| `TRACK_SHOW_STOPS` | When the planned stops appear. `after-start`: once a run is on the page. `always`: before it as well. `never`: never, and neither does the next stop or the count of stops done. | `after-start` | `always` |
| `TRACK_STOP_DETAIL` | How much of a stop. `name`: its name and its mile, to the whole mile. `exact`: also its place on the map and how long it lasts. | `name` | `exact` |
| `TRACK_SHOW_SPEED` | Whether the car's current speed is shown: the **Now** figure of the dial. This is where the operator's speed switch starts at every start of the server. The operator can move it during the run with `track-admin.mjs set showSpeed=true`. That choice is kept across restarts until `set showSpeed=default` hands it back to this setting. | `false` | `true` |

The values may be written in any case. Any other value stops the tracker (see above).

For the page that shows everything, set the four to `true`, `always`, `exact` and `true`.

Each driver's results after the finish do not follow `TRACK_SHOW_SPEED`: time at the wheel,
average speed, and the order of top speeds. They tell nothing of where the car is.

A preview link sees past these settings, but not past the speed switch. Share preview links with
the team only.

[published.md](published.md) lists every field the tracker publishes, and what keeps each one
back.

Some rules hold whatever the settings ([CONTRIBUTING.md](../CONTRIBUTING.md), rule 3):

- The public sees the car only from an approved phone, inside the public window, and from the
  start to the finish.
- It sees no car while the operator hides it, or while "Share live" is off on an approved phone.
- It never sees a device id.
- It sees each driver's first name only.
- After the finish it sees the order of the top speeds, never the speeds.

## Hosts and proxies

| Setting | What it does | Default | Example |
| --- | --- | --- | --- |
| `TRACK_HOST` | A hostname of your own that serves the page at its root. Every hostname serves it under `/track/` anyway. On this hostname only the tracker answers: the rest of the API answers 404 there, so never give it to the app as its server. | None: no hostname serves the page at its root. | `track.example.org` |
| `TRUST_PROXY` | How many proxies or load balancers stand between the internet and the server. The server uses it to tell callers apart, for its per-address limits, and to read its own hostname, for `TRACK_HOST`. `0` or `false`: none. `1`: one. `2` to `10`: that many, such as a CDN in front of the host's own proxy. | `1`, right for most hosting platforms | `2` |

| Setting | When it is wrong |
| --- | --- |
| `TRACK_HOST` | Write the hostname only. With `https://` or a slash it matches no hostname, and the page stays at `/track/` only. The start-up log's `Live tracker:` line names the hostname that serves the root. |
| `TRUST_PROXY` | Not a whole number from 0 to 10, nor `false`: 1 is used, and the start-up log warns. Too low: every caller looks like the proxy. All of them share one allowance of 60 API requests a minute, and the app soon gets "too many requests" (429). Too high, or 1 with no proxy in front: a caller can claim any address, and gets a new allowance each time. The limits that protect your paid look-ups then no longer hold. |

## The server itself

| Setting | What it does | Default | Example |
| --- | --- | --- | --- |
| `TRACK_ENABLED` | The literal `false` leaves the tracker out: no page and no operator route. Uploads still get an answer, 503, so the phones keep what they have queued and send it once the tracker is back. | On | `false` |
| `DATA_DIR` | The folder where the server keeps its files. The tracker's are in `DATA_DIR/track`. On a host, a folder on the persistent disk. | `.data` in the folder the server runs in: `server/.data` | `/var/data` |
| `PORT` | The port the server listens on. Render sets it itself. | `8787` | `8080` |

| Setting | When it is wrong |
| --- | --- |
| `TRACK_ENABLED` | Any value but `false`, in any case, counts as on. To switch the tracker off for a while without a restart, the operator uses `track-admin.mjs disable` and `enable` instead. |
| `DATA_DIR` | A folder that is not on a persistent disk: every deploy and every restart loses the files. A folder the server cannot write: uploads get 503, `store unavailable`, the phones keep their positions, and `/track/health` reports `store`. |
| `PORT` | A port that another program holds: the server cannot start. |

## On the operator's computer

The operator's tools in `server/scripts/` read these settings from the environment, else from
`server/.env` on the computer that runs them. The server does not read the last three.

| Setting | What it does | Default | Example |
| --- | --- | --- | --- |
| `TRACK_ADMIN_KEY` | The operator key, which the tools send. The same value as on the server. | None: the tools stop and say so. | The server's operator key |
| `TRACK_BASE` | The tracker the tools talk to when neither `--base` nor `--local` is given. | None: with none of the three, the tools stop and say so, rather than guess a server. | `https://tracker.example.org` |
| `TRACK_ALERT_HOOK` | `track-watch.mjs` also posts its alerts to this address, such as a chat channel's incoming hook. `https`, or `http` to this computer. Treat it like a key. | None | `https://chat.example.org/hooks/<id>` |
| `TRACK_WATCH_CONTROL` | An address this computer can always reach, such as a page of your own. `track-watch.mjs` asks it only when the feed fails, to tell a server problem from this computer's connection. | None: the watcher says it cannot tell which. | `https://example.org/` |

## Data providers

The keys of the paid data services, their hourly caps, Waze reports, weather and the route
monitor are in [providers.md](providers.md). The tracker needs none of them.

## The app's settings

The app is built with the server's address and key: `EXPO_PUBLIC_API_BASE_URL` and
`EXPO_PUBLIC_API_KEY`. [route-manager.md](route-manager.md) explains them, with the settings that give the app
its identity.

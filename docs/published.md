# What the tracker publishes

The tracker's public page reads three data files and a health check. Anyone who knows the
address can read them too:

| Address | What it is |
| --- | --- |
| `/track/feed.json` | Where the car is and how the run is going. The page asks for it every few seconds. |
| `/track/path.json?from=N` | The path driven, from point `N` on. |
| `/track/plan.json` | The plan: the routes, their lines, the stops and the two ends of the drive. |
| `/track/health` | Whether the tracker is well. |

On the host named in `TRACK_HOST`, the same files are at the root: `/feed.json`, and so on.

This page lists every field of those answers: what it tells a viewer, and what keeps it from one.
It is taken from `PUBLIC_FIELDS` in `server/src/livePublic.ts`, which is the list the server
holds itself to.

**This page and that list move together.** The test `server/src/livePublic.test.ts` runs the
tracker through a simulated drive under all 24 combinations of the four page settings, with and
without a preview link. It fails when an answer carries a field that is not in `PUBLIC_FIELDS`,
when a listed field is never published, or when a field that a setting withholds gets out. A
change to what is published is a change to that list, and to this page.

## When anything about the car is public

The server publishes the car only when all of these hold (`server/src/liveHttp.ts`,
`server/src/liveEngine.ts`):

- **The phone is approved.** Nothing a phone sends is stored before the operator approves it.
- **The public window is open.** By default it runs from 3 hours before the planned departure to
  72 hours after it. The operator can set its two ends by hand. Fixes and presses outside it are
  not used.
- **There is a run, from its start to its finish.** Before the start the page shows no position.
  After the finish the car stays on the finish point, and nothing driven later is shown.
- **Nobody has hidden it.** The operator's `hide`, Share live switched off on any approved phone,
  and the operator's `disable` each blank the feed, the path and the plan. Those blank answers
  never carry a coordinate. One exception: a Share live switch turned off after the finish does
  not blank a finished run.
- **The delay has passed.** With a publication delay set (`set delayS=...`, up to 6 hours), the
  page shows the run as it was that long ago.

In the tables below, **run** means "only while a run is on the public page": the state is `live`,
`stopped`, `lost` or `finished`.

A hide by the operator covers only the time it is on. The phones go on sending. After `show`, the
road driven during the hide is on the map again. To keep a stretch off the map for good, switch
Share live off on every phone with the app, and stop tracking on every phone with OwnTracks or
Traccar Client: a phone records nothing while its own switch is off, or its tracking stopped. The
map then joins the two ends with a line along the planned road.

## The four settings

Each setting has a quiet default. A team that wants the page to show more says so.

| Setting | Values | Default | What it controls |
| --- | --- | --- | --- |
| `TRACK_SHOW_DEPARTURE` | `true`, `false` | `false` | The planned departure, with a countdown, before the run starts. With `false` the state "overdue" goes out as "pre". |
| `TRACK_SHOW_STOPS` | `after-start`, `always`, `never` | `after-start` | The planned stops: once a run is on the page, before it as well, or never. |
| `TRACK_STOP_DETAIL` | `name`, `exact` | `name` | A stop's name and whole mile; with `exact`, also its place on the map and how long it lasts. |
| `TRACK_SHOW_SPEED` | `true`, `false` | `false` | Where the operator's speed switch starts at every start of the server. |

The speed switch is the operator's to move during the run (`track-admin.mjs set showSpeed=true`).
That choice is kept across restarts until `set showSpeed=default` hands the switch back to
`TRACK_SHOW_SPEED`. A value the server cannot use stops the tracker: the page says it is not set
up, and nothing of the plan or the run is published.

A plan with no departure of the team's own (`TRACK_DEPART` not set, and the plan that ships) is a
**sample plan**. It never shows its departure, whatever `TRACK_SHOW_DEPARTURE` says.

## feed.json

| Field | What it reveals | What withholds it |
| --- | --- | --- |
| `feed.v` | The format of the feed | Nothing |
| `feed.pollSec` | How often the page asks again | Nothing |
| `feed.page` | That the page's files changed (a deploy) | Nothing |
| `feed.now` | The server's clock | Nothing |
| `feed.asOf` | That the page runs late, and by how much | The operator (`delayS`); absent when off or paused |
| `feed.state` | Whether a run is on, moving, stopped, silent, hidden or over; "overdue": the planned departure has passed | "overdue" goes out as "pre" while the departure is not shown (`TRACK_SHOW_DEPARTURE=false`, or a sample plan) |
| `feed.plan.depart` | When the team plans to leave | `TRACK_SHOW_DEPARTURE=false`; a sample plan |
| `feed.plan.totalS` | The planned time, and with the miles the planned average speed | Nothing |
| `feed.plan.route` | The route planned | Nothing |
| `feed.plan.rev` | Which plan file | Nothing (it is never the revision of what the settings made of it) |
| `feed.plan.tag` | That the published plan changed (stops appeared, a hide) | Nothing |
| `feed.start` | When the run began | run |
| `feed.finish` | When the run ended | run |
| `feed.pos.lat`, `feed.pos.lon`, `feed.pos.hdg`, `feed.pos.t` | Where the car is, and when it was there | run; a hide; Share live off; the operator's delay |
| `feed.heard` | When a phone last reported | run |
| `feed.route.id`, `feed.route.totalMi`, `feed.route.offRoute`, `feed.route.dim[]` | The road being driven | run |
| `feed.mi.done`, `feed.mi.left` | Miles driven and to go | run |
| `feed.speed.avg` | The average speed since the start (it also follows from the miles and the time) | run |
| `feed.speed.now` | The current speed | The operator's speed switch (its starting value: `TRACK_SHOW_SPEED`) |
| `feed.speed.plan` | The plan's average speed | Nothing |
| `feed.speed.show` | Whether the current speed is shown | Nothing |
| `feed.time.elapsedS`, `feed.time.toGoS`, `feed.time.elapsedPct`, `feed.time.toGoPct`, `feed.time.eta`, `feed.time.aheadS`, `feed.time.mode` | Time gone, the projected finish, ahead of or behind plan | run |
| `feed.driver.name`, `feed.driver.since` | Who drives (a first name), since when | run; the operator's driver |
| `feed.next.name`, `feed.next.mi`, `feed.next.inMi` | The next planned stop | run; `TRACK_SHOW_STOPS=never`; whole miles with `TRACK_STOP_DETAIL=name` |
| `feed.stopsDone` | How many planned stops are behind | `TRACK_SHOW_STOPS=never` |
| `feed.near` | A town near the car ("83 mi past Columbus, OH") | run |
| `feed.path.epoch`, `feed.path.n`, `feed.path.tail[][]` | The last 30 points driven | run; a hide |
| `feed.note` | The operator's banner | The operator |
| `feed.legs[].name`, `feed.legs[].fromMi`, `feed.legs[].toMi`, `feed.legs[].since` | Who drove which stretch, from when | run |
| `feed.local.offsetMin`, `feed.local.abbr`, `feed.local.daylight`, `feed.local.nextSun` | The time zone and daylight at the car | With the position |
| `feed.stateSince` | Since when the car is stopped or silent | run |
| `feed.result.drivers[].name`, `feed.result.drivers[].movingS`, `feed.result.drivers[].avgMph`, `feed.result.drivers[].topRank` | After the finish: each driver's time at the wheel, average speed with the stops left out, rank of top speed (never the speed) | After the finish only |

Notes on some of them:

- **`feed.plan.rev`** is the plan file's own revision. The operator also sees the revision of the
  plan as the settings made it. That one is never published: a hash of the plan as run could be
  tried against every minute of a year, and give away a departure that is not shown.
- **`feed.heard`** is given only while there is a run to show, and never later than the finish or
  the end of the public window.
- **`feed.speed.now`** is `null` while the speed switch is off. A preview link does not see past
  the switch either.
- **`feed.next`**, with `TRACK_STOP_DETAIL=name`, gives `mi` and `inMi` as whole miles.
- **`feed.driver`** and **`feed.legs`** carry first names only: the first word, letters,
  apostrophe and hyphen, at most 16 characters. A name with a digit in it becomes "Driver". The
  operator can set the name shown (`set driver=...`).
- **`feed.result`** does not follow the speed switch. It tells nothing of where the car is.
  `avgMph` is `null` for a driver with less than 5 minutes or 2 miles. `topRank` ranks the
  drivers by the highest speed each held for a minute: 1 for the fastest. Speeds equal to 0.1 mph
  share a rank. The speeds themselves are never published.
- **`feed.local`** comes only with a position, so never before the start or while paused.
- **`feed.note`** is whatever the operator writes. Never put a private detail in it.

## plan.json

`plan.json` has four bodies, made once at the start of the server:

| Body | Who gets it | What it has |
| --- | --- | --- |
| hidden | The page while switched off or paused | No road at all: no ends, no routes, no places |
| quiet | The page while no run is on it | The road, without the stops unless `TRACK_SHOW_STOPS=always` |
| open | The page while a run is on it | The road, with the stops unless `TRACK_SHOW_STOPS=never` |
| full | A preview link | Everything, the stops exactly |

| Field | What it reveals | What withholds it |
| --- | --- | --- |
| `plan.v`, `plan.rev`, `plan.tag`, `plan.hidden`, `plan.sample` | The format, the plan file, the published body, a hide, a sample plan | Nothing |
| `plan.depart` | The planned departure | `TRACK_SHOW_DEPARTURE=false`; a sample plan |
| `plan.totalS`, `plan.planRoute` | The planned time and the route planned | Nothing |
| `plan.start.name`, `plan.start.lat`, `plan.start.lon`, `plan.finish.name`, `plan.finish.lat`, `plan.finish.lon` | The two ends of the drive, at all times | A hide; switched off |
| `plan.routes[].id`, `plan.routes[].name`, `plan.routes[].color`, `plan.routes[].miles`, `plan.routes[].line[][]` | The routes' lines | A hide; switched off |
| `plan.routes[].stops[].mi`, `plan.routes[].stops[].name` | Each planned stop: its name and mile | `TRACK_SHOW_STOPS` (`after-start`: until a run is on the page; `never`); whole miles with `TRACK_STOP_DETAIL=name` |
| `plan.routes[].stops[].dwellS`, `plan.routes[].stops[].lat`, `plan.routes[].stops[].lon` | How long each stop lasts, and its exact place | `TRACK_STOP_DETAIL=name`; and as the stops are |
| `plan.places[].name`, `plan.places[].mi` | Towns along the plan route | A hide; switched off |
| `plan.source.attribution`, `plan.source.licence`, `plan.source.licenceUrl` | Whose data the lines are drawn from, under which licence (the credit it asks for) | With the lines only |

Notes:

- **The two ends are public at all times**, before the run as well. They come from the plan file.
  A team that uses a plan file of its own (`TRACK_PLAN_FILE`) publishes its own start and finish.
  Do not put a private address there.
- **`plan.tag`** is the first 16 hex digits of a SHA-256 hash of the body without it. The feed names
  the tag of the body that goes with it, so an open page fetches the plan again when stops appear
  or a hide begins.
- **Caching.** The quiet and open bodies may be kept by the viewer's browser, never by a shared
  cache in between, so a hide is not undone for new visitors by a copy held elsewhere. The hidden
  and full bodies are never kept.

## path.json

| Field | What it reveals | What withholds it |
| --- | --- | --- |
| `path.epoch`, `path.from`, `path.pts[][]` | The whole path driven | run; a hide; the operator's delay |

Each point is `[lon, lat, inferred]`. `inferred` is `1` for a stretch the server drew to join two
points with nothing between them: along the route when both ends are near it, else straight. One
call returns up to 5,000 points from `from` on.

## /track/health

| Field | What it reveals | What withholds it |
| --- | --- | --- |
| `health.ok` | Whether the tracker is well | Nothing |
| `health.enabled` | That the operator switched the tracker off | Nothing |
| `health.problems[]` | What is wrong: "store", "engine", "silent" (a run on the page not heard for five minutes), "plan" | Nothing |

"silent" tells the public that the car has not been heard for five minutes. It says nothing about
where.

## Any other answer that is not a 200

| Field | What it reveals | What withholds it |
| --- | --- | --- |
| `error.ok` | That the request failed | Nothing |
| `error.error` | Why, in a few words | Nothing |

## What a preview link sees

A preview link (`track-admin.mjs preview-url`) adds `?pv=<token>` to the page's address. It sees
past every gate above: outside the public window, past a hide, past the four settings. It does not
see past the speed switch. Its answers are never cached. Treat a preview link like a key: it shows a
run before it is public. `track-admin.mjs rotate-preview` ends every link handed out so far.

## What is never published

- A phone's device id, its six-character code, its health report and its app version.
- A driver's full name: only a first name.
- The top speeds after the finish: only their ranks.
- The revision of the plan as the settings made it.
- The operator's settings, except these: the banner, the speed switch, the estimate mode
  (`feed.time.mode`), the delay (through `asOf`), and a driver's name the operator sets, which is
  shown as the driver.
- Anything from the paid data providers. The tracker's page uses the phones' fixes, the plan
  file and the base map only.

## What else anyone can read

- **The page's own files** under `/track/`: the page, its script, its style and the map library.
  The operator page and its script are public too; they hold no data and do nothing without the
  operator key.
- **`GET /api/health`** answers `{"ok":true}` to anyone.
- **Everything behind the app's key.** The app's key (`API_ACCESS_KEY`) is built into the app, and
  anyone who has the app can read it out. With it, they can call every `/api` route: aircraft,
  road reports, the heat grid, the route rankings, and the saved routes with their names, points
  and lines. Save no route there that must stay private.

The routes behind the operator key (`/api/track/admin`, `/api/monitor/diag`) and the upload key
are not public.

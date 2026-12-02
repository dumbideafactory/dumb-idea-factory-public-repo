# Architecture

The Cannonball Real Time Tracker Project is a live trip tracker for a drive from New York to Los Angeles. A team runs
its own copy. Its phone app is called Route Manager.

The repository holds two programs:

- **The app** (`app/`): a phone app for the people in the car. It shows aircraft around the phone
  and road reports, and it measures the trip. With **Share live** on, it sends the car's position
  to the team's server.
- **The server** (`server/`): a program the team runs on a host of its own. It has two jobs. It is
  a **proxy** for paid data providers: it holds their keys, keeps copies of their answers for a
  while and limits how often it asks them. It is also the **live tracker**: it takes the phones'
  positions, works out the run, and serves a public page that shows the car.

This page says what each part does and how data moves between them. It is written from the code.
Where it names a file, that file holds the rule.

Other pages:

| Page | What it covers |
| --- | --- |
| [docs/README.md](docs/README.md) | Every page of the documentation, in the order to read them |
| [docs/runbook.md](docs/runbook.md) | The run day, step by step, and what to do when something goes wrong |
| [docs/published.md](docs/published.md) | Every field the tracker publishes, and the setting that withholds it |
| [docs/protocol.md](docs/protocol.md) | What a phone sends, what the server answers, and the doors for OwnTracks and Traccar Client |
| [docs/providers.md](docs/providers.md) | Each data provider: settings, what is stored, how to delete it, the credit owed |
| [docs/privacy.md](docs/privacy.md) | A template privacy notice, and answers for Apple's privacy questions |

## What this release does, and what it does not

- **New York to Los Angeles by default.** The plan that ships has three routes: central,
  northern and southern. A team's own plan (`server/scripts/team-route.mjs`,
  [docs/your-route.md](docs/your-route.md)) has its own start, finish, routes and the time zones
  of its two ends, which the public page follows. The time zones at the car are placed where the
  three shipped routes cross them, and are rough elsewhere. The operator's tools tell times on
  Eastern and Pacific clocks.
- **One car per server.** All approved phones are taken to be in the same car.
- **Self-hosted.** Each team runs its own server on a host of its choice. There is no shared
  service.
- **No support on the day.** Nobody stands by for your run. The tools and
  [docs/runbook.md](docs/runbook.md) are what there is.
- **The app's build path for a new team has not been tested end to end** since the code was split
  from its first, private setup.
- **Android has not been built.** The code has Android settings, but no Android build has been made.
  Android phones can report through OwnTracks or Traccar Client, which have not yet been tried on
  a real Android phone.

## The parts

| Part | Where | What it does |
| --- | --- | --- |
| The app | `app/App.tsx`, `app/src/` | The map, the aircraft, the trip panel, Share live |
| The upload queue | `app/src/cannonballUplink.ts` | Keeps the car's fixes and sends them to the server |
| The server's start | `server/src/index.ts` | Reads the settings, mounts the tracker, the API routes and the key gate |
| Who may use the server | `server/src/access.ts` | The app's key, the upload key, the operator key |
| The providers | `server/src/providers/` | One file per data provider |
| The tracker's ways in | `server/src/liveHttp.ts`, `server/src/liveBridge.ts` | The upload route, the doors for two free GPS apps, the operator route, the page |
| Cleaning what comes in | `server/src/liveSanitize.ts` | Checks every upload and every operator setting |
| The store | `server/src/liveStore.ts` | The log of fixes, the list of phones, the operator's settings |
| The engine | `server/src/liveEngine.ts` | Works out the run from the stored fixes |
| What the public sees | `server/src/livePublic.ts` | Builds the public answers, field by field |
| The plan | `server/src/livePlan.ts`, `server/data/track-plan.json` | The routes, the stops and the plan time, re-timed by the settings |
| The public page | `server/public/track/index.html`, `track.js` | Plain JavaScript, no build step; the map is MapLibre GL JS in `vendor/` |
| The operator page | `server/public/track/admin.html`, `admin.js`, `phone-setup.js` | Approves phones, sets the start and the finish, hides the car, and makes the setup codes for OwnTracks and Traccar Client (the QR code library is in `vendor/`) |
| The tools | `server/scripts/` | The operator's command-line tools, and the script that draws the route lines |
| The settings | `server/.env.example` | Every main setting of the server, explained |

## How data moves

```
  phone with the app                      phone with OwnTracks or Traccar Client
  (Share live on, a run going)            (sends positions only)
        |                                        |
        | POST /api/track/ingest                 | POST /api/track/owntracks
        |                                        | POST /api/track/traccar/<upload key>
        v                                        v
  key check (access.ts)                   key check, then made into an upload (liveBridge.ts)
        |                                        |
        +-------------------+--------------------+
                            v
          sanitiser (liveSanitize.ts): a bad piece is dropped, the rest is kept
                            v
          store (liveStore.ts): approval, de-duplication,
          DATA_DIR/track/fixes.ndjson and DATA_DIR/track/state.json
                            v
          engine (liveEngine.ts): the run, worked out from every stored fix
                            v
          public views (livePublic.ts)
                            v
          /track/feed.json   /track/path.json   /track/plan.json
                            v
          the public page (/track/), which asks again every few seconds

  operator: POST /api/track/admin with X-Track-Admin
            (server/scripts/track-admin.mjs, or the page /track/admin.html)

  the app:  GET and POST /api/... with X-API-Key
            -> key gate and rate limits -> a recent copy of the answer, or the provider
```

## The app

The app is an Expo SDK 54 React Native app in TypeScript. It talks to one server only: the
team's, at the address built into it (`EXPO_PUBLIC_API_BASE_URL`). It sends the app's key in the
`X-API-Key` header (`EXPO_PUBLIC_API_KEY`, the same value as the server's `API_ACCESS_KEY`).
Anything that starts with `EXPO_PUBLIC_` is built into the app. Anyone who has the app can read
it, so it is never a secret.

What it does with the phone's position:

- It asks the server for aircraft around the phone, every 15 seconds while the app is open.
- It asks for road reports and fuel stations along a route, and for directions.
- In the background, after the phone has moved, it asks for aircraft near the new position. It
  shows a notification for an aircraft the user watches (`app/src/backgroundAircraftTask.ts`).
- On the trip panel it measures the run: miles, time, top speed, and who drove which leg
  (`app/src/cannonballStore.ts`).
- With **Share live** on and a run going, it sends the car's fixes to the tracker. A **fix** is
  one GPS reading: a time, a position, and the speed, accuracy and heading when the phone gives
  them.

The upload queue (`app/src/cannonballUplink.ts`) works like this:

- It takes a fix every 5 seconds and sends what it holds every 10 seconds. With nothing to send,
  it sends a **heartbeat** (a message with no fixes) every 30 seconds. The server can change these
  three numbers, within limits (see [docs/protocol.md](docs/protocol.md)).
- It keeps up to 6,000 fixes: about eight hours at one fix every 5 seconds. When the queue is
  full, it keeps every second fix of the oldest half.
- It deletes a fix only once the server has said it is stored.
- It runs in the background location task too, so the car is followed with the screen off.
  Background tracking needs an installed build, not Expo Go.
- The format of what it sends is frozen. Phones in a moving car cannot be updated. The server's
  copy of the format is section 1 of `server/src/liveTypes.ts`, and the app keeps its own copy.

Each install makes a random **device id** of 32 characters when it first starts. It goes to the
server only with Share live on. The server uses it to tell phones apart. The trip panel shows a
six-character **code** made from it, so that a person can match a phone to the operator's list.

The app also writes an **activity log** on the phone (`app/src/cannonballLog.ts`): one file per
day, about 50 MB at most, oldest days deleted first. It holds positions only while Share live is
on. It leaves the phone only when someone taps **Share log** on the trip panel (iPhone only).

Installed phones keep some names, and they must never change: the storage prefix
`flightradius:`, the background tasks `flightradius-bg-aircraft` and
`flightradius-bg-cannonball`, and the log folder `cannonball-log`. They come from the project's
first name.

The map in the app is drawn by Apple Maps on an iPhone and by Google Maps on Android. Aircraft
photos load from Planespotters.net. Over-the-air updates come from the update service named in
the build, if one is named (`app/app.config.ts`).

## The proxy

### Why it exists

The data providers want keys, and most of them charge per request. A key built into an app can
be read out of it. So the keys stay on the server, in its settings. The server asks the providers
for the app, and it does three things to keep the bill down:

- It keeps a **cache**: a copy of a recent answer, given again for a set time (its **TTL**, time
  to live). Several phones asking about the same place within that time cost one request.
- It joins identical requests that arrive at the same time into one request to the provider.
- It has an **hourly cap** for each provider: the most requests it sends in any rolling hour (the
  60 minutes before each request). Past the cap the server stops asking that provider until older
  requests drop out of the hour. The route then answers from its cache, with an error, or with an
  empty list, depending on the provider. On a free plan the provider usually refuses first, and
  the server handles that too.

### Who may use it

`server/src/access.ts` holds the rules, for the API and the tracker alike:

- A key that is set is always required.
- `API_ACCESS_KEY` is the app's key. It opens the API and the uploads. It ships inside the app, so
  it keeps strangers off the paid look-ups. It is not real authentication. The hourly caps are
  what limit the bill.
- With no key set, the server answers only in development mode (`NODE_ENV` set to `development`
  or `test`; `npm run dev` sets it). Any other server answers `503 not configured` until it has a
  key. A server put on the internet without a key does not pay for anyone who finds it.
- Each address may make 60 API requests a minute. Flight details allow 10 a minute and saved
  routes 15 a minute, because each of those calls a provider that charges per request.
- `TRUST_PROXY` says how many proxies stand in front of the server (1 by default). The server
  tells callers apart by their address, so this number must match how the server is reached.
- `GET /api/health` always answers `{"ok":true}`. A caller with the key gets more: whether each
  provider is set up and how many requests are left this hour.

### The routes

Every route below needs the app's key, except `GET /api/health` and the operator's
`GET /api/monitor/diag`. The defaults of the caps are in the code and in `server/.env.example`.

| Route | What it answers | Provider | Cache | Cap (default) |
| --- | --- | --- | --- | --- |
| `GET /api/health` | Whether the server runs | none | none | none |
| `GET /api/aircraft?lat=&lon=&radius=` | Aircraft around a point | ADS-B Exchange, through RapidAPI | 16 s per area (`ADSBX_TTL_MS`); the last good answer for up to 3 min when the provider fails (`ADSBX_STALE_GRACE_MS`) | `ADSBX_HOURLY_CAP` 300 |
| `GET /api/aircraft/:hex/photo` | A photo of one aircraft | Planespotters.net | 24 h | `PLANESPOTTERS_HOURLY_CAP` 1000 |
| `GET /api/flight/:ident` | Route and airline of one flight | FlightAware AeroAPI | 5 min | `AEROAPI_HOURLY_CAP` 100 |
| `GET /api/place/search?q=` | Places for the destination box | Apple Maps | 60 s | `APPLE_HOURLY_CAP` 1000 |
| `GET /api/directions` | A driving route, thinned to 4,000 points | Apple Maps | 30 min | `APPLE_HOURLY_CAP` |
| `GET` and `POST /api/route-conditions` | Road incidents in a box, or along a line | TomTom, HERE, and Waze reports through a reseller | 90 s | `TOMTOM_HOURLY_CAP` 80, `HERE_HOURLY_CAP` 120, `WAZE_HOURLY_CAP` 60, `WAZE_MONTHLY_CAP` 10000 |
| `POST /api/route-fuel` | Fuel stations along a line | TomTom Search | 5 min | `TOMTOM_FUEL_CAP` 60 |
| `GET /api/aircraft-heat` | A grid of police reports and notable aircraft | The server's own counts; with Waze on, it may also ask for reports in the area viewed | none | `WAZE_HOURLY_CAP`, `WAZE_MONTHLY_CAP` |
| `GET /api/routes`, `PUT` and `DELETE /api/routes/:id` | Up to three saved routes | Apple Maps, one request per leg | none | `APPLE_HOURLY_CAP` |
| `GET /api/route-police-presence?id=` | The grid along one saved route | none | none | none |
| `GET /api/route-recommendation` | The saved routes, ranked on police, accidents, roadworks, traffic and weather | Visual Crossing, Google Maps Platform, Apple Maps | varies | `WEATHER_HOURLY_CAP` 1000, `WEATHER_FORECAST_HOURLY_CAP` 600, `GOOGLE_ROUTES_HOURLY_CAP` 100 |
| `GET /api/route-trend?id=` | A saved route's daily trend | none | none | none |
| `POST /api/route-observation` | Records a finished run's time and miles | none | none | none |
| `GET /api/monitor/status` | The route monitor's state | none | none | none |
| `GET /api/monitor/diag` | Checks each provider key; operator key only | TomTom, Visual Crossing, Google | the last check | `DIAG_CHECKS_PER_HOUR` 6 |
| `GET /api/version` | The server's version, its change notes, and the providers it uses | none | none | none |

Limits that protect the bill: a box for road incidents may span 3 degrees at most each way, a
line at most 2,000 points, and a saved route at most 25 points. A request body may be 256 KB.

The **route monitor** is off by default (`ROUTE_MONITOR_ENABLED=false`). When it is on, it samples
the saved routes on a timer, one piece of road per tick. It asks a provider only while that
provider has more than a set share of its hourly cap left (`ROUTE_MONITOR_RESERVE_FRACTION`, half by
default), so the app always has requests left. Over weeks it builds counts: how often police
aircraft, police reports, accidents, roadworks and slow traffic were seen on each piece of road. The
route ranking reads those counts. It suits a server that stays running.

What the proxy keeps on disk, in `DATA_DIR` (`./.data` when not set), is listed provider by
provider in [docs/providers.md](docs/providers.md).

## The tracker

`server/src/liveHttp.ts` mounts the tracker ahead of the API. It answers:

- every path under `/track/` (the page, its files and its data);
- `POST /api/track/ingest` (the app's uploads) and `POST /api/track/admin` (the operator);
- `POST /api/track/owntracks`, `POST /api/track/traccar` and `POST /api/track/traccar/<key>`
  (the two free GPS apps);
- every request to `TRACK_HOST`, when one is set. That host serves the page at its root. On it,
  only the tracker and `GET /api/health` answer.

Everything else goes on to the API untouched. `TRACK_ENABLED=false` leaves the tracker out
altogether. Uploads then still get an answer of their own (`503`), so the phones keep what they
hold.

### The ways in

**The upload route.** The app sends `POST /api/track/ingest` with a key in `X-API-Key`: the app's
key, or the **upload key** (`TRACK_INGEST_KEY`). The upload key opens uploads and nothing else. A
phone that holds only that key cannot use the paid look-ups. The key is checked before the body
is read, so a refusal is never a `400` (which would make a phone throw a batch away). The route
takes 30 checked uploads a second; more get `429` and are sent again. A body may be 128 KB.

**The doors for OwnTracks and Traccar Client.** Two free GPS apps can report instead of
Route Manager, the project's app (`server/src/liveBridge.ts`). They take the upload key only, never the app's key.
Each door reads what its app sends and turns it into an upload in the frozen format, with the
phone's own device id. From there it takes the same steps as an upload from the app. These apps
send positions and nothing else: no health report, no Start button, no driver, no Share live
switch. The operator sets the start and the driver for them.

The format, the keys, the answers and the units are in [docs/protocol.md](docs/protocol.md).

### Cleaning what comes in

`server/src/liveSanitize.ts` checks every upload. Two ideas shape it:

- **The envelope is strict.** A message that does not say its version, its device, when it was
  sent and whether the car is shared gets `400`. The phone drops that batch.
- **The contents are salvaged piece by piece.** One bad fix, event, driver or health report is
  dropped and counted. The rest of the message is kept.

Some limits:

- At most 300 fixes and 50 trip events a message. The oldest are kept; the rest are sent again.
- A fix stamped more than 2 minutes ahead of the server's clock is set aside, not acknowledged.
  The phone sends it again later.
- A speed above 100 m/s (224 mph) is cut to that.
- A driver's name becomes a first name: the first word only, letters, apostrophe and hyphen, at
  most 16 characters. A word with any digit in it becomes "Driver". So a phone number typed as a
  name never reaches the page.
- The operator's banner is one line of plain text, at most 140 characters.

The same file checks the operator's settings. An unknown setting is an error, so a typo cannot
look as if it worked.

### The store and its log

`server/src/liveStore.ts` keeps three kinds of file in `DATA_DIR/track/`:

| File | What it holds |
| --- | --- |
| `fixes.ndjson` | The **log**: one accepted batch per line, in NDJSON (one JSON object per line). Each line has the phone's device id, its fixes, its trip events, its health report, its run and its driver, and the time the server received it. |
| `state.json` | The list of phones and their approvals, the operator's settings, the preview epoch and the phones' cadence. |
| `fixes-<time>.ndjson` | Earlier logs, set aside by an operator reset. |

Rules the store keeps:

- **A batch is on disk before the phone hears "ok".** The store writes the line and calls
  `fsync` (which forces it onto the disk), then answers `200`. The phone deletes what the server
  acknowledges and cannot be asked for it again.
- **Nothing is stored twice.** A fix is known by its device and its time, a trip event by its
  device, time and type.
- **The phone's order counts, not the order of arrival.** A phone gives up on a stalled request
  and sends a newer one, so an old message can arrive last. A phone's Share live switch, run and
  driver are taken from the newest message it sent. Its fixes and events are stored either way.
- **A hide always counts.** "Share live off" is taken whenever and however it arrives: even from
  an older message, with the log unwritable, or with the tracker switched off. The phone sends a
  hide once, so a hide that was wrongly ignored would stay ignored.
- **The log is the source of truth.** At every start the store reads the log again from the first
  line, rebuilds what it knows, and hands every batch to the engine. See
  [Why a restart recomputes the run](#why-a-restart-recomputes-the-run).

### Approval and the phones

- A phone the server has not seen before goes on a **pending list**. Nothing it sends is stored:
  no fix, no event. The server answers it `200` with `pub: "unapproved"` and acknowledges
  nothing, so the phone keeps its queue. The app then sends heartbeats only, and its panel says
  "Waiting for approval" with its code.
- The pending list holds 20 phones. When it is full, a phone silent for an hour gives up its place.
  The app's key ships in the app, so anyone could invent device ids; the limit keeps the list
  something a person can read.
- The operator approves a phone by its full device id (`track-admin.mjs approve <id>`). The first
  approved phone becomes the **primary**. Later ones stand by as **spares**.
- The primary decides the start. A spare's fix is used only when the primary has had no usable fix
  for 45 seconds, so the spare fills gaps and the two never interleave.
- **The in-car hide.** While Share live is off on any approved phone, the public page is paused.
  The app shows the same switch on every phone and tells the crew that it takes the car off the
  map, so a hide from whichever phone is at hand must work. Unapprove a phone that is not riding
  along. One exception: a switch turned off after the finish does not pause the page. It keeps
  showing the finished run.

### The engine

`server/src/liveEngine.ts` turns the stored fixes and the plan into everything the page shows:
where the car is, how far it has come, the projected finish, how that compares with the plan,
and the path driven.

It is **pure**: no clock of its own, no timers, no files. Every time comes from the data or from
the moment it is asked about. So the same log, plan and settings always give the same run. The
engine never throws an error at its caller. It notes the error in its diagnostics and answers with
a blank feed.

It works by **folding**: it sweeps through the fixes and events in time order and applies each
rule at the moment it falls due. A rule that fires because time passed (a car standing by the hotel
for five minutes) fires at that moment, not when someone happens to ask. Data that arrives late (a
phone coming out of a dead zone) makes the engine fold again from the beginning, at most every 5
seconds.

It keeps up to four **views** of the same data:

| View | Who reads it | What it applies |
| --- | --- | --- |
| public | the page | every public rule, as of now less the publication delay |
| live | the phones' panels and the operator | the same rules, as of now (only while a delay is set) |
| preview | a preview link | no public window, no garage rule, not hidden, as of now |
| latest | a preview link with `&latest=1` | the same, as of the newest fix |

**The public window.** The public sees a run only inside a window: by default from 3 hours before
the planned departure to 72 hours after it. The operator can set the two ends by hand
(`set liveFrom=... liveUntil=...`). Fixes and presses outside the window are not used.

**The start.** These rules decide the public start:

- The **garage zone** is 1.5 km around the plan's start. A Start press on the primary, placed in
  the garage zone by its first fix within 3 minutes, begins the run. A press made with the car last
  seen in the zone begins it at once.
- A fix of the primary in the garage zone, inside the window, also begins a run: at the latest
  Start press placed there, or else at the moment the car was first seen there. This matters for
  phones with no Start button.
- While the car is still in the zone, the start is **provisional**. A later press there moves it.
  A Stop or Reset ends it.
- When the car leaves the zone, the start **latches**. No press moves it after that.
- With no press placed in the zone (no GPS indoors, or a press made late on the road), the
  **fallback** applies. A Start press whose first usable fix is within 2 miles of a route, and
  within 30 road miles of the garage along it, begins the run at the press. That start is
  **estimated**. It latches once the car is past those 30 miles.
- A start the operator sets (`set start=...`) overrides all of this. It opens the public run only
  inside the window.

**The finish.** A run finishes in one of five ways. Every automatic way waits until 95% of the
route's miles are done, so a phone near the hotel cannot finish a run early.

| Finished by | When |
| --- | --- |
| `near` | A fix within 0.2 km of the plan's finish |
| `stop` | A Stop press while the last fix is within 3 km of the finish |
| `still` | Standing still for 5 minutes within 1.5 km of the finish |
| `left` | Having been within 1.5 km, a fix more than 5 km away; the finish is the closest approach |
| `admin` | The operator set it |

After the finish the page is frozen on the finish point. Nothing later is shown.

**The states.** The feed's `state` is one of these:

| State | Meaning |
| --- | --- |
| `pre` | Before the planned departure, no run on the page |
| `overdue` | The planned departure has passed and no run has started |
| `live` | Moving and reporting |
| `stopped` | The last fix was slower than 8 mph and the car has stayed within 150 m for 2 minutes |
| `lost` | The last fix was at speed and nothing newer has come for 90 seconds |
| `paused` | Hidden by the operator, or Share live off on an approved phone |
| `finished` | The run has finished |
| `off` | The operator switched the tracker off |

**Position and miles.** A fix that would mean more than 150 mph from the last one is skipped,
unless three in a row agree. Miles done grow no faster than a car can drive. The engine follows
whichever of the three routes the car is on. It switches only when the current route is more than
6 miles away and another fits within 2 miles for a minute. The page says "off route" when the car
has been more than 8 miles from its route for 2 minutes, with no other route within 2 miles.

**Stops and the plan clock.** A stop of 4 minutes or more uses up the nearest planned stop within
120 miles. The **projected finish** starts from the last fix (or from now, while the car stands).
It adds the planned moving time for the miles left and the planned stops not yet used. In `paced`
mode the moving time is scaled by the car's own pace, measured in 10-mile stretches. The published
finish is a whole number of minutes ahead of or behind the plan's own finish (the start plus the
plan time).

**The path.** The path keeps one point for every 20 seconds of driving. Two points more than 2
minutes and a mile apart are joined by an inferred stretch: along the route when both ends are near
it, else a straight line. The feed carries the last 30 points; `path.json` carries the rest.

**Drivers.** Each phone's driver changes are kept with their own times. The page shows who drove
which stretch, by first name. After the finish it shows each driver's time at the wheel, average
speed with the stops left out, and the rank of their top speed held for a minute. The top speeds
themselves are never published.

**The publication delay.** The operator can make the page run late, by up to 6 hours
(`set delayS=...`). The page then shows the run as it was that long ago. The phones' panels and
the operator still see it as of now.

### The public views

`server/src/livePublic.ts` builds every public answer. It copies each value field by field: a
field the engine or the plan file gains is not published until it is added there.

It reads four settings, each with a quiet default:

| Setting | Default | What it shows |
| --- | --- | --- |
| `TRACK_SHOW_DEPARTURE` | `false` | The planned departure, with a countdown, before the run starts |
| `TRACK_SHOW_STOPS` | `after-start` | The planned stops: `after-start`, `always` or `never` |
| `TRACK_STOP_DETAIL` | `name` | A stop's name and whole mile; `exact` adds its place and length |
| `TRACK_SHOW_SPEED` | `false` | The car's current speed; the operator can switch it during the run |

`plan.json` has four bodies, made once at start: **hidden** (switched off or paused: no road at
all), **quiet** (no run on the page), **open** (a run on the page) and **full** (a preview link,
which sees everything). Each body carries a **tag**: the first 16 hex digits of a SHA-256 hash of
the body. The feed names the tag of the body that goes with it, so an open page knows when to fetch
the plan again.

`PUBLIC_FIELDS` lists every published field: what it reveals and what withholds it.
`server/src/livePublic.test.ts` fails when a field is published and not listed.
[docs/published.md](docs/published.md) is that list in prose.

Some decisions are made in `liveHttp.ts` before the engine is asked. With the tracker off, the
operator's hide on, or Share live off on an approved phone, the feed, the path and the plan are
answered blank. The engine is not asked for them. Those answers never carry a coordinate,
whatever the engine holds.

### The page and its polling

The page (`server/public/track/track.js`) is plain JavaScript with no build step. It works at
`/track/` on any host, and at the root of `TRACK_HOST`.

- It asks for `feed.json` every `pollSec` seconds: 10 by default, 60 while the browser tab is
  hidden. When more than 100 data requests a second arrive, the server raises `pollSec` to 20; past
  200, to 30.
- It asks for `path.json?from=N` to fetch the part of the path it does not have yet, up to 5,000
  points a call. The feed's `path.epoch` changes when the path must be fetched again from the start:
  after a restart, after a hide, or when the engine redraws it.
- It asks for `plan.json` when the feed names a new tag.
- It reloads itself when `feed.page` changes. That value is a fingerprint of the page's files, so
  it changes with a deploy. Open pages reload at most once every 5 minutes, spread over 45 seconds.
- Its clocks tick from the server's time (`feed.now`), never from the viewer's clock.

The server reuses the feed and the path it built for 2 seconds, and lets browsers keep them for 5.
It answers at most 300 data requests a second, 300 path requests and 600 file requests. Past that,
a request is turned away with `503`, and a turned-away page tries again by itself. The three data
files may be read from any site: CORS (the browser rule for reading across sites) is open for them
only.

The page may be shown inside another site's page (in a frame). The operator page may not. The
page's Content-Security-Policy allows scripts from the server only, and the base map from
OpenFreeMap. When the base map does not load, the page draws the routes on black.

### The health check

`GET /track/health` answers `200` while all is well. It answers `503` with a list of problems:

- `store`: a write to the log or to `state.json` failed in the last 5 minutes, or the log could
  not be read at start;
- `engine`: the engine reported an error in the last 5 minutes;
- `silent`: a run is on the page and no phone has been heard for 5 minutes;
- `plan`: the tracker is not configured (a setting cannot be used).

It is for uptime monitors and the watcher. **Never use it as the host's own health check.** A host
that restarts the server when it answers `503` would restart the only server in the middle of the
run each time the car goes quiet. Point the host at `GET /api/health` instead.

### The operator routes and page

The operator sends `POST /api/track/admin` with the operator key (`TRACK_ADMIN_KEY`) in the
`X-Track-Admin` header and a JSON body `{ "action": ... }`.

- While the key is unset or shorter than 32 characters, the route answers `404`: it does not exist.
- A wrong key gets `401`. After ten wrong keys in a minute, every wrong key gets `429` for a minute.
  The right key always gets in.
- The actions: `status`, `plan`, `approve`, `unapprove`, `primary`, `forget`, `forgetPending`,
  `hide`, `show`, `disable`, `enable`, `reset`, `set`, `lockStart`, `previewToken`,
  `rotatePreview` and `export`. `server/scripts/track-admin.mjs --help` explains each.
- **The guard.** A change that would take a run off the public page, finish it, take its finish
  back, move its start or finish by more than a minute, or take the car back by more than 5 miles is
  refused with `409` and a sentence that says what it would do. The same request with
  `force: true` goes through. The server works this out on a second engine first, so a refused
  change touches nothing.

The operator key also opens `GET /api/monitor/diag`, the page that checks the provider keys.

The operator page, `/track/admin.html`, sends the same requests. It keeps the key in memory, or in
the browser's storage when "Remember on this device" is ticked.

**Preview links.** `track-admin.mjs preview-url` prints a private link: `/track/?pv=<token>`. The
token is signed with the operator key (an HMAC, a signature made with a key). It lasts 12 hours by
default, 72 at most. A preview sees the run outside the public window and past the page settings,
but not past the speed switch. It is never cached. `rotate-preview` ends every link handed out so
far.

## The plan

### The plan file

`server/data/track-plan.json` is the plan that ships. Its format is `TrackPlan` in section 2 of
`server/src/liveTypes.ts`:

- the start and the finish: a name and a position each (the code calls them the garage and the
  hotel);
- three routes, the plan route first. Each has its line as `[lon, lat]` points, the road mile at
  every point, the planned moving time as knots of `[mile, seconds]`, and its planned stops;
- named places along the plan route, for labels such as "83 mi past Columbus, OH";
- a `source` block: where the lines come from and the credit their licence asks for.

`server/src/livePlan.ts` checks the file at start. A file that fails the checks is not used.

### How the settings re-time it

A team gives its own run in five settings. `node server/scripts/track-plan.mjs` tries them before
they are saved, and prints the plan in words.

| Setting | What it changes |
| --- | --- |
| `TRACK_DEPART` | The planned departure, as a clock time with its zone: `2030-05-01T01:30:00-04:00` |
| `TRACK_PLAN_ROUTE` | The plan route, by its id: `central`, `northern` or `southern` in the plan that ships |
| `TRACK_PLAN_HOURS` | The plan time, door to door, stops included: `36.5` or `36:30` |
| `TRACK_STOPS` | The planned stops as `mile:minutes`, such as `466:12, 942:12`; `none` for none |
| `TRACK_PLAN_FILE` | A whole plan file of the team's own instead of the one that ships |

How they are applied (`retimePlan` in `livePlan.ts`):

- The chosen route becomes the plan route and goes first.
- The stops lie at their miles on the plan route, and at the same share of the way on the others.
  Each is named after the nearest place: "Planned stop near St. Louis".
- The plan time scales every route's moving time by one factor, so the other routes keep their
  pace against the plan route.
- The limits: every route's moving average from 40 to 120 mph; a plan time of 60 hours at most;
  at most 20 stops; each stop from 1 minute to 12 hours; stops at least a mile apart, from mile 1
  to 10 miles before the finish.
- The result gets its own revision: the file's revision, a `~`, and a hash of what the settings
  changed. The operator sees it. The public sees only the file's revision, so the hidden departure
  cannot be worked out from it.

A setting that cannot be used stops the tracker. It never shows another plan instead. The page
then says it is not set up, uploads get `503` (so the phones keep their fixes), and the start-up log
says what is wrong. Until `TRACK_DEPART` is set, the page is marked "Sample plan" and shows no run.

## The route lines

The lines in the plan file are drawn from OpenStreetMap data (© OpenStreetMap contributors, under
the Open Database License, ODbL). `server/scripts/route-geometry.mjs` draws them. It reads the via
points in `server/data/route-waypoints.json` and asks an OSRM server (an open-source routing
engine) for the road between each pair. The default is the public server at
`router.project-osrm.org`.

- It keeps the plan's miles: a via point with a mile is pinned to that mile.
- It thins the line to what a plan file needs, and leaves out loops and spurs.
- `--write` writes the plan file only when every check passes. `--check` checks a file as it is
  and fetches nothing.
- It is a polite client: one request at a time, more than a second apart, each leg asked for once.

The lines are published, so they must come from data that may be published. Never draw them
with a commercial directions service: their terms do not allow the result to be republished.
[NOTICE.md](NOTICE.md) has the licence and the credit.

## Times and time zones

- The server keeps every time as epoch milliseconds (milliseconds since 1 January 1970, UTC).
- The operator's tools print times on Eastern time (`America/New_York`). The watcher's hints about
  the finish use Pacific time (`America/Los_Angeles`), the clocks at the finish.
- The page shows the time and daylight at the car (`server/src/liveLocal.ts`). The zone boundaries
  there are placed where the three routes cross from one zone to the next, and are only roughly
  right elsewhere. They work for this drive only.

## The tools

The eight tools in this table need no packages: they use Node's built-in modules and the server's
own files only. Each prints its own help with `--help`.

| Tool | What it does |
| --- | --- |
| `server/scripts/track-admin.mjs` | The operator's command line: status, approvals, start, finish, hide, reset, preview links, export |
| `server/scripts/track-preflight.mjs` | Read-only check before the run, in phases; ends with GO or NO-GO |
| `server/scripts/track-watch.mjs` | Read-only watch during the run; raises the alarm |
| `server/scripts/track-plan.mjs` | The plan your settings make, in words; changes nothing |
| `server/scripts/replay-track.mjs` | Sends a made-up drive, or a stored log, through the real upload route |
| `server/scripts/track-log.mjs` | Turns a stored log into GPX, CSV and a timeline |
| `server/scripts/route-geometry.mjs` | Draws the route lines from OpenStreetMap data |
| `server/scripts/team-route.mjs` | Makes a whole plan file from a team's own start, finish and towns (`server/data/team-route.json`), with route-geometry's code |
| `server/scripts/track-page-dev.mjs` | Shows every page state with no server (`npm run demo:page` in `server/`) |

The other tools differ in what they need, or in how they explain themselves:

| Tool | What it does | How it differs |
| --- | --- | --- |
| `npm run demo` (in `server/`, `server/scripts/demo.mjs`) | Starts the real server on `127.0.0.1:8787` with a data folder of its own, deleted at the end. It needs no keys of yours and reads no `.env` file: it makes its own keys for the session, prints none, and puts the operator key in a file. It approves a made-up phone and sends a drive from the simulator through the real upload route. The car leaves two minutes after the start; then the demo's clock (`lib/demo-clock.mjs`, loaded into the server by `lib/demo-preload.mjs`) runs fast, so the drive takes about 20 minutes. `--speedup`, `--leave-in` and `--port` change it; `--bridge` sends it through the OwnTracks door; `--ci` checks that the public feed says finished and sets the exit code. | It runs the real server, so it needs the server's packages: `npm ci` in `server/` first. |
| `server/scripts/update-plane-alert.sh` | Replaces the aircraft lists with newer copies from plane-alert-db | A shell script that uses `curl`. It has no help and takes no options: as soon as it runs, it downloads the three lists over the copies in `server/data/`. Restart the server to load them. |
| `tools/repo-check/check.mjs` | The repository checks: no keys, logs, tracks or image metadata in the files, no e-mail addresses or session links in the commits, and the packages' licences | No packages. Without a mode (`tree`, `commits` or `licences`), it prints its usage. |
| `tools/app-icons/make-app-icons.mjs` | Draws the app icons | It needs Playwright, with a Chromium that Playwright can start. It has no help. Its first argument, whatever it is, is the folder it writes to (`app/assets/` when none is given), so do not give it `--help`. |

The operator's tools name their server with `--base <url>` or `--local` (this computer, port 8787),
else `TRACK_BASE` in the environment or in `server/.env`. There is no default: with none of them,
a tool stops. Each prints the server it acts on before it acts. They read the operator key from
`TRACK_ADMIN_KEY`, in the environment or in `server/.env`, and never print it.

`track-preflight.mjs`, `track-plan.mjs`, `replay-track.mjs` and `track-page-dev.mjs` load some of
the server's own TypeScript files directly (`server/scripts/lib/server-code.mjs`). That needs
Node 22.18 or newer.

## Why a restart recomputes the run

The published run is not a record that is kept. It is worked out again from the log every time
the server starts.

At every start, the store reads `fixes.ndjson` from the first line and hands each batch to the
engine. Then it gives the engine the approvals and the operator's settings from `state.json`. The
engine is pure, so the same log, plan, approvals and settings always give the same run. That is
why a restart loses nothing: every deploy is a restart, and the page comes back with the same run.

What `state.json` keeps across a restart: the approvals and the primary, every operator setting
(a forced start or finish, an unfinish, the public window, a forced driver, the delay, the
estimate mode, the banner, the speed switch once the operator has set it, the hide), whether the
tracker is switched off, the preview epoch and the phones' cadence. Everything else about the run
is worked out again: the start, the finish, the miles, the projected finish, the stretches and the
results.

This has consequences.

**A change of plan settings re-times the whole run.** The server reads `TRACK_DEPART`,
`TRACK_PLAN_ROUTE`, `TRACK_PLAN_HOURS`, `TRACK_STOPS`, `TRACK_PLAN_FILE` and the four page
settings only at start. After the next start, the whole run is worked out under the new values:

- A new departure moves the public window. A run that began outside the new window disappears
  from the page.
- A new plan file can move the garage and the hotel, so the start and the finish rules give other
  answers.
- New stops and a new plan time change the projected finish, ahead or behind, and which stops
  count as used.
- New page settings change what the page shows, for the run already on it as well.

**A change of code re-times the whole run too.** A deploy that changes a rule of the engine applies
that rule to the stored fixes from the first one. A run already on the page can get another start,
another finish or other miles.

So:

- Settle the settings, and deploy the code you will run, before the public window opens. Turn off
  automatic deploys on the host for the run.
- If you must restart or deploy during the run, first lock the start:
  `track-admin.mjs lock-start` keeps the start the server has worked out. It is stored as a forced
  start, so it survives the recomputation.
- After the finish, before any change of settings or code, lock the finish as well: set the start
  and the finish to the times the status shows (`set start=<start> finish=<finish>`). A forced
  finish survives too.
- A page open in a browser fetches its whole path again after a restart. The path's epoch includes
  the moment the server started.

Other things a restart does:

- The counters "since the server started" begin again from nothing.
- A last line cut off when the server was killed is skipped and counted (`badLines` in the status).
- When the log cannot be read at all, the tracker stays off. The operator's `enable` tries again.
- When `state.json` cannot be read, it is renamed `state.json.bad`. The approvals and the
  operator's settings are lost. No phone is approved, so the run is gone from the page until the
  phones are approved again. Then it comes back from the log.
- Logs set aside by a reset are not read.
- Without a disk that outlives a restart, `DATA_DIR` is empty after every start, and everything is
  lost. A host needs a persistent disk for `DATA_DIR`.

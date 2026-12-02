# Quick start

This page takes you from a fresh copy of the code to a tracker running on your own computer.
Getting the demo running takes about ten minutes. You need no keys and no accounts, but you do
need a command line. Not a programmer? [start-here.md](start-here.md) sets up your team's
tracker without one, and https://track.dumbideafactory.com/ shows a finished run.

## What you need

- **Git**, to get the code.
- **Node.js 26.13.1.** `server/package.json` pins this version under `engines`, and Render
  runs it too ([hosting.md](hosting.md)). CI tests the server on it and on Node 24, and the app
  on Node 24 (`.github/workflows/ci.yml`). On Node 24, npm warns that your version is not the
  pinned one. You can go on: CI runs the server's tests on Node 24 as well.
- **A web browser.**

The Node tools in `server/scripts/` need Node 22.18 or newer. Several of them load the server's
own TypeScript files, which Node can read from that version on
(`server/scripts/lib/server-code.mjs`).

## Install the server

Clone the repository and go into its `server` folder:

```
git clone https://github.com/dumbideafactory/dumb-idea-factory-public-repo.git
```

```
cd dumb-idea-factory-public-repo/server
```

```
npm ci
```

`npm ci` installs exactly the versions listed in `server/package-lock.json`.

## Run the demo

```
npm run demo
```

The demo does five things:

1. It starts the real server at `http://127.0.0.1:8787`, with a data folder of its own. It needs
   no keys of yours and reads no `.env` file: it makes its own keys for the session. It never
   prints a key. The operator key goes in a file in the demo's folder, and the demo says where.
2. It approves a made-up phone. The server keeps positions only from phones the operator has
   approved.
3. It sends a simulated drive through the real upload route, `POST /api/track/ingest`, the way
   the phone app does. A new driver (Avery, Blake, Casey) takes the wheel at each planned stop.
4. The car leaves two minutes after the demo starts, so you can open the page and see the
   countdown. Then the demo's clock runs faster than real time, and the whole drive takes about
   20 minutes. The page's clocks jump at each refresh while the car drives.
5. It prints two addresses, the public page and the operator page, and a line on where the car is
   every two minutes.

The demo shows everything the settings can show: the departure, the stops and the current speed.
A real server shows less until the run is public, unless you choose otherwise
([published.md](published.md)).

Press Ctrl+C to stop the demo. It then stops its server and deletes its data folder.

Options go after `--`, so that npm passes them on:

| Option | What it does |
| --- | --- |
| `--port <n>` | Serves on another port. The default is 8787, so use this when `npm run dev` or another server already listens there. |
| `--leave-in <s>` | The car leaves this many seconds after the start, instead of 120. |
| `--speedup <n>` | The drive runs n times faster than real time. The default makes it last about 20 minutes. A computer that cannot keep up says so. |
| `--bridge` | Sends the drive through the door for OwnTracks (`POST /api/track/owntracks`) instead of the app's route. The demo then sets the start and each driver through the operator's endpoint, as the operator does for such a phone. [phones-reference.md](phones-reference.md) explains the doors. |
| `--ci` | A fast drive, then a check: the public feed must say the run finished after the whole route, with the drivers in order. Exit code 0 when it does, 1 when not. CI runs it. |

For example:

```
npm run demo -- --bridge
```

## What to look at

### The public page

Open `http://127.0.0.1:8787/track/`. This is what the public sees.

| Part | What it shows |
| --- | --- |
| Status line | The state of the run in a word or two (see below), and how old the latest position is. |
| Map | The three routes, the car and the road it has driven. **Whole route** shows all of it. **Follow car** keeps the car in view. |
| Route bar | Miles done and miles to go, with the planned stops and the towns along the way. |
| Line under the status | Where the car is, by the nearest town. An **Off route** tag appears when the car leaves every route. A **Sample plan** tag appears while no departure is set. |
| Local time | The clock at the car, with a sun or a moon. |
| Projected finish | When the car should arrive, in Pacific time, and how far it is ahead of or behind the plan. |
| Dial | The current speed (**Now**) against the plan's average (**Plan**). **Now** stays empty while current speed is hidden, which is the default. |
| Time elapsed, time to go | How long the run has taken, and how long it should still take. |
| At the wheel | The driver's first name, and since when. |
| Next stop | The next planned stop, and how far away it is. |
| After the finish | The final time, and a table of the drivers: time at the wheel, average speed and the order of their top speeds. The top speeds themselves are never published. |

The words of the status line (`server/public/track/track.js`):

| Word | Meaning |
| --- | --- |
| CONNECTING | The page has not heard from the server yet. |
| WAITING FOR THE START | No run is on the page yet, and the departure is not shown. |
| STARTS IN | A countdown to the planned departure. Shown only when the settings show the departure. |
| ANY MINUTE NOW | The planned departure has passed, and the car has not left yet. Shown only when the settings show the departure. |
| LIVE | The car is moving and reporting. |
| STOPPED | The car has come to a stop. |
| NO MOVEMENT | No new position for a while, but the phones still report: the car has stopped, or lost GPS. |
| NO SIGNAL | Nothing heard since the car was last seen moving. The map shows the last position. |
| PAUSED | The operator, or someone in the car, has hidden the car. |
| FINISHED | The car has arrived. |
| OFFLINE | The operator has switched the tracker off. |

### The operator page

Open `http://127.0.0.1:8787/track/admin.html`. The operator is the person who runs the tracker
on the day. Anyone can load this page, but it does nothing without the operator key. No website
can show it in a frame.

It first asks for the operator key. The demo makes one for the session and puts it in a file
that only you can read. Its output says where. The operator page has no map: the map is on the
public page, `/track/`. Then look at:

| Section | What it does |
| --- | --- |
| Phones | Lists every phone that has reported. Approve a phone here, or choose the primary one (the phone the run follows first). |
| Driver and start | Names the driver, and sets or confirms the start. |
| Finish | Sets or takes back the finish. |
| Public page | Hides the car (**Hide** at the top), switches the tracker off, shows or hides the current speed, delays the page, and sets a banner. |
| Preview link | Makes a private link that shows drives the public page hides, such as a rehearsal. |
| Set up a phone | Makes the QR code and the link that set up OwnTracks or Traccar Client on a phone. In the demo the link points at this computer, which a phone cannot reach. |
| Server and storage | How the server and its stored data are doing. |

A change reaches the public page within a few seconds.

## See every page state

```
npm run demo:page
```

This runs `server/scripts/track-page-dev.mjs`. It is a small server of its own. It needs no keys
of yours and has no stored data. It serves the real page files, with the same
Content-Security-Policy as the real server. It answers the page's data requests from made-up
feeds in `server/scripts/track-fixtures/`. It builds `plan.json`, and the shape of every feed, with the
server's own code (`server/src/livePublic.ts`), so the page gets what a real server would send.

It prints three addresses:

| Address ends in | What it is |
| --- | --- |
| `/track/` | The page, in its default state. |
| `/dev` | A links page: every state, at both addresses a real server uses, and in frames as a website would show it. |
| `/track/admin.html` | A mock of the operator page. Its key is `dev`. |

The states:

| State | What it shows |
| --- | --- |
| `pre` | Before the start. |
| `overdue` | The planned departure has passed. |
| `live` | The car is moving. |
| `stopped` | The car is at a stop. |
| `lost` | Silent since the car was last seen moving. |
| `paused` | The car is hidden. |
| `finished` | Arrived, with the drivers' results. |
| `off` | The tracker is switched off. |
| `four` | Four drivers, seven stretches, no stop left. |
| `nospeed` | Current speed switched off. |
| `old` | A feed from an older server, without some fields. |
| `night` | Dark at the car. |
| `behind` | 1 h 5 min behind the plan. |
| `nomove` | Lost, but the phones still report. |
| `deadzone` | Lost, and the silence has just begun. |
| `drive` | A car that drives the route in accelerated time. |

To open one state, add `?scenario=` to the page's address, for example `/track/?scenario=finished`.

The page follows four settings of your environment, as a real server does:
`TRACK_SHOW_DEPARTURE`, `TRACK_SHOW_STOPS`, `TRACK_STOP_DETAIL` and `TRACK_SHOW_SPEED`
([settings.md](settings.md)). For example:

```
TRACK_SHOW_SPEED=true npm run demo:page
```

## Work on the server

In `server/`:

```
npm run dev
```

This sets `NODE_ENV=development`, listens on port 8787, and restarts the server when a file
changes. In development mode a server with no key answers anyone who can reach it: the API and
the uploads alike. Use it on your own computer only. On Windows, `npm run dev` cannot set
`NODE_ENV`: put the line `NODE_ENV=development` in `server/.env` instead
(`server/.env.example` says so).

The start-up log says what runs. Look for these lines:

| Line | What it tells |
| --- | --- |
| `Mode:` | Development, or deployment (any other `NODE_ENV`). |
| `API key:` | Whether the API needs a key. |
| `Operator key:` | Whether the operator page and tools work. |
| `Live tracker:` | Where the page is served, who may upload, whether OwnTracks and Traccar Client can report, and the plan in use. |
| `[track] plan:` | The plan, in words: route, departure, plan time, stops, finish. |

The tracker needs no key for a data service. The flight map and the driving aids of the app do:
see [providers.md](providers.md).

### The operator page and tools on your computer

The operator page and the tools need an operator key: `TRACK_ADMIN_KEY`, 32 characters or more.
Without one, the server answers 404 to every operator request. Put one in `server/.env`, a file
that git ignores. In `server/`:

```
echo "TRACK_ADMIN_KEY=$(openssl rand -hex 32)" >> .env
```

This adds 64 random letters and digits. Without `openssl`, write 64 random letters and digits
yourself. Then restart `npm run dev`.

Open `http://localhost:8787/track/admin.html` and enter the key from `server/.env`. The tools
read the key from `server/.env` themselves. Run them from the repository's root folder.
`--local` names the server on this computer:

```
node server/scripts/track-admin.mjs status --local
```

### Send a drive without a phone

`replay-track.mjs` sends a made-up drive through the upload route, as the app sends it. By
default the drive lasts 30 minutes, ends now, and goes out at once.

```
node server/scripts/replay-track.mjs --local
```

The first time, the server keeps nothing, because the made-up phone is not approved yet. The
tool prints the command that approves it:

```
node server/scripts/track-admin.mjs approve replay-track-device-01 --local
```

Then send the drive again:

```
node server/scripts/replay-track.mjs --local
```

The public page still shows no run. The page follows a run only from 3 hours before the planned
departure to 72 hours after it: the public window. The plan that ships has its departure in the
past, so its window is closed. `status` says so: the drive is "on record", "outside the public
window". A preview link shows it. It is a private address, valid for 12 hours unless you say
otherwise:

```
node server/scripts/track-admin.mjs preview-url --local
```

To show drives on the public page itself, set a departure of your own (`TRACK_DEPART`, see
[settings.md](settings.md)).

### The tools

Each tool explains itself: `node server/scripts/<tool> --help`.

| Tool | What it does |
| --- | --- |
| `track-admin.mjs` | The operator's commands: status, approve a phone, hide, start, finish, banner, preview links, export of the stored log. |
| `track-plan.mjs` | Prints the plan your settings make, or every problem with them. Writes nothing, sends nothing. |
| `track-preflight.mjs` | A read-only check of a tracker before the run. It ends with GO, NO-GO, or "could not tell". |
| `track-watch.mjs` | Watches a tracker during the run and raises alerts. |
| `replay-track.mjs` | Sends a made-up drive, or a stored log, into a tracker. |
| `track-log.mjs` | Turns a stored log into GPX, CSV and a timeline. |
| `track-page-dev.mjs` | The page with made-up data, as `npm run demo:page` runs it. |
| `route-geometry.mjs` | Draws the plan's route lines from OpenStreetMap data. |
| `team-route.mjs` | Makes a plan of your own start, finish and routes ([your-route.md](your-route.md)). |

## Work on the app

The app is in `app/`. It uses Expo SDK 54, and runs on a phone in Expo Go, Expo's app for
running a project without building it first. From the repository's root folder:

```
cd app
```

```
npm ci
```

```
npx expo start
```

Open the project in Expo Go, on a phone on the same Wi-Fi network as your computer, as
`npx expo start` explains.

While Expo serves the app from your computer, the app looks for the server on that computer, on
port 8787 (`app/src/config.ts`). So with `npm run dev` running in `server/`, the app finds its
server by itself. For another server, copy `app/.env.example` to `app/.env.local` and set
`EXPO_PUBLIC_API_BASE_URL`, and `EXPO_PUBLIC_API_KEY` when that server has a key.

Two limits of Expo Go:

- It cannot track in the background. The app sends its position only while it is open on the
  screen. A real run needs an installed build of the app ([route-manager.md](route-manager.md)).
- It runs one SDK at a time. If it says "Project is incompatible with this version of Expo Go",
  read "The app" in [AGENTS.md](../AGENTS.md).

## Run the tests

[CONTRIBUTING.md](../CONTRIBUTING.md) has the full list. The main ones:

| Where | Command |
| --- | --- |
| `server/` | `npm test` |
| `app/` | `npx jest` (never `npm test`) |
| the root folder | `node --test "tools/**/*.test.mjs"` |

The server's tests start servers on fixed local ports. Run one copy of them at a time.

## Next

- Put your server on the internet: [hosting.md](hosting.md).
- Set your own run: [settings.md](settings.md).
- Put the car's phones on the map: [phones.md](phones.md).
- Rehearse the day: [runbook.md](runbook.md).

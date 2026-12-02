# Cannonball Real Time Tracker Project

The Cannonball Real Time Tracker Project is a live trip tracker for a drive from New York to Los Angeles. Phones in the car
send their position to a server that the team runs itself, and a public web page shows the car
on a map with its pace, its next stop and its projected finish. The same server holds the
team's keys for paid data services, which the project's own phone app uses for a flight map and
driving aids.

See it in use: https://track.dumbideafactory.com/

The project's phone app is called Route Manager.

## Set up your team's tracker (no coding)

Not a programmer? [docs/start-here.md](docs/start-here.md) takes you through it step by step:
one button makes your server on Render, then a few copy-and-paste steps put your phones on the
map. An AI assistant can guide you through it: [docs/setup-with-ai.md](docs/setup-with-ai.md)
has a message to paste into one.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/dumbideafactory/dumb-idea-factory-public-repo)

Read step 1 of [docs/start-here.md](docs/start-here.md) before you press the button: Render
asks for a key you make first.

## What it is not

- **Ready for New York to Los Angeles, and for your own drive with one command.** The plan that
  ships has three routes from New York to Los Angeles (central, northern and southern). A team
  that starts or finishes elsewhere writes its start, finish and towns in a short file, and
  `server/scripts/team-route.mjs` draws its routes from OpenStreetMap
  ([docs/your-route.md](docs/your-route.md)). The operator's tools still tell times on Eastern
  and Pacific clocks, and the project's own app still measures to its own finish.
- **Not for several cars.** One server follows one car. A second car needs a second server.
- **Not a service.** You host the server yourself. Nobody runs one for you.
- **Not supported on the day.** Nobody is on call during your run. Rehearse before it.
- **Not finished on the phone side.** Building the project's own phone app for a new team has
  not been tested from start to finish in this release. The Android app has never been built.
  Two free GPS apps, OwnTracks and Traccar Client, can report instead, on iPhone and Android
  ([docs/phones.md](docs/phones.md)). The operator page makes a QR code that sets either one up.
  OwnTracks on an iPhone, set up by hand, has been tried against a server set up from these docs.
  Traccar Client, the setup links and QR codes, and every Android phone have been tried only by
  the tests.
- **Not affiliated** with any event, film or data provider ([DISCLAIMER.md](DISCLAIMER.md)).

## Try it in ten minutes

You need Git and Node.js 26.13.1, the version pinned in `server/package.json`. You need no keys
and no accounts.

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

```
npm run demo
```

The demo starts the real server on your computer, at `http://127.0.0.1:8787`. It needs no keys
of yours and no settings file: it makes its own keys for the session. It approves a made-up phone
and sends a simulated drive through the real upload route. The car leaves two minutes after the
start, and then the drive runs faster than real time: it takes about 20 minutes in all. The demo
prints two addresses, the public page and the operator page. Open them in a browser.

To see every state of the page without a server:

```
npm run demo:page
```

[docs/quick-start.md](docs/quick-start.md) says what to look at, and how to run the server and
the app while you work on them.

## Where to go next

The [documentation index](docs/README.md) lists everything. The usual order for a team:

| Step | Read |
| --- | --- |
| Set it all up without coding | [docs/start-here.md](docs/start-here.md) |
| Try it on your own computer | [docs/quick-start.md](docs/quick-start.md) |
| Put your server on the internet | [docs/hosting.md](docs/hosting.md) |
| Set your run: departure, route, plan time, stops, what the page shows | [docs/settings.md](docs/settings.md) |
| Put the car's phones on the map | [docs/phones.md](docs/phones.md) |
| Your own build of the phone app | [docs/phones.md, "The project's own app"](docs/phones.md#the-projects-own-app) |
| Show the page on your website | [docs/embedding.md](docs/embedding.md) |
| Your privacy notice, and how to delete the data afterwards | [docs/privacy.md](docs/privacy.md) |
| Run the day itself | [docs/runbook.md](docs/runbook.md) |
| Keys for the paid data services | [docs/providers.md](docs/providers.md) |

To learn how it works: [ARCHITECTURE.md](ARCHITECTURE.md) explains how it is built,
[docs/published.md](docs/published.md) what the tracker publishes, and
[docs/protocol.md](docs/protocol.md) how a phone reports.

## What is in the repository

| Folder | What it holds |
| --- | --- |
| `server/` | The server: Express and TypeScript, run with tsx. It is the live tracker: the phones' upload route, the operator's route and the public page. It is also a proxy for paid data services: it holds their keys, caches their answers and keeps to hourly caps. |
| `server/public/track/` | The public page and the operator page. Plain JavaScript, no build step. |
| `server/scripts/` | Command-line tools for the operator and for development. Each `.mjs` tool explains itself with `--help`. The one shell script, `update-plane-alert.sh`, has no help: as soon as it runs, it downloads new aircraft lists over the ones in `server/data/`. |
| `app/` | The phone app: Expo SDK 54, React Native, TypeScript. |
| `deploy/` | An example host setup, to copy. |
| `tools/` | Repository checks and the icon maker. |
| `docs/` | The documentation. |

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before your first pull request. It says how to set up,
how to run the tests, and the rules every change keeps. [AGENTS.md](AGENTS.md) has the same
rules with a map of the code, for people and coding agents alike.

Everyone who takes part follows the [Code of Conduct](CODE_OF_CONDUCT.md). Report a security
problem privately, as [SECURITY.md](SECURITY.md) says, never in a public issue.

## Licence and notices

The code is under the MIT licence: see [LICENSE](LICENSE).

Some files keep licences of their own, and [NOTICE.md](NOTICE.md) lists them with the credit
each one needs:

- the aircraft lists in `server/data/`, from plane-alert-db by the sdr-enthusiasts community,
  under the ODbL 1.0;
- the route lines of the plan, drawn from OpenStreetMap data, © OpenStreetMap contributors,
  under the ODbL 1.0;
- MapLibre GL JS, the map library of the page, under BSD-3-Clause;
- the QR Code generator library of the operator page, under MIT;
- two icons of the page, under MIT.

[DISCLAIMER.md](DISCLAIMER.md) matters as much. Drivers obey every traffic law, all the way.
Whoever runs a server is responsible for what its page shows, and for the consent of everyone
it shows.

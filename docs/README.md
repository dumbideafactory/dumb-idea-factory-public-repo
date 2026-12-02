# Documentation

**Not a programmer?** Start with [start-here.md](start-here.md): the whole setup, step by step,
with a button that makes your server. [setup-with-ai.md](setup-with-ai.md) has a message to paste
into an AI assistant, so that it can guide you.

These pages explain how to run a tracker of your own, and how it works. To work on the code,
start with the [quick start](quick-start.md): it runs a demo on your own computer in about ten
minutes. The demo needs no keys of yours: it makes its own for the session.

## Setting up a tracker

Read them in this order.

| Page | What it covers |
| --- | --- |
| [start-here.md](start-here.md) | The setup for a team, with no coding: the Deploy to Render button, the keys, the phones, the run's settings, run day. |
| [setup-with-ai.md](setup-with-ai.md) | A message to paste into an AI assistant, so it walks you through the setup. Keeping the keys out of the chat. |
| [quick-start.md](quick-start.md) | Needs a command line. From a fresh copy of the code to the demo on your own computer. What to look at. Running the server and the app while you work on them. |
| [hosting.md](hosting.md) | Your own server on Render, with a persistent disk: the keys, the health check, an address of the page's own, deploys, and what it costs. What any other host must give. |
| [your-route.md](your-route.md) | Only if you do not drive New York to Los Angeles: your own start, finish and routes, in a short file and one command, and a server made from your own fork. |
| [settings.md](settings.md) | Every setting of your run: the keys, the departure, route, plan time and stops, what the page shows, hosts and proxies. What happens when one is wrong. |
| [phones.md](phones.md) | Setting up the phones: OwnTracks, Traccar Client or Route Manager. A QR code from the operator page, or the settings by hand, Android phones included. What the operator does for the GPS apps. Approving a phone. |
| [route-manager.md](route-manager.md) | Route Manager, the crew app: what it does, why it is not in the App Store, what building it takes, and the build itself. |
| [embedding.md](embedding.md) | Putting the page on your website in a frame: the addresses, the sizes that work, the "Full screen" link, the CORS header, and what a host page must not do. |
| [runbook.md](runbook.md) | Run day: the weeks and days before, the day itself, and after. What can go wrong, each as symptom, cause and fix. |

## Reference

| Page | What it covers |
| --- | --- |
| [providers.md](providers.md) | The data services the server can use: their accounts, keys and terms, and how to delete what they left. |
| [published.md](published.md) | What the tracker publishes: every field of `feed.json`, `plan.json`, `path.json` and `/track/health`, and what keeps each one back. |
| [privacy.md](privacy.md) | What the code collects, where it goes and how long it stays. A privacy notice to adapt, how to delete the data, and answers for Apple's App Store privacy questions. A template, not legal advice. |
| [phones-reference.md](phones-reference.md) | The phones in detail: where each app sends and with which key, tests from a command line, and what a phone keeps when it cannot reach the server. |
| [protocol.md](protocol.md) | How a phone reports: the frozen upload format, the server's answers, and the doors for OwnTracks and Traccar Client. |
| [ARCHITECTURE.md](../ARCHITECTURE.md) | How the app, the proxy and the tracker are built, and why. |

## Elsewhere in the repository

| File | What it covers |
| --- | --- |
| [README.md](../README.md) | What the project is, and what it is not. |
| [CONTRIBUTING.md](../CONTRIBUTING.md) | How to set up, test and send a change, and the rules every change keeps. |
| [AGENTS.md](../AGENTS.md) | The same rules, with a map of the code, for people and coding agents alike. |
| [SECURITY.md](../SECURITY.md) | How to report a security problem privately. |
| [DISCLAIMER.md](../DISCLAIMER.md) | Obey the law. Whoever runs a server is responsible for what its page shows. |
| [NOTICE.md](../NOTICE.md) | The data and third-party files that keep licences of their own, and the credit each needs. |
| [`server/.env.example`](../server/.env.example) | The server's main settings, each with a note on what it does. |
| [`deploy/render.example.yaml`](../deploy/render.example.yaml) | The example host setup that [hosting.md](hosting.md) uses. |
| [`app/.env.example`](../app/.env.example) | The app's settings while you develop it. |
| [`app/credentials/README.md`](../app/credentials/README.md) | The key files that send builds to the App Store and Google Play. |

## The tools explain themselves

Every Node tool in `server/scripts/`, the files that end in `.mjs`, prints its own help. From the
repository's root folder:

```
node server/scripts/track-admin.mjs --help
```

The same works for `track-plan.mjs`, `track-preflight.mjs`, `track-watch.mjs`,
`replay-track.mjs`, `track-log.mjs`, `track-page-dev.mjs`, `route-geometry.mjs` and
`team-route.mjs`.
[quick-start.md](quick-start.md) says what each one is for.

The one shell script there, `update-plane-alert.sh`, has no help and takes no options. As soon as
it runs, it downloads new aircraft lists over the ones in `server/data/`
([providers.md](providers.md#the-aircraft-lists-plane-alert-db)).

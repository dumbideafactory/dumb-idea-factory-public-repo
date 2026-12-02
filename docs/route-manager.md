# Route Manager, the crew's phone app

Route Manager is the project's phone app, for the people in the car. **It is not in the App
Store.** A team that wants it builds it from this code, which takes someone who can work with a
command line, a paid Apple Developer membership, and the data accounts behind its features.

Most teams do not need it. The tracker and its public page work with two free GPS apps,
OwnTracks and Traccar Client, on iPhone or Android ([phones.md](phones.md)). That is the setup in
[start-here.md](start-here.md). Route Manager adds tools for the crew on top.

## What it does

- **Live aircraft around the car**, on a map and in a list, within a radius you set. Military,
  police, government and other notable aircraft are marked. Tap one for its altitude, speed and
  type, a photo where there is one, and its route and airline when it broadcasts a call sign.
- **Alerts** when a kind of aircraft you pick comes within the distance you set: a chime, a voice
  or both, with the app closed too.
- **The road ahead.** Set a destination to draw the driving route, with traffic, accidents, road
  work and weather reports along it. The app can read out the road conditions coming up.
- **Which route today.** The Routes panel builds three routes from New York to Los Angeles and
  ranks them on five things: police reports, accidents, road work, traffic and weather, for the
  time the car will pass each stretch. You choose the weighting: **Fastest time**, **Balanced**
  or **Police-weighted**. Each route says how sure the ranking is: Low, Med or High.
  [providers.md](providers.md#the-route-ranking) says what it needs.
- **Fuel** stations along the route, filtered to the brands you prefer.
- **The trip panel.** Press Start as you leave: it counts miles, time and average speed, keeps
  who is driving by first name, and shows an arrival time on each route.
- **The time and fuel planner.** From your average, tank size and fuel economy, it works out the
  fuel stops and the finish on each route, and marks the fastest.
- **Share live.** It sends the car's position to your server, screen off included. With no
  signal it keeps about 8 hours of positions and sends them when it can. Its switch hides the car
  from the public page, and the operator page shows the phone's health.

Let a passenger handle the phone: nobody should work the app while driving. Drivers obey every
traffic law, all the way ([DISCLAIMER.md](../DISCLAIMER.md)).

## Its crew tools know only New York to Los Angeles

The trip panel, the planner and the route ranking work on three routes from New York to Los
Angeles. The app measures the distance left to a fixed finish in Redondo Beach
(`app/src/config.ts`), and asks when you leave New York. A team with a route of its own
([your-route.md](your-route.md)) still gets a tracker that follows its route, and Share live
still works. The app's own trip numbers, routes and arrival times stay New York to Los Angeles.

## What building it takes

| What | Why |
| --- | --- |
| Someone comfortable with a command line, Git and Node.js | The app is built from a copy of this code ([quick-start.md](quick-start.md)). |
| An Apple Developer Program membership: $99 a year | TestFlight and internal builds both need one. See [No App Store release](#no-app-store-release). |
| An Expo account, free to start | EAS, Expo's service, builds the app and sends its updates. |
| `API_ACCESS_KEY` on your server | The app's key. The app is built with it, and the server's paid look-ups answer only to it. A server made with the Deploy to Render button has none: add it under **Environment** in Render, made the way start-here step 1 makes a key, and different from your other two keys ([hosting.md](hosting.md)). |
| The data accounts you want | Each feature needs its service's key on your server. Without a key, the app leaves that feature out ([providers.md](providers.md)). |
| An iPhone for each person who uses it | There is no Android build. |

### What has not been tested

- **The build path for a new team** has not been tested from start to finish in this release.
  That path runs from `app.json`, through the Expo project and its environments, to a build on
  a phone. Our own run used our own build.
- **Android has never been built.** It draws its map with Google Maps, which needs a key
  (`APP_ANDROID_MAPS_KEY`).

If you take this path, expect to fix things on the way, and tell the project what you found
([CONTRIBUTING.md](../CONTRIBUTING.md)).

### No App Store release

Apple's App Review Guidelines, rule 1.4.4, make a store release of an app like this one
unlikely. The rule is about physical harm: an app must never encourage reckless driving, such as
excessive speed. So teams put the app on their own phones in one of two ways:

- **TestFlight**, Apple's app for test builds. `eas submit` sends a `production` build to App
  Store Connect, and TestFlight installs it on the crew's phones.
- **An internal build**, from the `preview` profile. It installs only on phones registered with
  your Apple developer account.

Both need a paid Apple Developer Program membership.

## Build it, step by step

You build it with EAS, Expo's service that builds apps and sends them to the stores.

### 1. Give the app its identity

Copy the example in `app/`, then fill in your own values:

```
cp app/app.example.json app/app.json
```

`app/app.config.ts` reads the identity from `app.json`, or from settings in the environment. A
setting wins over `app.json`:

| In `app.json` | Setting | What it is |
| --- | --- | --- |
| `name` | `APP_NAME` | The app's name on the phone. |
| `slug` | `APP_SLUG` | The project's short name at Expo: letters, digits, `-` and `_`. |
| `scheme` | `APP_SCHEME` | The app's link scheme: small letters and digits, starting with a letter. |
| `ios.bundleIdentifier` | `APP_BUNDLE_ID` | The app's id on iOS, such as `com.yourteam.tracker`. |
| `android.package` | `APP_ANDROID_PACKAGE` | The app's id on Android. By default, the bundle id with `_` for `-`. |
| `extra.eas.projectId` | `APP_EAS_PROJECT_ID` | The Expo project. `eas init` writes it into `app.json`. |
| `owner` | `APP_EAS_OWNER` | The Expo account that owns the project. |
| | `APP_RUNTIME_VERSION_POLICY` | Which builds an update reaches: `fingerprint` (the default), `appVersion`, `nativeVersion` or `sdkVersion`. |
| | `APP_UPDATES_URL` | An update server of your own, instead of Expo's. |
| | `APP_ANDROID_MAPS_KEY` | The Google Maps key that Android needs. |

With neither, the app keeps the placeholders: the name Route Manager, the id
`com.example.routemanager`, and no over-the-air updates. An over-the-air update is new
JavaScript that reaches installed apps without a new build.

### 2. Make the Expo project

Install the EAS command, and sign in to your Expo account:

```
npm install -g eas-cli
```

```
eas login
```

Then, in `app/`:

```
eas init
```

`eas init` makes the Expo project and writes its id into `app.json`. With a project id, the app
takes its over-the-air updates from Expo's update service.

### 3. Tell the builds where your server is

A build gets two values from the EAS environment that its profile names (`app/eas.json`):

| Value | What it is |
| --- | --- |
| `EXPO_PUBLIC_API_BASE_URL` | Your server's address. On the internet it must start with `https://`, such as `https://tracker.example.org`. |
| `EXPO_PUBLIC_API_KEY` | The server's `API_ACCESS_KEY`. Or its `TRACK_INGEST_KEY`, for a build that only sends positions: its flight map will not load. |

Set them in each environment you build from. Builds on Expo's servers do not read `.env` files,
and `app/scripts/ota.js` leaves them out of updates on purpose (`app/.env.example`). Whatever
starts with `EXPO_PUBLIC_` is built into the app, where anyone who has it can read it. So it is
never a secret.

A build made without a server address says "This build has no server set up." and sends
nothing.

The profiles in `app/eas.json`:

| Profile | Who can install it | Update channel | EAS environment |
| --- | --- | --- | --- |
| `development` | Registered phones (a development build) | `development` | `development` |
| `preview` | Registered phones | `preview` | `preview` |
| `production` | TestFlight and the stores. The build number goes up by itself. | `production` | `production` |

### 4. Build, and send the build to TestFlight

An internal build:

```
eas build --platform ios --profile preview
```

A build for TestFlight:

```
eas build --platform ios --profile production
```

```
eas submit --platform ios --profile production
```

The first `eas submit` asks you to sign in to Apple. [app/credentials/README.md](../app/credentials/README.md)
explains the App Store Connect key, and how to keep one of your own.

### 5. Update the app without a new build

In `app/`:

```
node scripts/ota.js --message "what changed"
```

This publishes to the `production` channel. Put a channel's name first for another one, such as
`node scripts/ota.js preview --message "what changed"`. The script first checks that a build
exists that can take the update. `--check` checks and publishes nothing.

An update reaches only the builds with the same runtime version. Under the default policy, a
change to the app's native setup changes that version, and then needs a new build.
[AGENTS.md](../AGENTS.md), "The app", lists what counts as such a change.

### Developing with Expo Go

[quick-start.md](quick-start.md) runs the app in Expo Go, against a server on your own computer.
Expo Go cannot track in the background, so the app sends fixes only while it is open on the
screen. A real run needs an installed build.

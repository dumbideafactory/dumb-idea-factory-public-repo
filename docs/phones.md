# Phones

A phone in the car puts the car on the map: it sends its position to your server. A position
from GPS is called a fix. This page covers the three ways to send fixes, how the operator
approves a phone, and what a phone keeps when it cannot reach the server.

## Three ways

| | OwnTracks | Traccar Client | The project's own app |
| --- | --- | --- | --- |
| What it is | A free GPS app for iPhone and Android | A free GPS app for iPhone and Android | The app in `app/`, which you build yourself |
| Ready to use | Yes, from the app stores | Yes, from the app stores | No: see [The project's own app](#the-projects-own-app) |
| The key it sends | The upload key, as its password | The upload key, as the last part of its server address | The app's key, or the upload key, built into the app |
| Where it sends | `POST /api/track/owntracks` | `POST /api/track/traccar/<key>` | `POST /api/track/ingest` |
| Start and Stop buttons | No | No | Yes |
| Who drives | The operator sets it | The operator sets it | The crew picks the driver in the app |
| A switch that hides the car | No | No | Yes: Share live |
| Health in the operator's status | No | No | Yes: in front or in the background, location permission, queue, last fix |

The server turns what OwnTracks and Traccar Client send into the same upload as the app's
(`server/src/liveBridge.ts`). It then goes through the same checks, the same storage and the
same approval. The addresses these two apps send to are called the doors.
[protocol.md](protocol.md) describes the uploads, the doors and every answer in detail.

You can mix them: for example the app on one phone, and Traccar Client on a spare.

## Before you start: the upload key

OwnTracks and Traccar Client need the upload key, `TRACK_INGEST_KEY`, set on the server: 32 or
more letters and digits. Make one with `openssl rand -hex 32`. The doors take this key and no
other. Without it they answer 503, and the phones keep what they have.

Below, `YOUR-SERVER` stands for your server's address, such as `tracker.example.org`.
`THE-UPLOAD-KEY` stands for the value of `TRACK_INGEST_KEY`.

## Set up a phone from the operator page

The operator page (`/track/admin.html`) has a **Set up a phone** section. Pick the app and the
kind of phone, type the phone's name, paste the upload key, and press **Make the code**. It
shows:

- a QR code and a link that set the app up in one go;
- an **Open in the app** button, for when the operator page is open on that same phone;
- the steps to take on the phone, and the settings to type by hand if the code cannot be used.

The key stays on the page: it is not sent to the server, and not stored. The code and the link
hold it, so show them to the crew only, and press **Clear** after. Open the operator page at the
address the phones will use: a phone cannot reach `127.0.0.1` or `localhost`.

These links have not been tried on a real phone yet. If a step does not match what the phone
shows, type the settings by hand, as the sections below give them.

## OwnTracks

### Its settings

These are the app's connection settings, as `server/src/liveBridge.ts` gives them:

| Setting | Value |
| --- | --- |
| Mode | HTTP |
| URL | `https://YOUR-SERVER/api/track/owntracks` |
| Authentication | On, on an iPhone. Android has no such switch: it signs in whenever a user name and a password are set. |
| User name | A name of your own, different on every phone, such as `van-front`. Required: without one the server answers 401. |
| Password | `THE-UPLOAD-KEY` |
| Device ID | Anything, such as `phone`. Keep it once the phone is approved: a new name is a new phone. |
| Tracker ID | Any two letters |
| Encryption key | Empty. The server cannot read an encrypted message. |
| Monitoring | Move. The other modes go quiet while the car stands. |
| On an iPhone | `locatorInterval` 10 and `locatorDisplacement` 500, in the iPhone's Settings, under OwnTracks: a position every 10 seconds. |
| On Android | Nothing more: Move mode asks for a fix every 10 seconds (`moveModeLocatorInterval` 10, its default). |

Put the user name and the password in the app's own fields, not in the URL.

Type the URL rather than paste it. A pasted address can carry a character you cannot see, and
OwnTracks for iOS then fails with "kCFErrorDomainCFNetwork error 2" before it reaches the server.
Until the operator approves the phone, the server answers 503 and the app tries again: that is
expected (see the answers at the end of this page).

### Why the key is the password

OwnTracks signs in to an HTTP server with a user name and a password, which it sends with every
request (HTTP Basic authentication). The server takes the upload key as the password. The user
name tells the phones apart, so each phone needs its own.

### All the settings in one link

The operator page makes this link for you. To make it by hand, save this as `phone.otrc`, with
your own values:

```
{"_type":"configuration","mode":3,"url":"https://YOUR-SERVER/api/track/owntracks","auth":true,
 "username":"van-front","password":"THE-UPLOAD-KEY","deviceId":"phone","tid":"VF",
 "monitoring":2,"moveModeLocatorInterval":10,"locatorInterval":10,"locatorDisplacement":500,
 "pegLocatorFastestIntervalToInterval":true}
```

Then make the link. The `sed` writes `+`, `/` and `=` as their `%` codes: OwnTracks for Android
reads a `+` in the link as a space, and a key with a `~` in it can put a `+` in the Base64.

```
echo "owntracks:///config?inline=$(openssl enc -a -A -in phone.otrc | sed -e 's/+/%2B/g' -e 's|/|%2F|g' -e 's/=/%3D/g')"
```

Open the link on the phone. The link holds the key: send it to the crew only.

On Android, OwnTracks 2.6.0 and later loads no settings from a link or a file until you switch
that on, in OwnTracks, Settings, Advanced. The link cannot switch it on.

### Try it without a phone

```
curl -i -u van-front:THE-UPLOAD-KEY -H 'X-Limit-D: phone' \
  -d '{"_type":"location","lat":40.7128,"lon":-74.006,"tst":'$(date +%s)',"acc":8,"tid":"VF"}' \
  https://YOUR-SERVER/api/track/owntracks
```

The `X-Track-Result` header of the answer says what became of the message:

| Value | Meaning |
| --- | --- |
| `stored` | The server kept it. |
| `heard` | Nothing new, so nothing was written. The phone is alive. |
| `unapproved` | The phone is not approved yet. Nothing was kept. |
| `ignored` | Nothing could be made of it. |

## Traccar Client

### Its settings

These are the app's settings, as `server/src/liveBridge.ts` gives them:

| Setting | Value |
| --- | --- |
| Server URL | `https://YOUR-SERVER/api/track/traccar/THE-UPLOAD-KEY` |
| Device identifier | The number the app made, or a name of your own, such as `van-rear`. Keep it once the phone is approved: a new one is a new phone. |
| Location accuracy | Highest |
| Interval (seconds) | 10 |
| Distance (meters) | 0 |
| Advanced settings: Stop detection | Off. With it on, the app goes quiet while the car stands. |
| Advanced settings: Offline buffering | On, as it comes |
| Advanced settings: Wake lock | On, on Android: positions keep coming with the screen off |
| Continuous tracking | On, on the main screen |

Or set it all with one QR code, which the app's own scanner reads (Settings, the QR symbol).
The operator page draws it ([Set up a phone from the operator page](#set-up-a-phone-from-the-operator-page)).
To make it yourself, make the code from this address:

```
https://YOUR-SERVER/api/track/traccar/THE-UPLOAD-KEY?id=van-rear&accuracy=highest&interval=10&distance=0&angle=0&heartbeat=0&stop_detection=false&buffer=true&wakelock=true
```

Scan it with the app's own scanner, never the phone's camera: the camera would open the address,
key and all, in a browser. The scanner makes the name in it, `van-rear`, the phone's device
identifier. The address holds the key: make the code on the operator page or with a tool on your
own computer, never on a website, and show it to the crew only.

### Why the key is in the address

Traccar Client can carry the key only in its server address: the last part of the address is
the only place it has for one. This has three effects:

- The key appears in the hosting company's request log, and on the app's main screen.
- It opens uploads and nothing else, so that is all it can give away.
- If it gets out, make a new one. The server makes each door phone's id with the key, so every
  phone on OwnTracks or Traccar Client is then a new phone, to be approved again.

For the same reason, use letters and digits only in the upload key.

### Try it without a phone

```
curl -i -d "id=van-rear&lat=40.7128&lon=-74.006&timestamp=$(date +%s)&accuracy=8" \
  https://YOUR-SERVER/api/track/traccar/THE-UPLOAD-KEY
```

The `X-Track-Result` header says what became of it, as for OwnTracks.

## On every phone with OwnTracks or Traccar Client

On an iPhone:

- Location: "Always", with Precise Location on.
- Background App Refresh on for the app, and Low Power Mode off.
- The phone on a charger.

On an Android phone:

- Location: "Allow all the time", with "Use precise location" on. Android offers "Allow all the
  time" only on the app's own settings page: Settings, Apps, the app, Permissions, Location.
- Notifications allowed: the app shows one while it tracks. Traccar Client may also ask for
  physical activity: allow it.
- Battery use "Unrestricted" for the app: Settings, Apps, the app, Battery.
- The app on none of the phone maker's sleep lists. On a Samsung, add it to "Never sleeping
  apps". On a Xiaomi, turn Autostart on and set its battery saver to "No restrictions". On a
  OnePlus, set it to "Don't optimize". A system update can set these back: check them again
  before the run.
- Data Saver off, or the app allowed to use data while it is on.
- The phone on a charger.

## Android phones

Not yet tried on a real Android phone. The two apps' Android versions send what the server's
doors expect, as their source code shows and the tests check (`server/src/liveBridge.test.ts`),
but nobody has yet put a car on the map with one. Try it in a rehearsal before the day
([runbook.md](runbook.md)).

Which app: Traccar Client. It reads its setup from a QR code with its own scanner, has no switch
to find first, runs a location service made for tracking, can keep the phone awake, and keeps
positions while there is no network. OwnTracks works too, after the step at the end of
[All the settings in one link](#all-the-settings-in-one-link). The project's own app has no
Android build ([The project's own app](#the-projects-own-app)).

Pausing from the car: these apps have no Share live switch. Ask the operator to press **Hide**, or
stop tracking on the phone: in Traccar Client, tracking off on its main screen; in OwnTracks,
Quiet or Manual mode. A phone that stops tracking sends nothing: the page shows where the car was
last seen, and after a while that the signal is lost.

A phone approved late: inside the public window the server tells a phone that is not approved to
keep its positions (503), and both apps send them again by themselves. Traccar Client tries again
after 5 seconds and then less often, up to every 5 minutes; OwnTracks for Android doubles its wait,
up to every 2 minutes. So positions can take that long to appear after the approval. Outside the
window they are let go.

On Android, changing OwnTracks' URL or user name later throws away the positions not yet sent,
and makes a new phone for the server. Set them once.

## What the operator does for these two apps

OwnTracks and Traccar Client report around the clock. They have no Start or Stop button, no
choice of driver and no Share live switch, and they send no health report. So the operator does
what the crew would do in the project's app:

| Task | On the operator page | On the command line |
| --- | --- | --- |
| Approve the phone | **Approve**, under Phones | `node server/scripts/track-admin.mjs approve <full id>` |
| Hold the start back | **Set start**, with the planned time, before the public window opens | `node server/scripts/track-admin.mjs set start=<time>` |
| Start the run | **Start now**, as the car leaves | `node server/scripts/track-admin.mjs set start=now` |
| Name the driver | **Set driver**, at every change. The new driver's stretch begins when you press it. | `node server/scripts/track-admin.mjs set driver=Joe` |
| Hide the car | **Hide**, at the top. **Show** brings it back. | `node server/scripts/track-admin.mjs hide`, then `show` |

Why hold the start back: with no start set, the page goes live as soon as the primary phone is
seen at the start in the public window. That can be hours early, if the car waits there. The public window is the time the page follows a run: from 3 hours before the planned
departure to 72 hours after it ([settings.md](settings.md)).

The finish needs no press. The server finds it when the car reaches the finish. The operator can
set it by hand on the operator page, under Finish.

The operator's tools judge these phones by their last position, because they send no health
report and have no Start button. [runbook.md](runbook.md) takes the operator through the day.

## The project's own app

The app in `app/` does more than the two GPS apps:

- The crew presses Start and Stop, and taps who is at the wheel, in the app's Cannonball panel
  (in the menu, under Cannonball).
- Its Share live switch hides the car. While it is off on any approved phone, the public page
  pauses.
- It reports its health, which the operator's status shows.
- It keeps about eight hours of fixes when it cannot reach the server.
- It shows a flight map and driving aids, with the data services of the server
  ([providers.md](providers.md)).

You build it yourself, with EAS, Expo's service that builds apps and sends them to the stores.

### What has not been tested

- **The build path for a new team** has not been tested from start to finish in this release.
  That path runs from `app.json`, through the Expo project and its environments, to a build on
  a phone.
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

## Approving a phone

The server keeps the fixes of approved phones only. The operator approves each phone that rides
in the car, once, after its first report.

1. **Find the phone.** Every phone that has reported is listed under Phones on the operator page,
   and under Devices in `node server/scripts/track-admin.mjs status`. Each has a short code and a
   full id.
   - The project's app shows its code in the Cannonball panel ("Device code 1A2B3C"), and under
     Share live: "Waiting for approval — code 1A2B3C".
   - A phone on OwnTracks or Traccar Client has an id that starts with `ot-` or `tc-`, then its
     own name: `ot-van-front-phone-…` or `tc-van-rear-…`.
2. **Approve it**, with **Approve** on the operator page, or with the full id from the status:

   ```
   node server/scripts/track-admin.mjs approve <full id>
   ```

3. **Choose the primary phone.** The first phone you approve becomes the primary. The run
   follows it first: its Start press decides the start, and its fixes come first. Another
   approved phone stands in when the primary has no good fix. Make another phone the primary
   with **Make primary**, or with `track-admin.mjs primary <full id>`.

Approve only phones that ride in the car. While Share live is off on any approved phone, the
public page pauses. Unapprove a phone that stays behind.

A new id is a new phone, to be approved again. A phone gets a new id when:

- the app is installed afresh;
- an OwnTracks phone gets another user name or device ID;
- a Traccar Client phone gets another device identifier;
- the upload key changes (every phone on OwnTracks or Traccar Client).

The server lists up to 20 phones that are not approved. When the list is full, a phone that has
been silent for an hour gives up its place. `forget <id>` takes one phone off the list, and
`forget-pending` takes them all.

What the project's app says under Share live (`app/src/components/CannonballPanel.tsx`):

| The app says | Meaning |
| --- | --- |
| Waiting for approval — code 1A2B3C | The phone is not approved yet. It keeps its fixes. |
| Armed — goes live at the garage | Approved. No run is on the page yet. |
| Live on site — sent 8 s ago | The car is on the public page. |
| Hidden | The operator, or a Share live switch, hides the car. |
| Finished | The run has finished. |
| Live map off on server | The operator has switched the tracker off. |
| Not sending — 12 queued, retrying | Uploads fail. The phone keeps the fixes and tries again. |

## What a phone keeps when it cannot reach the server

The server answers "ok" to a batch of fixes only after it is on the disk, and a phone deletes
only what the server has acknowledged. When the server cannot take a batch now, it answers 503
or 429, and the phone keeps the batch. That happens when a deployed server has no key, the
tracker is switched off in the settings or not configured, the disk cannot be written, or the
server is busy. While the operator has switched the tracker off (`track-admin.mjs disable`), the
server answers the app with 200 but acknowledges nothing, so the app keeps its fixes then too.

### The project's app

`app/src/cannonballUplink.ts` holds these rules:

- With Share live on and a run under way (after Start), it keeps its fixes in a queue, saved in
  the phone's storage. The queue survives the app being closed.
- The queue holds up to 6,000 fixes: about eight hours at one fix every 5 seconds. When it is
  full, the app keeps every second fix of the older half, to make room.
- It leaves out fixes less accurate than 100 metres.
- It sends up to 300 fixes in one upload, oldest first. It also keeps its Start, Stop and driver
  presses until the server confirms them.
- It keeps a batch whatever the answer, except 400: a 401, 404, 429, any 5xx, a timeout or no
  network at all. It tries again after 10, 20 and 40 seconds, then every 60 seconds. After a 413
  it sends half as many fixes at a time.
- After a 400 it drops that batch: the server has read it and will never take it.
- A phone that is not approved yet keeps its fixes, and sends only heartbeats: short messages that
  say it is alive.
- Switching Share live off drops the fixes not sent yet. The app sends the hide at once, and
  tries again for six hours until the server takes it.

### OwnTracks and Traccar Client

These apps keep what they could not send by themselves. In Traccar Client, that is Offline
buffering. How much each app holds is up to that app. Neither reads the `Retry-After` header:
Traccar Client waits 5 seconds and then longer, up to 5 minutes, between tries, and OwnTracks for
Android doubles its wait up to 2 minutes.

The doors answer in a way these apps understand (`server/src/liveHttp.ts`):

- **200** to every message the server has read, even one it could not use. Traccar Client and
  OwnTracks for Android send the same message again and again until they get a 2xx answer.
- **503** to a message the phone must keep. That is when the disk cannot be written, the
  tracker is off, or the server is busy. It is also when a phone that is not approved yet
  reports while the public window is open. OwnTracks for iOS keeps a message after a 5xx answer,
  and deletes it after any 4xx.
- **401** to a wrong key. Never 400, 413 or 429.

Outside the public window, nothing a phone that is not approved sends is kept, and the server
tells the phone to let it go. These apps report around the clock: they would otherwise hold days
of positions for a phone that may never be approved.

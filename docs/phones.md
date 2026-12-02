# Phones

A phone in the car puts the car on the map: it sends its position to your server. This page
sets up the phones, and says what the operator does for them on the day. The technical detail
(the addresses, tests from a command line, and what a phone keeps without signal) is in
[phones-reference.md](phones-reference.md).

## Which app

| | OwnTracks | Traccar Client | Route Manager |
| --- | --- | --- | --- |
| What it is | A free GPS app | A free GPS app | The project's own crew app |
| Phones | iPhone and Android | iPhone and Android | iPhone only |
| Where to get it | The App Store or Google Play | The App Store or Google Play | Not in the App Store: your team builds it ([route-manager.md](route-manager.md)) |
| Start and Stop buttons | No: the operator sets the start | No: the operator sets the start | Yes |
| Who picks the driver | The operator | The operator | The crew, in the app |
| A switch that hides the car | No: the operator presses Hide | No: the operator presses Hide | Yes: Share live |
| Its health on the operator page | No | No | Yes |
| Tried with a real phone | Yes, on an iPhone, set up by hand | Not yet | Yes, our own build on our own run |

You can mix them: for example Route Manager on one phone, and Traccar Client on a spare. On
Android, use Traccar Client (see [Android phones](#android-phones)).

## Before you start: the upload key

OwnTracks and Traccar Client send the upload key, `TRACK_INGEST_KEY`, with every position. You
made it in step 1 of [start-here.md](start-here.md) and gave it to Render. It is 32 or more
letters and digits. Use letters and digits only: Traccar Client carries the key in an address.

Below, `YOUR-SERVER` stands for your server's address, such as `tracker.example.org`, and
`THE-UPLOAD-KEY` for the upload key.

## Set up a phone from the operator page

The operator page (`/track/admin.html`) has a **Set up a phone** section. Pick the app and the
kind of phone, type the phone's name, paste the upload key, and press **Make the code**. It
shows:

- a QR code and a link that set the app up in one go;
- an **Open in the app** button, for when the operator page is open on that same phone;
- the steps to take on the phone, and the settings to type by hand if the code cannot be used.

Scan the code the way the page says:

- **OwnTracks:** with the phone's camera, then open the link in OwnTracks. On Android, first
  switch on loading a configuration from a link or a file, in OwnTracks, Settings, Advanced.
- **Traccar Client:** with the scanner in Traccar Client's own settings (the QR symbol), **never
  the phone's camera**. The camera would open the address, upload key and all, in a browser.

The key stays on the page: it is not sent to the server, and not stored. The code and the link
hold it, so show them to the crew only, and press **Clear** after. Open the operator page at the
address the phones will use: a phone cannot reach `127.0.0.1` or `localhost`.

These codes and links have not been tried on a real phone yet. If a step does not match what the
phone shows, type the settings by hand, as the next sections give them.

## OwnTracks

These are the app's connection settings:

| Setting | Value |
| --- | --- |
| Mode | HTTP |
| URL | `https://YOUR-SERVER/api/track/owntracks` |
| Authentication | On, on an iPhone. Android has no such switch: it signs in whenever a user name and a password are set. |
| User name | A name of your own, different on every phone, such as `van-front`. Required: without one the server turns the phone away. |
| Password | `THE-UPLOAD-KEY` |
| Device ID | Anything, such as `phone`. Keep it once the phone is approved: a new name is a new phone. |
| Tracker ID | Any two letters |
| Encryption key | Empty. The server cannot read an encrypted message. |
| Monitoring | Move. The other modes go quiet while the car stands. |
| On an iPhone | `locatorInterval` 10 and `locatorDisplacement` 500, in the iPhone's Settings app, under OwnTracks: a position every 10 seconds. The code from the operator page sets these for you. |
| On Android | Nothing more: Move mode asks for a position every 10 seconds by default. |

Put the user name and the password in the app's own fields, not in the URL.

Type the URL rather than paste it. A pasted address can carry a character you cannot see, and
OwnTracks for iOS then fails with "kCFErrorDomainCFNetwork error 2" before it reaches the server.

Until the operator approves the phone, the app may show an error and try again. That is expected.

On Android, changing the URL or the user name later throws away the positions not yet sent, and
makes a new phone for the server. Set them once.

## Traccar Client

These are the app's settings:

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

The code from the operator page sets all of these. Scan it with the scanner in Traccar Client's
settings, never with the phone's camera.

Traccar Client carries the upload key in its server address, so the key shows on the app's main
screen. It opens uploads and nothing else. If it gets out, make a new one: every phone on
OwnTracks or Traccar Client then has to be set up and approved again.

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

## Test a phone without signal

Both apps keep the positions they could not send, and send them later. How much each one keeps is
up to the app. Try it in a rehearsal: drive with the phone in airplane mode for half an hour, then
switch airplane mode off. On the preview link, the gap should fill in within a few minutes.

## Android phones

Not yet tried on a real Android phone. The two apps' Android versions send what the server
expects, as their source code shows and the tests check, but nobody has yet put a car on the map
with one. Try it in a rehearsal before the day ([runbook.md](runbook.md)).

Which app: Traccar Client. It reads its setup from a QR code with its own scanner, has no switch
to find first, runs a location service made for tracking, can keep the phone awake, and keeps
positions while there is no network. OwnTracks works too, once loading a configuration is
switched on in its Settings, Advanced. Route Manager has no Android build.

Pausing from the car: these apps have no Share live switch. Ask the operator to press **Hide**, or
stop tracking on the phone: in Traccar Client, tracking off on its main screen; in OwnTracks,
Quiet or Manual mode. A phone that stops tracking sends nothing: the page shows where the car was
last seen, and after a while that the signal is lost.

A phone approved during the public window sends the positions it kept by itself, but it can take
up to 5 minutes for them to appear.

## What the operator does for these two apps

OwnTracks and Traccar Client report around the clock. They have no Start or Stop button, no
choice of driver and no Share live switch, and they send no health report. So the operator does
what the crew would do in Route Manager. Everything here is on the operator page; the command
line is an extra.

| Task | On the operator page | On the command line, if you use it |
| --- | --- | --- |
| Approve the phone | **Approve**, under Phones | `node server/scripts/track-admin.mjs approve <full id>` |
| Hold the start back | **Set start**, with the planned time, before the public window opens | `node server/scripts/track-admin.mjs set start=<time>` |
| Start the run | **Start now**, as the car leaves | `node server/scripts/track-admin.mjs set start=now` |
| Name the driver | **Set driver**, at every change. The new driver's stretch begins when you press it. | `node server/scripts/track-admin.mjs set driver=Joe` |
| Hide the car | **Hide**, at the top. **Show** brings it back. | `node server/scripts/track-admin.mjs hide`, then `show` |

Why hold the start back: with no start set, the page goes live as soon as the primary phone is
seen at the start in the public window. That can be hours early, if the car waits there. The
public window is the time the page follows a run: from 3 hours before the planned departure to
72 hours after it ([settings.md](settings.md)).

The finish needs no press. The server finds it when the car reaches the finish. The operator can
set it by hand on the operator page, under Finish.

The operator's tools judge these phones by their last position, because they send no health
report and have no Start button. [runbook.md](runbook.md) takes the operator through the day.

## Approving a phone

The server keeps the positions of approved phones only. The operator approves each phone that
rides in the car, once, after its first report.

1. **Find the phone.** Every phone that has reported is listed under Phones on the operator page,
   and under Devices in `node server/scripts/track-admin.mjs status`. Each has a short code and a
   full id.
   - Route Manager shows its code in the Cannonball panel ("Device code 1A2B3C"), and under
     Share live: "Waiting for approval — code 1A2B3C".
   - A phone on OwnTracks or Traccar Client has an id that starts with `ot-` or `tc-`, then its
     own name: `ot-van-front-phone-…` or `tc-van-rear-…`.
2. **Approve it**, with **Approve** on the operator page, or with the full id from the status:

   ```
   node server/scripts/track-admin.mjs approve <full id>
   ```

3. **Choose the primary phone.** The first phone you approve becomes the primary. The run
   follows it first: its Start press decides the start, and its positions come first. Another
   approved phone stands in when the primary has no good fix (a position from GPS). Make another
   phone the primary with **Make primary**, or with `track-admin.mjs primary <full id>`.

Approve only phones that ride in the car. While Share live is off on any approved phone, the
public page pauses. Unapprove a phone that stays behind.

A new id is a new phone, to be approved again. A phone gets a new id when:

- Route Manager is installed afresh;
- an OwnTracks phone gets another user name or device ID;
- a Traccar Client phone gets another device identifier;
- the upload key changes (every phone on OwnTracks or Traccar Client).

Up to 20 phones can wait for approval. The operator page lists them, and a phone silent for an
hour gives up its place when the list is full.

## What Route Manager says under Share live

What the app shows (`app/src/components/CannonballPanel.tsx`):

| The app says | Meaning |
| --- | --- |
| Waiting for approval — code 1A2B3C | The phone is not approved yet. It keeps its positions. |
| Armed — goes live at the garage | Approved. No run is on the page yet. |
| Live on site — sent 8 s ago | The car is on the public page. |
| Hidden | The operator, or a Share live switch, hides the car. |
| Finished | The run has finished. |
| Live map off on server | The operator has switched the tracker off. |
| Not sending — 12 queued, retrying | Uploads fail. The phone keeps its positions and tries again. |

Building Route Manager, and what it needs, is in [route-manager.md](route-manager.md).

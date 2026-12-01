# Privacy

**This page is a template, not legal advice.** It says what the code in this repository collects,
where it goes and how long it stays. It gives a privacy notice that a team can adapt for its own
deployment, and answers for Apple's App Store privacy questions. The law that applies to your team,
your crew and your viewers may ask for more. Where it matters, ask a lawyer.

Whoever runs a server is responsible for what it collects and what its page shows. That includes
the consent of everyone whose position or name appears on the page: the drivers, the passengers,
anyone else in the car. Ask each of them first. Take them off the page when they ask
([DISCLAIMER.md](../DISCLAIMER.md)).

The page has four parts:

1. [What the code collects](#1-what-the-code-collects): the facts, for the team.
2. [A privacy notice to adapt](#2-a-privacy-notice-to-adapt): a template for your app and your page.
3. [How to delete](#3-how-to-delete): the commands and the files.
4. [Apple's App Store privacy questions](#4-apples-app-store-privacy-questions): suggested answers.

## 1. What the code collects

This is what the code does as it is in this repository. A team that changes it, adds a package to
the app, or sets up its host in another way must check this list again.

| Data | Where it comes from | Where it goes | Where it is kept | How long | Public? |
| --- | --- | --- | --- | --- | --- |
| The phone's position, for the map | The app, every 15 s while it is open, and in the background after the phone moves | The team's server, and from there the data providers (a point and a radius, a box, a route line) | In the server's memory only, rounded to about 1 km for aircraft | Seconds to 30 minutes | No |
| The car's fixes during a run | The app with Share live on and a run going, or OwnTracks or Traccar Client | The team's server | `DATA_DIR/track/fixes.ndjson`; after a reset, `fixes-<time>.ndjson` | Until someone deletes the files | On the public page, inside the public window, from the start to the finish, unless hidden |
| The device id | Made at random by each install of the app; made from the phone's name for OwnTracks and Traccar Client | With every upload | Every line of the log, and `state.json` | Until deleted | Never |
| The phone's health and app version | The app, with every upload | The team's server | The log, and the latest in `state.json` | Until deleted | Never |
| Trip events: Start, Stop, Reset, driver changes, with their times | The app | The team's server | The log | Until deleted | The start, the finish, and who drove which stretch |
| Drivers' first names | Typed by the crew; only the first word leaves the phone, never one with a digit | The team's server | The log, and the latest in `state.json` | Until deleted | Yes, during and after the run |
| The roster of drivers | Typed by the crew; a phone number too, in a build with the optional contacts lookup | Nowhere | The phone | Until a driver is removed from it, or the app is deleted; a reset keeps it | No |
| The phone's contacts | Only in a build with the optional contacts lookup | Nowhere: read on the phone | Not kept | | No |
| The activity log | The app | Nowhere, unless a user taps **Share log** | The phone, about 50 MB at most, oldest days deleted first; positions only while Share live is on | Until the app is deleted | No |
| Saved routes: a name, the points chosen, the line | The app | The team's server, and Apple Maps for the line | `DATA_DIR/saved-routes.json` | Until the route is deleted | No, but anyone with the app's key can read them |
| A finished run on a saved route: time, miles, departure | The app, at the end of a run | The team's server | `DATA_DIR/route-trip-proxy.json`, up to 5,000 rows | Until deleted | No |
| Search words for a destination | The app | The team's server, then Apple Maps | In the server's memory for 60 seconds; recent destinations on the phone | | No |
| Network addresses of callers | Every request | The team's server | In memory, for the rate limits | About a minute | No |
| Phones that are not approved | The app, OwnTracks or Traccar Client | The team's server | `state.json`: the id, first and last seen, app version, last run and driver, last health. No position. | Until approved or forgotten; a full list of 20 gives up a phone silent for an hour | Never |
| The operator's exports | `track-admin.mjs export` | The operator's computer | Wherever the operator keeps them | Until the operator deletes them | No |
| The watcher's files | `track-watch.mjs --log` and `--archive` | The operator's computer | Copies of the feed and the path every 10 minutes | Until the operator deletes them | No |

What else to know:

- **Nothing on the server deletes the run by itself.** The log, the logs set aside by a reset, and
  `state.json` stay until someone deletes them.
- **The public page sets no cookie.** It keeps one time in the viewer's browser for the length of
  the visit, so that it does not reload itself too often. The viewer's browser loads the base map
  from OpenFreeMap.
- **The server's own log** is kept by the host. The tracker's lines in it hold no positions and name
  phones by their six-character code only.
- **The host's request log** is the host's. It may keep each request's address. The app's requests
  for aircraft carry the phone's position in their address, and Traccar Client's address carries
  the upload key. Check what your host keeps, and for how long.
- **Data providers** receive what the server sends them to answer a request: see
  [providers.md](providers.md). What they keep is under their terms.
- **The map in the app** is drawn by Apple Maps on an iPhone and by Google Maps on Android.
  **Aircraft photos** load from Planespotters.net. **Over-the-air updates** come from the update
  service named in the build, if one is named. Each of them sees the phone's network address.
- **The app has no analytics, no advertising and no crash reporting.**

What the public page shows, field by field, is in [published.md](published.md).

## 2. A privacy notice to adapt

Copy the text below into a page of your own. Replace everything in square brackets. Remove what
does not apply to your deployment, and add what you changed. Publish it where your app's store
listing and your tracker page can link to it.

---

### Privacy notice for [App name] and the live tracker at [track.example.org]

Last changed: [date].

**Who we are.** [Team name] runs the [App name] app and the live tracker at
[https://track.example.org]. You can reach us at [privacy@example.org].

**What this notice covers.** The [App name] app, our server at [server.example.org], and the
public tracker page at [https://track.example.org].

#### What we collect from the phones in our car

During our run, the phones in our car send their positions to our server. This happens only while
"Share live" is on and a run is going.

- **Positions:** the time, place, speed, heading and accuracy of each GPS reading.
- **A device id:** a random code made by each install of the app. It tells our phones apart. It is
  never shown in public.
- **The phone's state:** whether the app is in front, how many positions wait to be sent, the
  location permission, whether the screen is kept on, and the app's version. Only the person who
  runs our tracker sees it.
- **Trip events:** when Start, Stop or Reset was pressed, and when the driver changed.
- **The driver's first name.** The app sends the first word of the name only, and never a name
  with a digit in it.

#### What we collect from anyone who uses the app

- **Your position**, to show aircraft, road reports and fuel stations near you. Our server passes
  it on to the data providers that answer these questions [list the ones you use: ADS-B Exchange,
  Apple Maps, TomTom, HERE, Visual Crossing, Google Maps Platform, FlightAware]. Our server keeps it
  only in memory, for minutes at most.
- **What you search for**, to find a destination. Our server passes it to Apple Maps and keeps it
  for a minute at most.
- **Routes you save:** their names, the points you chose and their lines. We keep them until you
  delete them.
- **The time and miles of a finished run on a saved route**, to improve our time estimates.

We do not collect your contacts. [If you build in the contacts lookup: The app can look up a
driver's name in your contacts, with your permission. Your contacts stay on your phone.]

The app writes an activity log on your phone. It leaves your phone only if you share it yourself.

We use no analytics, no advertising and no crash reporting.

#### What the public sees, and when

Anyone with the address of our tracker page can see:

- the start and the finish of our drive, and the routes we may take, at all times;
- [the planned departure, with a countdown;] [remove if TRACK_SHOW_DEPARTURE is not true]
- from the moment our car starts until it finishes: where it is, the path it has driven, how far it
  has come, the projected finish, a town near it, and the first name of the driver of each stretch;
- [the planned stops, by name and mile;] [say when, from TRACK_SHOW_STOPS]
- [the current speed;] [remove unless shown]
- after the finish: each driver's time at the wheel, average speed, and the rank of their top
  speed. The top speeds themselves are never shown.

The page shows a run only between [3 hours before our planned departure] and [72 hours after it].
It shows nothing while anyone in the car has switched "Share live" off, or while we hide it.
[It runs [N] minutes behind the car.]

#### Who else receives data

- **Our host**, [host name], runs our server in [country]. It may keep a log of requests.
- **The data providers** named above receive what our server sends them to answer a question. They
  keep it under their own terms.
- **Apple Maps** (iPhone) or **Google Maps** (Android) draw the map in the app.
  **Planespotters.net** serves aircraft photos. **OpenFreeMap** serves the map on our tracker page.
  [**Expo** serves the app's updates.] Each of them sees your network address.

We do not sell data, and we do not share it for advertising.

#### How long we keep it

- The positions and events of our run: [until DATE / for N months after the run]. Then we delete
  them.
- The list of our phones and our settings: as long as we run the tracker.
- Saved routes: until you delete them.
- Positions sent for the map and searches: minutes, in our server's memory.
- Our host's request log: [as long as the host keeps it].

#### Your choices

- **Location:** the app asks for your location. You can say no, or allow it only while the app is
  open. Then it cannot follow a run with the screen off.
- **Share live:** nothing of a run leaves your phone unless Share live is on. Switching it off
  hides the car from the public page at once.
- **Deletion:** write to [privacy@example.org] to have your position data or your name removed. We
  answer within [N] days.
- **On your phone:** deleting the app deletes everything it kept there.

#### Changes

We change this notice when our tracker changes. The date at the top says when.

---

## 3. How to delete

Run the commands from the root of the checkout, on the operator's computer
([runbook.md](runbook.md) says how to set it up).

**Take the run off the public page.** Any one of these. None of them deletes anything.

- Hide it. `show` brings it back.

  ```
  node server/scripts/track-admin.mjs hide
  ```

- Set the stored fixes aside, which empties the page. The log stays on the server as
  `fixes-<time>.ndjson`.

  ```
  node server/scripts/track-admin.mjs reset force=true confirm=ARCHIVE
  ```

- Switch the tracker off. `enable` switches it on again.

  ```
  node server/scripts/track-admin.mjs disable
  ```

**Keep a copy first**, if you need one:

```
node server/scripts/track-admin.mjs export --archived
```

**Delete the run from the server.**

1. Stop the server.
2. On the host's disk, delete `DATA_DIR/track/fixes.ndjson` and every
   `DATA_DIR/track/fixes-*.ndjson`.
3. To delete the list of phones, their last driver and health, and the operator's settings as well,
   delete `DATA_DIR/track/state.json`. Every phone then has to be approved again.
4. Start the server.

**Remove one phone, or one person.**

- A phone that is not approved: `node server/scripts/track-admin.mjs forget <full id>`. All of
  them: `forget-pending`. Nothing such a phone sent was stored.
- An approved phone: `unapprove <full id>`, then `forget <full id>`. Its positions stay in the log.
  To remove them, stop the server, delete the lines of the log files that name its id in `"dev"`,
  and start the server again. The server works the run out again from what is left.
- A driver's name: it is in the lines of the log that carry it, as a phone's driver and in its
  driver changes. With the server stopped, replace the name in those lines (with `Driver`, say), or
  delete the log. The server reads the log again when it starts. `set driver=<name>` renames only
  the current stretch on the page.

**Delete the rest.**

- Saved routes: delete them in the app, or stop the server and delete
  `DATA_DIR/saved-routes.json`.
- Finished runs reported by the app: stop the server and delete `DATA_DIR/route-trip-proxy.json`.
- The counts kept from data providers: [providers.md](providers.md) lists each file.
- The operator's exports (`track-export-<time>` folders, and the GPX, CSV and timeline files that
  `track-log.mjs` made from them) and the watcher's log and archive: delete them on the computers
  that hold them.
- On the phones: deleting the app deletes its activity log, its queue and its roster.
- The host's request log: as your host allows.

Never commit any of these files. The repository check refuses logs, tracks and CSV files, but not
the watcher's JSON copies of the feed and the path.

## 4. Apple's App Store privacy questions

App Store Connect asks what data the app collects. "Collect" means that data leaves the phone and is
kept for longer than it takes to answer the request. "Linked to the user" means it is tied to them,
here by the device id. "Tracking" means combining it with other companies' data for advertising, or
passing it to data brokers.

These answers fit a build made from this repository as it is: no contacts lookup, no analytics, no
advertising and no crash reporting, and a host that does not keep the addresses of requests. Check
each one against your build and your host before you submit.

**Do you or your third-party partners collect data from this app?** Yes.

| Apple's data type | Collected | Linked to the user | Used for tracking | Purpose | Why |
| --- | --- | --- | --- | --- | --- |
| Location: Precise Location | Yes | Yes | No | App Functionality | With Share live on, the car's positions go to the team's server with the device id, are stored, and are shown on the public page. |
| Location: Coarse Location | No | | | | The app asks for precise location only. |
| Contact Info: Name | Yes | Yes | No | App Functionality | Drivers' first names go with the uploads and are shown on the public page. |
| Contact Info: Phone Number | No | | | | A number typed into the roster stays on the phone; the upload never carries a name with a digit. |
| Contacts | No | | | | Not in this build. With the optional lookup, contacts are read on the phone only. |
| Identifiers: Device ID | Yes | Yes | No | App Functionality | The random install id goes with every upload and is stored. |
| Identifiers: User ID | No | | | | There are no accounts. |
| Usage Data: Product Interaction | Yes | Yes | No | App Functionality | Start, Stop and Reset presses and driver changes, with their times, are stored. |
| Diagnostics: Other Diagnostic Data | Yes | Yes | No | App Functionality | The phone's health report and the app's version go with every upload and are stored. |
| Diagnostics: Crash Data, Performance Data | No | | | | No crash or performance reporting. |
| Search History | No | | | | Search words are used to answer the search and kept for a minute in memory. |
| User Content: Other User Content | Yes | No | No | App Functionality | Saved routes (names and chosen points) are stored on the server, not tied to a phone. |
| Other Data | Yes | No | No | App Functionality | At the end of a run on a saved route, its time and miles are stored, not tied to a phone. |

Every other data type: not collected.

Things that change these answers:

- **Your host keeps request logs** with the addresses of requests: the app's requests for aircraft
  carry the phone's position, and searches carry their words. Then Location and Search History are
  kept, and may be linked to a network address. Turn those logs off, or answer accordingly.
- **You add the contacts lookup.** Contacts still stay on the phone, so the answer stays No. The
  build then asks for Contacts permission, with the text in `app/app.config.ts`.
- **You add analytics, advertising or crash reporting.** Answer again, for each package's data.
- **Expo's update service**, when the build uses it, receives requests from the phone. Read Expo's
  own privacy documents.
- **Data providers** receive positions and search words from the server to answer requests. If a
  provider you use keeps them, consider it in your answers.
- **A crew member shares the activity log with you.** It holds positions while Share live was on.
  It is sent by the user, through the phone's share sheet.

App Store Connect also asks for the address of a privacy policy: publish your adapted notice and
give its address. The texts the phone shows when it asks for location are in `app/app.config.ts`.
They must say what the app really does with the position. Keep them and your notice in step.

Android has not been built. Google Play's Data safety form asks similar questions; this page does
not answer them.

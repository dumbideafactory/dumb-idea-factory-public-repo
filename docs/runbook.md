# Run day

This page takes a team through its run: the weeks and days before, the day itself, and after.
Then it lists what can go wrong, each as symptom, cause and fix.

Nobody stands by for your run. Rehearse everything on this page before the day, with the people
who will do it.

This page uses the command line on the operator's computer. A team without one can run the day
from the operator page alone, as [start-here.md](start-here.md) step 8 says, and rehearse on a
preview link. The parts that only the command line does are the rehearsal on the public page
and its clean-up, the preflight check, the watcher, and keeping the log.

How the parts fit together is in [ARCHITECTURE.md](../ARCHITECTURE.md). What the page shows, and
which setting hides what, is in [published.md](published.md).

## The operator's computer

The operator runs the tools from a checkout of this repository, on a computer of their own.

- Node 22.18 or newer. The tools need no packages.
- A file `server/.env` on that computer. It is never committed. It holds:
  - `TRACK_BASE`: the server, such as `https://tracker.example.org`. Every tool acts on it.
  - `TRACK_ADMIN_KEY`: the same operator key as on the host.
  - The run's settings, the same values as on the host: `TRACK_DEPART`, `TRACK_PLAN_ROUTE`,
    `TRACK_PLAN_HOURS`, `TRACK_STOPS`, and the `TRACK_SHOW_` settings if you set them. The
    preflight check compares what they make with what the server runs.
  - For the watcher, if you want them: `TRACK_ALERT_HOOK` and `TRACK_WATCH_CONTROL`.
- An **expect file**, such as `expect.json`, with what the run should be. It is never committed.
  Every key is optional. What is left out is "not checked". An example with made-up values:

  ```json
  {
    "devices": ["A1B2C3", "D4E5F6"],
    "primary": "A1B2C3",
    "serverVersion": "1.0.18",
    "planRev": "...",
    "depart": "2030-05-01T01:30:00-04:00",
    "planRoute": "central",
    "planHours": [34, 40],
    "stops": 3,
    "app": "1.3.5",
    "cadence": { "sampleS": 5, "flushS": 10, "hbS": 30 },
    "showDeparture": false,
    "showStops": "after-start",
    "stopDetail": "name",
    "showSpeed": false,
    "delayS": 0,
    "etaMode": "plan",
    "node": "26.13.1",
    "memLimitMb": 2048,
    "shiftH": 7,
    "longestStopMin": 20
  }
  ```

  `devices` and `primary` are the codes the phones show, or their full ids. `planRev` is the
  revision in brackets on the first line of `track-admin.mjs plan`: the text after `rev`. Copy that
  text alone, not the whole line. The preflight check compares it exactly. `memLimitMb` is the
  memory your host gives the server. `shiftH` is how long one driver may be at the wheel before the
  watcher asks. `longestStopMin` is your longest planned stop.

Every command below runs from the root of the checkout. Each tool prints the server it acts on
before it acts. `--help` explains every tool.

Never paste keys, status output, logs or preview links into the repository, an issue or a pull
request. They hold positions, device ids and times.

## The timeline

### Weeks before: deploy

1. Set up the host. [hosting.md](hosting.md) says how, and [settings.md](settings.md) explains
   every setting. `deploy/render.example.yaml` is an example to copy. What matters for the run:
   - **One instance**, with `DATA_DIR` on a disk that outlives a restart.
   - `NODE_ENV=production`, `API_ACCESS_KEY`, `TRACK_ADMIN_KEY` (32 characters or more) and, for
     phones that may only upload, `TRACK_INGEST_KEY` (32 or more, letters and digits).
   - The host's health check on `/api/health`. **Never on `/track/health`**: it answers `503` when
     the car goes quiet, and a host would then restart the only server in the middle of the run.
2. Try the run's settings on your computer before you save them. This is the dry run:

   ```
   node server/scripts/track-plan.mjs TRACK_DEPART=2030-05-01T01:30:00-04:00 TRACK_PLAN_HOURS=36:30 "TRACK_STOPS=466:12, 942:12"
   ```

   It prints the plan in words: the route, the departure, the plan time, every stop with its time,
   the finish, and when the page follows a run. Or it lists every problem. It ends with 0 when the
   settings can be used, 1 when they cannot.
3. Put the settings on the host and deploy. The start-up log says `Live tracker: on`, the plan in
   words, `Operator key: set` and `API key: required`.
4. Check the plan the server runs, and copy its revision into `planRev`:

   ```
   node server/scripts/track-admin.mjs plan
   ```

5. Run the first check:

   ```
   node server/scripts/track-preflight.mjs --phase deployed --expect expect.json
   ```

   It ends with **GO** (0), **NO-GO** (1) or **COULD NOT TELL** (2). Each finding comes with the
   command or step that puts it right. `--all` lists what is right as well. It checks that this
   checkout is `origin/main` and that the server serves the same page files, so run it from an
   up-to-date checkout.

To see the whole thing work on your own computer first, run `npm run demo` in `server/`. It starts
the real server on `127.0.0.1:8787`. It needs no keys of yours and no `.env` file: it makes its own
keys for the session. It approves a made-up phone and sends a simulated drive through the real
upload route, in about 20 minutes. It prints the page's address and the operator page's, and says
which file holds its operator key. `npm run demo -- --bridge` sends the drive through the OwnTracks
door instead, and the demo then sets the start and the drivers as you would for such a phone.
`npm run demo:page` shows every state of the page with no server.

### Days before: approve the phones

1. On each phone, install the app built for your server, or OwnTracks or Traccar Client. On an
   Android phone, use Traccar Client or OwnTracks: Route Manager has no Android build.
   [phones.md](phones.md) says how to set up each of them. The operator page's **Set up a
   phone** section makes a QR code that sets up either app in one go.
2. On each phone: location **Always** (on Android, **Allow all the time**) and **precise**, date
   and time set automatically, and mobile data allowed for the app. On an iPhone, Low Power Mode
   off and Background App Refresh on. On Android, the app's battery use **Unrestricted**, the app
   on none of the phone maker's sleep lists, and Data Saver off
   ([phones.md](phones.md#on-every-phone-with-owntracks-or-traccar-client)). An Android phone has
   not yet been tried on a real run: rehearse with it from start to finish.
3. In the app, switch **Share live** on. The trip panel says "Waiting for approval", with a
   six-character code. OwnTracks and Traccar Client report as soon as they are set up.
4. Find the phone by its code:

   ```
   node server/scripts/track-admin.mjs status
   ```

5. Approve it by its full id, as `status` prints it:

   ```
   node server/scripts/track-admin.mjs approve <full id>
   ```

   The first phone you approve becomes the **primary**. It decides the start. The others are
   spares: they fill gaps when the primary has had no fix for 45 seconds. The panel now says
   "Armed — goes live at the garage".
6. Make another phone the primary, if you want to:

   ```
   node server/scripts/track-admin.mjs primary <full id>
   ```

7. Take strangers off the list of phones waiting for approval: `forget <id>` for one,
   `forget-pending` for all.
8. Put the codes in `devices` and `primary`, and the app's version in `app`, in the expect file.

Approve only phones that ride in the car. **Share live off on any approved phone pauses the public
page.** Unapprove a phone that stays behind.

### Days before: a rehearsal under a test banner

Rehearse once with the real phones, or with a made-up drive. A rehearsal must be over, and cleaned
up, before the real run's public window opens.

**On the public page.** Open the public window by hand, under a banner that says it is a test:

```
node server/scripts/track-admin.mjs set liveFrom=now liveUntil=+6h note="Test in progress. This is not the real run."
```

```
node server/scripts/track-preflight.mjs --phase rehearsal --expect expect.json
```

The rehearsal phase wants the window open by hand, and the word "test" in the banner. It says
NO-GO once the real run's window is open: a drive then would be the run.

The public start needs the car in the garage zone (1.5 km around the plan's start), or on a route
within 30 road miles of it. A rehearsal somewhere else shows no run on the public page. Watch it
with a private **preview link** instead, which has no window and no garage rule:

```
node server/scripts/track-admin.mjs preview-url hours=12
```

`status` shows a drive that the public page does not show on its line "on record".

**A made-up drive.** `replay-track.mjs` sends one through the real upload route. To a deployed
server it sends only over https, with no run on the page, no real phone on a run, more than 6
hours before the real run, on the plan this computer's settings make, and with the public window
closed, or opened by hand under a test banner. It says what it would do, and the line to type:

```
node server/scripts/replay-track.mjs --base https://tracker.example.org --minutes 30
```

Its made-up phone, `replay-track-device-01`, must be approved first. The tool prints the command.

**After the rehearsal, always.** Set the stored fixes aside, then put the window and the banner
back:

```
node server/scripts/track-admin.mjs reset force=true confirm=ARCHIVE
```

```
node server/scripts/track-admin.mjs set liveFrom=null liveUntil=null note=null
```

After a made-up drive, also unapprove its phone:

```
node server/scripts/track-admin.mjs unapprove replay-track-device-01
```

On every real phone, press **Stop**, then **Reset**. A phone with a run going fails the preflight
check before the departure.

### The last day: a clean reset

From 24 hours before the departure:

```
node server/scripts/track-preflight.mjs --phase clean --expect expect.json
```

The clean phase wants nothing stored, no drive on record, and every setting at its default: no
window or banner set by hand, no forced start, finish or driver, no unfinish, the phones' cadence
as expected. Fix each NO-GO with the command it prints. A left-over test drive goes with
`reset force=true confirm=ARCHIVE`.

Also on the last day:

- **Settle the settings and the code now.** A change of a plan setting, or a deploy, makes the
  server work out the whole run again. See
  [ARCHITECTURE.md](../ARCHITECTURE.md#why-a-restart-recomputes-the-run).
- **Turn off automatic deploys** on the host.
- **Go through the manual list** that preflight prints: the host, the people on call, the page on a
  phone and a computer, every phone's settings, the chargers, the operator page and its key.
- **Pick the first driver** on the primary phone.
- **A primary phone with OwnTracks or Traccar Client** has no Start button. With no start set by
  hand, the run begins the moment that phone is seen at the garage once the window is open: hours
  early if the car waits there. So set the start time, such as the planned departure, before the
  window opens:

  ```
  node server/scripts/track-admin.mjs set start=2030-05-01T01:30:00-04:00
  ```

  A start set by hand holds Start presses and garage fixes back, and begins the run at that time.
  As the car leaves, replace it with the real moment: **Start now** on the operator page.

### The public window: from three hours before the departure

The window opens 3 hours before the planned departure. The phones are on, with Share live on.

```
node server/scripts/track-preflight.mjs --phase window --expect expect.json --confirm
```

`--confirm` says the manual list has been gone through. The window phase wants every approved phone
heard within the last 90 seconds, with Share live on, location "always", the expected app, and no
run already going.

Start the watcher on a computer that stays awake, with its lid open. On a Mac, put
`caffeinate -i` in front of the command. Try the alarm first:

```
node server/scripts/track-watch.mjs --test-alert
```

```
node server/scripts/track-watch.mjs --expect expect.json --log watch.ndjson --archive watch-archive
```

- `--log` appends one line per poll and per announcement.
- `--archive` saves `feed.json` and `path.json` every 10 minutes.
- `--control https://example.org/` names an address this computer can always reach. The watcher
  asks it only when the feed fails, to tell the server from this computer's connection.
- `--text-to <number>` also sends each alert as a text message, from a Mac's Messages app. Try it
  first with `--test-alert --text-to <number>`.
- `TRACK_ALERT_HOOK` in `server/.env` also posts each alert to that address, such as a chat
  channel's incoming hook. Treat it like a key.

The log and the archive hold the run's positions. Keep them out of the repository.

### The start

Fifteen minutes before the departure:

```
node server/scripts/track-preflight.mjs --phase start --expect expect.json --confirm
```

At the garage:

1. The first driver is picked on the primary phone.
2. Press **Start** on the trip panel, then **Start now**. With Share live off, the app offers
   **Share live and start**.
3. Within 30 seconds the panel should say "Live on site". If it does not, read its line:
   - "Not sending" or "Connecting…": the phone has no connection yet. It keeps the press and sends
     it when it can.
   - "Armed — not on the map yet": the server has no public run for it yet. Either the public
     window is not open, or the start is not placed: the phone has no GPS fix in the garage. Then
     the car's first fixes place it later, as an estimate, which the operator checks.
   - While the car is still in the garage zone, **Stop** and then **Start** begins the run again:
     the new press moves the start.
4. The start is **provisional** until the car leaves the garage zone. Then it **latches**, and no
   press moves it.
5. When the start in `status` is right, lock it:

   ```
   node server/scripts/track-admin.mjs lock-start
   ```

   On the operator page, this is **Confirm detected start**.

With OwnTracks or Traccar Client on the primary, press **Start now** on the operator page
(`/track/admin.html`) as the car leaves. The page asks before it sets the start, and asks again
when the change moves a start already on the page.

What the watcher may say here:

- "no start ... after the planned departure": a warning after 10 minutes, an alert after 30.
- "the start ... is an estimate", or "is still not locked" 45 minutes after it: check it, then
  `lock-start`, or set it (see [A wrong start](#a-wrong-start)).
- "the start changed from ... to ...": was Start pressed again at the garage?
- "the run has vanished": Stop was pressed at the garage, or the run was reset. Call the car.

### During the run

**The watcher** reads the feed every 20 seconds, the operator status every 60 seconds and the page
files every 10 minutes. Once an hour it prints a line on where things stand. A warning is shown. An
alert is also rung on the terminal bell, said again every 15 minutes while it lasts, spoken and
shown as a notification on a Mac, and sent to the hook and by text when those are set. When it is
over, the watcher says "all clear". Without the operator key, it watches the public page only.

What it watches, and when it speaks:

| What | Warning | Alert |
| --- | --- | --- |
| The server does not answer | after 1 minute | after 2 minutes |
| This computer has no internet | after 1 minute | |
| The page is paused or switched off | | after 40 seconds |
| The car is lost, and nothing is heard | after 8 minutes | after 15 minutes |
| The car is lost, but the phones still report | after 10 minutes | after 25 minutes |
| The car has stopped | at the longest planned stop plus 5 minutes | plus 25 minutes |
| One phone is silent while the other works | after 10 minutes | after 20 minutes |
| One phone sends no new position while the other does | after 10 minutes | after 20 minutes |
| Positions waiting on a phone | over 300, and more than 10 minutes earlier | over 1,500 |
| A phone's location permission is not "always" | | at once |
| A phone that is not approved reports while an approved one is silent | | at once |
| The server restarted | once | twice in 30 minutes |
| Uploads refused (`400`) or not stored | | for 5 minutes after |
| Positions stamped in the future (a phone's clock is ahead) | for 5 minutes after | |
| An engine error | | at once |
| The health check names `store`, `engine` or `plan` twice in a row | | at once |
| Memory, against `memLimitMb` | 75% | 90% |
| JavaScript memory, against its limit | 80% | 90% |
| Disk | under 500 MB free | under 200 MB free |
| The projected finish jumps by more than 30 minutes | at once | |
| Off route | at once | |
| One driver at the wheel longer than `shiftH` | at once | |
| A banner on the page | at once | |
| A setting, the plan or the approved phones changed | | once: "was that you?" |
| The page files changed | | once |
| The run shows finished after less than 80% of the plan time | | at once |
| The car looks arrived, and no finish is recorded | | at once |
| The public window closes within 4 hours on an unfinished run | | at once |

**Stops.** Nothing to press. The page says "stopped" once the car has stood for 2 minutes. A stop
of 4 minutes or more counts as the nearest planned stop.

**Driver changes.** On the trip panel, tap the next driver and confirm ("Switch driver to Scott?
Their leg starts now."). The page shows the new name and a new stretch. With OwnTracks or Traccar
Client, the operator sets the driver at every change:

```
node server/scripts/track-admin.mjs set driver=Scott
```

`set driver=null` hands the name back to the phones.

**Other things the operator may do:**

| To | Command |
| --- | --- |
| Put up a banner (keep it to about 50 characters) | `set note="Fuel stop"` |
| Take it down | `set note=null` |
| Show or hide the current speed | `set showSpeed=true`, `set showSpeed=false`, `set showSpeed=default` |
| Run the page 10 minutes late | `set delayS=600` |
| Hide the car, then show it again | `hide`, then `show` |

`hide` covers only the time it is on. The phones go on sending, and after `show` the road driven
meanwhile appears. To keep a stretch off the map for good, switch Share live off on every phone
with the app, and stop tracking on every phone with OwnTracks or Traccar Client. A phone records
nothing while its own switch is off, or its tracking stopped.

### The finish

The server finishes the run by itself in one of four ways, once 95% of the route's miles are done:

| Finished by | When |
| --- | --- |
| `near` | A fix within 0.2 km of the finish |
| `stop` | Stop pressed while the last fix is within 3 km of the finish |
| `still` | The car stands for 5 minutes within 1.5 km of the finish |
| `left` | The car came within 1.5 km, then went more than 5 km away; the finish is its closest approach |

At the hotel, the crew notes the minute the car stopped.

- The watcher tells the finish once, on Pacific time, when its minute may be off. That is when
  Stop, parking by the hotel or driving off again set it (`stop`, `still`, `left`). It is also
  when the fix at the door came after more than 5 minutes without a fix. Compare that minute with
  the crew's.
- The watcher does not tell any other finish: an ordinary fix at the door, or a finish the
  operator set. Read those from `status`. Its `finish` line gives the time on Eastern time, and
  how the finish was recorded.
- If it is off, or if the watcher says "the car looks arrived but no finish is recorded", set it.
  The watcher prints the time in the form the command takes:

  ```
  node server/scripts/track-admin.mjs set finish=2030-05-02T12:43:00-07:00 force=true
  ```

  On the operator page, this is **Finish now** or **Set finish**.
- If the run shows finished while the car is still on the road, take the finish back. Nothing
  recorded up to now can finish it again:

  ```
  node server/scripts/track-admin.mjs set unfinish=true force=true
  ```

After the finish, the page is frozen on the finish point. It shows each driver's time at the wheel,
average speed, and the rank of their top speed.

### After the finish

- The page goes on showing the finished run, after the public window closes as well.
- The crew may switch Share live off now. A switch turned off after the finish does not pause a
  finished run.
- **Lock the finish** before any change of settings or code. Copy the two times from `status`:

  ```
  node server/scripts/track-admin.mjs set start=<start as status prints it> finish=<finish as status prints it>
  ```

- **Keep a copy of the log.** It goes into a new folder, `track-export-<time>`:

  ```
  node server/scripts/track-admin.mjs export --archived
  ```

  ```
  node server/scripts/track-log.mjs track-export-<time>/fixes.ndjson
  ```

  The second command makes a GPX file, a CSV file and a timeline. They name the phones by their
  codes only. Never commit any of them: they are the run's positions.
- Stop the watcher. Its log and archive hold positions too.
- Turn automatic deploys back on.
- When the page should come down, `hide` it, or set the run aside with
  `reset force=true confirm=ARCHIVE`. How to delete the data is in [privacy.md](privacy.md).

## Incidents

### The departure moved

**Symptom.** The team will leave at another time than `TRACK_DEPART`. Or the watcher says "no
start ... after the planned departure", and the page says "overdue" (with
`TRACK_SHOW_DEPARTURE=true`).

**Cause.** The server reads the planned departure from `TRACK_DEPART`, at start. The public window
(3 hours before to 72 hours after), the "overdue" state, the preflight phases and the watcher's
checks all hang on it. A Start press outside the public window does not open a public run.

**Fix.**

- **Later, by a few hours:** nothing has to change. The window stays open until 72 hours after the
  planned departure, and the run must finish inside it. Expect the watcher's "no start" alert. A
  banner can tell the viewers: `set note="We leave at 4 am."`.
- **More than 3 hours earlier, or on another day:** change `TRACK_DEPART` before the new window
  opens, while no run is on the page.
  1. Try the new value:

     ```
     node server/scripts/track-plan.mjs TRACK_DEPART=2030-05-02T01:30:00-04:00
     ```

  2. Set it on the host and restart the server. Set it in `server/.env` on your computer too.
  3. Put the new `depart`, and the new `planRev` from `track-admin.mjs plan`, in the expect file.
  4. Run preflight again for the phase you are in. The watcher announces that the departure and the
     plan revision changed: that is expected.
- **The car left before the window opened:** its start was not used. Open the window by hand from
  before the car left. Do not change `TRACK_DEPART` while a run is on the page: the restart works
  the whole run out again, and a run that began outside the new window disappears.

  ```
  node server/scripts/track-admin.mjs set liveFrom=2030-05-01T00:45:00-04:00
  ```

The times the operator sets must lie within 30 days of the planned departure.

### A second attempt

**Symptom.** The car turned back, or the run was called off, and the team will start again from
the garage.

**Cause.** Once the car has left the garage zone, the public start is latched. Start, Stop and Reset
presses do not move it any more. The first attempt stays on the page.

**Fix.**

1. On every phone, press **Stop**, then **Reset**.
2. Keep a copy of the first attempt, if you want it:

   ```
   node server/scripts/track-admin.mjs export
   ```

3. Set the stored fixes aside. The page goes back to before the start. Approvals and settings stay;
   a forced start, a forced finish and an unfinish are dropped. On a deployed server the tool asks
   for `confirm=ARCHIVE` and prints the exact line to type:

   ```
   node server/scripts/track-admin.mjs reset force=true confirm=ARCHIVE
   ```

4. If the new attempt starts outside the current window, set the new departure first, as in
   [The departure moved](#the-departure-moved).
5. Run preflight for the phase you are in, and start at the garage as before.

The watcher says "the run has vanished": that is expected here.

### A wrong start

**Symptom.** The start in `status` or on the page is not when the car left. The watcher says "the
start ... is an estimate", "is still not locked", or "the start changed from ... to ...".

**Cause.** One of these:

- Start was pressed late, on the road, or with no GPS in the garage. The start is then an
  **estimate**: the press, placed by the car's first fix near the route.
- Start was pressed at the garage long before the car left, and not again.
- A second press in the garage zone moved the provisional start.
- A phone with no Start button waited at the garage, and the run began when the window opened.
- A forced start was left over from a rehearsal.

**Fix.**

1. Ask the crew for the minute the car left the garage.
2. If the start the server has is right, lock it:

   ```
   node server/scripts/track-admin.mjs lock-start
   ```

3. If not, set it. The tool first prints the moment it understood, with its year. A start that
   moves by more than a minute needs `force=true`. Without it, the tool says what the change would
   do and prints the line to type:

   ```
   node server/scripts/track-admin.mjs set start=2030-05-01T01:47:00-04:00 force=true
   ```

4. `set start=null` hands the start back to the presses.

A time can be written as `now`, an offset such as `-3m` or `+2h`, epoch milliseconds, a date with
its zone, or a time exactly as `status` prints it.

### A phone silent

**Symptom.** The watcher says a phone "has been silent", "has sent no new position", or "holds ...
unsent positions". Or the page says "lost": "nothing heard from the car", or "no new position, but
the phones still report". Or the watcher says an unknown phone is reporting while an approved one
is silent.

**Cause.** One of these:

- No signal. The app keeps about eight hours of positions and sends them when it can. The page then
  fills in the path.
- The app was closed, or its location permission is not "Always" (on Android, "Allow all the
  time"), or low-power mode stopped it. On Android, the phone maker's battery saving can stop an
  app that is not on its list of apps never to put to sleep.
- The phone is off, or its battery is flat.
- No run is going on that phone. A phone records nothing without a run of its own.
- The app was deleted and installed again. It has a new device id, so it is a new phone, waiting for
  approval. Nothing it sends is stored until then, but it keeps its positions.
- On OwnTracks or Traccar Client: a mode that goes quiet while the car stands. These phones send no
  health report, and the tools judge them by their last position.

**Fix.**

1. Call the car. On that phone: open the app, check power, signal and location "Always", and check
   that Share live is on and a run is going.
2. Look at that phone in `status`: the app in front or not, positions waiting, location permission,
   screen kept awake, the last GPS fix.
3. A reinstalled phone: match its code with the panel, then approve it, and unapprove the old
   install:

   ```
   node server/scripts/track-admin.mjs approve <new full id>
   ```

   ```
   node server/scripts/track-admin.mjs unapprove <old full id>
   ```

   If it was the primary, make it the primary again with `primary <new full id>`.
4. Meanwhile the spare phone fills the gap by itself: its positions are used whenever the primary
   has had none for 45 seconds.

### The page shows nothing

**Symptom.** The page shows no car, or a countdown, or one of these: "Sample plan", "paused", "This
tracker is not set up yet", "Lots of people are watching right now".

**Cause and fix.** Start with `status`. Then:

| What you see | Cause | Fix |
| --- | --- | --- |
| "This tracker is not set up yet" | A setting cannot be used | [A setting that cannot be used](#a-setting-that-cannot-be-used) |
| "Sample plan" | `TRACK_DEPART` is not set | Set it on the host and restart |
| No car, the state is `pre` or `overdue` | No run on the page: the window is not open yet; no phone is approved; Start was not pressed inside the window; or the car left before the window opened | Wait; approve the phone; press Start at the garage; or open the window from before the start (`set liveFrom=...`) |
| Paused | The operator's `hide`, or Share live off on an approved phone. `status` names the phone. | `show`; switch Share live on; or unapprove a phone that is not riding along |
| Off | The operator's `disable` | `enable` |
| No page at `/track/` at all | `TRACK_ENABLED=false` | Remove it and restart |
| The page is not at the root of your own host | `TRACK_HOST` is not that host | Set `TRACK_HOST`; the page is at `/track/` on every host anyway |
| "Lots of people are watching right now" | More viewers than the server serves | The page tries again by itself. Give the host more memory and CPU. |
| The routes on black, no streets | The base map did not load in the viewer's browser | Nothing on the server; the page tries again |

To tell "nothing stored" from "stored, but not public", open a preview link. It shows what the
server holds, past the window and the hide:

```
node server/scripts/track-admin.mjs preview-url
```

### The server restarted

**Symptom.** The watcher says "the server restarted", or "restarted ... times in 30 min". The page
draws its path again. `status` shows a short uptime.

**Cause.** A deploy, the host moving the server, a crash, or no memory left.

**What happens.** The server reads the whole log again and works the run out anew, with the
settings it has now. Nothing a phone was told is stored is lost. While the server was down, the
phones' uploads failed; they kept their positions and send them now. The run comes back as it was,
unless the settings or the code changed: then the whole run is worked out under the new ones (see
[ARCHITECTURE.md](../ARCHITECTURE.md#why-a-restart-recomputes-the-run)).

**Fix.**

1. Read `status`: uptime, the store, the health, and any error.
2. "The stored fixes could not be read at the last start": the tracker stays off. Read the host's
   log, then try again:

   ```
   node server/scripts/track-admin.mjs enable
   ```

3. No phone is approved after the restart: `state.json` could not be read, and was renamed
   `state.json.bad`. Approve the phones again; the run comes back from the log. Set again what you
   had set by hand: a forced start, the window, a banner.
4. Everything is gone: `DATA_DIR` is not on a disk that outlives a restart. Fix the host's disk.
   What was stored before is lost.
5. Restarts repeat: read the host's log. Turn off automatic deploys. Give the server more memory.

Before a restart or a deploy you choose to make during the run, lock the start first with
`lock-start`.

### A setting that cannot be used

**Symptom.** The page says "This tracker is not set up yet. If you run it: its log says what is
missing." `/track/health` answers `503` with the problem `plan`. The start-up log says
`Live tracker: ⚠ NOT CONFIGURED`, with one line per problem. Uploads get `503`, so the phones keep
their positions. The operator route answers `503`, with every problem.

**Cause.** One of `TRACK_DEPART`, `TRACK_PLAN_ROUTE`, `TRACK_PLAN_HOURS`, `TRACK_STOPS`,
`TRACK_PLAN_FILE`, `TRACK_SHOW_DEPARTURE`, `TRACK_SHOW_STOPS`, `TRACK_STOP_DETAIL` or
`TRACK_SHOW_SPEED` has a value the tracker cannot use. The tracker then shows no plan at all,
rather than another plan.

**Fix.**

1. Read the problems in the host's log, or with `track-admin.mjs status`.
2. Try values on your computer until they can be used:

   ```
   node server/scripts/track-plan.mjs TRACK_PLAN_HOURS=36:30 "TRACK_STOPS=466:12, 942:12"
   ```

3. Correct them on the host, then restart.

Some settings never stop the tracker. A value that cannot be used is ignored, and the start-up log
says so:

| Setting | When it cannot be used | What happens |
| --- | --- | --- |
| `TRACK_ADMIN_KEY` | Unset or shorter than 32 characters | The operator route answers `404`, and the tools say "no admin endpoint there" |
| `TRACK_INGEST_KEY` | Shorter than 32 characters, or the same as `TRACK_ADMIN_KEY` | Ignored: a phone that holds only this key cannot report, nor can OwnTracks and Traccar Client |
| `TRUST_PROXY` | Not a whole number from 0 to 10, nor `false` | 1 is used |
| `DIAG_CHECKS_PER_HOUR` | Not a whole number from 0 to 60 | 6 is used |

The dry run also gives notes that do not stop the tracker: a departure more than 72 hours ago or
more than a year away, a zone offset that is not New York's on that day, and a stop shorter than 4
minutes.

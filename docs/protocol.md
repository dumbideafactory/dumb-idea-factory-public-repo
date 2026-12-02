# How a phone reports to the tracker

A phone sends the car's position to the tracker in one of two ways:

- **Route Manager**, the project's app, sends uploads to `POST /api/track/ingest`, in a format that is frozen.
- **OwnTracks** or **Traccar Client**, two free GPS apps, send to doors made for them. The server
  turns what they send into the same uploads.

This page describes both. The format is defined in section 1 of `server/src/liveTypes.ts`. The
answers come from `server/src/liveHttp.ts`, the checks from `server/src/liveSanitize.ts`, and the
doors from `server/src/liveBridge.ts`.

## Two rules come first

**The upload format is frozen.** A phone in a moving car cannot be updated. So the server must
take exactly this format for the whole run, and for every phone that is still out there. A change
may only add something optional. The app keeps its own copy of the format in
`app/src/cannonballUplink.ts`, and that copy changes with it.

**A batch the phone should keep is never answered `400`.** A phone throws a batch away on a `400`,
and on nothing else. So the server answers `400` only to a message it can never take. A bad piece
inside a good message is dropped and counted, and the rest is kept. For "not now", the server
answers `503` or `429`.

## The upload route

```
POST /api/track/ingest
X-API-Key: <the app's key or the upload key>
Content-Type: application/json
```

- **The key.** The app's key (`API_ACCESS_KEY`) or the upload key (`TRACK_INGEST_KEY`). The upload
  key opens uploads and nothing else. With neither set, a server in development mode takes
  uploads from anyone, and any other server answers `503`.
- **The body.** One JSON object, at most 128 KB. Any content type is read as JSON, so a phone that
  forgets the header does not lose a batch.
- **The pace.** The route takes 30 uploads a second, counted after the key check. More get `429`.

### The message

| Field | Type | Meaning |
| --- | --- | --- |
| `v` | `1` | The format's version. Required. |
| `dev` | text | The phone's device id: 16 to 64 of `A-Z a-z 0-9 _ -`. Random, one per install. Never shown in public. Required. |
| `app` | text | The app's version, for the operator only. Optional. |
| `sentAt` | number | The phone's clock when it built this message, in epoch milliseconds (milliseconds since 1 January 1970, UTC). Required. |
| `share` | `true` or `false` | The Share live switch. `true` on every normal message. `false` is sent when the switch goes off, and means "hide this car". Required. |
| `run` | object or `null` | The current run: `{ "id": <its start, epoch ms>, "active": true or false }`. `null` with no run. |
| `driver` | object or `null` | The current driver: `{ "name": <first name>, "since": <epoch ms> }`. |
| `st` | object | The phone's health (below). Optional. |
| `ev` | list | Trip events since the last acknowledged message (below). Optional. |
| `pts` | list | Queued fixes, oldest first, at most 300. Empty on a heartbeat. |
| `head` | fix or `null` | The newest fix the phone holds, so the map can jump to "now" while a backlog drains. It may repeat the last of `pts`. `null` on a heartbeat. |

A **fix** is one real GPS reading. It is a list of seven values:

| Position | Name | Meaning |
| --- | --- | --- |
| 0 | `tMs` | The fix's own time, by the phone's clock, epoch ms. Never the time it was sent. |
| 1 | `lat` | Latitude, degrees |
| 2 | `lon` | Longitude, degrees |
| 3 | `speedMps` | Ground speed in metres a second, or `null` when the phone reports none |
| 4 | `accuracyM` | Horizontal accuracy in metres, or `null` |
| 5 | `headingDeg` | Course over the ground, 0 to 360, or `null` |
| 6 | `flags` | A whole number. Bit 1 (value 1): the background location task delivered the fix. |

A fix may have more than seven values. The server reads the first seven, so a later app can add
some.

The phone's **health** (`st`) goes with every message, heartbeats too:

| Field | Meaning |
| --- | --- |
| `fg` | The app is in front |
| `q` | Fixes still waiting on the phone after this batch was built |
| `bg` | The location permission: `always`, `wheninuse`, `denied` or `unknown` |
| `awake` | The screen is kept awake |
| `lastFixT` | The time of the last real fix the phone received, or `null` |

A **trip event** is `{ "t": <epoch ms>, "type": <type>, "name": <text> }`. The type is `start`,
`stop`, `reset` or `driver`. `name` goes with `driver` only: the new driver's first name. A
message carries at most 50 events. An event is known by its device, time and type, so a phone may
send it again safely until it is acknowledged.

An example upload, with made-up values:

```json
{
  "v": 1,
  "dev": "example-phone-00000001",
  "app": "1.3.5",
  "sentAt": 1903843870000,
  "share": true,
  "run": { "id": 1903843800000, "active": true },
  "driver": { "name": "Joe", "since": 1903843800000 },
  "st": { "fg": true, "q": 0, "bg": "always", "awake": true, "lastFixT": 1903843865000 },
  "ev": [],
  "pts": [
    [1903843860000, 40.7128, -74.006, 12.4, 5, 271.5, 0],
    [1903843865000, 40.71281, -74.00672, 12.9, 5, 270.8, 0]
  ],
  "head": [1903843865000, 40.71281, -74.00672, 12.9, 5, 270.8, 0]
}
```

### The answer to a message the server took

```json
{
  "ok": true,
  "ack": 1903843865000,
  "ackEv": null,
  "pub": "live",
  "now": 1903843870412,
  "cfg": { "sampleS": 5, "flushS": 10, "hbS": 30 }
}
```

| Field | Meaning |
| --- | --- |
| `ack` | The phone may delete every queued fix with a time up to this one. `null` when the message carried none. |
| `ackEv` | The phone may delete every queued event with a time up to this one. |
| `pub` | What the public sees of this phone now (below). |
| `now` | The server's clock, epoch ms. |
| `cfg` | How often the phone should take a fix (`sampleS`), send (`flushS`) and send a heartbeat (`hbS`), in seconds. The phone keeps them within 2 to 30, 5 to 60 and 15 to 120. The operator changes them with `track-admin.mjs set sampleS=5 flushS=10 hbS=30`. |

`ack` covers every queued fix this message settled for good: stored, stored before, or unusable.
Sending an unusable fix again can never help, and keeping it would block the queue behind it.
`ack` never covers a fix stamped more than 2 minutes ahead of the server's clock, a fix beyond the
cap of 300, or `head`. The head is the newest fix: acknowledging it would let the phone delete a
backlog it has not sent yet.

The values of `pub`, and what the app's trip panel says for each:

| `pub` | Meaning | The panel says |
| --- | --- | --- |
| `off` | The operator switched the tracker off | "Live map off on server" |
| `unapproved` | The operator has not approved this phone | "Waiting for approval — code `XXXXXX`" |
| `hidden` | Hidden by the operator, or by Share live off on any approved phone | "Hidden" |
| `armed` | Approved and shown, but no public run has started | "Armed — goes live at the garage" |
| `live` | This car is on the public page | "Live on site" |
| `finished` | The run has finished | "Finished" |

### Every answer, and what the phone does with it

The upload route itself answers only `200`, `400`, `401`, `413`, `429`, `500` and `503`. Any other
status comes from something in between: a proxy, or a server from before the tracker existed.

| Status | `error` | When | What the phone does |
| --- | --- | --- | --- |
| `200` | | The message was taken. The batch is on disk. | Deletes what `ack` and `ackEv` cover. Reads `pub` and `cfg`. |
| `200` with `pub: "unapproved"` | | The phone is not approved. Nothing is stored and nothing is acknowledged. | Keeps everything. Sends heartbeats only until it is approved. |
| `200` with `pub: "off"` | | The operator switched the tracker off. Nothing is stored or acknowledged. A hide is still taken. | Keeps everything and sends it later. |
| `400` | `invalid JSON body`, `body must be a JSON object`, `unsupported version`, `invalid dev`, `invalid sentAt`, `invalid share`, `pts must be an array`, `ev must be an array` | The server read the message and can never take it. | **Drops that batch.** This is the only status on which the phone throws anything away. |
| `401` | `unauthorized` | No key, or a wrong one | Keeps the batch and tries again later. |
| `413` | `request body too large` | The body is over 128 KB | Halves the batch (never below 20 fixes) and tries again. |
| `429` | `busy` | More than 30 uploads this second; `Retry-After: 1` | Keeps the batch and tries again. |
| `500` | `internal error` | A fault in the server | Keeps the batch and tries again. |
| `503` | `ingest not configured` | No key is set, on a server not in development mode | Keeps the batch and tries again. |
| `503` | `store unavailable` | The log could not be written | Keeps the batch and tries again. A hide is applied all the same. |
| `503` | `tracker off` | The server runs with `TRACK_ENABLED=false` | Keeps the batch and tries again. |
| `503` | `tracker not configured` | A plan or page setting cannot be used | Keeps the batch and tries again. |
| anything else | | A proxy, an old server, a network error or a timeout | Keeps the batch and tries again. |

When the phone tries again, it waits 10 seconds, then 20, then 40, then 60. It gives a request 12
seconds before it treats it as failed.

A **hide** (`share: false`) is a message of its own. The phone sends it when the switch goes off,
and tries for up to 6 hours until it gets a `200`. A `400` or a `413` to a hide makes the phone give
up, and the panel says "Off — hide not sent. Switch on, then off."

### What the server does with each piece

The envelope is strict: `v`, `dev`, `sentAt`, `share`, `pts` and `ev` decide whether a message can
be read at all. Everything inside is salvaged piece by piece. A piece that cannot be used is
dropped and counted in the operator's status (`sinceBoot`), and the rest is kept:

- A fix without a usable time or position is dropped. So is a fix with a negative accuracy (the
  phone's way of saying the position is invalid).
- A speed or heading that cannot be used becomes `null`. A speed above 100 m/s is cut to that.
- A fix stamped more than 2 minutes ahead of the server's clock is set aside and not acknowledged.
  It is taken once the clocks agree. Set the phone's date and time to automatic.
- Beyond 300 fixes or 50 events, the oldest are kept. The rest are not acknowledged, so the phone
  sends them again.
- A driver's name becomes a first name: the first word only, letters, apostrophe and hyphen, at
  most 16 characters. A word with a digit becomes "Driver". A name without a usable `since` gets
  the time the server first heard it.
- A `run`, `driver` or `st` that cannot be read is ignored, and named in the server's log.
- `app` keeps letters, digits and `. + _ -`, at most 24 characters.

The store then keeps each fix and each event once. It takes the phone's Share live switch, run and
driver from the newest message the phone sent, by `sentAt`. A hide is taken from any message.

### Rules a phone keeps

These are part of the frozen contract:

- A fix is a real GPS reading. A heartbeat never carries one.
- While the last answer said `unapproved`, the phone sends heartbeats only and keeps queueing its
  fixes. The server acknowledges nothing for such a phone, so no fix is lost while approval waits.
- The **display code** is how a person matches a phone with the operator's list. It is shown, and
  never used as an id. It is made like this: FNV-1a, 32 bits, over the UTF-16 code units of the
  device id. Start with `h = 0x811c9dc5`. For each unit, `h ^= unit` and then
  `h = Math.imul(h, 0x01000193) >>> 0`. The code is the first 6 hex digits of `h`, padded to 8, in
  capitals. The id `abcdefghijklmnop` gives `068BB1`. Tests on both sides pin that example.

Route Manager also keeps these habits (`app/src/cannonballUplink.ts`). They are not part of
the contract:

- It takes a fix every `sampleS` seconds (5) and sends every `flushS` seconds (10). With nothing to
  send it sends a heartbeat every `hbS` seconds (30).
- It holds up to 6,000 fixes. A fix with an accuracy worse than 100 m is not queued, though it can
  still go as `head`.
- It sends fixes only while Share live is on and a run is going.

## The doors for OwnTracks and Traccar Client

Two free GPS apps can report instead of Route Manager:

- **OwnTracks**, in its HTTP mode, on iPhone and Android.
- **Traccar Client**, on iPhone and Android.

Each sends one position per request. The door reads it, gives the phone a device id of its own, and
builds an upload in the frozen format. From there the position takes the same steps as one from the
app: the sanitiser, approval, the store and the engine.

### The routes

| Route | For |
| --- | --- |
| `POST /api/track/owntracks` | OwnTracks |
| `POST /api/track/traccar/<upload key>` | Traccar Client, which carries the key in its address |
| `POST /api/track/traccar` | A client that sends the key in a header |

Any method but `POST` gets `405`. Any address further down `/api/track/traccar/` gets `404`, so an
address that may hold the key goes no further. A body may be 256 KB for OwnTracks and 16 KB for
Traccar Client. The two doors together take 30 requests a second, counted after the key check and
apart from the app's uploads.

### The key

The doors take the **upload key** (`TRACK_INGEST_KEY`) and no other: never the app's key, which
anyone with the app can read out, and never the operator key.

- The upload key must be 32 characters or more, and differ from `TRACK_ADMIN_KEY`. A shorter key,
  or the operator key, is ignored, and the start-up log says so.
- Traccar Client carries the key in its address, which takes letters, digits and `. _ ~ -` only.
  Use letters and digits. This makes one:

  ```
  openssl rand -hex 32
  ```

- **OwnTracks** signs in with HTTP Basic authentication (a user name and a password, sent in a
  header). The user name is a name of your own, different on every phone. The password is the
  upload key. Without a user name the door answers `401` with `no user name`: two phones with no
  name would be taken for one.
- **Traccar Client** puts the key at the end of its address. A client that can send headers may use
  `POST /api/track/traccar` with `Authorization: Bearer <key>`, or Basic with the key as the
  password.
- Without a usable upload key, both doors answer `503` (`bridge not configured`), and the phones
  keep what they have.

A key in an address is written into the hosting company's request log, and Traccar Client shows it
on its main screen. It opens uploads and nothing else. Change it if it gets out. Every phone on
these doors is then a new phone, to be approved again.

### The answers

These apps judge an answer by its status alone:

- Traccar Client, and OwnTracks on Android, send the same message again, without end, until it gets
  a `2xx`. Any other answer to a message that can never be taken stops that phone for good.
- OwnTracks on iPhone deletes a message on any `4xx`, and shows an alert. It keeps it on a `5xx`.

So the doors answer `200` to everything they have read, usable or not, and `503` to what the phone
must keep. They never answer `400`, `413` or `429`. The header `X-Track-Result` says what became of
a message, for whoever tries a phone's settings by hand.

| Status | `X-Track-Result` or `error` | When |
| --- | --- | --- |
| `200` | `stored` | The position is on disk |
| `200` | `heard` | Nothing new: the phone is alive and the message added nothing |
| `200` | `unapproved` | The phone is not approved, and the public window is closed (or it sent no position). Nothing is stored. |
| `200` | `ignored` | Nothing could be made of it, or the body was too large or in an encoding that cannot be read |
| `401` | `unauthorized` | No key, or a wrong one |
| `401` | `no user name` | OwnTracks signed in without a user name |
| `503` | `not approved` | The phone is not approved, and the public window is open. `Retry-After: 30`. The phone keeps its positions, so a phone approved late still delivers them. |
| `503` | `bridge not configured` | No usable upload key. `Retry-After: 60` |
| `503` | `busy` | More than 30 requests this second. `Retry-After: 1` |
| `503` | `request not read` | The body was cut off on its way. `Retry-After: 5` |
| `503` | `tracker off` | The operator switched the tracker off (`Retry-After: 60`), or the server runs with `TRACK_ENABLED=false` |
| `503` | `store unavailable` | The log could not be written. `Retry-After: 5` |
| `503` | `tracker not configured` | A plan or page setting cannot be used |
| `500` | `internal error` | A fault in the server; the phone keeps the message |

The body of a `200` is `[]` for OwnTracks: anything else can stop its Android app. For Traccar
Client it is `{"ok":true}`, which the app does not read.

These apps report around the clock. While the public window is closed, the server lets go of the
positions of a phone it has not approved, so such a phone does not hold days of its whereabouts.

### Units

The door converts each app's units into the frozen format's.

| App | Time | Speed | Heading | Accuracy |
| --- | --- | --- | --- | --- |
| OwnTracks | `tst`, seconds | `vel`, km/h | `cog`, degrees | `acc`, metres |
| Traccar Client (form fields) | `timestamp`, seconds | `speed`, knots | `bearing` or `heading`, degrees | `accuracy`, metres |
| Traccar Client 9 (JSON) | `timestamp`, an ISO 8601 text with its zone | `coords.speed`, m/s | `coords.heading`, degrees | `coords.accuracy`, metres |

- A speed in km/h is divided by 3.6. A speed in knots is multiplied by 1852/3600.
- OwnTracks leaves out `vel`, `cog` and `acc` when they are zero. A missing value means "not said".
- OwnTracks for Android also sends `_id`, `bs`, `conn`, `created_at`, `m`, `source` and `vac`.
  The door ignores them. The time is `tst`, when the fix was taken; `created_at` is when the
  message was made, and is not used.
- Traccar Client's time may also be milliseconds, or an ISO 8601 text with its zone (`Z` or an
  offset). A time without a zone is not used.
- Traccar Client's position is `lat` and `lon`, or `location=<lat>,<lon>`. Its fields may come in
  the body or in the address. Where a name is in both, the body wins.
- Traccar Client 9 sends JSON when its content type says `application/json`: `device_id`, and
  `location` with `timestamp` and `coords` (`latitude`, `longitude`, `speed`, `heading`,
  `accuracy`).

### Who a phone is

- **OwnTracks**: the user name it signs in with, plus the device name it gives. The device name is
  the `X-Limit-D` header, else `?d=` in the address, else the last part of the message's topic, else
  its two-letter tracker id.
- **Traccar Client**: its `id` field (or `deviceid`); in JSON, `device_id`.

The device id is `ot-` or `tc-`, then the phone's own name cut down to 16 characters, then 32 hex
digits of an HMAC (a signature made with a key) under the upload key. The same phone always gets
the same id, and nothing is stored to make it so. A new name, or a new upload key, makes a new
phone. Nobody who holds only the app's key can work an id out and upload as an approved phone.

Some messages show that a phone is alive but carry no position to keep: an OwnTracks ping
(`"t": "p"`, the last place under the current time), an OwnTracks status, waypoint, transition or
card message, and a Traccar Client message with no position. They store no position.

OwnTracks can encrypt its messages. The server cannot read those. Take the encryption key out of
the app's settings; the server's log says so when it meets one.

### What these phones cannot say

They send positions and nothing else. They have no Start button, no Stop button, no driver, no
health report and no Share live switch. The operator does the rest, on the operator page or with
`track-admin.mjs`:

- **The start.** With no start set by hand, the run begins the moment the primary phone is seen at
  the garage once the public window is open: hours early if the car waits there. So set the start
  time before the public window opens, then press **Start now** on the operator page as the car
  leaves.
- **The driver.** Press **Set driver** (or `set driver=<name>`) at every change. The phone is taken
  to name that driver from the moment it was set.
- **The finish.** The finish rules work from positions alone. If no finish is recorded, press
  **Finish now**, or set it with `set finish=<time>`.
- **Hiding.** These phones cannot hide the car. Use the operator's `hide`.

The operator's tools judge such a phone by its last position: it sends no health report and has no
Start button.

### Setting up a phone

[phones.md](phones.md) gives each app's settings and the QR code of the operator page.
[phones-reference.md](phones-reference.md) makes the link by hand, and has a `curl` command that
tries a door without a phone. `X-Track-Result` in the answer says what
became of the message.

A phone that is not approved gets `503 not approved` while the public window is open, and `200`
with `X-Track-Result: unapproved` while it is closed. Nothing of it is stored either way.

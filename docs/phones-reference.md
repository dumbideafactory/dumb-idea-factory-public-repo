# Phones: technical reference

This page is for people who work on the code, or who test a server by hand. To set up the phones
for a run, read [phones.md](phones.md): it has everything the crew and the operator need.

## Where each app sends, and with which key

| | OwnTracks | Traccar Client | Route Manager |
| --- | --- | --- | --- |
| The key it sends | The upload key, as its password | The upload key, as the last part of its server address | The app's key, or the upload key, built into the app |
| Where it sends | `POST /api/track/owntracks` | `POST /api/track/traccar/<key>` | `POST /api/track/ingest` |
| Health in the operator's status | No | No | Yes: in front or in the background, location permission, queue, last fix |

A position from GPS is called a fix. The server turns what OwnTracks and Traccar Client send into
the same upload as Route Manager's (`server/src/liveBridge.ts`). It then goes through the same
checks, the same storage and the same approval. The addresses these two apps send to are called
the doors. [protocol.md](protocol.md) describes the uploads, the doors and every answer in detail.

The doors take the upload key, `TRACK_INGEST_KEY`, and no other. Without it set on the server they
answer 503, and the phones keep what they have.

## OwnTracks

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

### Its QR code, made by hand

The operator page draws the code ([phones.md](phones.md#set-up-a-phone-from-the-operator-page)).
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

## A phone approved late

Inside the public window the server tells a phone that is not approved to
keep its positions (503), and both apps send them again by themselves. Traccar Client tries again
after 5 seconds and then less often, up to every 5 minutes; OwnTracks for Android doubles its wait,
up to every 2 minutes. So positions can take that long to appear after the approval. Outside the
window they are let go.

## The list of phones waiting for approval

The server lists up to 20 phones that are not approved. When the list is full, a phone that has
been silent for an hour gives up its place. `forget <id>` takes one phone off the list, and
`forget-pending` takes them all (`node server/scripts/track-admin.mjs`).

## What a phone keeps when it cannot reach the server

The server answers "ok" to a batch of fixes only after it is on the disk, and a phone deletes
only what the server has acknowledged. When the server cannot take a batch now, it answers 503
or 429, and the phone keeps the batch. That happens when a deployed server has no key, the
tracker is switched off in the settings or not configured, the disk cannot be written, or the
server is busy. While the operator has switched the tracker off (`track-admin.mjs disable`), the
server answers the app with 200 but acknowledges nothing, so the app keeps its fixes then too.

### Route Manager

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

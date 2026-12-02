# Start here: your team's tracker, step by step

This page is for the person on the team who sets up the tracker. You do not need to be a
programmer. You will click through a few web pages, copy and paste a few values, and type one
command. Plan on about an hour, spread over a few days, and a rehearsal before the run.

If you get stuck, an AI assistant can walk you through it: [setup-with-ai.md](setup-with-ai.md)
has a message to paste into one.

## What you will end up with

- **A server of your own** on Render, a hosting company. It runs all the time, on your account.
- **A public page**, at an address that ends in `.onrender.com/track/` (or on your own
  website), that shows your car on a map during the run, and not the car before the start.
- **An operator page**, at the same address with `/track/admin.html`, where you approve the
  phones, start the run, name the driver and hide the car if you need to.
- **Phones in the car** that report their position with a free GPS app: OwnTracks or Traccar
  Client, on iPhone or Android.

**What this setup does not give you: Route Manager**, the project's crew app with the flight map,
alerts, road reports, route ranking and trip panel. It is not in the App Store. A team that
wants it builds it from the code, which needs someone who can work with a command line, a paid
Apple Developer membership and the data accounts behind its features
([route-manager.md](route-manager.md)). The tracker works without it.

**Not driving New York to Los Angeles?** The tracker can follow a start, a finish and routes of
your own. Read [your-route.md](your-route.md) before step 2: you then make your server from your
own copy of the code, which needs a free GitHub account, and someone with a computer and a
command line makes the route file.

## What you need

- **A Render account**: sign up at <https://render.com>. Render needs a card, because the
  tracker uses a paid server and a small disk, so the run survives a restart. In 2026 Render
  listed its Starter server at $7 a month and disks at $0.25 per GB a month, so this setup is
  about $7.25 a month, billed by the second while it exists. Check
  <https://render.com/pricing> for today's prices.
- **A computer** with a web browser, for the setup and for the operator page on the day.
- **One or two phones** that ride in the car.
- **A password manager**, or another safe place, for two keys.

You do not need a GitHub account (unless you use your own route), and you do not need to install
anything on your computer. A few extras need a command line: see
[What needs a command line](#what-needs-a-command-line).

**When to do each step.** About two weeks before the run: steps 1 to 6. A few days before: the
rehearsal, step 7. On the day: step 8. Render bills from step 2 until you delete the server.

## The words used here

| Word | What it means |
| --- | --- |
| **Server** | The program that receives the phones' positions and shows the page. It runs on Render. |
| **Operator** | The person who runs the tracker on the day, from the operator page. Often you. |
| **Operator key** | The password of the operator page. Render makes it for you. Never give it to a phone or post it anywhere. |
| **Upload key** | The password the phones send their positions with. You make it in step 1. It goes into each phone. |
| **Approve** | Tell the server that a phone rides in the car. The server keeps positions only from approved phones. |
| **Primary phone** | The first phone you approve. The run follows it first; another approved phone stands in when it has no position. |
| **Public window** | The time the page may show a run: from 3 hours before your departure to 72 hours after. |
| **Preview link** | A private link, made on the operator page, that shows what the server holds outside the public window. For rehearsals. |
| **Blueprint** | Render's word for a file that says what to make. The button in step 2 uses the project's. |
| **Deploy** | Render installing the code and starting the server. |

## Choose your operator

The operator presses **Start now** as the car leaves, **Set driver** at every change of driver,
and **Hide** if the car must come off the page. The operator page works on a phone, a tablet or
a computer.

- **A passenger in the car** can do it all from a phone, and sees the driver changes happen.
- **Someone at home** needs a call or a message from the car at each change of driver, and a
  computer that stays on and online.

Either way, keep the operator key with the operator only.

## Step 1. Make the upload key

The upload key is 64 random letters and digits. Make it on your own computer, so that nobody
else ever sees it. Do not ask a chatbot to make one: it cannot make a truly random key.

**On a Mac:** open the Terminal app (press Command and Space, type `Terminal`, press Return).
Paste this line and press Return:

```
openssl rand -hex 32
```

**On Windows:** open PowerShell (press the Windows key, type `PowerShell`, press Return). Paste
these two lines and press Return:

```
$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
-join ($b | ForEach-Object { $_.ToString('x2') })
```

Either way you get one line of 64 letters and digits, such as `3f9a…`. Copy it into your
password manager, under a name like "Tracker upload key".

## Step 2. Make the server: press the button

Using your own route? Do not press this button: make the server from your own copy, as
[your-route.md](your-route.md#5-put-it-on-your-server) says, then come back for step 3.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/dumbideafactory/dumb-idea-factory-public-repo)

1. Press the button above, and sign in to Render if it asks.
2. Render shows what it will make: one web service called `cannonball-tracker` and a 1 GB disk.
   Give the Blueprint a name of your choosing, such as your team's name.
3. Render asks for **TRACK_INGEST_KEY**. Paste the upload key from step 1.
4. Press **Apply** (or **Deploy Blueprint**). Render now builds the server. The first build takes
   a few minutes.
5. When it is done, open the service in Render's dashboard. At the top you see its address,
   ending in `.onrender.com`. Copy it into your password manager next to the keys. This page
   calls it **YOUR-SERVER** from now on.

The button makes the server from the project's code as it is today. Your server does not change
when the project changes: it takes a new version only when you press **Manual Deploy**, then
**Deploy latest commit**, in Render's dashboard. Never do that in the week of the run.

## Step 3. Copy your operator key

1. In Render's dashboard, open the service, then **Environment** in the menu on the left.
2. Find **TRACK_ADMIN_KEY**. Render made it for you. Show its value (the eye button) and copy
   it.
3. Put it in your password manager as "Tracker operator key".

## Step 4. Check that it works

Open these in your browser, with your address in place of `YOUR-SERVER`:

| Open | You should see |
| --- | --- |
| `https://YOUR-SERVER/api/health` | `{"ok":true}` |
| `https://YOUR-SERVER/track/` | The public page, with **WAITING FOR THE START** and a **Sample plan** tag. |
| `https://YOUR-SERVER/track/admin.html` | The operator page. It asks for the operator key: paste it. |

If one of them does not work, see "When something is wrong" at the end of this page.

## Step 5. Put the phones on the map

Do this for each phone that rides in the car, and only those.

1. On each phone, install **OwnTracks** or **Traccar Client** from the App Store or Google
   Play. Both are free. On Android, choose Traccar Client. OwnTracks on an iPhone, set up by
   hand, is the one that has been tried with a real phone.
2. On your computer, open the operator page and go to **Set up a phone**. Pick the app and the
   kind of phone, type a name for the phone (such as `front-phone`), paste the **upload key**,
   and press **Make the code**.
3. Scan the code the way the operator page says:
   - **OwnTracks:** with the phone's camera, then open the link in OwnTracks.
   - **Traccar Client:** with the scanner in Traccar Client's own settings (the QR symbol).
     **Never with the phone's camera:** that would open the address, upload key and all, in a
     browser.

   Then follow the steps the page shows, and allow the app to use your location **Always**.
4. Press **Clear** on the operator page, so the key is no longer on the screen.
5. Walk outside with the phone for a minute. Under **Phones** on the operator page, the phone
   appears with a name that starts with `ot-` or `tc-`. Press **Approve**. The first phone you
   approve is the primary phone.

The codes have not been tried on a real phone yet. If one does not work, [phones.md](phones.md)
has the settings to type by hand, and what to do on an Android phone.

## Step 6. Tell the server about your run

Until now the page shows a sample plan. Now give it yours. In Render's dashboard, open the
service, then **Environment**, and add these settings (**Add Environment Variable**, a name and a
value each). Then save with **Save and deploy**: Render restarts the server with them. (**Save
only** keeps them without using them until the next deploy.)

| Name | What to put | Example |
| --- | --- | --- |
| `TRACK_DEPART` | When you leave: the date, the time, and your start's offset from UTC (world time). See the examples below. | `2030-05-01T01:30:00-04:00` |
| `TRACK_PLAN_ROUTE` | The route you plan to drive: `central`, `northern` or `southern`. See [the three routes](#the-three-routes-mile-by-mile) below. | `central` |
| `TRACK_PLAN_HOURS` | Your plan time, door to door, stops included, as hours and minutes. | `36:30` |
| `TRACK_STOPS` | Your planned fuel stops, as the mile of the stop and its minutes, separated by commas. Or `none`. Left out, the page uses the plan's own: a stop of about 12 minutes every 470 miles or so. | `466:12, 942:12, 1418:12` |

**The departure, written out.** The offset is how far your start's clock is behind world time.
New York is `-04:00` from mid-March to early November, and `-05:00` the rest of the year:

| Leaving New York at | Write |
| --- | --- |
| 1:30 AM on May 1, 2030 | `2030-05-01T01:30:00-04:00` |
| 1:30 AM on December 3, 2030 | `2030-12-03T01:30:00-05:00` |
| 9:00 PM on October 14, 2030 | `2030-10-14T21:00:00-04:00` |

Starting elsewhere, use your start's own offset: Chicago `-05:00` in summer and `-06:00` in
winter, Denver `-06:00` and `-07:00`, Phoenix `-07:00` all year, Los Angeles `-07:00` and `-08:00`.

Then open your public page again. The **Sample plan** tag is gone. If the page says it is not
set up, a value is wrong: Render's **Logs** show a line `[track] NOT CONFIGURED:` that says
which one and why. [settings.md](settings.md) explains every setting, and the others you can
add, such as showing the current speed.

### The three routes, mile by mile

Each stop in `TRACK_STOPS` is a mile from the start, along your planned route. These are the
towns the page names, with their mile, to place your stops by. A stop goes between mile 1 and
10 miles short of the finish.

| Central, 2,817 miles, mostly I-70, I-44 and I-40 | Mile |
| --- | --- |
| Harrisburg, PA | 169 |
| Wheeling, WV | 400 |
| Columbus, OH | 528 |
| Indianapolis, IN | 704 |
| St. Louis, MO | 948 |
| Springfield, MO | 1,164 |
| Tulsa, OK | 1,344 |
| Oklahoma City, OK | 1,453 |
| Amarillo, TX | 1,713 |
| Albuquerque, NM | 2,003 |
| Flagstaff, AZ | 2,330 |
| Barstow, CA | 2,683 |

| Northern, 2,857 miles, mostly I-80, then I-70 and I-15 | Mile |
| --- | --- |
| Cleveland, OH | 457 |
| Joliet, IL | 823 |
| Des Moines, IA | 1,136 |
| Omaha, NE | 1,272 |
| North Platte, NE | 1,556 |
| Denver, CO | 1,823 |
| Las Vegas, NV | 2,565 |

| Southern, 3,030 miles, by I-81, I-40, I-30, I-20 and I-10 | Mile |
| --- | --- |
| Harrisburg, PA | 168 |
| Roanoke, VA | 461 |
| Knoxville, TN | 720 |
| Nashville, TN | 896 |
| Memphis, TN | 1,106 |
| Little Rock, AR | 1,242 |
| Dallas, TX | 1,563 |
| El Paso, TX | 2,203 |
| Tucson, AZ | 2,524 |
| Phoenix, AZ | 2,637 |

For example, a stop just past St. Louis on the central route, for 15 minutes, is `950:15`.

### What the public sees, and when

- **At all times:** the three route lines, the start and the finish points, and "Waiting for the
  start". So put a plan's start at a corner or a landmark, not your front door, if you use your
  own route ([your-route.md](your-route.md)).
- **Before the start:** not the car. Not your departure time or your stops either, unless you
  choose to show them ([settings.md](settings.md)).
- **From the start to the finish**, inside the public window: the car, its progress, the
  driver's first name, the next stop and the projected finish.
- **After the finish:** the final time and a table of the drivers.

## Step 7. Rehearse before the day

Drive around the block with the phones a few days before the run, and watch it on a **preview
link**: the operator page makes one under **Preview link**. It shows the drive privately, without
the public page. After the rehearsal, ask yourself: did every phone show up, and did the car move
on the map?

Also drive for half an hour with one phone in airplane mode, then switch it off. The gap should
fill in on the preview link within a few minutes: that is what happens in a stretch without
signal.

A rehearsal on the public page itself, under a "Test in progress" banner, needs the command line,
and so does the clean-up after it: a setting left behind can hide the real run. If nobody on your
team uses a command line, rehearse on a preview link only. Otherwise follow
[runbook.md](runbook.md); an AI assistant can help you through it
([setup-with-ai.md](setup-with-ai.md)).

## Step 8. On the day

Everything on the day is on the operator page. The command-line tools in
[runbook.md](runbook.md) are extras.

1. Have the operator page open, signed in, on a phone, a tablet or a computer, with a charger.
2. **Before the public window opens**, 3 hours before your departure, press **Set start** with
   your planned departure time. Without it, the page goes live as soon as the primary phone is
   seen at the start, which can be hours before the car leaves.
3. **As the car leaves**, press **Start now**. The page asks before it sets the start.
4. **At each change of driver**, use **Set driver**.
5. **The finish** is found by itself when the car arrives.
6. **Hide**, at the top, takes the car off the public page at once. **Show** brings it back.

If the operator's computer dies or loses its connection, nothing stops: the server and the phones
carry on without it. Open the operator page on another device, a phone will do, and sign in with
the operator key.

[runbook.md](runbook.md) is the full checklist for the weeks, days and hours before, and what to
do when something goes wrong.

## Put the page on your website

Any website builder that can show another page in a box (an "embed" or "iframe" element) can show
your tracker. Use `https://YOUR-SERVER/track/` as the address, 980 pixels wide and 700 tall.
[embedding.md](embedding.md) has the sizes for phones and the details.

## After the run

The public page stays on the finished run, with the final time and the drivers, for as long as
the server runs. **That page lives on your server:** deleting the server takes it off your
website too. Keep the server while you want the results page up.

When you are done with it, delete the service in Render's dashboard (**Settings**, at the
bottom). That deletes the disk with the stored positions, and the bill stops. To keep a copy of
the drive first, see "After the finish" in [runbook.md](runbook.md); that copy needs the command
line.

## What needs a command line

Steps 1 to 8 need only a browser, apart from the one line in step 1. These need a copy of the
code on a computer, Node.js and the command line (Terminal on a Mac, PowerShell on Windows):

- your own start, finish and routes ([your-route.md](your-route.md));
- a rehearsal on the public page under a test banner, and the clean-up after it;
- the preflight check, which answers GO or NO-GO before each phase of the day;
- the watcher, which raises the alarm on a computer during the run;
- keeping a copy of the log after the finish;
- building Route Manager ([route-manager.md](route-manager.md)).

[runbook.md](runbook.md) covers the first five. A coding assistant such as Claude Code can run
them with you ([setup-with-ai.md](setup-with-ai.md#with-a-coding-assistant)).

## When something is wrong

| What you see | What it means | What to do |
| --- | --- | --- |
| The build failed in Render | Render could not install the server. | Open the service's **Events**, then the failed deploy, and read the last red lines. Press **Manual Deploy** once to try again. If it fails again, ask in the project's issues. |
| `/api/health` does not answer | The server is not running yet, or has stopped. | Wait for the deploy to finish. Then look at **Logs** in Render. |
| The operator page says the key is wrong, or shows nothing | The operator key was not copied whole, or has a space at either end. | Copy **TRACK_ADMIN_KEY** again from Render's **Environment** page. |
| A phone never appears under Phones | The phone cannot reach the server, or its upload key is wrong. | Make a new code on the operator page and set the phone up again. Check that location is set to **Always**. |
| Scanning a Traccar Client code opened a web page | It was scanned with the camera, not with Traccar Client's own scanner. | Close the page. Scan again with the scanner in Traccar Client's settings. |
| Render's **Logs** say `TRACK_INGEST_KEY` is ignored, or no phone can send | The upload key is shorter than 32 characters, or the same as the operator key. A key with signs other than letters and digits breaks Traccar Client. | Make a new one (step 1), put it in **Environment** as `TRACK_INGEST_KEY`, save, and set up every phone again. |
| The page says it is not set up | One of the run's settings in step 6 cannot be used. | Render's **Logs** name the setting and the problem. |
| The car is not on the public page during a rehearsal | The public window is not open yet: it opens 3 hours before your departure. | Watch a rehearsal on a preview link (step 7). |

More, each as symptom, cause and fix: "Incidents" in [runbook.md](runbook.md). Questions go to
the project's [Discussions](https://github.com/dumbideafactory/dumb-idea-factory-public-repo/discussions)
on GitHub, with a free account. Never post a key there.

## What has been tried

| Part | Tried |
| --- | --- |
| OwnTracks on an iPhone, set up by hand, against a server set up from these docs | Yes |
| The Deploy to Render button, on a new Render account | Not yet |
| The QR codes and setup links of the operator page, on a real phone | Not yet |
| Traccar Client on a real phone | Not yet: only in the tests |
| Any Android phone | Not yet: only in the tests |
| A server made from your own copy, for your own route | Not yet |

Rehearse every step before the day. If a screen in Render does not match these steps,
[hosting.md](hosting.md) sets up the same server by hand. If a code does not work on a phone,
[phones.md](phones.md) has the settings to type by hand.

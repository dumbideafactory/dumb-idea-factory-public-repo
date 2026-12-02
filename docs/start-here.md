# Start here: your team's tracker, step by step

This page is for the person on the team who sets up the tracker. You do not need to be a
programmer. You will click through a few web pages, copy and paste a few values, and type one
command. Plan on about an hour, spread over a few days, and a rehearsal before the run.

If you get stuck, an AI assistant can walk you through it: [setup-with-ai.md](setup-with-ai.md)
has a message to paste into one.

## What you will end up with

- **A server of your own** on Render, a hosting company. It runs all the time, on your account.
- **A public page**, at an address that ends in `.onrender.com/track/` (or on your own
  website), that shows your car on a map during the run, and nothing before the start.
- **An operator page**, at the same address with `/track/admin.html`, where you approve the
  phones, start the run, name the driver and hide the car if you need to.
- **Phones in the car** that report their position with a free GPS app: OwnTracks or Traccar
  Client, on iPhone or Android.

## What you need

- **A Render account**: sign up at <https://render.com>. Render needs a card, because the
  tracker uses a paid server and a small disk, so the run survives a restart. It costs a few
  dollars a month while it runs; see <https://render.com/pricing>. Delete the service after the
  run and the bill stops.
- **A computer** with a web browser, for the setup and for the operator page on the day.
- **One or two phones** that ride in the car.
- **A password manager**, or another safe place, for two keys.

You do not need a GitHub account, and you do not need to install anything.

## The words used here

| Word | What it means |
| --- | --- |
| **Server** | The program that receives the phones' positions and shows the page. It runs on Render. |
| **Operator** | The person who runs the tracker on the day, from the operator page. Often you. |
| **Operator key** | The password of the operator page. Render makes it for you. Never give it to a phone or post it anywhere. |
| **Upload key** | The password the phones send their positions with. You make it in step 1. It goes into each phone. |
| **Approve** | Tell the server that a phone rides in the car. The server keeps positions only from approved phones. |
| **Public window** | The time the page may show a run: from 3 hours before your departure to 72 hours after. |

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
   Play. Both are free. OwnTracks on an iPhone is the one that has been tried with a real phone.
2. On your computer, open the operator page and go to **Set up a phone**. Pick the app and the
   kind of phone, type a name for the phone (such as `front-phone`), paste the **upload key**,
   and press **Make the code**.
3. Scan the QR code with the phone's camera, and follow the steps the page shows. Allow the app
   to use your location **Always**.
4. Press **Clear** on the operator page, so the key is no longer on the screen.
5. Walk outside with the phone for a minute. Under **Phones** on the operator page, the phone
   appears with a name that starts with `ot-` or `tc-`. Press **Approve**. The first phone you
   approve leads the run.

[phones.md](phones.md) has the settings to type by hand if the QR code does not work, and what
to do on an Android phone.

## Step 6. Tell the server about your run

Until now the page shows a sample plan. Now give it yours. In Render's dashboard, open the
service, then **Environment**, and add these settings (**Add Environment Variable**, a name and a
value each). Press **Save** at the end: Render restarts the server with them.

| Name | What to put | Example |
| --- | --- | --- |
| `TRACK_DEPART` | When you leave: date, time, and New York's offset from UTC. That is `-04:00` from mid-March to early November, and `-05:00` the rest of the year. | `2030-05-01T01:30:00-04:00` |
| `TRACK_PLAN_ROUTE` | The route you plan to drive: `central`, `northern` or `southern`. | `central` |
| `TRACK_PLAN_HOURS` | Your plan time, door to door, stops included, as hours and minutes. | `36:30` |
| `TRACK_STOPS` | Your planned fuel stops, as the mile of the stop and its minutes, separated by commas. Or `none`. | `466:12, 942:12, 1418:12` |

Then open your public page again. The **Sample plan** tag is gone. If the page says it is not
set up, a value is wrong: Render's **Logs** show a line `[track] NOT CONFIGURED:` that says
which one and why. [settings.md](settings.md) explains every setting, and the others you can
add, such as showing the current speed.

## Step 7. Rehearse before the day

Drive around the block with the phones a few days before the run, and watch it on a **preview
link**: the operator page makes one under **Preview link**. It shows the drive privately, without
the public page. After the rehearsal, ask yourself: did every phone show up, and did the car move
on the map?

For a full rehearsal on the public page itself, with a "Test in progress" banner, and for the
clean-up after it, follow [runbook.md](runbook.md). Those steps use a command line on your
computer; an AI assistant can help you through them ([setup-with-ai.md](setup-with-ai.md)).

## Step 8. On the day

- Have the operator page open, signed in, on a computer or a tablet with a charger.
- When the car leaves, press **Start now**. At each change of driver, use **Set driver**.
- The finish is found by itself when the car arrives.
- **Hide**, at the top, takes the car off the public page at once. **Show** brings it back.

[runbook.md](runbook.md) is the full checklist for the weeks, days and hours before, and what to
do when something goes wrong.

## Put the page on your website

Any website builder that can show another page in a box (an "embed" or "iframe" element) can show
your tracker. Use `https://YOUR-SERVER/track/` as the address, 980 pixels wide and 700 tall.
[embedding.md](embedding.md) has the sizes for phones and the details.

## After the run

Delete the service in Render's dashboard (**Settings**, at the bottom). That deletes the disk with
the stored positions, and the bill stops. To keep a copy of the drive first, see "After the
finish" in [runbook.md](runbook.md).

## When something is wrong

| What you see | What it means | What to do |
| --- | --- | --- |
| The build failed in Render | Render could not install the server. | Open the service's **Events**, then the failed deploy, and read the last red lines. Press **Manual Deploy** once to try again. If it fails again, ask in the project's issues. |
| `/api/health` does not answer | The server is not running yet, or has stopped. | Wait for the deploy to finish. Then look at **Logs** in Render. |
| The operator page says the key is wrong, or shows nothing | The operator key was not copied whole, or has a space at either end. | Copy **TRACK_ADMIN_KEY** again from Render's **Environment** page. |
| A phone never appears under Phones | The phone cannot reach the server, or its upload key is wrong. | Make a new code on the operator page and set the phone up again. Check that location is set to **Always**. |
| Render's **Logs** say `TRACK_INGEST_KEY` is ignored, or no phone can send | The upload key is shorter than 32 characters, or the same as the operator key. A key with signs other than letters and digits breaks Traccar Client. | Make a new one (step 1), put it in **Environment** as `TRACK_INGEST_KEY`, save, and set up every phone again. |
| The page says it is not set up | One of the run's settings in step 6 cannot be used. | Render's **Logs** name the setting and the problem. |
| The car is not on the public page during a rehearsal | The public window is not open yet: it opens 3 hours before your departure. | Watch a rehearsal on a preview link (step 7). |

More, each as symptom, cause and fix: "Incidents" in [runbook.md](runbook.md).

## What has not been tested

The button itself (step 2) is new and has not been tried end to end on a fresh Render account.
If a screen in Render does not match these steps, [hosting.md](hosting.md) sets up the same
server by hand.

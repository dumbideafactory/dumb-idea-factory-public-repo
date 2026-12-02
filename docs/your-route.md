# Your own start, finish and routes

The tracker ships with one drive: New York to Los Angeles, on three routes. If your team starts
or finishes somewhere else, or drives other roads, this page shows how to give the tracker your
own drive. You write a short file, run one command, and set one setting on your server.

**What it takes.** Someone on the team with a computer, Node.js, the command line and a copy of
the code, as in [quick-start.md](quick-start.md). An AI assistant can talk them through it. The
command asks a public map server for the roads, so the computer must be online. Your server is
then made from your own copy of the code on GitHub, which needs a free GitHub account
([step 5](#5-put-it-on-your-server)). Do this before you make your server, if you can.

## 1. Find the positions of your places

Each place is a position: two numbers, latitude first, such as `40.744127, -73.980208`.

- **Google Maps** (on a computer): right-click the place. The first line of the menu is its
  two numbers. Click them to copy.
- **Apple Maps**: drop a pin on the place, then scroll the pin's card to its coordinates.
- **OpenStreetMap**, on its own website: right-click, then "Show address". The numbers are at the
  top of the list.

West of Greenwich the second number is negative, as it is for every place in the Americas.
Keep the minus sign.

You need:

- **the start**: where the run begins, such as the garage door;
- **the finish**: where it ends, such as the hotel;
- for each route, **the towns it passes through**, in the order you pass them. One every few
  hundred miles is plenty: the map server finds the roads between them. Name a town where your
  route would otherwise take another road, and the towns you want the page to name ("40 mi
  past Columbus").

## 2. Write your route file

Copy the example and open the copy in any text editor:

```
cp server/data/team-route.example.json server/data/team-route.json
```

It looks like this, shortened:

```json
{
 "start": {
  "name": "Example garage, New York, NY",
  "label": "NYC",
  "zone": "Eastern",
  "at": "40.744127, -73.980208"
 },
 "finish": {
  "name": "Example hotel, Redondo Beach, CA",
  "label": "LA",
  "zone": "Pacific",
  "at": "33.844882, -118.395369"
 },
 "routes": [
  {
   "name": "Central",
   "through": [
    { "name": "Harrisburg, PA", "at": "40.2732, -76.8867" },
    { "name": "Columbus, OH", "at": "39.9612, -82.9988" }
   ]
  }
 ]
}
```

What each line means:

| Line | What to write |
| --- | --- |
| `name` | The place's name, as the page should show it. For a town, "Town, ST" works best: the part before the comma names stops and places on the page. |
| `label` | Optional. The short name at that end of the page's route bar, 12 letters at most. Without it the page uses the name up to its first comma. |
| `zone` | Optional. The time zone the page tells that end's times in: `Eastern`, `Central`, `Mountain`, `Arizona`, `Pacific`, `Alaska` or `Hawaii`, or a full name such as `Europe/London`. Without it: Eastern for the start, Pacific for the finish. |
| `at` | The place's two numbers, latitude first, between quote marks. |
| `routes` | One or more routes, up to six. **The first is the one you plan to drive.** The others are drawn too, and the page follows whichever one the car is on. |
| `through` | The towns on that route, in order. A route may have none: then the map server picks the road from the start to the finish. |

Two optional lines are for rare cases. A route's `"id": "i80"` gives it the short name that
settings such as `TRACK_PLAN_ROUTE` use; without it the short name comes from the route's name
(`Central` becomes `central`). A place with `"road": true` only holds the line to that road,
and the page does not name it.

The file is JSON: every name and value between straight quote marks, a comma between two
entries, none after the last. The command says which line is wrong if one is.

**Let an AI assistant write it.** Give an assistant such as Claude the example file and your
plan in plain words, for example "start at our shop in Denver, finish at the hotel in Miami,
through Kansas City, Memphis and Atlanta", and ask it to fill in the file. Check the numbers it
gives on a map before you use them.

## 3. Make the plan

From the repository's root folder:

```
node server/scripts/team-route.mjs
```

It moves each place to the nearest road and says how far, draws every route along the roads,
measures its miles, checks the result with the server's own checks, and writes
`server/data/team-plan.json`. It ends by printing each route's miles and the towns on it.

Read what it prints. A start or finish moved more than about 40 m is worth a look on a map. A
place far from any road is refused: its numbers are likely wrong, or in the wrong order.

The answers of the map server are kept in `server/.route-cache`, so the command can be run
again as often as you like; it only asks for what changed. `--dry-run` checks without writing.
`--help` lists the rest.

## 4. Try it

See the plan in words, with your departure, plan time and stops (all three are the usual
settings, [settings.md](settings.md#the-run)):

```
node server/scripts/track-plan.mjs TRACK_PLAN_FILE=data/team-plan.json TRACK_DEPART=2030-05-01T01:30:00-04:00 TRACK_PLAN_HOURS=36
```

`TRACK_STOPS` places your stops by mile on your own route: the miles are the ones the command
printed.

## 5. Put it on your server

Your server is built from a copy of the code on GitHub, and the plan file has to be in that copy.
A server made with the Deploy to Render button is built from the project's own copy, which you
cannot change. So make your server from a copy of your own, a fork. This path has not been tried
from start to finish yet: rehearse it.

**If you have not made your server yet:**

1. Sign in to GitHub (a free account), open
   <https://github.com/dumbideafactory/dumb-idea-factory-public-repo>, press **Fork**, then
   **Create fork**. Your copy is now at
   `https://github.com/YOUR-NAME/dumb-idea-factory-public-repo`, with your GitHub name in place
   of `YOUR-NAME`.
2. On your copy's page, open the folder `server`, then `data`. Press **Add file**, then
   **Upload files**, drop in `team-plan.json` and `team-route.json` from your computer's
   `server/data` folder, and press **Commit changes**.
3. Follow [start-here.md](start-here.md) as written, except in step 2: in place of the button,
   open this address, with your GitHub name in place of `YOUR-NAME`:

   ```
   https://render.com/deploy?repo=https://github.com/YOUR-NAME/dumb-idea-factory-public-repo
   ```

4. In start-here step 6, also add the setting `TRACK_PLAN_FILE` with the value
   `data/team-plan.json`. `TRACK_PLAN_ROUTE` takes your own route's short name, or leave it out
   for the first route in your file. Place `TRACK_STOPS` by the miles the command printed.

**If your server already runs from the project's copy,** it cannot see your file. Make a new
server from your fork as above, then delete the old one in Render (**Settings**, at the bottom).
The new server has a new address, so set the phones up again on it. Do it before the phones are
set up if you can.

**To change the plan later,** make it again, upload the new `team-plan.json` to the same folder
of your copy, then press **Manual Deploy**, then **Deploy latest commit**, in Render. Never in the
week of the run.

With the command line, `node server/scripts/track-admin.mjs plan` shows the plan the server
runs. Someone who uses Git can commit and push the two files instead of uploading them.

**What is public.** The page shows both ends and every route line to anyone, at all times, as
it does for the plan that ships ([published.md](published.md)). So does the plan file in your
fork: a fork of this repository is public too. Put the start at a corner or a landmark near you rather than your front door if you
would rather not show it.

## Times, and what is still New York to Los Angeles

- **The pace.** Your file holds no times. Until you set `TRACK_PLAN_HOURS`, each route is planned
  at the average moving speed of the plan that ships. Set your own plan time.
- **The time at the car.** The page's "time at the car" knows the four time zones of the lower
  48 states, placed for the roads of the plan that ships. Elsewhere it may be an hour off near a
  zone line, and outside the lower 48 it is wrong.
- **The operator's tools** (`track-admin.mjs`, the operator page, the preflight and the watcher)
  still tell times on Eastern and Pacific clocks.
- **Route Manager**, the project's own phone app, still works on three routes from New York to
  Los Angeles and measures the distance left to its own finish, in Redondo Beach
  ([route-manager.md](route-manager.md)). Its Share live still puts the car on your page. The GPS
  apps (OwnTracks, Traccar Client) know nothing of the route, so they work for any drive.

## Where the roads come from

From OpenStreetMap, through a public OSRM map server, never from a commercial directions service
([CONTRIBUTING.md](../CONTRIBUTING.md), rule 4). The page credits "© OpenStreetMap
contributors" with the lines. The command asks politely, one request at a time, and sends the
server the positions of your places and nothing else. `--router <address>` uses another OSRM
server, such as `https://routing.openstreetmap.de/routed-car`.

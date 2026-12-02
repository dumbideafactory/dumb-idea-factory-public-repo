# Data providers

The MIT licence of this project gives you no rights in any provider's data.

The server can ask the providers below for data. Each one needs an account of your own, except
Planespotters.net, and each has its own terms: what you may store, for how long, what you may show
in public, and what credit it needs. Read those terms before your app or your tracker page shows a
provider's data to anyone. The project cannot know what your account allows.

Every provider is optional. A provider with no key is left out, and the parts of the app that need
it say so or stay hidden. The tracker and its public page use none of them: the page is built from
the phones' positions, the plan file and a free base map.

The settings are explained in `server/.env.example` and in [settings.md](settings.md). The
providers' code is in `server/src/providers/`. The credits the app shows are in
`server/src/credits.ts`.

## The providers at a glance

| Provider | Used for | Settings | Kept on disk | To delete it | Credit the app shows |
| --- | --- | --- | --- | --- | --- |
| ADS-B Exchange, through RapidAPI | Live aircraft around the phone | `RAPIDAPI_KEY`, `RAPIDAPI_HOST`, `ADSBX_HOURLY_CAP` | Counts per grid cell in `aircraft-heat.json`; sightings on saved routes in `saved-routes.json`; with the route monitor, counts in `route-stats.json` and `route-trends.json` | Stop the server; delete `aircraft-heat.json`, `route-stats.json` and `route-trends.json`. A route's sightings go with the route. | ADS-B Exchange: "Live aircraft positions" |
| FlightAware AeroAPI | A flight's route and airline, when the user taps an aircraft | `AEROAPI_KEY`, `AEROAPI_HOURLY_CAP` | Nothing | Nothing to delete | FlightAware AeroAPI: "Flight routes and airlines" |
| Apple Maps Server API | Place search, driving directions, the lines of saved routes | `APPLE_MAPS_KEY_ID`, `APPLE_MAPS_TEAM_ID`, `APPLE_MAPS_PRIVATE_KEY`, `APPLE_HOURLY_CAP` | Each saved route's line, distance and drive time in `saved-routes.json` | Delete the route in the app; or stop the server and delete `saved-routes.json` | Apple Maps: "Place search and driving directions" |
| TomTom | Road incidents, traffic speeds, fuel stations | `TOMTOM_KEY`, `TOMTOM_TRAFFIC_KEY`, `TOMTOM_SEARCH_KEY`, `TOMTOM_HOURLY_CAP`, `TOMTOM_FLOW_CAP`, `TOMTOM_FUEL_CAP` | With the route monitor, counts in `route-stats.json` | Stop the server; delete `route-stats.json` | TomTom: "Road incidents, traffic speeds and fuel stations" |
| HERE | Road incidents | `HERE_API_KEY`, `HERE_HOURLY_CAP` | With the route monitor, counts in `route-stats.json` | Stop the server; delete `route-stats.json` | HERE: "Road incidents" |
| Waze reports, through a third-party reseller | Police and hazard reports from drivers. Off by default. | `WAZE_ENABLED`, `WAZE_API_KEY`, `WAZE_WRAPPER_URL`, `WAZE_HOURLY_CAP`, `WAZE_MONTHLY_CAP` | Counts in `aircraft-heat.json`, `route-stats.json` and `route-trends.json`; the month's number of requests in `waze-budget.json` | Stop the server; delete `aircraft-heat.json`, `route-stats.json` and `route-trends.json` | Waze, through a third-party service: "Police and hazard reports from drivers. Not affiliated with or endorsed by Waze." |
| Visual Crossing | Weather history and forecast along saved routes | `VISUAL_CROSSING_KEY`, `WEATHER_ENABLED`, `WEATHER_HOURLY_CAP`, `WEATHER_FORECAST_HOURLY_CAP` | A weather baseline per grid cell in `weather-climatology.json` | Stop the server; delete `weather-climatology.json` | Visual Crossing: "Weather history and forecast" |
| Google Maps Platform, Routes API | Usual traffic for a planned departure | `GOOGLE_ROUTES_KEY`, `GOOGLE_ROUTES_HOURLY_CAP` | Nothing | Nothing to delete | Google Maps Platform: "Usual traffic for a planned departure" |
| Planespotters.net | Aircraft photos. No key. | `PROVIDER_CONTACT`, `PLANESPOTTERS_HOURLY_CAP` | Nothing | Nothing to delete | Each photo's photographer and a link back, under the photo |

All files are in `DATA_DIR`. When it is not set, that is `./.data` in the folder the server is
started from (`server/` with `npm start`). On a host, point `DATA_DIR` at a disk that outlives a
restart.

The app's "Data sources and licences" screen shows the credit of each provider the server is set
up to use. The server works that list out from its settings on every call to `GET /api/version`.
Your provider's terms may ask for more than that line: a logo, a link, or a credit on a map. Add
what they ask for.

## The route ranking

Route Manager's Routes panel ranks its three New York to Los Angeles routes
(`GET /api/route-recommendation`, `server/src/routeRisk.ts`). It scores each route on five
things, for the time the car will pass each stretch, and the user picks how they weigh:
**Fastest time** (traffic and weather weigh most), **Balanced** (all five the same) or
**Police-weighted** (police reports weigh most). `ROUTE_WEIGHT_PROFILE` sets the one the server
uses when the app names none.

| What it scores | Where it comes from | Settings |
| --- | --- | --- |
| The routes themselves | Apple Maps, when the user builds the three routes in the app | `APPLE_MAPS_KEY_ID`, `APPLE_MAPS_TEAM_ID`, `APPLE_MAPS_PRIVATE_KEY` |
| Police | Police aircraft near the route (ADS-B Exchange), and police reports from drivers (Waze reports) | `RAPIDAPI_KEY`; `WAZE_ENABLED=true` and `WAZE_API_KEY` |
| Accidents and road work | TomTom and HERE incidents | `TOMTOM_KEY`, `HERE_API_KEY` |
| Traffic | TomTom Traffic Flow (switch the product on in the TomTom account) | `TOMTOM_KEY` |
| Weather | Visual Crossing: the usual weather for the time of year, and the forecast up to 15 days ahead | `VISUAL_CROSSING_KEY` |

All but the weather come from the **route monitor**, which samples a stretch of the routes every
minute: set `ROUTE_MONITOR_ENABLED=true`. It keeps half of each provider's hourly cap for the
app. The ranking grows surer as samples build up: each route shows Low, Med or High, and it
takes days of sampling to reach High. So switch the monitor on well before the run. A part
whose provider is not set up gets no samples and stays at its starting guess; without Visual
Crossing, the weather is left out. The tunable settings are in `server/.env.example`,
under the route monitor.

The ranking is a help to plan with, not advice to break any law. Drivers obey every traffic law,
all the way ([DISCLAIMER.md](../DISCLAIMER.md)).

## How to delete what a provider left

The server keeps these counts in memory as well. It writes them back to disk at most once a minute,
and when it stops. A file deleted while the server runs comes back. So:

1. Stop the server.
2. Delete the files, from the host's disk (`DATA_DIR`).
3. Start the server. Each store begins empty.

Several files hold counts from more than one provider. Deleting a file deletes all of them. The
copies kept in memory (the caches) go when the server stops.

The route monitor is off by default (`ROUTE_MONITOR_ENABLED=false`). Without it, nothing is written
to `route-stats.json` or `route-trends.json`.

## Each provider

### ADS-B Exchange, through RapidAPI

- **Used for:** the aircraft within a radius of the phone (`GET /api/aircraft`). Also the
  background alerts, and the counts behind the heat map and the route ranking.
- **Settings:** `RAPIDAPI_KEY`, `RAPIDAPI_HOST` (`adsbexchange-com1.p.rapidapi.com`),
  `ADSBX_HOURLY_CAP` (300 an hour).
- **Sent to it:** a point and a radius: the phone's position, or a point on a saved route when the
  route monitor samples it.
- **Kept in memory:** each area's answer for 16 seconds, and the last good answer for up to 3
  minutes when the provider fails. The tracks of police aircraft, for up to 2 hours, to tell
  circling and patrolling apart. None of these is written to disk.
- **Kept on disk:**
  - `aircraft-heat.json`: for each grid cell about 5.5 km across, how many military, police,
    government and other notable aircraft were seen there, how many police patrols, and when the
    cell last saw anything. A cell with nothing new for 120 days is dropped. The same file holds
    the Waze counts.
  - `saved-routes.json`: for each saved route, up to 200 sightings of police aircraft circling or
    patrolling near it: the aircraft's ICAO address (a code that names one aircraft), what it did,
    where and when.
  - With the route monitor on, `route-stats.json` (how often each piece of road had a police
    aircraft) and `route-trends.json` (the last 90 daily totals for each saved route).
- **To delete:** stop the server, then delete `aircraft-heat.json`, `route-stats.json` and
  `route-trends.json`. A route's sightings go with the route: delete the route in the app, or delete
  `saved-routes.json` with the server stopped.
- **Credit:** ADS-B Exchange, "Live aircraft positions", `https://www.adsbexchange.com`.

### FlightAware AeroAPI

- **Used for:** the route, airline, aircraft and times of one flight, when the user taps an
  aircraft (`GET /api/flight/:ident`). Each address may ask 10 times a minute.
- **Settings:** `AEROAPI_KEY`, `AEROAPI_HOURLY_CAP` (100 an hour).
- **Sent to it:** the flight's call sign.
- **Kept in memory:** each flight's answer for 5 minutes.
- **Kept on disk:** nothing.
- **Credit:** FlightAware AeroAPI, "Flight routes and airlines", `https://www.flightaware.com`.

### Apple Maps Server API

- **Used for:** the destination search (`GET /api/place/search`), driving directions
  (`GET /api/directions`), the lines of saved routes (`PUT /api/routes/:id`, one request per leg),
  and Apple's drive time as a check on the route ranking.
- **Settings:** `APPLE_MAPS_KEY_ID`, `APPLE_MAPS_TEAM_ID`, `APPLE_MAPS_PRIVATE_KEY` (a MapKit key
  from the Apple Developer portal), `APPLE_HOURLY_CAP` (1000 an hour), `APPLE_ETA_TTL_MS`.
- **Sent to it:** the search words and, if the app has one, the phone's position to search near; the
  start and end of each route asked for.
- **Kept in memory:** searches for 60 seconds, directions for 30 minutes, drive times for 8 minutes.
- **Kept on disk:** `saved-routes.json` keeps each saved route: its name, the points the user chose,
  the line built from Apple's directions, its distance and Apple's drive time. Up to three routes.
- **To delete:** delete the route in the app (`DELETE /api/routes/:id`), or stop the server and
  delete `saved-routes.json`.
- **Never published on the tracker page.** The tracker's route lines come from OpenStreetMap data
  only. Lines from a commercial directions service may not be republished.
- **Credit:** Apple Maps, "Place search and driving directions", `https://www.apple.com/maps/`.

### TomTom

- **Used for:** road incidents along a route (`GET` and `POST /api/route-conditions`), traffic
  speeds for the route ranking (Traffic Flow), and fuel stations along a route
  (`POST /api/route-fuel`, Search).
- **Settings:** `TOMTOM_KEY`; optional keys of their own for Traffic Flow (`TOMTOM_TRAFFIC_KEY`)
  and Search (`TOMTOM_SEARCH_KEY`), each falling back to `TOMTOM_KEY`; the caps
  `TOMTOM_HOURLY_CAP` (80 an hour), `TOMTOM_FLOW_CAP` (80) and `TOMTOM_FUEL_CAP` (60);
  `ROUTE_TRAFFIC_JAM_RATIO`.
- **Sent to it:** a box around a route, a point on a route, or a route's line.
- **Kept in memory:** incidents for 90 seconds, traffic speeds for 60 seconds, fuel stations for 5
  minutes.
- **Kept on disk:** with the route monitor on, `route-stats.json` keeps counts for each piece of
  road: how often an accident or roadworks was reported, the delays reported, and how often traffic
  was slow. The counts halve every 75 days (`ROUTE_DECAY_HALFLIFE_DAYS`). A piece of road with no
  sample for 180 days is dropped.
- **To delete:** stop the server and delete `route-stats.json`. It also holds the counts from the
  other providers.
- **Also:** the provider checks at `GET /api/monitor/diag` (operator key only) send up to 4 TomTom
  requests each, at most `DIAG_CHECKS_PER_HOUR` times an hour (6).
- **Credit:** TomTom, "Road incidents, traffic speeds and fuel stations", `https://www.tomtom.com`.

### HERE

- **Used for:** road incidents, beside TomTom's.
- **Settings:** `HERE_API_KEY`, `HERE_HOURLY_CAP` (120 an hour). Only the `apiKey` form of sign-in
  is built.
- **Sent to it:** a box around a route.
- **Kept in memory:** incidents for 90 seconds.
- **Kept on disk:** with the route monitor on, the same counts as TomTom's, in `route-stats.json`.
- **To delete:** stop the server and delete `route-stats.json`.
- **Credit:** HERE, "Road incidents", `https://www.here.com`.

### Waze reports, through a third-party reseller

Off unless `WAZE_ENABLED=true` and `WAZE_API_KEY` are both set. `WAZE_ENABLED` is read on every
request, so the host's settings can switch it without a new deploy. The default endpoint is
OpenWeb Ninja's Waze API; `WAZE_WRAPPER_URL` names another.

The warning that goes with these reports, word for word as the server prints it at start when they
are on (`WAZE_NOTICE` in `server/src/providers/traffic.ts`):

> Waze reports come from a third-party reseller of Waze data, not from Waze. They are not licensed
> or endorsed by Waze. Switching them on uses your own account with that reseller, at your own
> risk, under its terms and Waze's; you are responsible for following them. The server keeps
> counts, never the reports themselves, in DATA_DIR (./.data by default). aircraft-heat.json keeps
> a count and a fading rate of police reports for each grid cell about 5 km across. It also keeps
> the time of each cell's latest report. With the route monitor on (ROUTE_MONITOR_ENABLED=true),
> route-stats.json keeps how often each route segment had a police report, as counts that halve
> every 75 days. The monitor also keeps the last 90 daily totals of those counts for each saved
> route, in route-trends.json. These counts stay in those files until you delete them. While the
> server keeps updating a file, it drops grid cells with nothing new for 120 days and route
> segments with no sample for 180 days. To delete the counts, stop the server and delete those
> three files. This also deletes the aircraft and route counts kept in them.

- **Used for:** police and hazard reports on the road, for the road report overlay, the heat map
  and the route ranking. The server asks for alerts only, not traffic jams.
- **Settings:** `WAZE_ENABLED`, `WAZE_API_KEY`, `WAZE_WRAPPER_URL`, `WAZE_HOURLY_CAP` (60 an
  hour), `WAZE_MONTHLY_CAP` (10,000 a month: set it to your plan's),
  `WAZE_MONTHLY_RESERVE_FRACTION`, `ROUTE_WAZE_SAMPLE_EVERY`.
- **Sent to it:** a box around a route, or around the part of the map the user looks at.
- **Kept on disk:** the counts the notice above describes, and `waze-budget.json`: this month's
  number of requests to the reseller, so the monthly cap holds across restarts. It holds no reports.
- **To delete:** as the notice says. `waze-budget.json` starts again each month.
- **Credit:** Waze, through a third-party service, "Police and hazard reports from drivers. Not
  affiliated with or endorsed by Waze.", `https://www.waze.com`. Answers that used Waze reports
  name it the same way in their `attribution` list.

### Visual Crossing

- **Used for:** the weather axis of the route ranking: a baseline of what is normal at each place
  for the time of year, from several years of daily history, and the forecast for up to 15 days
  ahead.
- **Settings:** `VISUAL_CROSSING_KEY`, `WEATHER_ENABLED`, `WEATHER_HOURLY_CAP` (1,000 history
  requests an hour), `WEATHER_FORECAST_HOURLY_CAP` (600 forecast requests an hour), and the
  `WEATHER_...` settings in `server/.env.example` that pace the baseline and the forecast.
- **Sent to it:** the centres of the grid cells that the saved routes cross, and date ranges.
- **Kept in memory:** each cell's forecast, fetched again after 3 hours and not used after 12; the
  history answers for 24 hours.
- **Kept on disk:** `weather-climatology.json`: for each cell the saved routes cross (half a degree
  across), 24 half-month baselines: how likely bad weather is, the chance of rain and of snow, the
  mean wind, the share of low-visibility days, how many years and days they were built from, and
  when. A baseline is built again when it is about 10 months old.
- **To delete:** stop the server and delete `weather-climatology.json`.
- **Also:** each provider check at `GET /api/monitor/diag` asks for one history window, about 16
  days of records.
- **Credit:** Visual Crossing, "Weather history and forecast", `https://www.visualcrossing.com`.

### Google Maps Platform, Routes API

- **Used for:** how long each saved route usually takes when you plan to leave, from Google's
  traffic history for that day and hour. The route ranking blends it in.
- **Settings:** `GOOGLE_ROUTES_KEY` (with the Routes API switched on), `GOOGLE_ROUTES_HOURLY_CAP`
  (100 an hour), `GOOGLE_FORWARD_HORIZON_DAYS`.
- **Sent to it:** the start and end of a saved route, and a departure time.
- **Kept in memory:** the answers, for minutes.
- **Kept on disk:** nothing.
- **Credit:** Google Maps Platform, "Usual traffic for a planned departure",
  `https://mapsplatform.google.com`.

### Planespotters.net

- **Used for:** a photo of the aircraft the user taps (`GET /api/aircraft/:hex/photo`). The server
  finds the photo; the phone then loads the picture from Planespotters itself.
- **Settings:** no key. `PROVIDER_CONTACT`: an address or a web page added to the server's
  User-Agent, so that the provider can reach you about your server's traffic instead of blocking
  it. `PLANESPOTTERS_HOURLY_CAP` (1000 an hour).
- **Sent to it:** the aircraft's ICAO address.
- **Kept in memory:** each aircraft's answer (the photo's address, the photographer, a link) for
  24 hours.
- **Kept on disk:** nothing.
- **Credit:** the app shows each photo's photographer and a link back under it, as Planespotters
  asks. Its own credits say: "Aircraft photos: Planespotters.net. Each photo belongs to the
  photographer named under it."

## Files made from several providers

| File | What it holds | From |
| --- | --- | --- |
| `route-trip-proxy.json` | Up to 5,000 rows (`ROUTE_TRIP_PROXY_MAX`) of how long each saved route takes against its free-flow time: the model's own estimates, and the finished runs the app reports at the end of a run (time, miles, departure). | Apple's drive time, TomTom's traffic, Visual Crossing's weather; the app |
| `eta-calibration.json` | The factors fitted to the finished runs. | The rows above |

To delete them, stop the server and delete the files.

## Data that ships with the code

Two sets of data are in the repository. Neither is under the MIT licence. [NOTICE.md](../NOTICE.md)
has their full terms.

### The aircraft lists: plane-alert-db

- **Files:** `server/data/plane-alert-gov.csv`, `server/data/plane-alert-mil.csv`,
  `server/data/plane-alert-pol.csv`.
- **What for:** they tag aircraft as government, military or police
  (`server/src/classify.ts`). The tags drive the alerts and the counts above.
- **Licence:** the database is under the Open Database License 1.0 (ODbL); its contents are under
  the Database Contents License 1.0 (DbCL).
- **Credit:** plane-alert-db, by the sdr-enthusiasts community, under the ODbL 1.0. The app shows
  it.
- **Updating:** `server/scripts/update-plane-alert.sh` replaces the files with newer copies. If you
  change rows yourself and share the result, or run a public service on it, you must offer the
  changed lists under the ODbL as well. The simplest way: send your changes to plane-alert-db.

### The route lines: OpenStreetMap

- **Files:** `server/data/track-plan.json`, `server/data/route-waypoints.json`,
  `server/src/testing/track-plan.fixture.json`.
- **What for:** the lines of the three routes, the miles along them, the stops placed on them, and
  the via points they are drawn through.
- **Licence:** © OpenStreetMap contributors, under the ODbL 1.0.
- **Credit:** "© OpenStreetMap contributors". The public page shows it with the lines, from the
  plan file's `source` block (`plan.source` in `plan.json`).
- **Drawing them again:** `server/scripts/route-geometry.mjs` asks an OSRM server for the roads. The
  public OSRM servers are run for everyone and ask for light use: read the script's header first.
  Lines you draw from OpenStreetMap data and publish stay under the ODbL, with the same credit.
- **Never mix in lines from a commercial directions service.** Their terms do not allow the result
  to be republished, and it cannot go under the ODbL.

## Services the page and the app use directly

These are not asked by the server. Each has terms of its own.

- **OpenFreeMap** draws the base map of the public page. The viewer's browser loads its style and
  tiles from `tiles.openfreemap.org`. Its credit, and OpenStreetMap's and OpenMapTiles', come with
  the style and show in the map's corner. Keep that corner on the page.
- **Apple Maps** (on an iPhone) and **Google Maps** (on Android) draw the map in the app, with
  their own credits. A Google Maps key for Android goes in `APP_ANDROID_MAPS_KEY` when the app is
  built.
- **Expo's update service**, or one of your own, sends over-the-air updates when the build names
  one.

# Notices

The MIT licence in [LICENSE](LICENSE) covers the code in this repository. It does not cover
the data and third-party files listed below. Each of them keeps its own licence, and each
needs the credit given here. If you copy or change one of them, read its section first.

## 1. Aircraft lists from plane-alert-db

Files: `server/data/plane-alert-gov.csv`, `server/data/plane-alert-mil.csv`,
`server/data/plane-alert-pol.csv`.

- Source: the plane-alert-db project, <https://github.com/sdr-enthusiasts/plane-alert-db>.
- Licence: the database is under the Open Database License 1.0 (ODbL,
  <https://opendatacommons.org/licenses/odbl/1-0/>). Its contents are under the Database
  Contents License 1.0 (DbCL, <https://opendatacommons.org/licenses/dbcl/1-0/>).
- Added to this repository on 2026-06-16, as copies of the upstream files.
  `server/scripts/update-plane-alert.sh` replaces them with newer copies.
- Credit: plane-alert-db, by the sdr-enthusiasts community, under the ODbL 1.0. The app shows
  this credit on its "Data sources and licences" screen (`app/src/credits.ts`).

What share-alike means if you change these files:

- You may use, copy and share them, and build on them, as long as the credit and the licence
  go with them.
- If you add, remove or edit rows, the changed files are an adapted database. If you then
  share them, or run a public service on them, you must offer them under the ODbL 1.0 as
  well. Anyone who receives them, or the output of your service, must be able to get the
  whole changed database, or a file of your changes.
- You may not lock them behind technical measures (such as DRM) unless you also offer a copy
  without the lock.
- The ODbL covers these files only. It does not reach the code that reads them, which stays
  under MIT.
- The easiest way to keep all of this simple: send your changes to plane-alert-db, then
  refresh the copies here with the update script.

## 2. Route data from OpenStreetMap

Files: `server/data/track-plan.json`, `server/src/testing/track-plan.fixture.json`,
`server/data/route-waypoints.json`, and any file made from their lines.

- The route lines, the points and miles along them, the stops placed on them and the via
  points are drawn from OpenStreetMap data: © OpenStreetMap contributors
  (<https://www.openstreetmap.org/copyright>).
- Licence: ODbL 1.0. These files, as a whole, are shared under it.
- How they were made: `server/scripts/route-geometry.mjs` asked the public OSRM router
  (<https://router.project-osrm.org>) for the road between each pair of via points, and kept
  the answers. Each plan file names its source and licence in its `source` block.
- The public OSRM servers are run for everyone and ask for light use. Read the header of
  `route-geometry.mjs` before you draw lines again.
- Credit: "© OpenStreetMap contributors". The tracker page shows it on the map with the route
  lines, together with the licence's name.

What share-alike means if you change this data:

- If you change these lines, or make new ones from them or from other OpenStreetMap data,
  and you publish the result (in a repository, on a server or in an app), it stays under the
  ODbL 1.0 with the same credit. Offer the changed data, or a description of your changes, to
  the people who receive it.
- A map, picture or page drawn from the data is a produced work. It must carry the credit,
  but it may be under any licence.
- Never mix in lines, points or distances from a commercial directions service. Their terms
  do not allow the result to be republished, and it cannot go under the ODbL.

## 3. MapLibre GL JS

Files: `server/public/track/vendor/maplibre-gl.js` and `maplibre-gl.css`.

- MapLibre GL JS 5.24.1, copied unchanged from the npm package `maplibre-gl@5.24.1`
  (`server/public/track/vendor/README.txt`).
- Licence: BSD-3-Clause, Copyright (c) 2023, MapLibre contributors. It also contains code from
  Mapbox GL JS v1.13 and earlier (BSD-3-Clause), from glfx.js (MIT) and from d3-color
  (BSD-3-Clause).
- The licence texts of these four are in the licence file MapLibre ships,
  `server/public/track/vendor/maplibre-gl.LICENSE.txt`. Keep that file next to the library.
- `maplibre-gl.js` is a single file with other packages built into it. Their licences ask for
  their notices to go with every copy, and the file above does not hold them. They are listed
  here. The list comes from the library's source map (`dist/maplibre-gl.js.map` in the npm
  package), which names every file the build took in. Each version given is one whose files
  match the build. Each package's licence file, with its full text, is in that package on npm.
  - `@mapbox/point-geometry` 1.1.0: ISC. Copyright (c) 2024, Mapbox.
  - `@mapbox/tiny-sdf` 2.1.0: BSD-2-Clause. Copyright (c) 2016-2024 Mapbox, Inc.
  - `@mapbox/unitbezier` 0.0.1: BSD-2-Clause. Copyright (C) 2008 Apple Inc. All Rights
    Reserved.
  - `@mapbox/vector-tile` 2.0.4: BSD-3-Clause. Copyright (c) 2024, Mapbox.
  - `@mapbox/whoots-js` 3.1.0: ISC. Copyright (c) 2017, Mapbox.
  - `@maplibre/geojson-vt` 6.1.0: MIT, Copyright (c) 2025 MapLibre contributors; and ISC,
    Copyright (c) 2024, Mapbox.
  - `@maplibre/maplibre-gl-style-spec` 24.8.1: BSD-3-Clause, by its licence file (its
    package.json says ISC). Copyright (c) 2020, MapLibre contributors. It contains code from
    Mapbox GL JS v1.13 and earlier: BSD-3-Clause, Copyright (c) 2020, Mapbox.
  - `@maplibre/mlt` 1.1.8: MIT or Apache-2.0, used here under MIT. Copyright (c) 2024 MapLibre
    contributors.
  - `@maplibre/vt-pbf` 4.3.0: MIT. Copyright (c) 2025 MapLibre contributors. Copyright (c)
    2015 Anand Thakker. Its `geojson_wrapper.js` comes from Mapbox GL JS: BSD-3-Clause,
    Copyright (c) 2014, Mapbox.
  - `earcut` 3.0.2: ISC. Copyright (c) 2024, Mapbox.
  - `gl-matrix` 3.4.4: MIT. Copyright (c) 2015-2025, Brandon Jones, Colin MacKenzie IV.
  - `kdbush` 4.0.2: ISC. Copyright (c) 2018, Vladimir Agafonkin.
  - `murmurhash-js` 1.0.0: MIT. It has no copyright line. Its files name Gary Court as the
    author, after Austin Appleby's MurmurHash.
  - `pbf` 4.0.1: BSD-3-Clause. Copyright (c) 2024, Mapbox.
  - `potpack` 2.1.0: ISC. Copyright (c) 2025, Mapbox.
  - `quickselect` 3.0.0: ISC. Copyright (c) 2024, Vladimir Agafonkin.
  - `tinyqueue` 3.0.0: ISC. Copyright (c) 2017, Vladimir Agafonkin.
  - `tslib` 2.8.1: 0BSD. Copyright (c) Microsoft Corporation.

## 4. QR Code generator library

Files: `server/public/track/vendor/qrcodegen-v1.8.0.js` and `qrcodegen.LICENSE.txt`.

- The QR Code generator library 1.8.0 by Project Nayuki, compiled from its TypeScript source at
  tag v1.8.0 with nothing changed. `server/public/track/vendor/README.txt` says how, with the
  checksums of the source and of the file.
- Licence: MIT, Copyright (c) Project Nayuki. The text is in `qrcodegen.LICENSE.txt`. Keep that
  file next to the library.
- Only the operator page loads it, to draw the setup codes of the "Set up a phone" maker. The
  public page does not.

## 5. Icons on the tracker page

Two icons on the public page, `server/public/track/index.html`, come from icon sets under the
MIT licence:

- The moon, shown beside the local time at night, is the "moon" icon of Feather Icons
  (<https://github.com/feathericons/feather>), scaled from 24 to 20 units.
- The fuel pump, shown beside the next stop, is adapted from the "gas-station" icon of Tabler
  Icons (<https://tabler.io/icons>).

Their licences, as each set ships it:

```
The MIT License (MIT)

Copyright (c) 2013-2023 Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

```
MIT License

Copyright (c) 2020-2026 Paweł Kuna

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 6. The base map on the tracker page

The street map under the tracker page is not part of this repository. The viewer's browser
loads it when the page opens:

- The style is OpenFreeMap's "dark" style, `https://tiles.openfreemap.org/styles/dark`, named
  in `server/public/track/track.js` (`STYLE_URL`). The tiles, fonts and icons it names come
  from OpenFreeMap as well (<https://openfreemap.org>).
- The map data in the tiles is © OpenStreetMap contributors, under the ODbL 1.0. The tiles are
  built to the OpenMapTiles schema (© OpenMapTiles, <https://openmaptiles.org>). OpenFreeMap
  hosts them.
- These sources ask to be credited on the map. Their credit comes with the style, and the
  page shows it in the map's corner (MapLibre's attribution control), next to the credit for
  the route lines. Keep that control on the page.
- If you change the style or the tile host, credit whatever the new source asks for, and add
  its address to the page's Content-Security-Policy in `server/src/liveHttp.ts`.
- When the tiles do not load, the page draws the routes on black and shows the route credit
  only.

## 7. Expo's project template

Some files in `app/` began as Expo's project template (for example `app/index.ts`,
`app/tsconfig.json` and parts of `app/.gitignore`). The template's own LICENSE file was taken
out of `app/`, so its notice is kept here:

```
The MIT License (MIT)

Copyright (c) 2015-present 650 Industries, Inc. (aka Expo)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 8. Names of products and services

Product and service names in this repository, such as those of data providers, map services,
phone makers and app stores, belong to their owners. They are used only to say what this
project works with. That implies no endorsement by them and no link with them.

## 9. Data providers

The server can be set up to use these providers. `server/src/credits.ts` lists them, and the
app shows the ones a server has switched on:

- ADS-B Exchange (through RapidAPI): live aircraft positions.
- FlightAware AeroAPI: flight routes and airlines.
- Apple Maps: place search and driving directions.
- TomTom: road incidents, traffic speeds and fuel stations.
- HERE: road incidents.
- Waze reports, through a third-party service (off unless switched on): police and hazard
  reports from drivers. They do not come from Waze itself.
- Visual Crossing: weather history and forecast.
- Google Maps Platform: usual traffic for a planned departure.

The app also shows aircraft photos from Planespotters.net. Each photo belongs to the
photographer named under it.

The MIT licence gives no rights in any provider's data. Whoever deploys the server needs an
account of their own with each provider they switch on, and must follow that provider's
terms: what may be stored, for how long, what may be shown in public, and what credit it
needs. Check those terms before your tracker page or your app shows a provider's data to
anyone else.

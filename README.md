![signalk-tidal-currents icon](img/icon.svg)

# signalk-tidal-currents

A [Signal K](https://signalk.org) server plugin that predicts **tidal currents**
(set & drift) from three kinds of sources:

- **GRIB2 files** with gridded current fields (u/v velocity components from
  ocean/tidal models) — positional lookups with bilinear interpolation in
  space and linear interpolation in time; no stations involved, and
- **UTCEF datasets** (`*.utcef` / `*.utcef.gz`) — a modern JSON/GeoJSON
  tidal-exchange format carrying full 2D harmonic current constituents per
  station, so every station yields a real set/drift vector.
- OpenCPN/XTide legacy ASCII harmonic files — the `HARMONIC` +
  `HARMONIC.IDX` pair used by OpenCPN and the classic DOS tide programs
  (station-based harmonic prediction),

Unlike tide-height plugins (e.g. the excellent
[signalk-tides](https://github.com/bkeepers/signalk-tides)), this plugin is
about **water movement**: how fast the tidal stream runs and which way it
sets — at a station or anywhere a forecast grid covers, at any time.
Typical uses: passage planning around tidal gates, current-aware routing
(e.g. [signalk-routeiq](https://github.com/marcelrv/signalk-routeiq)),
and showing predicted set/drift on instruments.

## Tidal Currents Manager (bundled webapp)

The plugin ships a responsive, offline-first **Tidal Currents Manager**
webapp (Signal K Admin UI → Webapps) for discovering, downloading and
prioritising tidal-current datasets for your area — no manual file hunting.
All downloads run server-side and the bundled vector coastline map needs no
internet, so it keeps working underway once your data is aboard.

| Browse the catalog | Download for your area | Coverage map |
| --- | --- | --- |
| ![Dataset list grouped by provider, with install status and update banner](img/screenshot-list.png) | ![First-run wizard: datasets covering the vessel position](img/screenshot-near-you.png) | ![Offline coverage map of downloaded and available datasets](img/screenshot-map.png) |

One-tap "Near You" downloads for the vessel's position, install/update
status at a glance, disk-usage checks, per-dataset priority, and an offline
vector coastline map — all touch-friendly for use at the helm, with Day,
Dark and Red night themes.

**Auto-download** (Storage & data sheet) keeps installed data fresh while
the boat runs unattended: pick *Off* or how often — every hour, 6 h, 12 h or
daily. Each run does what **Update All** does: it re-downloads every
installed dataset that has new data. It never pushes disk usage past 90%
full. While it is on, each dataset row has an *Auto-download* checkbox so
you can leave out the ones you don't want re-fetched (e.g. over a metered
link).

## Features

- Parses OpenCPN/XTide **ASCII harmonic files** (`HARMONIC` +
  `HARMONIC.IDX`), including current reference stations (harmonic
  constituents in knots) and subordinate current stations (flood/ebb time
  offsets, multipliers and **flood/ebb directions**).
- Robust against real-world community files (ragged records, `x`
  placeholders, backtick minus signs, ISO-8859-1 accents).
- Parses **GRIB2 current fields** with a built-in dependency-free decoder
  (regular lat/lon grids; simple and complex packing incl. spatial
  differencing; bitmaps for land masking). Accepts u/v component fields
  (the common encoding) and direction/speed fields. New files dropped into
  the GRIB directory are picked up automatically — no restart needed.
- Parses **UTCEF datasets** (`*.utcef`, or gzip-compressed `*.utcef.gz`)
  with a built-in **dependency-free astronomical engine** (constituent
  speeds, Greenwich equilibrium arguments and Schureman/Foreman nodal
  corrections) — UTCEF, unlike the legacy files, ships only amplitude and
  phase and expects the engine to derive the rest. Implements the
  `harmonic_constituents_currents` method (full 2D u/v vectors, always
  direction-capable). New files dropped into the UTCEF directory are picked
  up automatically — no restart needed.
- **Source selection**: when several sources cover a position, the GRIB
  forecast wins by default, then UTCEF vector stations, then the legacy
  harmonic stations; a source is the fallback outside another's coverage or
  time range. Configurable by source *type* or, from the Manager webapp, as
  a **per-dataset priority stack** (a small high-res dataset can outrank a
  global one where they overlap). The harmonics-only limitation that
  reference stations carry **no direction** does not apply to GRIB or UTCEF
  data — both are always vector-capable.
- **Signal K v1 data model**: publishes `environment.current`
  (`setTrue` rad / `drift` m/s) predicted at the vessel position.
- **v2-style REST API** at `/signalk/v2/api/currents` (also mirrored at the
  v1 plugin path `/plugins/signalk-tidal-currents`): station search by
  position, station and **position timelines**, point vector lookup.
  OpenAPI spec included (Admin UI → Documentation → OpenAPI).

## Which Signal K API — v1 or v2?

Both, deliberately:

- **v1** is the Signal K *data model* (full/delta). It is still the standard
  way to publish live values — every instrument and app understands
  `environment.current`, so predictions are published there as deltas.
- **v2** is the newer family of *domain REST APIs* (`/signalk/v2/api/…`)
  for request/response data. Station metadata and timelines don't belong in
  the vessel data model, so they are served REST-style under
  `/signalk/v2/api/currents`, following the same convention as
  signalk-tides (`/signalk/v2/api/tides`).

## Data files

**The recommended way is the bundled Tidal Currents Manager webapp**
(Signal K Admin UI → Webapps): it browses the tide/current catalog and
downloads UTCEF, GRIB2, and harmonic datasets for your area with one tap —
including storage checks, update detection, and per-dataset priorities, all
into a single Data Directory automatically. For most users that's the whole
story; the rest of this section is for advanced or offline setups.

The plugin reads **one Data Directory** (`<server config dir>/plugin-config-data/
signalk-tidal-currents/` by default — Signal K's standard per-plugin storage
location), searched recursively for:

- a `HARMONIC` + `HARMONIC.IDX` pair (anywhere in the tree — not just the top level),
- GRIB2 current files (see below),
- UTCEF (`*.utcef` / `*.utcef.gz`) datasets.

The Manager webapp organizes its own downloads into `harmonic/`, `grib/`,
`utcef/` subfolders under the Data Directory (GRIB2 and UTCEF further split
into a subfolder per region) purely for browsability — that layout is not
required by anything that reads the data. Files dropped in by hand are
picked up automatically within a minute, no restart needed, **in any folder
structure you like**: flat at the top level, mirrored from an existing
OpenCPN `tcdata` folder (copy or symlink it in), or organized however makes
sense to you.

### Getting harmonic files manually (fallback)

- **OpenCPN installations** ship a `tcdata` folder. Note: the files bundled
  with current OpenCPN releases contain current stations **for the Americas
  only** (from NOAA/XTide) — the bundled European data (TICON) is
  heights-only. Typical locations if OpenCPN is already installed:
  - **Linux:** `/usr/share/opencpn/tcdata/` (or
    `/usr/local/share/opencpn/tcdata/` for from-source installs)
  - **macOS:** `/Applications/OpenCPN.app/Contents/SharedSupport/tcdata/`
  - **Windows:** `C:\Program Files (x86)\OpenCPN\tcdata\`

  (Exact paths vary by OpenCPN version/packaging — check the install
  directory if not found.) Without installing OpenCPN, the same
  `HARMONICS_NO_US` + `.IDX` pair can be fetched directly from the
  [OpenCPN GitHub repository](https://github.com/OpenCPN/OpenCPN/tree/master/data/tcdata),
  or grab the full app from [opencpn.org](https://opencpn.org/) (its
  installer bundles `tcdata`).
- **Community harmonic bundles** (e.g. the French "HARMONICS V10" set
  circulating among cruisers) add ~150 current stations in W-Europe,
  including dense coverage of the Dutch Waddenzee and the Channel coast.
  These circulate informally on cruising/OpenCPN forums rather than a
  single canonical URL — search for "HARMONICS V10" or ask in the OpenCPN
  community.

### GRIB2 current files

Drop GRIB2 files (`*.grb2`, `*.grib2`, `*.grb`, `*.grib`) containing
current fields anywhere under the Data Directory (plugin config →
*Data Directory*). It's re-scanned about once a minute, so downloading a
fresh forecast file in takes effect without a restart.

What the plugin looks for inside the files:

- **Ocean-current fields**: GRIB2 discipline 10 (oceanographic products),
  category 1 (currents) — either u/v components (parameters 2/3, the usual
  encoding) or direction/speed (parameters 0/1).
- **Surface level** (or depth-below-sea-level; the shallowest level wins).
- Regular latitude/longitude grids, simple or complex packing (with or
  without spatial differencing) — what the common sources produce.
  JPEG2000-packed files (some NOAA products) are not supported; most GRIB
  delivery services (Saildocs, XyGrib, qtVlm, Expedition) provide
  currents in the supported packings.

Typical sources of current GRIBs: Saildocs (`RTOFS` requests), XyGrib/
openSkiron, qtVlm's download service, national met/hydrographic services,
or commercial weather routing providers.

> ⚠️ **Disclaimer**: community harmonic data is not official hydrographic
> data. Subordinate
> station predictions use the classic offset/multiplier approximation, and
> GRIB currents are model forecasts with their own errors.
> Treat all output as estimates — never as your sole source for navigation.

## REST API

Base: `/signalk/v2/api/currents` (same routes at
`/plugins/signalk-tidal-currents`).

The Tidal Currents Manager webapp's own routes (`/catalog`, `/datasets`,
`/storage`, `/downloads`, `/priority`, …) exist only on
`/plugins/signalk-tidal-currents`, which signalk-server restricts to
administrators. On signalk-server ≥ 2.35 the plugin marks the manager's
**read** routes readable by read-only users (incl. anonymous visitors with
`allow_readonly`, e.g. a public demo), who get a read-only manager view; the
mutating ones (catalog refresh, downloads, dataset delete / auto-update,
priority and auto-download changes) stay admin-only. Read-only viewers never see the data
directory path, the configured catalog URL or raw error texts (they get a
generic "download failed" / "catalog sync failed").

| Endpoint | Description |
| --- | --- |
| `GET /` | Dataset summary across all three sources (harmonic + UTCEF stations, GRIB coverage/time range) |
| `GET /stations?latitude=&longitude=&limit=` | Nearest current stations (harmonic + UTCEF), closest first |
| `GET /stations?bbox=w,s,e,n&maxPoints=` | Every current station in a map viewport, thinned to `maxPoints` (stable across pan/zoom) |
| `GET /stations/{id}` | Station metadata (harmonic or UTCEF) incl. flood/ebb directions and offsets |
| `GET /stations/{id}/timeline?start=&end=&step=` | Set/drift series for one station (default 24 h, 10-min step) |
| `GET /timeline?latitude=&longitude=&start=&end=&step=` | Set/drift series at a **position** — per-sample source selection (GRIB / UTCEF / station) |
| `GET /vector?latitude=&longitude=&time=` | Set/drift vector at a position (GRIB → UTCEF → station, configurable) |
| `GET /grid?bbox=w,s,e,n&time=&maxPoints=&stations=` | Current vectors over a viewport for a flow-field overlay — GRIB lattice samples and UTCEF stations, each point answered by the same resolver as `/vector` (each point has a `source` field), at most `maxPoints`. `stations=1` opts legacy harmonic stations in too (`source: "station"`) so `/grid` agrees with `/vector` when they outrank GRIB; by default they are skipped (use `/stations?bbox=`) |

**Count parameters** (`limit`, `maxPoints`): omitted or not a number → the
default (`/stations` nearest: 10, `/stations?bbox=`: 500, `/grid`: 400);
`0` → the endpoint's maximum (nearest: 50, viewport queries: 5000), never
truly unlimited; larger values are capped at that maximum; a negative value
is a 400 error.

**Station endpoints without data**: while neither harmonic nor UTCEF station
data is loaded, `/stations`, `/stations/{id}` and `/stations/{id}/timeline`
answer `503`; `404` means only that the station id is unknown.

**Stations vs positions**: harmonic and UTCEF data are station-based; GRIB
data is gridded and has no stations, so GRIB-backed lookups are purely
positional (`/vector`, `/timeline`, `/grid`). `/grid` also includes UTCEF
stations, so areas without GRIB coverage still get arrows; where both cover
a point, the configured source priority decides which one is shown. `/vector` and `/timeline`
report which source produced each answer (`source` field; per-sample in
`/timeline`, so a window extending past the GRIB forecast horizon degrades
to the other sources sample-by-sample rather than failing).

**Viewport queries** (`/stations?bbox=` and `/grid?bbox=`) return a whole
map viewport's worth of coverage rather than a fixed nearest-N list. Both
accept `maxPoints` to cap how many points come back, thinned on a stable
spatial grid so a zoomed-out view (e.g. all of Europe, with hundreds of
thousands of stations) stays responsive, and panning or zooming doesn't
reshuffle which points appear. Ask for more (or a smaller box) to get full
detail when zoomed in. The GRIB arrows of `/grid` sit on the grid's own
nodes, in power-of-two steps chosen from the view size, the grid resolution
and `maxPoints`, so a density change adds or removes arrows without moving the
rest. The arrows share the `maxPoints` budget with the stations shown, so more
stations in view can mean fewer GRIB arrows for the same view, grid and
`maxPoints`.

**"Vector-capable" stations**: reference current stations in the XTide ASCII
format only carry a signed speed (harmonic constituents in knots) — they're
typically sited in a narrow channel where flow is bidirectional along an
axis that the file format never records. Subordinate current stations, by
contrast, carry explicit flood/ebb direction headings (degrees true) in
their `^` offset line, which is what lets the plugin resolve them into a
true set/drift vector (`direction`, `u`, `v`). Reference stations are
therefore skipped by `/vector` and by `environment.current` publishing
(`vectorCapable: false` in `/stations`), even though their raw signed speed
is still available via `/stations/{id}/timeline`.

`GET /stations?latitude=52.0&longitude=4.7&limit=3` (harmonic and UTCEF
stations are merged and sorted by distance):

```json
[
  {
    "id": "OSCHELDE_51p900_4p100",
    "name": "OSCHELDE grid 51.900,4.100",
    "latitude": 51.9,
    "longitude": 4.1,
    "type": "harmonic",
    "source": "utcef",
    "constituents": 8,
    "vectorCapable": true,
    "distanceKm": 42.7
  },
  {
    "id": "texel-noorderhaaks",
    "name": "Texel, Noorderhaaks",
    "latitude": 53.0092,
    "longitude": 4.6967,
    "type": "subordinate",
    "referenceName": "Texel Reference",
    "floodDir": 112,
    "ebbDir": 292,
    "distanceKm": 122.4,
    "vectorCapable": true
  },
  {
    "id": "texel-reference",
    "name": "Texel Reference",
    "latitude": 53.0,
    "longitude": 4.75,
    "type": "reference",
    "referenceName": null,
    "floodDir": null,
    "ebbDir": null,
    "distanceKm": 123.1,
    "vectorCapable": false
  }
]
```

The first entry is a **UTCEF** station: `source: "utcef"`, always
`vectorCapable` (full 2D harmonic constituents), and identified by
`type: "harmonic"` with a `constituents` count rather than the XTide
`reference`/`subordinate` distinction. The two Texel entries are
legacy XTide harmonic stations.

`GET /vector?latitude=52.0&longitude=4.7` (station fallback; with GRIB
coverage `source` is `"grib"` and `station` is `null`):

```json
{
  "source": "station",
  "station": {
    "id": "texel-noorderhaaks",
    "name": "Texel, Noorderhaaks",
    "latitude": 53.0092,
    "longitude": 4.6967,
    "type": "subordinate",
    "referenceName": "Texel Reference",
    "floodDir": 112,
    "ebbDir": 292,
    "distanceKm": 122.4
  },
  "sample": {
    "time": "2026-07-02T12:30:00.000Z",
    "speedKn": 3.03,
    "direction": 345,
    "u": -0.404,
    "v": 1.506
  }
}
```

Timeline sample entry:

```json
{
  "time": "2026-07-02T12:30:00.000Z",
  "speedKn": 3.03,        // signed along-axis speed, + = flood
  "direction": 345,       // degrees true
  "u": -0.404,            // m/s east component
  "v": 1.506              // m/s north component
}
```

Note on `speedKn`: for **station** samples it is signed along the
flood/ebb axis (+ = flood); for **GRIB** samples there is no flood/ebb
axis, so it is simply the current's magnitude (`direction`/`u`/`v` carry
the vector either way).

## In-process API for other plugins (`currentsApi`)

Plugins running in the same Signal K server can ask for station
predictions without an HTTP call back to their own server (which would need
the right port, TLS setting and a token when security is on). The plugin
publishes a handle through Signal K's PropertyValues mechanism
(`app.emitPropertyValue` / `app.onPropertyValues`, see `propertyvalues.d.ts`
in `@signalk/server-api`) under the well-known name **`currentsApi`**:

```js
app.onPropertyValues('currentsApi', (history) => {
  const handle = history.filter(Boolean).pop()?.value;
  if (handle?.version === 1) useCurrents(handle);
});
```

**Version 1 contract**

```ts
interface CurrentsApiV1 {
  version: 1;
  providerId: 'signalk-tidal-currents';
  findStations(latitude: number, longitude: number, limit?: number): Promise<CurrentStationDto[]>;
  getTimeline(stationId: string, startIso: string, endIso: string, stepMinutes?: number): Promise<CurrentTimelineDto>;
}
```

- `findStations` returns exactly the JSON of
  `GET /stations?latitude=&longitude=&limit=` (incl. `vectorCapable`), and
  `getTimeline` exactly that of `GET /stations/{id}/timeline?start=&end=&step=`.
  Both run the same code as those routes, with the same defaults and limits
  (`findStations` limit: omitted → 10, `0` → the maximum 50, negative → 400).
- Where the route would answer with an error, the promise rejects with an
  `Error` carrying `status` (400/404/503) and `body` (the route's JSON body);
  `message` is the body's `error` text. 404 means only "unknown station id":
  without station data every call answers 503, whatever the arguments. (A
  500 would mean an internal bug: the route answered nothing.)
- The handle is emitted **once** per server run (the server keeps a bounded
  history per property name) and stays valid across a plugin config save.
  While the plugin is stopped or has no station data, every call rejects
  with status 503 — treat that as "no currents", never as a fatal error.
  Disabling the plugin emits nothing further; the handle simply rejects.
- Like any PropertyValue, it may arrive before or after your plugin starts
  (there is no load order): keep the `onPropertyValues` callback reactive.
- A future incompatible change gets a new `version`; check it before use.

## Plugin configuration

Most users won't touch these — the Tidal Currents Manager webapp handles
data and priorities. The form exists for advanced/headless setups.

| Setting | Default | Description |
| --- | --- | --- |
| Data Directory | `<plugin data dir>` | Searched recursively for a `HARMONIC` + `HARMONIC.IDX` pair, GRIB2 files (see [GRIB2 current files](#grib2-current-files)), and UTCEF datasets — any folder structure underneath it works |
| Prefer GRIB over stations | `true` | Use the GRIB forecast when both cover a position (legacy — superseded by Source Priority when set) |
| Source Priority | `grib2, utcef, harmonic` | Order to try the three source *types*; the webapp's reorder list is the primary way to change this |
| Publish environment.current | `true` | Emit deltas at the vessel position |
| Delta Update Period | `60 s` | How often to re-predict |
| Max Station Distance | `15 km` | Don't publish from a station when none is nearby (GRIB coverage is not distance-limited) |
| Tide/Current Catalog URL | signalk-router-data index | Catalog the webapp downloads datasets from; cached locally for offline use |
| Catalog Refresh Interval | `24 h` | How often to re-fetch the catalog (a failed refresh keeps the cached copy) |
| Write S-100 exchange set (S-111, S-104) | `false` | Write the GRIB2 forecasts as an S-100 exchange set, see [S-100 output](#s-100-output) |
| S-100 Folder | `<chart folder>/tidal-currents` | Where the exchange set goes; must be empty or hold only this plugin's output |
| S-100 Area Radius | `100 NM` | Only the forecast within this distance of the vessel is written; `0` writes each GRIB grid whole |
| S-100 Forecast Hours | `72` | Forecast hours ahead to write |

`<plugin data dir>` is Signal K's standard per-plugin storage location:
`<server config dir>/plugin-config-data/signalk-tidal-currents`.

Beyond the source-*type* order above, the webapp also supports a
**per-dataset priority stack** (e.g. a small high-resolution coastal model
winning over a global one where they overlap) — set and persisted from the
Manager's *Manage → Data priority* panel.

## S-100 output

With **Write S-100 exchange set** on, the plugin writes its GRIB2
forecasts as an IHO S-100 exchange set: currents as S-111 2.0, water levels
as S-104 2.0, one HDF5 dataset per GRIB grid (`111TCSK_<n>_<hash>.h5`,
`104TCSK_<n>_<hash>.h5`, cut to the area around the vessel and to the
forecast times from now on) and a `CATALOG.XML`, every dataset marked not
for navigation. A chart provider that serves S-100 exchange sets
(signalk-charts-provider-simple) lists the folder as S-111 and S-104 charts,
and a chart plotter that draws them (Freeboard-SK) shows the currents and
water levels with the IHO portrayal, time step by time step.

Water levels are GRIB2 fields of discipline 10, category 3, parameter 1
(deviation of sea level from mean, in metres), as ocean models deliver their
sea surface height, about mean sea level. Charted depths are on chart datum,
mostly lowest astronomical tide (LAT), and a plotter adds an S-104 level to
them, so the plugin writes S-104 above LAT: each level plus how far LAT lies
below mean sea level there. That separation comes from a file
signalk-router-data publishes beside the catalog (`datums/msl-lat.gz`),
which the plugin downloads into its data folder while the output is on, and
again after 30 days. It holds the national surfaces where they are open
(France: Shom BathyElli; Denmark: DKLAT; the Netherlands: NLLAT2018), which
match the charts there, around the overseas French ports the mean sea level
above chart datum of Shom's Références Altimétriques Maritimes (New
Caledonia, Polynesia, the Antilles, Réunion), and elsewhere the EOT20 tide model scaled to the LAT
of the TICON-3 tide gauges, with a margin so it errs towards less water. A
node the file does not reach has no level. Without the file, S-104 is
written on mean sea level (datum 3), which a plotter must not add to LAT
depths. Water levels are used for nothing else in the plugin.

The set is rewritten when the GRIB data changes, a forecast time passes or
the vessel has moved a quarter of the radius. Datasets get new names when
they change; a file the previous catalog named stays until the next
rewrite, so a plotter that has not read the new catalog yet can still
fetch it. The default folder is a
`tidal-currents` folder in the chart folder signalk-charts-provider-simple
uses by default (`<server config dir>/charts-simple`, or the shared chart
folder of a container install). The plugin only writes into a folder that
is empty or already holds its output, and removes the set again when the
output is turned off.

For the S-100 output alone, turn off **Publish environment.current** as
well. The writer is
[@dirkwa/s-100](https://www.npmjs.com/package/@dirkwa/s-100), loaded only
while the output is on; it needs Node.js 22.18 or newer. Station sources
(harmonic, UTCEF) are not written: S-104 2.0 holds gridded water levels
only.

## Roadmap

- **XTide `.tcd` (libtcd) support** — the bit-packed binary format used for
  the NOAA/US data. The format is public domain with a written spec, but no
  maintained JS decoder exists yet; this needs a port of libtcd's
  bit-unpacking.
- GRIB2 JPEG2000 (template 5.40) packing — needs a JS JPEG2000 codec.
- Interpolation between stations; harmonic subordinate handling refinements.
- Growing the tide/current catalog (more regions/providers) the Manager
  downloads from — maintained in
  [signalk-router-data](https://github.com/marcelrv/signalk-router-data).

## Development

```bash
npm install
npm test   # builds and runs the node:test suite (no extra tooling needed)
```

CI runs the shared
[SignalK plugin-ci workflow](https://github.com/SignalK/signalk-server/blob/master/.github/workflows/plugin-ci.yml)
across Linux (x64/arm64), macOS and Windows; the results appear on the
plugin's App Store *Indicators* tab.

## Acknowledgements & licensing

- File-format knowledge derives from the classic
  [XTide](https://flaterco.com/xtide/) ASCII harmonics format and OpenCPN's
  documentation of it. The parser here is an independent reimplementation
  (OpenCPN's own parser is GPLv2 and was used as a *format reference only*).
- The GRIB2 decoder is likewise an independent implementation from the WMO
  FM 92 specification and NCEP's public template documentation (no code
  from wgrib2/g2c/eccodes); it was validated against eccodes output on
  real NCEP files.
- This plugin is licensed under the **Apache License 2.0**. Source files
  carry SPDX headers.
- Harmonic data files are **not** included — their licenses/provenance vary;
  bring your own. (The integration tests download OpenCPN's
  `HARMONICS_NO_US` pair into a local cache on demand for the same reason:
  those files carry no explicit standalone license, so they cannot be
  redistributed inside this Apache-2.0 project.)

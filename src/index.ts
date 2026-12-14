// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * signalk-tidal-currents — Signal K server plugin.
 *
 * Predicts tidal currents from two kinds of sources and makes them
 * available two ways:
 *
 *  Sources:
 *  - OpenCPN/XTide legacy ASCII harmonic files (HARMONIC + HARMONIC.IDX):
 *    station-based harmonic prediction.
 *  - GRIB2 files with gridded current fields (u/v, discipline 10 category
 *    1): positional bilinear + time interpolation, no stations involved.
 *
 *  Outputs:
 *  - Signal K v1 data model: publishes `environment.current` deltas
 *    (setTrue in radians, drift in m/s) predicted at the vessel position.
 *  - v2-style REST API at /signalk/v2/api/currents (also mirrored at the
 *    v1 plugin path /plugins/signalk-tidal-currents): station search,
 *    station and position timelines, and a point vector lookup.
 */

import * as fs from 'fs';
import * as path from 'path';

import { registerRoutes, resolveVector, resolvedStationName, ApiState, RouterLike } from './api.js';
import { CURRENTS_API_PROPERTY, createCurrentsApi } from './currentsApi.js';
import { AUTO_DOWNLOAD_CHOICES, AutoDownloadController, createAutoDownloadScheduler } from './autoDownload.js';
import { createCatalogClient } from './catalog.js';
import { createDownloadEngine } from './downloads.js';
import { GRIB_EXT_RE, createGribSource, gribSlotCount } from './gribcurrents.js';
import { HarmonicsData, loadHarmonicsDir } from './harmonics.js';
import { ManagerReadRouterLike, ManagerRouterLike, ManagerState, registerManagerRoutes } from './managerApi.js';
import { readManifest } from './manifest.js';
import {
  DEFAULT_PRIORITY,
  DatasetRankEntry,
  SourceType,
  isValidPriorityOrder,
  loadPriorityOverride,
  resolveDatasetStack,
  savePriorityOverrideAtomic,
} from './priority.js';
import { mslLatFile, mslLatUrl, refreshMslLat } from './mslLat.js';
import { S100Output, S100OutputStatus, createS100Output, removeS100Output } from './s100Output.js';
import { UTCEF_EXT_RE, createUtcefSource, listDataFilesRecursive } from './utcef.js';

const PLUGIN_ID = 'signalk-tidal-currents';
const DEG2RAD = Math.PI / 180;

/** Inferred default catalog hosting URL — the signalk-router-data repo that actually generates and commits it weekly. The spec itself names no canonical URL, so this is a configurable default, not a hardcoded requirement. */
const DEFAULT_CATALOG_URL = 'https://raw.githubusercontent.com/marcelrv/signalk-router-data/main/tide-current-index.json';

interface Config {
  dataDir: string;
  preferGrib: boolean;
  publishDelta: boolean;
  updateSeconds: number;
  maxStationDistanceKm: number;
  catalogUrl: string;
  catalogRefreshHours: number;
  sourcePriority: SourceType[];
  s100Output: boolean;
  s100Folder: string;
  s100RadiusNm: number;
  s100HoursAhead: number;
}

const DEFAULTS: Config = {
  dataDir: '',
  preferGrib: true,
  publishDelta: true,
  updateSeconds: 60,
  maxStationDistanceKm: 15,
  catalogUrl: DEFAULT_CATALOG_URL,
  catalogRefreshHours: 24,
  sourcePriority: DEFAULT_PRIORITY,
  s100Output: false,
  s100Folder: '',
  s100RadiusNm: 100,
  s100HoursAhead: 72,
};

/** How often the S-100 output checks whether its exchange set is out of date. */
const S100_CHECK_MS = 60_000;
/** The MSL-LAT separation surface in the plugin's data folder; with it, S-104 is written above LAT. */
const MSL_LAT_FILE = 'msl-lat.gz';
/** How often the S-100 output checks whether the surface is due for download. */
const MSL_LAT_CHECK_MS = 86400_000;

// Deliberately loose server typing: the plugin only touches a small,
// long-stable subset of the ServerAPI surface.
// Plugin's own storage root (Signal K's standard per-plugin data dir) — the
// single Data Directory everything lives under: harmonics, GRIB2, UTCEF
// (each in their own subfolder, purely the download engine's own tidiness
// convention — not required by anything that reads them), plus the
// manager's own bookkeeping (catalog cache, install manifest, priority
// override) at the root alongside them.
/* eslint-disable @typescript-eslint/no-explicit-any */
function defaultDataDir(app: any): string {
  return app.getDataDirPath ? app.getDataDirPath() : '.';
}

/**
 * Default S-100 output folder: a subfolder of the chart folder
 * signalk-charts-provider-simple serves by default (the shared host chart
 * folder a container install names in SIGNALK_CHARTS_HOST_PATH, else
 * `charts-simple` beside the server's plugin config), so the exchange set is
 * served as charts without any setup.
 */
function defaultS100Folder(app: any): string {
  const charts = process.env.SIGNALK_CHARTS_HOST_PATH || path.join(path.dirname(path.dirname(defaultDataDir(app))), 'charts-simple');
  return path.join(charts, 'tidal-currents');
}

/** Shared by the delta-publish loop and ManagerState.getVesselPosition — the one place that reads/validates navigation.position off the server API. */
function readVesselPosition(app: any): { lat: number; lon: number } | null {
  try {
    const pos = app.getSelfPath('navigation.position');
    const p = pos?.value ?? pos;
    if (typeof p?.latitude !== 'number' || typeof p?.longitude !== 'number') return null;
    return { lat: p.latitude, lon: p.longitude };
  } catch {
    return null;
  }
}

/** Stand-in for `ManagerState.autoDownload` before start() / after stop(), so a request then can't kick off a sweep against a stopped engine. */
const AUTO_DOWNLOAD_NOT_STARTED: AutoDownloadController = {
  status: () => ({ intervalHours: 0, lastSweep: null, choices: AUTO_DOWNLOAD_CHOICES, nextCheckAt: null, running: false }),
  setInterval: () => {
    throw new Error('plugin not started');
  },
  tick: async () => {},
  stop: () => {},
};

function pluginConstructor(app: any) {
  let timer: ReturnType<typeof setInterval> | null = null;
  let s100Timer: ReturnType<typeof setInterval> | null = null;
  // Bumped by every stop(), so S-100 work a previous start left running writes nothing more.
  let s100Run = 0;
  let catalogRefreshTimer: ReturnType<typeof setInterval> | null = null;
  let autoDownload: AutoDownloadController | null = null;
  const state: ApiState = { data: null, error: 'not started' };
  let mountedV2 = false;
  let deltaPublished = false;
  // In-process API for other plugins (src/currentsApi.ts). One stable handle
  // per plugin instance that reads `state` live and rejects while stopped, so
  // it is emitted ONCE (the server caps PropertyValues at 1000 per name) and
  // stays valid across config saves.
  let running = false;
  const currentsApi = createCurrentsApi(state, () => running);
  let currentsApiEmitted = false;

  // A stable object reference (like `state` above), mutated in place by
  // start() rather than reassigned — registerWithRouter/the v2 mount shim
  // may run before or after start() depending on server lifecycle, and route
  // handlers read these fields at REQUEST time, so this works either way.
  const mgr: ManagerState = {
    catalog: {
      get: () => ({ status: 'empty', document: null, fetchedAt: null, error: 'plugin not started', sourceUrl: '', warnings: [] }),
      refresh: async () => mgr.catalog.get(),
    },
    downloads: {
      start: () => {
        throw new Error('plugin not started');
      },
      get: () => undefined,
      list: () => [],
      cancel: () => {},
      onUpdate: () => () => {},
      onAnyDone: () => () => {},
      hasInFlight: () => false,
    },
    manifestPath: '',
    dataDir: '',
    getPriority: () => DEFAULT_PRIORITY,
    setPriority: () => {
      /* not started yet */
    },
    getDatasetStack: () => [],
    setDatasetStack: () => {
      /* not started yet */
    },
    apiState: state,
    getVesselPosition: () => readVesselPosition(app),
    autoDownload: AUTO_DOWNLOAD_NOT_STARTED,
  };

  const plugin: any = {
    id: PLUGIN_ID,
    name: 'Tidal Currents',
    description: 'Tidal current predictions from OpenCPN/XTide harmonic files and GRIB2 current fields',

    schema() {
      // Prefilled with the actual resolved default path (not an empty
      // sentinel) so the admin UI form shows it and a user can just click
      // Save without having to know or type a path.
      const defaultDir = defaultDataDir(app);
      return {
        type: 'object',
        properties: {
          dataDir: {
            type: 'string',
            title: 'Data Directory',
            description:
              'Single directory for all tidal-current data: a HARMONIC + HARMONIC.IDX pair, GRIB2 ' +
              'files (*.grb2, *.grib2, *.grb, *.grib), and UTCEF files (*.utcef, *.utcef.gz) are all ' +
              'found anywhere under this directory, searched recursively. The Tidal Currents Manager ' +
              'webapp organizes its own downloads into harmonic/grib/utcef subfolders (further split ' +
              'by region for GRIB2/UTCEF) purely for browsability — nothing requires that structure, ' +
              'so files you drop in yourself (e.g. from Saildocs, or an existing OpenCPN tcdata ' +
              'folder copied/symlinked in) work in any layout. New/updated files are picked up ' +
              'automatically within a minute, no restart needed.',
            default: defaultDir,
          },
          preferGrib: {
            type: 'boolean',
            title: 'Prefer GRIB over stations',
            description:
              'When both a GRIB grid and a harmonic station cover the position, use the GRIB ' +
              'forecast; stations remain the fallback outside GRIB coverage or beyond its time range. ' +
              '(Legacy — superseded by Source Priority below when set.)',
            default: DEFAULTS.preferGrib,
          },
          sourcePriority: {
            type: 'array',
            title: 'Source Priority',
            description:
              'Order to try the 3 source TYPES in when several cover a position (Phase 1: applies ' +
              'per data type, not per dataset). This is a fallback control surface — the Tidal ' +
              "Currents Manager webapp's reorder list is the primary way to change it, and any " +
              'change made there is saved independently of this form.',
            items: { type: 'string', enum: ['grib2', 'utcef', 'harmonic'] },
            default: DEFAULTS.sourcePriority,
          },
          publishDelta: {
            type: 'boolean',
            title: 'Publish environment.current',
            description: 'Publish the predicted set/drift at the vessel position as Signal K deltas',
            default: DEFAULTS.publishDelta,
          },
          updateSeconds: {
            type: 'number',
            title: 'Delta Update Period (s)',
            default: DEFAULTS.updateSeconds,
            minimum: 10,
          },
          maxStationDistanceKm: {
            type: 'number',
            title: 'Max Station Distance (km)',
            description:
              'Only use a station (UTCEF or harmonic) when a vector-capable one is within this range — ' +
              'for environment.current, the REST API and the map overlay alike; capped at 50 km ' +
              '(GRIB coverage is not distance-limited)',
            default: DEFAULTS.maxStationDistanceKm,
            minimum: 1,
          },
          catalogUrl: {
            type: 'string',
            title: 'Tide/Current Catalog URL',
            description:
              'Source of the downloadable-dataset catalog used by the Tidal Currents Manager webapp ' +
              '(schema 1.0.0, see signalk-router-data). Cached locally so the webapp keeps working ' +
              'offline after the first successful fetch.',
            default: DEFAULTS.catalogUrl,
          },
          catalogRefreshHours: {
            type: 'number',
            title: 'Catalog Refresh Interval (hours)',
            description: 'Re-fetch the catalog at most this often; a failed refresh keeps serving the last cached copy.',
            default: DEFAULTS.catalogRefreshHours,
            minimum: 1,
          },
          s100Output: {
            type: 'boolean',
            title: 'Write S-100 exchange set (S-111, S-104)',
            description:
              'Write the GRIB2 forecasts as an IHO S-100 exchange set (HDF5 + CATALOG.XML, not for navigation): ' +
              'currents as S-111, water levels (deviation of sea level from mean) as S-104, into the S-100 ' +
              'folder below, for a chart provider that serves S-100 exchange sets (signalk-charts-provider-simple) ' +
              'and a chart plotter that draws them (Freeboard-SK). Rewritten ' +
              'when the GRIB data changes, a forecast hour passes or the vessel moves. To get only this output, ' +
              'also turn off "Publish environment.current". Needs Node.js 22.18 or newer.',
            default: DEFAULTS.s100Output,
          },
          s100Folder: {
            type: 'string',
            title: 'S-100 Folder',
            description:
              'Folder for the exchange set, inside the chart folder of the chart provider. It must be empty or ' +
              "already hold this plugin's output; turning the output off removes it again.",
            default: defaultS100Folder(app),
          },
          s100RadiusNm: {
            type: 'number',
            title: 'S-100 Area Radius (NM)',
            description: 'Only the forecast within this distance of the vessel is written; 0 writes each GRIB grid whole.',
            default: DEFAULTS.s100RadiusNm,
            minimum: 0,
          },
          s100HoursAhead: {
            type: 'number',
            title: 'S-100 Forecast Hours',
            description: 'Forecast hours ahead to write, from the forecast time in force now.',
            default: DEFAULTS.s100HoursAhead,
            minimum: 1,
          },
        },
      };
    },

    start(options: Partial<Config>) {
      const config: Config = { ...DEFAULTS, ...options };
      const dataDir = config.dataDir && config.dataDir.trim() !== '' ? config.dataDir : defaultDataDir(app);

      // Create the directory (default or user-specified) if missing, so
      // saving the config is enough — no manual mkdir before dropping in a
      // HARMONIC pair, GRIB2, or UTCEF files. Mode 0o777 (not 0o666): a
      // directory needs its execute/search bit for others to traverse into
      // it or open files inside by path, not just the read/write bits —
      // omitting x would make the directory unusable to any other account
      // despite "permissions" nominally being set. Runs on every start(),
      // not just first creation, so a directory that ended up
      // owned/restricted by a different account (e.g. a server run as root
      // vs. a non-root Docker user) self-heals instead of failing with
      // EACCES on next use. mkdirSync's mode is subject to the process
      // umask, so chmod afterwards to force it exactly. On Windows, POSIX
      // mode bits mostly don't apply (chmod there only toggles the
      // read-only attribute) — harmless no-op, not an error.
      try {
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o777 });
        fs.chmodSync(dataDir, 0o777);
      } catch (e) {
        console.warn(`[${PLUGIN_ID}] could not create/chmod directory ${dataDir}: ${e}`);
      }

      state.grib = createGribSource(dataDir);
      state.utcef = createUtcefSource(dataDir);
      state.preferGrib = config.preferGrib;
      // One station reach for REST, /grid and the deltas (capped at 50 km in stationReachKm).
      state.maxStationKm = config.maxStationDistanceKm;

      // Tidal Currents Manager (PRD docs/PRD-tidal-currents-manager.md, Phase
      // 1): catalog fetch/cache, download engine, and source-type priority.
      // priority.json (written by the webapp's reorder list) takes
      // precedence over the plain config form's sourcePriority, which is
      // just the initial/admin-form fallback.
      const priorityOverride = loadPriorityOverride(dataDir);
      let currentPriority: SourceType[] =
        priorityOverride.order ?? (isValidPriorityOrder(config.sourcePriority) ? config.sourcePriority : DEFAULT_PRIORITY);
      // Per-dataset stack (PRD §5.3 Phase 3) — persisted install ids, top wins.
      let currentDatasets: string[] = priorityOverride.datasets;
      state.sourcePriority = currentPriority;

      const catalogClient = createCatalogClient({
        url: config.catalogUrl && config.catalogUrl.trim() !== '' ? config.catalogUrl : DEFAULT_CATALOG_URL,
        cacheFile: path.join(dataDir, 'catalog-cache.json'),
      });
      const manifestPath = path.join(dataDir, 'install-manifest.json');
      const downloadEngine = createDownloadEngine({
        dataDir,
        manifestPath,
        catalog: catalogClient,
        catalogUrl: config.catalogUrl && config.catalogUrl.trim() !== '' ? config.catalogUrl : DEFAULT_CATALOG_URL,
      });
      mgr.catalog = catalogClient;
      mgr.downloads = downloadEngine;
      mgr.manifestPath = manifestPath;

      // A GRIB2/UTCEF source only re-stats its directory at most once every
      // checkIntervalMs (60s) — fine for "dropped a file in by hand", but it
      // meant a catalog-driven download completing (via this same engine)
      // could sit unserved for up to a minute, and the plugin status text
      // never reflected new data at all until the next restart. Force an
      // immediate recheck + status refresh the moment ANY job succeeds.
      downloadEngine.onAnyDone((job) => {
        if (job.state !== 'done') return;
        state.grib?.invalidate();
        state.utcef?.invalidate();
        updateStatus();
      });
      mgr.dataDir = dataDir;

      // Memoized per-dataset rank for resolveVector (PRD §5.3 Phase 3). It
      // runs per timeline SAMPLE, so the manifest/dirs can't be re-read per
      // call: re-check at most every 5 s, rebuild only on actual change.
      // Manually-dropped (orphan) grib/utcef files join the rank as pseudo-
      // datasets in the type-ordered tail — otherwise ANY manifest install
      // (even a far-away harmonic station set) would outrank a nearby file
      // the user dropped in by hand, purely because orphans aren't in the
      // manifest. The legacy harmonic pair needs no pseudo-entry: harmonic
      // entries probe the whole legacy source, and the type-rank fallback
      // pass covers it regardless.
      let rankCache: DatasetRankEntry[] = [];
      let rankStamp = '';
      let rankCheckedAt = -Infinity;
      const invalidateRank = () => {
        rankCheckedAt = -Infinity;
        rankStamp = '';
      };
      state.datasetRank = () => {
        const now = Date.now();
        if (now - rankCheckedAt >= 5_000) {
          rankCheckedAt = now;
          let stamp = 'absent';
          try {
            const st = fs.statSync(manifestPath);
            stamp = `${st.size}:${st.mtimeMs}`;
          } catch {
            // no manifest yet — keep the sentinel stamp
          }
          const gribFiles = listDataFilesRecursive(dataDir, GRIB_EXT_RE);
          const utcefFiles = listDataFilesRecursive(dataDir, UTCEF_EXT_RE);
          stamp += `|${gribFiles.join(',')}|${utcefFiles.join(',')}|${currentDatasets.join(',')}|${currentPriority.join(',')}`;
          if (stamp !== rankStamp) {
            rankStamp = stamp;
            const installs = readManifest(manifestPath).installs;
            const referenced = new Set(installs.flatMap((i) => i.files));
            const orphans = [
              ...gribFiles.filter((f) => !referenced.has(f)).map((f) => ({ id: `orphan:grib:${f}`, type: 'grib2' as const, files: [f] })),
              ...utcefFiles.filter((f) => !referenced.has(f)).map((f) => ({ id: `orphan:utcef:${f}`, type: 'utcef' as const, files: [f] })),
            ];
            // Installs before orphans: resolveDatasetStack's type sort is
            // stable, so within a type, manifest installs keep outranking
            // unmanaged files.
            rankCache = resolveDatasetStack(currentDatasets, currentPriority, [...installs, ...orphans]);
          }
        }
        return rankCache;
      };

      mgr.getPriority = () => currentPriority;
      mgr.setPriority = (order) => {
        currentPriority = order;
        state.sourcePriority = order;
        savePriorityOverrideAtomic(dataDir, order, currentDatasets);
        invalidateRank();
      };
      mgr.getDatasetStack = () => currentDatasets;
      mgr.setDatasetStack = (ids) => {
        currentDatasets = ids;
        savePriorityOverrideAtomic(dataDir, currentPriority, ids);
        invalidateRank();
      };

      // Fire-and-forget: refresh the catalog if there's no cached copy yet,
      // or the cached one is older than catalogRefreshHours. Never blocks
      // start() — the webapp renders "Last catalog sync: X ago" from
      // whatever's cached in the meantime (PRD §5.5 / §9 offline criterion).
      const cached = catalogClient.get();
      const staleAfterMs = Math.max(1, config.catalogRefreshHours) * 3600_000;
      const catalogIsStale = !cached.fetchedAt || Date.now() - Date.parse(cached.fetchedAt) > staleAfterMs;
      if (catalogIsStale) {
        catalogClient.refresh().catch((e) => {
          console.warn(`[${PLUGIN_ID}] catalog refresh failed: ${e}`);
        });
      }
      // Recurring refresh: the check above only fires once, at start() — a
      // plugin instance commonly runs for weeks unattended on a boat, so
      // without this the catalog (and therefore sha256-based update
      // detection, and auto-update below) would only ever see new data
      // after a server restart.
      catalogRefreshTimer = setInterval(() => {
        catalogClient.refresh().catch((e) => {
          console.warn(`[${PLUGIN_ID}] catalog refresh failed: ${e}`);
        });
      }, staleAfterMs);

      // Auto-download (issue #1): a scheduled "Update All". Its interval is
      // set from the webapp (auto-download.json), not this plugin config; the
      // scheduler checks every few minutes whether a sweep is due, plus once
      // shortly after start().
      autoDownload?.stop();
      autoDownload = createAutoDownloadScheduler(mgr, { log: (msg) => console.log(`[${PLUGIN_ID}] ${msg}`) });
      mgr.autoDownload = autoDownload;

      let s100Status: S100OutputStatus | null = null;
      const updateStatus = () => {
        const parts: string[] = [];
        if (state.data) {
          const currents = state.data.stations.filter((s) => s.isCurrent).length;
          parts.push(`${state.data.stations.length} stations (${currents} current)`);
        }
        const g = state.grib?.get();
        if (g && g.series.length > 0) {
          parts.push(`${g.files.length} GRIB file(s), ${g.series.length} grid(s), ${gribSlotCount(g)} forecast times`);
        }
        if (g && g.waterLevels.length > 0) {
          parts.push(`${g.waterLevels.length} GRIB water level grid(s)`);
        }
        const u = state.utcef?.get();
        if (u && u.currentStations.length > 0) {
          parts.push(`${u.currentStations.length} UTCEF current station(s)`);
        }
        if (s100Status) {
          parts.push(
            s100Status.error
              ? `S-100 output failed: ${s100Status.error}`
              : s100Status.waiting
                ? `S-100 output ${s100Status.waiting}`
                : `${s100Status.datasets} S-100 dataset(s) written`,
          );
        }
        if (parts.length > 0) {
          app.setPluginStatus(`Loaded ${parts.join(' + ')}`);
        } else {
          app.setPluginError(
            `No current data: ${state.error ?? 'no harmonics pair'}, no GRIB2 files, and no UTCEF ` + `files found under ${dataDir}`,
          );
        }
      };

      const attemptLoad = (): boolean => {
        try {
          const data: HarmonicsData = loadHarmonicsDir(dataDir);
          state.data = data;
          state.error = null;
          updateStatus();
          return true;
        } catch (e) {
          state.data = null;
          state.error = e instanceof Error ? e.message : String(e);
          updateStatus();
          return false;
        }
      };

      attemptLoad(); // routes stay mounted below and report 503 if this failed

      // Mount the v2-style domain API (same routes as the v1 plugin path)
      // directly on the underlying express app via a prefix shim — avoids a
      // runtime dependency on express itself. Mounted regardless of whether
      // the initial load succeeded, same as the v1 path (registerWithRouter).
      if (!mountedV2 && typeof app.get === 'function') {
        try {
          const V2_BASE = '/signalk/v2/api/currents';
          const prefixed: RouterLike = {
            get: (p, h) => app.get(p === '/' ? V2_BASE : V2_BASE + p, h),
          };
          // Prediction API only — the Tidal Currents Manager routes live
          // solely on the /plugins path (see registerWithRouter), where
          // signalk-server enforces per-route admin/readonly permissions.
          registerRoutes(prefixed, state);
          mountedV2 = true;
        } catch (e) {
          console.warn(`[${PLUGIN_ID}] could not mount /signalk/v2/api/currents: ${e}`);
        }
      }

      if (config.publishDelta) {
        const publish = () => {
          try {
            const pos = readVesselPosition(app);
            if (!pos) return;
            const resolved = resolveVector(state, pos.lat, pos.lon, Date.now());
            if (!resolved || resolved.sample.direction === null) return;
            const origin =
              resolved.source === 'grib'
                ? 'GRIB2 forecast grid'
                : `${resolved.source === 'utcef' ? 'UTCEF' : 'station'}: ${resolvedStationName(resolved)}, ${resolved.distanceKm} km`;
            deltaPublished = true;
            app.handleMessage(PLUGIN_ID, {
              updates: [
                {
                  values: [
                    {
                      path: 'environment.current',
                      value: {
                        setTrue: resolved.sample.direction * DEG2RAD,
                        drift: Math.abs(resolved.sample.speedKn) * 0.514444,
                      },
                    },
                  ],
                  meta: [
                    {
                      path: 'environment.current',
                      value: {
                        description: `Predicted tidal current (${origin})`,
                      },
                    },
                  ],
                },
              ],
            });
          } catch {
            // vessel position not available yet — try again next tick
          }
        };
        publish();
        timer = setInterval(publish, Math.max(10, config.updateSeconds) * 1000);
      }

      const s100Folder = config.s100Folder && config.s100Folder.trim() !== '' ? config.s100Folder : defaultS100Folder(app);
      if (config.s100Output) {
        const run = s100Run;
        const output: S100Output = createS100Output({
          active: () => run === s100Run,
          folder: s100Folder,
          radiusNm: Math.max(0, config.s100RadiusNm),
          hoursAhead: Math.max(1, config.s100HoursAhead),
          grib: () => state.grib?.get() ?? null,
          position: () => readVesselPosition(app),
          separation: mslLatFile(path.join(defaultDataDir(app), MSL_LAT_FILE), (msg) => console.warn(`[${PLUGIN_ID}] ${msg}`)),
          log: (msg) => console.warn(`[${PLUGIN_ID}] ${msg}`),
        });
        const mslLatPath = path.join(defaultDataDir(app), MSL_LAT_FILE);
        const catalogUrl = config.catalogUrl && config.catalogUrl.trim() !== '' ? config.catalogUrl : DEFAULT_CATALOG_URL;
        let mslLatCheckedAt = 0;
        const check = () => {
          const due = Date.now() - mslLatCheckedAt > MSL_LAT_CHECK_MS;
          if (due) mslLatCheckedAt = Date.now();
          const ready = due
            ? refreshMslLat({ url: mslLatUrl(catalogUrl), file: mslLatPath, log: (msg) => console.warn(`[${PLUGIN_ID}] ${msg}`) })
            : Promise.resolve(false);
          void ready
            .then(() => (run === s100Run ? output.tick() : undefined))
            .then(() => {
              if (run !== s100Run) return;
              const next = output.status();
              if (JSON.stringify(next) !== JSON.stringify(s100Status)) {
                s100Status = next;
                updateStatus();
              }
            });
        };
        check();
        s100Timer = setInterval(check, S100_CHECK_MS);
      } else {
        try {
          removeS100Output(s100Folder);
        } catch (e) {
          console.warn(`[${PLUGIN_ID}] could not remove the S-100 output in ${s100Folder}: ${e}`);
        }
      }

      // Last, so the handle never serves a start() that threw halfway (the
      // server then shows the plugin as failed). The emit follows `running`:
      // an onPropertyValues callback runs synchronously and may call at once.
      running = true;
      if (!currentsApiEmitted && typeof app.emitPropertyValue === 'function') {
        try {
          app.emitPropertyValue(CURRENTS_API_PROPERTY, currentsApi);
          currentsApiEmitted = true;
        } catch (e) {
          console.warn(`[${PLUGIN_ID}] could not emit ${CURRENTS_API_PROPERTY}: ${e}`);
        }
      }
    },

    stop() {
      running = false;
      s100Run++;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (s100Timer) {
        clearInterval(s100Timer);
        s100Timer = null;
      }
      if (catalogRefreshTimer) {
        clearInterval(catalogRefreshTimer);
        catalogRefreshTimer = null;
      }
      if (autoDownload) {
        autoDownload.stop();
        autoDownload = null;
        mgr.autoDownload = AUTO_DOWNLOAD_NOT_STARTED;
      }
      if (deltaPublished) {
        app.handleMessage(PLUGIN_ID, {
          updates: [
            {
              values: [
                {
                  path: 'environment.current',
                  value: { setTrue: null, drift: null },
                },
              ],
            },
          ],
        });
        deltaPublished = false;
      }
      state.data = null;
      state.grib = null;
      state.utcef = null;
      state.error = 'stopped';
      app.setPluginStatus('Stopped');
    },

    /**
     * Mounts the v1 plugin path: /plugins/signalk-tidal-currents/… — admin-only
     * by default. signalk-server ≥ 2.35 lets a plugin mark individual routes
     * readable by read-only users via router.access('readonly'); the
     * prediction API and the manager's read-only view use it so the manager
     * webapp can browse on a locked-down server (e.g. a public demo with
     * allow_readonly). Older servers: everything stays admin-only.
     */
    registerWithRouter(router: RouterLike & ManagerRouterLike & { access?: (level: 'readonly') => RouterLike & ManagerReadRouterLike }) {
      const reads: RouterLike & ManagerReadRouterLike = typeof router.access === 'function' ? router.access('readonly') : router;
      registerRoutes(reads, state);
      registerManagerRoutes(router, mgr, reads, {
        /** True unless the server runs the dummy (security disabled) strategy, so a request lacking a principal fails closed — never admin — with security on. */
        securityEnabled: () => {
          const sec = app.securityStrategy;
          return !!sec && !(typeof sec.isDummy === 'function' && sec.isDummy());
        },
      });
    },

    getOpenApi: () => openApiSpec,
  };

  return plugin;
}

const openApiSpec = {
  openapi: '3.0.0',
  info: {
    title: 'Tidal Currents API',
    version: '0.2.0',
    description:
      'Tidal current predictions from OpenCPN/XTide harmonic files (station-based), GRIB2 ' +
      'current fields (gridded, positional), and UTCEF datasets (station-based 2D harmonic ' +
      'currents). Legacy station samples: signed speed along the flood/ebb axis (+ = flood). ' +
      'UTCEF and GRIB samples: speed is a magnitude.',
  },
  paths: {
    '/': { get: { summary: 'Dataset summary (harmonics + GRIB + UTCEF sources)', responses: { '200': { description: 'OK' } } } },
    '/stations': {
      get: {
        summary:
          'Current stations (harmonic + UTCEF). Nearest-N mode (latitude+longitude) OR viewport ' +
          'mode (bbox): in viewport mode maxPoints caps the count via stable spatial thinning — ' +
          'ask for fewer when zoomed out, more (or a smaller bbox) for full detail.',
        parameters: [
          { name: 'latitude', in: 'query', schema: { type: 'number' }, description: 'Nearest-N mode (with longitude)' },
          { name: 'longitude', in: 'query', schema: { type: 'number' }, description: 'Nearest-N mode (with latitude)' },
          { name: 'bbox', in: 'query', schema: { type: 'string' }, description: 'Viewport mode: "west,south,east,north"' },
          {
            name: 'maxPoints',
            in: 'query',
            schema: { type: 'integer', default: 500, maximum: 5000 },
            description: 'Viewport mode: max stations returned (thinned, stable across pan/zoom). Legacy alias: limit.',
          },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 10 }, description: 'Nearest-N mode: how many to return' },
        ],
        responses: { '200': { description: 'OK' } },
      },
    },
    '/grid': {
      get: {
        summary:
          'Current vectors over a bbox for a flow-field overlay: GRIB lattice samples merged with UTCEF ' +
          'stations. Every point is answered by the same resolver as /vector (same source priority), so it ' +
          'equals /vector at its coordinates. Every point carries `source` ("grib" | "utcef" | "station", plus `stationId` for stations). ' +
          'Legacy harmonic stations are skipped unless stations=1. ' +
          'maxPoints caps the count; GRIB lattice density depends only on the view size and grid resolution (power-of-two steps on the grid nodes), stations are thinned on a stable spatial ladder.',
        parameters: [
          { name: 'bbox', in: 'query', required: true, schema: { type: 'string' }, description: '"west,south,east,north"' },
          { name: 'time', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'maxPoints', in: 'query', schema: { type: 'integer', default: 400, maximum: 5000 } },
          {
            name: 'stations',
            in: 'query',
            schema: { type: 'boolean', default: false },
            description:
              'Opt in: legacy harmonic (vector-capable) stations take part in the source arbitration and are returned with source "station".',
          },
        ],
        responses: {
          '200': { description: 'OK' },
          '503': { description: 'Neither GRIB nor UTCEF current data loaded (nor harmonic data, with stations=1)' },
        },
      },
    },
    '/stations/{id}': {
      get: {
        summary: 'Station metadata',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'OK' }, '404': { description: 'Unknown station' } },
      },
    },
    '/stations/{id}/timeline': {
      get: {
        summary: 'Set/drift timeline for a station',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'start', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'end', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'step', in: 'query', schema: { type: 'integer', default: 10, description: 'minutes' } },
        ],
        responses: { '200': { description: 'OK' } },
      },
    },
    '/timeline': {
      get: {
        summary:
          'Set/drift timeline at a position — per-sample source selection between the GRIB grids ' +
          'and the nearest vector-capable station',
        parameters: [
          { name: 'latitude', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'longitude', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'start', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'end', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'step', in: 'query', schema: { type: 'integer', default: 10, description: 'minutes' } },
        ],
        responses: { '200': { description: 'OK' }, '404': { description: 'No source covers the position/window' } },
      },
    },
    '/vector': {
      get: {
        summary:
          'Set/drift vector at a position (GRIB grid preferred, nearest usable station as fallback; ' + 'response `source` says which)',
        parameters: [
          { name: 'latitude', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'longitude', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'time', in: 'query', schema: { type: 'string', format: 'date-time' } },
        ],
        responses: { '200': { description: 'OK' }, '404': { description: 'No coverage / no station in range' } },
      },
    },
    '/catalog': {
      get: { summary: 'Cached tide/current dataset catalog (Tidal Currents Manager)', responses: { '200': { description: 'OK' } } },
    },
    '/catalog/refresh': {
      post: {
        summary: 'Force a catalog re-fetch',
        responses: { '200': { description: 'OK' }, '502': { description: 'Fetch failed — cached copy returned alongside the error' } },
      },
    },
    '/datasets': {
      get: {
        summary: 'Installed dataset inventory (manifest installs + orphaned/legacy files)',
        responses: { '200': { description: 'OK' } },
      },
    },
    '/datasets/{id}': {
      delete: {
        summary: 'Remove an installed or orphaned dataset',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'OK' },
          '400': { description: 'Refused — outside the managed directories' },
          '404': { description: 'Unknown dataset id' },
        },
      },
    },
    '/storage': {
      get: { summary: 'Disk usage for the plugin data directories', responses: { '200': { description: 'OK' } } },
    },
    '/downloads': {
      get: { summary: 'All download jobs', responses: { '200': { description: 'OK' } } },
      post: {
        summary: 'Start a catalog-driven download',
        responses: { '200': { description: 'OK' }, '404': { description: 'Unknown catalog source' } },
      },
    },
    '/downloads/{id}': {
      get: {
        summary: 'Download job progress',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'OK' }, '404': { description: 'Unknown job id' } },
      },
    },
    '/priority': {
      get: { summary: 'Current source-type priority order and per-dataset stack', responses: { '200': { description: 'OK' } } },
      put: {
        summary: 'Set the source-type priority order and/or the per-dataset stack',
        responses: { '200': { description: 'OK' }, '400': { description: 'Invalid order permutation or dataset id list' } },
      },
    },
  },
};

// Both named and default exports — Signal K's importOrRequire() uses
// module.default for ESM plugins.
export { pluginConstructor };
export default pluginConstructor;

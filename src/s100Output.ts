// SPDX-FileCopyrightText: 2026 signalk-tidal-currents contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * S-100 output: the loaded GRIB2 forecasts written as an IHO S-100 exchange
 * set (one S-111 surface current dataset per current grid, one S-104 water
 * level dataset per water level grid, plus its CATALOG.XML) into a folder of the user's choice — typically inside the
 * chart folder of a chart provider that serves S-100 exchange sets
 * (signalk-charts-provider-simple), so a chart plotter draws them like any
 * other S-111 and S-104 data. Water levels are the GRIB's deviation of sea
 * level from mean; with the MSL-LAT separation surface they are written above
 * LAT, the datum of the charted depths, otherwise on mean sea level.
 *
 * Each dataset is cut to a box around the vessel (or the whole grid) and to
 * the forecast times from the current one on. The set is rewritten when the
 * GRIB data changes, the vessel leaves the middle of the box, or a forecast
 * time passes. Files carry a hash of their content in their name, so a
 * plotter that caches datasets by URL never shows an old forecast.
 *
 * The writer (@dirkwa/s-100, HDF5 through WebAssembly) is loaded only when
 * the output is switched on, so the rest of the plugin pays nothing for it.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import type { Grib2Grid } from './grib2.js';
import type { GribCurrentsData, TimeSlot, WaterLevelSlot } from './gribcurrents.js';
import type { MslLatSurface } from './mslLat.js';
import { KNOTS_TO_MS } from './predict.js';

const RAD2DEG = 180 / Math.PI;
const NM_PER_DEG_LAT = 60;

/** Marks a folder as this plugin's own: only such a folder (or a new, empty one) is ever written to or cleaned. */
export const S100_MARKER = '.signalk-tidal-currents-s100';
const CATALOG = 'CATALOG.XML';
const PRODUCER = 'TCSK';
const OWN_DATASET_RE = /^(104|111)TCSK[A-Z0-9_-]*\.h5$/;
/** S-100 vertical datum code of mean sea level, what GRIB water levels deviate from. */
const MEAN_SEA_LEVEL = 3;
const LOWEST_ASTRONOMICAL_TIDE = 23;
/** S-100 vertical datum: the sea surface, which GRIB current depths are measured from. */
const SEA_SURFACE = 48;

export type Product = 'S-104' | 'S-111';

/** Values (nodes × times) one dataset may hold: two float32 arrays of this size are built at once, so this keeps a write to ~80 MB on a Raspberry Pi. */
export const MAX_DATASET_VALUES = 10_000_000;

export interface S100OutputOptions {
  /** Folder the exchange set is written to (created when missing). */
  folder: string;
  /** Radius around the vessel in nautical miles; 0 = each grid whole. */
  radiusNm: number;
  /** Forecast hours ahead to include. */
  hoursAhead: number;
  /** The loaded GRIB data (GribSource.get). */
  grib: () => GribCurrentsData | null;
  /** The vessel position, or null when unknown. */
  position: () => { lat: number; lon: number } | null;
  /** How far LAT lies below MSL; with it, S-104 is written on LAT, the datum of the charted depths. */
  separation?: () => MslLatSurface | null;
  log: (msg: string) => void;
  now?: () => number;
  /** False once the output was switched off; nothing is written after that. */
  active?: () => boolean;
}

export interface S100OutputStatus {
  datasets: number;
  /** Why nothing is written right now, if so. */
  waiting: string | null;
  error: string | null;
}

export interface S100Output {
  /** Rewrites the exchange set when it is out of date; never throws. */
  tick(): Promise<void>;
  status(): S100OutputStatus;
}

/** A lon/lat box; west may be greater than east across the antimeridian, and west -180 with east 180 is every longitude. */
export interface Box {
  west: number;
  south: number;
  east: number;
  north: number;
}

interface Window {
  grid: Grib2Grid;
  iMin: number;
  jMin: number;
  columns: number;
  rows: number;
}

/** One dataset to write: a window of one grid and its slots in time. */
export type DatasetPlan = Window & ({ product: 'S-111'; slots: TimeSlot[] } | { product: 'S-104'; slots: WaterLevelSlot[] });

const normLon = (lon: number): number => ((((lon + 180) % 360) + 360) % 360) - 180;

/** The box `radiusNm` around a position. */
export function boxAround(lat: number, lon: number, radiusNm: number): Box {
  const dLat = radiusNm / NM_PER_DEG_LAT;
  const cos = Math.max(Math.cos(lat * (Math.PI / 180)), 0.01);
  const dLon = radiusNm / (NM_PER_DEG_LAT * cos);
  if (dLon >= 180) return { west: -180, south: Math.max(-90, lat - dLat), east: 180, north: Math.min(90, lat + dLat) };
  return {
    west: normLon(lon - dLon),
    south: Math.max(-90, lat - dLat),
    east: normLon(lon + dLon),
    north: Math.min(90, lat + dLat),
  };
}

/**
 * The grid's node window over `box`, or null when they do not meet. Column
 * indices of a global grid may run past either end; they wrap.
 */
export function gridWindow(grid: Grib2Grid, box: Box | null): { iMin: number; jMin: number; columns: number; rows: number } | null {
  if (!box) return { iMin: 0, jMin: 0, columns: grid.ni, rows: grid.nj };
  const jMin = Math.max(0, Math.floor((box.south - grid.lat0) / grid.dj));
  const jMax = Math.min(grid.nj - 1, Math.ceil((box.north - grid.lat0) / grid.dj));
  const columns =
    box.east - box.west >= 360 ? { iMin: 0, iMax: grid.ni - 1 } : grid.globalLon ? globalColumns(grid, box) : regionalColumns(grid, box);
  if (!columns || columns.iMax < columns.iMin || jMax < jMin) return null;
  return { iMin: columns.iMin, jMin, columns: columns.iMax - columns.iMin + 1, rows: jMax - jMin + 1 };
}

/** A global grid's columns over the box; they may run past either end and wrap. */
function globalColumns(grid: Grib2Grid, box: Box): { iMin: number; iMax: number } {
  const col = (lon: number): number => (((((lon - grid.lon0 + 180) % 360) + 360) % 360) - 180) / grid.di;
  const iMinF = col(box.west);
  let iMaxF = col(box.east);
  if (iMaxF < iMinF) iMaxF += 360 / grid.di;
  const iMin = Math.floor(iMinF);
  const iMax = Math.ceil(iMaxF);
  return iMax - iMin + 1 > grid.ni ? { iMin: 0, iMax: grid.ni - 1 } : { iMin, iMax };
}

/**
 * A regional grid's columns over the box: the box, in degrees east of the grid's
 * west edge, is met by the grid either as it is or one turn west, since the grid
 * spans at most one turn and the box starts within the turn east of that edge.
 */
function regionalColumns(grid: Grib2Grid, box: Box): { iMin: number; iMax: number } | null {
  const span = (grid.ni - 1) * grid.di;
  const start = (((box.west - grid.lon0) % 360) + 360) % 360;
  const end = start + ((((box.east - box.west) % 360) + 360) % 360);
  let lo = Infinity;
  let hi = -Infinity;
  for (const shift of [0, -360]) {
    const from = Math.max(0, start + shift);
    const to = Math.min(span, end + shift);
    if (from <= to) {
      lo = Math.min(lo, from);
      hi = Math.max(hi, to);
    }
  }
  if (lo > hi) return null;
  return { iMin: Math.max(0, Math.floor(lo / grid.di)), iMax: Math.min(grid.ni - 1, Math.ceil(hi / grid.di)) };
}

/** The slots from the one in force at `now` through the first one at or after `now + hoursAhead`. */
export function slotsAhead<S extends { time: number }>(slots: readonly S[], now: number, hoursAhead: number): S[] {
  const end = now + hoursAhead * 3600_000;
  let first = 0;
  for (let k = 0; k < slots.length; k++) if (slots[k].time <= now) first = k;
  let last = first;
  while (last < slots.length - 1 && slots[last].time < end) last++;
  return slots.slice(first, last + 1);
}

/** The datasets the set should hold now: one per grid that meets the box and has times ahead. */
export function planDatasets(data: GribCurrentsData, box: Box | null, now: number, hoursAhead: number): DatasetPlan[] {
  const plans: DatasetPlan[] = [];
  const ahead = <S extends { time: number }>(grid: Grib2Grid, all: readonly S[]): (Window & { slots: S[] }) | null => {
    const window = gridWindow(grid, box);
    if (!window) return null;
    if (all.length === 0 || all[all.length - 1].time < now) return null;
    return { grid, ...window, slots: slotsAhead(all, now, hoursAhead) };
  };
  for (const series of data.series) {
    // One dataset per depth: S-111 states a single depth for all its times.
    const depths = [...new Set(series.slots.map((s) => s.depth))].sort((a, b) => a - b);
    for (const depth of depths) {
      const plan = ahead(
        series.grid,
        series.slots.filter((s) => s.depth === depth),
      );
      if (plan) plans.push({ ...plan, product: 'S-111' });
    }
  }
  for (const series of data.waterLevels) {
    const plan = ahead(series.grid, series.slots);
    if (plan) plans.push({ ...plan, product: 'S-104' });
  }
  return plans;
}

/** Window node k → index into the grid's row-major arrays (columns of a global grid wrap). */
function nodeIndex(plan: Window, k: number): number {
  const { ni } = plan.grid;
  const r = Math.floor(k / plan.columns);
  const c = k - r * plan.columns;
  return (plan.jMin + r) * ni + ((((plan.iMin + c) % ni) + ni) % ni);
}

/** Metres above mean sea level per window node for one slot; NaN where the grid has no value. */
export function windowHeights(plan: Window, slot: WaterLevelSlot): Float32Array {
  const heights = new Float32Array(plan.columns * plan.rows);
  for (let k = 0; k < heights.length; k++) heights[k] = slot.height[nodeIndex(plan, k)];
  return heights;
}

/** Metres LAT lies below MSL per window node; NaN where the surface has no sea. */
export function windowSeparation(plan: Window, surface: MslLatSurface): Float32Array {
  const b = planBounds(plan);
  const sep = new Float32Array(plan.columns * plan.rows);
  for (let k = 0; k < sep.length; k++) {
    const r = Math.floor(k / plan.columns);
    const c = k - r * plan.columns;
    sep[k] = surface.separation(b.originLat + r * plan.grid.dj, normLon(b.originLon + c * plan.grid.di));
  }
  return sep;
}

/** Speed (knots) and direction (degrees true, toward) per window node for one slot; NaN where the grid has no value. */
export function windowValues(plan: Window, slot: TimeSlot): { speeds: Float32Array; directions: Float32Array } {
  const n = plan.columns * plan.rows;
  const speeds = new Float32Array(n);
  const directions = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const i = nodeIndex(plan, k);
    const u = slot.u[i];
    const v = slot.v[i];
    if (Number.isNaN(u) || Number.isNaN(v)) {
      speeds[k] = NaN;
      directions[k] = NaN;
      continue;
    }
    speeds[k] = Math.hypot(u, v) / KNOTS_TO_MS;
    directions[k] = (((Math.atan2(u, v) * RAD2DEG) % 360) + 360) % 360;
  }
  return { speeds, directions };
}

/** The window's south-west node and its extent, longitudes in [-180, 180). */
export function planBounds(plan: Window): Box & { originLon: number; originLat: number } {
  const g = plan.grid;
  const originLon = normLon(g.lon0 + plan.iMin * g.di);
  const originLat = g.lat0 + plan.jMin * g.dj;
  return {
    originLon,
    originLat,
    west: originLon,
    south: originLat,
    east: normLon(originLon + (plan.columns - 1) * g.di),
    north: originLat + (plan.rows - 1) * g.dj,
  };
}

const xmlDecimal = (v: number): string => `<gco:Decimal>${String(Math.round(v * 1e7) / 1e7)}</gco:Decimal>`;

export interface CatalogEntry {
  product: Product;
  file: string;
  bounds: Box;
  begin: string;
  end: string;
  issued: string;
}

/** The exchange set's CATALOG.XML (S-100 Part 17 5.2), every dataset marked not for navigation. */
export function catalogXml(entries: readonly CatalogEntry[]): string {
  const items = entries.map(
    (e) => `  <S100XC:datasetDiscoveryMetadata>
    <S100XC:S100_DatasetDiscoveryMetadata>
      <S100XC:fileName>file:/${e.file}</S100XC:fileName>
      <S100XC:purpose>newDataset</S100XC:purpose>
      <S100XC:notForNavigation>true</S100XC:notForNavigation>
      <S100XC:editionNumber>1</S100XC:editionNumber>
      <S100XC:updateNumber>0</S100XC:updateNumber>
      <S100XC:issueDate>${e.issued.slice(0, 10)}</S100XC:issueDate>
      <S100XC:boundingBox>
        <gex:westBoundLongitude>${xmlDecimal(e.bounds.west)}</gex:westBoundLongitude>
        <gex:eastBoundLongitude>${xmlDecimal(e.bounds.east)}</gex:eastBoundLongitude>
        <gex:southBoundLatitude>${xmlDecimal(e.bounds.south)}</gex:southBoundLatitude>
        <gex:northBoundLatitude>${xmlDecimal(e.bounds.north)}</gex:northBoundLatitude>
      </S100XC:boundingBox>
      <S100XC:temporalExtent>
        <S100XC:timeInstantBegin>${e.begin}</S100XC:timeInstantBegin>
        <S100XC:timeInstantEnd>${e.end}</S100XC:timeInstantEnd>
      </S100XC:temporalExtent>
      <S100XC:productSpecification><S100XC:productIdentifier>${e.product}</S100XC:productIdentifier></S100XC:productSpecification>
    </S100XC:S100_DatasetDiscoveryMetadata>
  </S100XC:datasetDiscoveryMetadata>`,
  );
  return `<?xml version="1.0" encoding="UTF-8"?>
<S100XC:S100_ExchangeCatalogue xmlns:S100XC="http://www.iho.int/s100/xc/5.2" xmlns:gco="http://standards.iso.org/iso/19115/-3/gco/1.0" xmlns:gex="http://standards.iso.org/iso/19115/-3/gex/1.0">
${items.join('\n')}
</S100XC:S100_ExchangeCatalogue>
`;
}

/** Whether the folder may be written: it is ours (marker), missing, or empty. */
export function folderIsOurs(folder: string): boolean {
  try {
    const names = fs.readdirSync(folder);
    return names.length === 0 || names.includes(S100_MARKER);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** Removes the exchange set this plugin wrote (switched off); a folder without the marker is left alone. */
export function removeS100Output(folder: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(folder);
  } catch {
    return;
  }
  if (!names.includes(S100_MARKER)) return;
  fs.rmSync(path.join(folder, CATALOG), { force: true });
  for (const name of names) if (OWN_DATASET_RE.test(name)) fs.rmSync(path.join(folder, name), { force: true });
  fs.rmSync(path.join(folder, S100_MARKER), { force: true });
  try {
    fs.rmdirSync(folder);
  } catch {
    // something else is in it — keep the folder
  }
}

interface Writer {
  writeS104: typeof import('@dirkwa/s-100/s104').writeS104;
  writeS111: typeof import('@dirkwa/s-100/s111').writeS111;
  DataDynamicity: typeof import('@dirkwa/s-100/time-series-write').DataDynamicity;
}

let writerModules: Promise<Writer> | null = null;
const loadWriter = () =>
  (writerModules ??= Promise.all([
    import('@dirkwa/s-100/s104'),
    import('@dirkwa/s-100/s111'),
    import('@dirkwa/s-100/time-series-write'),
  ]).then(([s104, s111, ts]) => ({ writeS104: s104.writeS104, writeS111: s111.writeS111, DataDynamicity: ts.DataDynamicity })));

/** Writes one plan as S-111 or S-104 bytes. */
export async function datasetBytes(plan: DatasetPlan, surface: MslLatSurface | null = null): Promise<Uint8Array> {
  const { writeS104, writeS111, DataDynamicity } = await loadWriter();
  const b = planBounds(plan);
  const g = plan.grid;
  const common = {
    grid: {
      origin: [b.originLon, b.originLat] as [number, number],
      spacing: [g.di, g.dj] as [number, number],
      columns: plan.columns,
      rows: plan.rows,
    },
    times: plan.slots.map((s) => new Date(s.time).toISOString()),
    dataDynamicity: DataDynamicity.HydrodynamicForecast,
    issued: new Date(Math.max(...plan.slots.map((s) => s.refTime))).toISOString(),
  };
  if (plan.product === 'S-104') {
    const heights = plan.slots.map((slot) => windowHeights(plan, slot));
    if (!surface) return writeS104({ ...common, verticalDatum: MEAN_SEA_LEVEL, heights });
    // Above LAT; a node the surface does not reach has no level rather than one on another datum.
    const sep = windowSeparation(plan, surface);
    for (const h of heights) for (let k = 0; k < h.length; k++) h[k] += sep[k];
    return writeS104({ ...common, verticalDatum: LOWEST_ASTRONOMICAL_TIDE, heights });
  }
  const speeds: Float32Array[] = [];
  const directions: Float32Array[] = [];
  for (const slot of plan.slots) {
    const v = windowValues(plan, slot);
    speeds.push(v.speeds);
    directions.push(v.directions);
  }
  return writeS111({
    ...common,
    depth: { kind: 'heightOrDepth', depth: plan.slots[0].depth, verticalDatum: SEA_SURFACE },
    speeds,
    directions,
  });
}

/** Content key of what a plan writes; equal keys write equal files. */
function planKey(plan: DatasetPlan): string {
  return [
    plan.product,
    plan.iMin,
    plan.jMin,
    plan.columns,
    plan.rows,
    ...plan.slots.map((s) => `${s.time}:${s.refTime}:${s.file}:${'depth' in s ? s.depth : ''}`),
  ].join(',');
}

export function createS100Output(opts: S100OutputOptions): S100Output {
  const now = opts.now ?? Date.now;
  let lastKey: string | null = null;
  let lastData: GribCurrentsData | null = null;
  let lastSurface: MslLatSurface | null = null;
  let center: { lat: number; lon: number } | null = null;
  let busy = false;
  const status: S100OutputStatus = { datasets: 0, waiting: 'not written yet', error: null };

  const currentBox = (): Box | null | undefined => {
    if (opts.radiusNm <= 0) return null;
    const pos = opts.position();
    if (!pos) return center ? boxAround(center.lat, center.lon, opts.radiusNm) : undefined;
    // Re-centre once the vessel has used up a quarter of the radius, not on every move.
    const moved = center ? Math.hypot(pos.lat - center.lat, (pos.lon - center.lon) * Math.cos(pos.lat * (Math.PI / 180))) * 60 : Infinity;
    if (moved > opts.radiusNm / 4) center = pos;
    return boxAround(center!.lat, center!.lon, opts.radiusNm);
  };

  const active = opts.active ?? (() => true);
  const write = async (plans: DatasetPlan[], surface: MslLatSurface | null): Promise<number | null> => {
    if (!active()) return null;
    if (!folderIsOurs(opts.folder)) {
      throw new Error(`${opts.folder} holds files this plugin did not write; choose an empty or new folder for the S-100 output`);
    }
    fs.mkdirSync(opts.folder, { recursive: true });
    fs.writeFileSync(path.join(opts.folder, S100_MARKER), 'S-100 exchange set written by signalk-tidal-currents\n');
    const entries: CatalogEntry[] = [];
    const counts = { 'S-104': 0, 'S-111': 0 };
    for (const plan of plans) {
      const index = ++counts[plan.product];
      if (plan.columns * plan.rows * plan.slots.length > MAX_DATASET_VALUES) {
        opts.log(
          `S-100 output: ${plan.product} grid ${index} too large (${plan.columns}×${plan.rows} nodes, ${plan.slots.length} times) — set a radius`,
        );
        continue;
      }
      const bytes = await datasetBytes(plan, surface);
      if (!active()) return null;
      const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 10).toUpperCase();
      const file = `${plan.product.slice(2)}${PRODUCER}_${index}_${hash}.h5`;
      const target = path.join(opts.folder, file);
      if (!fs.existsSync(target)) {
        const tmp = path.join(opts.folder, `.${file}.tmp`);
        fs.writeFileSync(tmp, bytes);
        fs.renameSync(tmp, target);
      }
      const b = planBounds(plan);
      entries.push({
        product: plan.product,
        file,
        bounds: b,
        begin: new Date(plan.slots[0].time).toISOString(),
        end: new Date(plan.slots[plan.slots.length - 1].time).toISOString(),
        issued: new Date(Math.max(...plan.slots.map((s) => s.refTime))).toISOString(),
      });
    }
    // The catalog names only complete files; files it no longer names go after it.
    const catalog = path.join(opts.folder, CATALOG);
    if (entries.length > 0) {
      const tmp = path.join(opts.folder, `.${CATALOG}.tmp`);
      fs.writeFileSync(tmp, catalogXml(entries));
      fs.renameSync(tmp, catalog);
    } else {
      fs.rmSync(catalog, { force: true });
    }
    const keep = new Set(entries.map((e) => e.file));
    for (const name of fs.readdirSync(opts.folder)) {
      if (OWN_DATASET_RE.test(name) && !keep.has(name)) fs.rmSync(path.join(opts.folder, name), { force: true });
    }
    return entries.length;
  };

  return {
    async tick() {
      if (busy) return;
      busy = true;
      try {
        const data = opts.grib();
        const box = currentBox();
        if (box === undefined) {
          status.waiting = 'waiting for the vessel position';
          return;
        }
        const plans = data ? planDatasets(data, box, now(), opts.hoursAhead) : [];
        const surface = opts.separation?.() ?? null;
        const key = plans.map(planKey).join('|');
        if (key === lastKey && data === lastData && surface === lastSurface) return;
        const count = await write(plans, surface);
        if (count === null) return;
        lastKey = key;
        lastData = data;
        lastSurface = surface;
        status.datasets = count;
        status.waiting = count === 0 ? 'no GRIB2 forecast covers the area ahead' : null;
        status.error = null;
      } catch (e) {
        status.error = e instanceof Error ? e.message : String(e);
        opts.log(`S-100 output failed: ${status.error}`);
      } finally {
        busy = false;
      }
    },
    status: () => ({ ...status }),
  };
}

// SPDX-FileCopyrightText: 2026 signalk-tidal-currents contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * S-100 output: the loaded GRIB2 current forecasts written as an IHO S-100
 * exchange set (one S-111 surface current dataset per grid, plus its
 * CATALOG.XML) into a folder of the user's choice — typically inside the
 * chart folder of a chart provider that serves S-100 exchange sets
 * (signalk-charts-provider-simple), so a chart plotter draws them like any
 * other S-111 data.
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
import type { GribCurrentsData, GridSeries, TimeSlot } from './gribcurrents.js';
import { KNOTS_TO_MS } from './predict.js';

const RAD2DEG = 180 / Math.PI;
const NM_PER_DEG_LAT = 60;

/** Marks a folder as this plugin's own: only such a folder (or a new, empty one) is ever written to or cleaned. */
export const S100_MARKER = '.signalk-tidal-currents-s100';
const CATALOG = 'CATALOG.XML';
const DATASET_PREFIX = '111TCSK';
const OWN_DATASET_RE = /^111TCSK[A-Z0-9_-]*\.h5$/;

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
  log: (msg: string) => void;
  now?: () => number;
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

/** A lon/lat box; west may be greater than east across the antimeridian. */
export interface Box {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** One S-111 dataset to write: a window of one grid series and the slots in time. */
export interface DatasetPlan {
  series: GridSeries;
  iMin: number;
  jMin: number;
  columns: number;
  rows: number;
  slots: TimeSlot[];
}

const normLon = (lon: number): number => ((((lon + 180) % 360) + 360) % 360) - 180;

/** The box `radiusNm` around a position. */
export function boxAround(lat: number, lon: number, radiusNm: number): Box {
  const dLat = radiusNm / NM_PER_DEG_LAT;
  const cos = Math.max(Math.cos(lat * (Math.PI / 180)), 0.01);
  const dLon = Math.min(180, radiusNm / (NM_PER_DEG_LAT * cos));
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
  // Column of a longitude relative to the grid's west edge, folded into the half turn around it.
  const col = (lon: number): number => (((((lon - grid.lon0 + 180) % 360) + 360) % 360) - 180) / grid.di;
  const iMinF = col(box.west);
  let iMaxF = col(box.east);
  if (iMaxF < iMinF) iMaxF += 360 / grid.di;
  let iMin = Math.floor(iMinF);
  let iMax = Math.ceil(iMaxF);
  if (grid.globalLon) {
    if (iMax - iMin + 1 > grid.ni) {
      iMin = 0;
      iMax = grid.ni - 1;
    }
  } else {
    iMin = Math.max(0, iMin);
    iMax = Math.min(grid.ni - 1, iMax);
  }
  const jMin = Math.max(0, Math.floor((box.south - grid.lat0) / grid.dj));
  const jMax = Math.min(grid.nj - 1, Math.ceil((box.north - grid.lat0) / grid.dj));
  if (iMax < iMin || jMax < jMin) return null;
  return { iMin, jMin, columns: iMax - iMin + 1, rows: jMax - jMin + 1 };
}

/** The slots from the one in force at `now` through `now + hoursAhead`. */
export function slotsAhead(slots: readonly TimeSlot[], now: number, hoursAhead: number): TimeSlot[] {
  const end = now + hoursAhead * 3600_000;
  let first = 0;
  for (let k = 0; k < slots.length; k++) if (slots[k].time <= now) first = k;
  return slots.slice(first).filter((s) => s.time <= end);
}

/** The datasets the set should hold now: one per grid that meets the box and has times ahead. */
export function planDatasets(data: GribCurrentsData, box: Box | null, now: number, hoursAhead: number): DatasetPlan[] {
  const plans: DatasetPlan[] = [];
  for (const series of data.series) {
    const window = gridWindow(series.grid, box);
    if (!window) continue;
    const slots = slotsAhead(series.slots, now, hoursAhead);
    if (slots.length === 0 || slots[slots.length - 1].time < now) continue;
    plans.push({ series, ...window, slots });
  }
  return plans;
}

/** Speed (knots) and direction (degrees true, toward) per window node for one slot; NaN where the grid has no value. */
export function windowValues(plan: DatasetPlan, slot: TimeSlot): { speeds: Float32Array; directions: Float32Array } {
  const { ni } = plan.series.grid;
  const n = plan.columns * plan.rows;
  const speeds = new Float32Array(n);
  const directions = new Float32Array(n);
  for (let r = 0; r < plan.rows; r++) {
    const row = (plan.jMin + r) * ni;
    for (let c = 0; c < plan.columns; c++) {
      const i = (((plan.iMin + c) % ni) + ni) % ni;
      const u = slot.u[row + i];
      const v = slot.v[row + i];
      const k = r * plan.columns + c;
      if (Number.isNaN(u) || Number.isNaN(v)) {
        speeds[k] = NaN;
        directions[k] = NaN;
        continue;
      }
      speeds[k] = Math.hypot(u, v) / KNOTS_TO_MS;
      directions[k] = (((Math.atan2(u, v) * RAD2DEG) % 360) + 360) % 360;
    }
  }
  return { speeds, directions };
}

/** The window's south-west node and its extent, longitudes in [-180, 180). */
export function planBounds(plan: DatasetPlan): Box & { originLon: number; originLat: number } {
  const g = plan.series.grid;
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
      <S100XC:productSpecification><S100XC:productIdentifier>S-111</S100XC:productIdentifier></S100XC:productSpecification>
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

type WriteS111 = typeof import('@dirkwa/s-100/s111').writeS111;
type DataDynamicity = typeof import('@dirkwa/s-100/time-series-write').DataDynamicity;

let writerModules: Promise<{ writeS111: WriteS111; DataDynamicity: DataDynamicity }> | null = null;
const loadWriter = () =>
  (writerModules ??= Promise.all([import('@dirkwa/s-100/s111'), import('@dirkwa/s-100/time-series-write')]).then(([s111, ts]) => ({
    writeS111: s111.writeS111,
    DataDynamicity: ts.DataDynamicity,
  })));

/** Writes one plan as S-111 bytes. */
export async function datasetBytes(plan: DatasetPlan): Promise<Uint8Array> {
  const { writeS111, DataDynamicity } = await loadWriter();
  const b = planBounds(plan);
  const g = plan.series.grid;
  const speeds: Float32Array[] = [];
  const directions: Float32Array[] = [];
  for (const slot of plan.slots) {
    const v = windowValues(plan, slot);
    speeds.push(v.speeds);
    directions.push(v.directions);
  }
  const issued = Math.max(...plan.slots.map((s) => s.refTime));
  return writeS111({
    grid: { origin: [b.originLon, b.originLat], spacing: [g.di, g.dj], columns: plan.columns, rows: plan.rows },
    times: plan.slots.map((s) => new Date(s.time).toISOString()),
    dataDynamicity: DataDynamicity.HydrodynamicForecast,
    issued: new Date(issued).toISOString(),
    // GRIB current fields are the surface layer (depth 0) or a layer the
    // file names by its depth; S-111 states that as a layer average.
    depth: { kind: 'layerAverage', thickness: plan.slots[0].depth },
    speeds,
    directions,
  });
}

/** Content key of what a plan writes; equal keys write equal files. */
function planKey(plan: DatasetPlan): string {
  return [plan.iMin, plan.jMin, plan.columns, plan.rows, ...plan.slots.map((s) => `${s.time}:${s.refTime}:${s.file}`)].join(',');
}

export function createS100Output(opts: S100OutputOptions): S100Output {
  const now = opts.now ?? Date.now;
  let lastKey: string | null = null;
  let lastData: GribCurrentsData | null = null;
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

  const write = async (plans: DatasetPlan[]): Promise<number> => {
    if (!folderIsOurs(opts.folder)) {
      throw new Error(`${opts.folder} holds files this plugin did not write; choose an empty or new folder for the S-100 output`);
    }
    fs.mkdirSync(opts.folder, { recursive: true });
    fs.writeFileSync(path.join(opts.folder, S100_MARKER), 'S-100 exchange set written by signalk-tidal-currents\n');
    const entries: CatalogEntry[] = [];
    let index = 0;
    for (const plan of plans) {
      index++;
      if (plan.columns * plan.rows * plan.slots.length > MAX_DATASET_VALUES) {
        opts.log(`S-100 output: grid ${index} too large (${plan.columns}×${plan.rows} nodes, ${plan.slots.length} times) — set a radius`);
        continue;
      }
      const bytes = await datasetBytes(plan);
      const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 10).toUpperCase();
      const file = `${DATASET_PREFIX}_${index}_${hash}.h5`;
      const target = path.join(opts.folder, file);
      if (!fs.existsSync(target)) {
        const tmp = path.join(opts.folder, `.${file}.tmp`);
        fs.writeFileSync(tmp, bytes);
        fs.renameSync(tmp, target);
      }
      const b = planBounds(plan);
      entries.push({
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
        const key = plans.map(planKey).join('|');
        if (key === lastKey && data === lastData) return;
        const count = await write(plans);
        lastKey = key;
        lastData = data;
        status.datasets = count;
        status.waiting = count === 0 ? 'no GRIB2 current forecast covers the area ahead' : null;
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

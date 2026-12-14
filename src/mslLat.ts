// SPDX-FileCopyrightText: 2026 signalk-tidal-currents contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * How far chart datum (LAT) lies below mean sea level. With it, a water level
 * about MSL (what ocean models give) becomes a water level above LAT, the
 * chart datum of most charts, so a plotter can add it to charted depths.
 *
 * File format (gzip): the line `MSLLAT2`, one line of JSON
 * `{ attribution, grids: [{ name, lon0, lat0, di, dj, ni, nj, scale, nodata }] }`,
 * then each grid's ni × nj little-endian uint16 values in that order, rows
 * south to north, each row west to east; value × scale = metres LAT lies
 * below MSL, `nodata` where the grid has none. The first grid with a value
 * at a position wins: national surfaces come before the global one.
 */

import * as fs from 'fs';
import * as zlib from 'zlib';

const MAGIC = 'MSLLAT2';
/** Grid cells searched around a node whose own cell has no value (coastal nodes on land in a coarser grid). */
const SEARCH_CELLS = 2;

export interface MslLatGrid {
  name: string;
  lon0: number;
  lat0: number;
  di: number;
  dj: number;
  ni: number;
  nj: number;
  scale: number;
  nodata: number;
}

export interface MslLatHeader {
  attribution: string;
  grids: MslLatGrid[];
}

export interface MslLatSurface {
  header: MslLatHeader;
  /** Metres LAT lies below MSL at a position, or NaN where no grid has sea near it. */
  separation(lat: number, lon: number): number;
}

function gridLookup(grid: MslLatGrid, values: Uint16Array): (lat: number, lon: number) => number {
  const { ni, nj } = grid;
  const global = Math.abs(ni * grid.di - 360) < grid.di / 2;
  const at = (i: number, j: number): number => {
    if (j < 0 || j >= nj) return NaN;
    if (global) i = ((i % ni) + ni) % ni;
    else if (i < 0 || i >= ni) return NaN;
    const v = values[j * ni + i];
    return v === grid.nodata ? NaN : v * grid.scale;
  };
  return (lat, lon) => {
    let dLon = lon - grid.lon0;
    if (global) dLon = ((dLon % 360) + 360) % 360;
    else dLon = ((((dLon + 180) % 360) + 360) % 360) - 180;
    const x = dLon / grid.di;
    const y = (lat - grid.lat0) / grid.dj;
    if (!global && (x < -SEARCH_CELLS || x > ni - 1 + SEARCH_CELLS)) return NaN;
    if (y < -SEARCH_CELLS || y > nj - 1 + SEARCH_CELLS) return NaN;
    const i0 = Math.floor(x);
    const j0 = Math.floor(y);
    const wx = x - i0;
    const wy = y - j0;
    let sum = 0;
    let weight = 0;
    for (const [di, dj, w] of [
      [0, 0, (1 - wx) * (1 - wy)],
      [1, 0, wx * (1 - wy)],
      [0, 1, (1 - wx) * wy],
      [1, 1, wx * wy],
    ] as const) {
      const v = at(i0 + di, j0 + dj);
      if (!Number.isNaN(v)) {
        sum += v * w;
        weight += w;
      }
    }
    if (weight > 0) return sum / weight;
    // Coast: the nearest cell with sea, so a model's coastal node keeps its level.
    for (let r = 1; r <= SEARCH_CELLS; r++) {
      let best = NaN;
      let bestD = Infinity;
      for (let dj = -r; dj <= r + 1; dj++) {
        for (let di = -r; di <= r + 1; di++) {
          const v = at(i0 + di, j0 + dj);
          const d = (i0 + di - x) ** 2 + (j0 + dj - y) ** 2;
          if (!Number.isNaN(v) && d < bestD) {
            best = v;
            bestD = d;
          }
        }
      }
      if (!Number.isNaN(best)) return best;
    }
    return NaN;
  };
}

export function parseMslLat(gz: Buffer): MslLatSurface {
  const raw = zlib.gunzipSync(gz);
  const first = raw.indexOf(0x0a);
  const second = raw.indexOf(0x0a, first + 1);
  if (first < 0 || second < 0 || raw.subarray(0, first).toString('ascii') !== MAGIC) {
    throw new Error('not an MSL-LAT separation file');
  }
  const header = JSON.parse(raw.subarray(first + 1, second).toString('utf8')) as MslLatHeader;
  if (!Array.isArray(header.grids) || header.grids.length === 0) throw new Error('MSL-LAT file has no grids');
  let offset = second + 1;
  const lookups = header.grids.map((grid) => {
    const { ni, nj } = grid;
    const finite = [grid.lon0, grid.lat0, grid.di, grid.dj, grid.scale].every(Number.isFinite);
    const sizes = Number.isInteger(ni) && Number.isInteger(nj) && Number.isInteger(grid.nodata);
    if (!(
      finite &&
      sizes &&
      ni > 1 &&
      nj > 1 &&
      grid.di > 0 &&
      grid.dj > 0 &&
      grid.scale > 0 &&
      grid.nodata >= 0 &&
      grid.nodata <= 0xffff
    )) {
      throw new Error(`bad MSL-LAT grid ${grid.name}`);
    }
    if (raw.length < offset + ni * nj * 2) throw new Error(`MSL-LAT grid ${grid.name} is cut short`);
    const values = new Uint16Array(ni * nj);
    for (let k = 0; k < values.length; k++) values[k] = raw.readUInt16LE(offset + k * 2);
    offset += ni * nj * 2;
    return gridLookup(grid, values);
  });
  if (offset !== raw.length) throw new Error(`MSL-LAT file holds ${raw.length - offset} bytes after its grids`);
  return {
    header,
    separation(lat: number, lon: number): number {
      for (const lookup of lookups) {
        const v = lookup(lat, lon);
        if (!Number.isNaN(v)) return v;
      }
      return NaN;
    },
  };
}

export function loadMslLat(file: string): MslLatSurface | null {
  try {
    return parseMslLat(fs.readFileSync(file));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** The surface in `file`, read again whenever the file changes; null while there is none or it cannot be read. */
export function mslLatFile(file: string, log: (msg: string) => void): () => MslLatSurface | null {
  let stamp = '';
  let surface: MslLatSurface | null = null;
  return () => {
    let next = '';
    try {
      const st = fs.statSync(file);
      next = `${st.mtimeMs}:${st.size}`;
    } catch {
      // no file: no surface
    }
    if (next === stamp) return surface;
    stamp = next;
    try {
      surface = next ? loadMslLat(file) : null;
    } catch (e) {
      surface = null;
      log(`MSL-LAT surface ${file} unreadable: ${e instanceof Error ? e.message : String(e)}`);
    }
    return surface;
  };
}

/** Where the surface lies beside the tide-current catalog (signalk-router-data `datums/msl-lat.gz`). */
export function mslLatUrl(catalogUrl: string): string {
  const slash = catalogUrl.lastIndexOf('/');
  return `${slash >= 0 ? catalogUrl.slice(0, slash + 1) : ''}datums/msl-lat.gz`;
}

/** A file older than this is downloaded again; the surface changes only when it is recomputed. */
export const MSL_LAT_MAX_AGE_MS = 30 * 86400_000;

/**
 * Downloads the surface into `file` when it is missing or older than
 * `MSL_LAT_MAX_AGE_MS`. A download that is not a valid surface never replaces
 * the file. Never throws; returns whether the file was replaced.
 */
export async function refreshMslLat(opts: {
  url: string;
  file: string;
  log: (msg: string) => void;
  now?: number;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const now = opts.now ?? Date.now();
  try {
    if (now - fs.statSync(opts.file).mtimeMs < MSL_LAT_MAX_AGE_MS) return false;
  } catch {
    // missing: download
  }
  try {
    const resp = await (opts.fetchImpl ?? fetch)(opts.url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const body = Buffer.from(await resp.arrayBuffer());
    parseMslLat(body);
    const tmp = `${opts.file}.tmp`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, opts.file);
    return true;
  } catch (e) {
    opts.log(`MSL-LAT surface download from ${opts.url} failed: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/** Writes a surface file (tests and tools); `values` in the order of `header.grids`. */
export function encodeMslLat(header: MslLatHeader, values: Uint16Array[]): Buffer {
  const bodies = values.map((v) => {
    const body = Buffer.alloc(v.length * 2);
    for (let k = 0; k < v.length; k++) body.writeUInt16LE(v[k], k * 2);
    return body;
  });
  return zlib.gzipSync(Buffer.concat([Buffer.from(`${MAGIC}\n${JSON.stringify(header)}\n`, 'utf8'), ...bodies]));
}

// SPDX-FileCopyrightText: 2026 signalk-tidal-currents contributors
// SPDX-License-Identifier: Apache-2.0

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

import { MSL_LAT_MAX_AGE_MS, encodeMslLat, loadMslLat, mslLatUrl, parseMslLat, refreshMslLat } from '../dist/mslLat.js';

const NODATA = 65535;

/** A global 1° grid: 1.00 m everywhere, 3.00 m at (10 E, 40 N), land at (20..22 E, 40 N). */
function globalSurface() {
  const grid = { name: 'global', lon0: -180, lat0: -90, di: 1, dj: 1, ni: 360, nj: 181, scale: 0.01, nodata: NODATA };
  const values = new Uint16Array(360 * 181).fill(100);
  const cell = (lon: number, lat: number) => (lat + 90) * 360 + (lon + 180);
  values[cell(10, 40)] = 300;
  for (const lon of [20, 21, 22]) values[cell(lon, 40)] = NODATA;
  return parseMslLat(encodeMslLat({ attribution: 'test', grids: [grid] }, [values]));
}

test('separation is bilinear between grid nodes', () => {
  const s = globalSurface();
  assert.equal(s.separation(40, 10), 3);
  assert.ok(Math.abs(s.separation(40, 10.5) - 2) < 1e-9);
  assert.ok(Math.abs(s.separation(40.5, 10.5) - 1.5) < 1e-9);
});

test('land corners are left out and a node on land takes the nearest sea', () => {
  const s = globalSurface();
  assert.ok(Math.abs(s.separation(40.5, 20.5) - 1) < 1e-9, 'two sea corners');
  assert.equal(s.separation(40, 21), 1, 'nearest sea cell');
});

test('a global grid wraps across the antimeridian', () => {
  const s = globalSurface();
  assert.equal(s.separation(0, 179.5), 1);
  assert.equal(s.separation(0, 540 - 0.5), 1);
});

test('a regional grid has no value outside it', () => {
  const grid = { name: 'region', lon0: 0, lat0: 0, di: 1, dj: 1, ni: 3, nj: 3, scale: 0.01, nodata: NODATA };
  const s = parseMslLat(encodeMslLat({ attribution: 'test', grids: [grid] }, [new Uint16Array(9).fill(50)]));
  assert.equal(s.separation(1, 1), 0.5);
  assert.ok(Number.isNaN(s.separation(1, 20)));
  assert.equal(s.separation(1, 361), 0.5, 'longitudes wrap');
});

test('a national grid wins over the global one where it has a value', () => {
  const national = { name: 'national', lon0: 10, lat0: 50, di: 0.5, dj: 0.5, ni: 3, nj: 3, scale: 0.01, nodata: NODATA };
  const nationalValues = new Uint16Array(9).fill(250);
  nationalValues[0] = NODATA;
  const global = { name: 'global', lon0: 0, lat0: -90, di: 1, dj: 1, ni: 360, nj: 181, scale: 0.01, nodata: NODATA };
  const s = parseMslLat(
    encodeMslLat({ attribution: 'test', grids: [national, global] }, [nationalValues, new Uint16Array(360 * 181).fill(100)]),
  );
  assert.equal(s.separation(51, 11), 2.5);
  assert.equal(s.separation(40, 11), 1, 'outside the national grid');
  assert.equal(s.separation(50, 10), 2.5, 'its own cell has none: the nearest national value');
});

test('a grid without its coordinates is refused', () => {
  const grid = { name: 'region', lat0: 0, di: 1, dj: 1, ni: 2, nj: 2, scale: 0.01, nodata: NODATA };
  assert.throws(() => parseMslLat(encodeMslLat({ attribution: 'test', grids: [grid as never] }, [new Uint16Array(4)])), /bad MSL-LAT grid/);
});

test('a file cut short is refused', () => {
  const grid = { name: 'region', lon0: 0, lat0: 0, di: 1, dj: 1, ni: 3, nj: 3, scale: 0.01, nodata: NODATA };
  const whole = zlib.gunzipSync(encodeMslLat({ attribution: 'test', grids: [grid] }, [new Uint16Array(9)]));
  assert.throws(() => parseMslLat(zlib.gzipSync(whole.subarray(0, whole.length - 2))), /cut short/);
});

test('a missing file is no surface; a broken one throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msllat-'));
  assert.equal(loadMslLat(path.join(dir, 'none.gz')), null);
  fs.writeFileSync(path.join(dir, 'bad.gz'), Buffer.from('nope'));
  assert.throws(() => loadMslLat(path.join(dir, 'bad.gz')));
});

test('the surface lies beside the catalog', () => {
  assert.equal(
    mslLatUrl('https://raw.githubusercontent.com/marcelrv/signalk-router-data/main/tide-current-index.json'),
    'https://raw.githubusercontent.com/marcelrv/signalk-router-data/main/datums/msl-lat.gz',
  );
});

test('the surface is downloaded when missing or old, and a bad download keeps the old file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msllat-'));
  const file = path.join(dir, 'msl-lat.gz');
  const grid = { name: 'region', lon0: 0, lat0: 0, di: 1, dj: 1, ni: 2, nj: 2, scale: 0.01, nodata: NODATA };
  const good = encodeMslLat({ attribution: 'test', grids: [grid] }, [new Uint16Array(4).fill(7)]);
  let calls = 0;
  const serve = (body: Buffer, status = 200) =>
    (async () => {
      calls++;
      return new Response(new Uint8Array(body), { status });
    }) as typeof fetch;
  const logs: string[] = [];
  const log = (m: string) => logs.push(m);

  assert.equal(await refreshMslLat({ url: 'u', file, log, fetchImpl: serve(good) }), true);
  assert.equal(loadMslLat(file)?.separation(0.5, 0.5), 0.07);
  assert.equal(await refreshMslLat({ url: 'u', file, log, fetchImpl: serve(good) }), false, 'fresh file is kept');
  assert.equal(calls, 1);

  const later = Date.now() + MSL_LAT_MAX_AGE_MS + 1000;
  assert.equal(await refreshMslLat({ url: 'u', file, log, now: later, fetchImpl: serve(Buffer.from('<html>')) }), false);
  assert.equal(await refreshMslLat({ url: 'u', file, log, now: later, fetchImpl: serve(good, 404) }), false);
  assert.equal(logs.length, 2);
  assert.equal(loadMslLat(file)?.separation(0.5, 0.5), 0.07, 'old file still there');
});

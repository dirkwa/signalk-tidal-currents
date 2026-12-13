// SPDX-FileCopyrightText: 2026 signalk-tidal-currents contributors
// SPDX-License-Identifier: Apache-2.0

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { encodeMslLat, loadMslLat, parseMslLat } from '../dist/mslLat.js';

const NODATA = 65535;

/** A global 1° grid: 1.00 m everywhere, 3.00 m at (10 E, 40 N), land at (20..22 E, 40 N). */
function globalSurface() {
  const header = { lon0: -180, lat0: -90, di: 1, dj: 1, ni: 360, nj: 181, scale: 0.01, nodata: NODATA, attribution: 'test' };
  const values = new Uint16Array(360 * 181).fill(100);
  const cell = (lon: number, lat: number) => (lat + 90) * 360 + (lon + 180);
  values[cell(10, 40)] = 300;
  for (const lon of [20, 21, 22]) values[cell(lon, 40)] = NODATA;
  return parseMslLat(encodeMslLat(header, values));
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
  const header = { lon0: 0, lat0: 0, di: 1, dj: 1, ni: 3, nj: 3, scale: 0.01, nodata: NODATA, attribution: 'test' };
  const s = parseMslLat(encodeMslLat(header, new Uint16Array(9).fill(50)));
  assert.equal(s.separation(1, 1), 0.5);
  assert.ok(Number.isNaN(s.separation(1, 20)));
});

test('a missing file is no surface; a broken one throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msllat-'));
  assert.equal(loadMslLat(path.join(dir, 'none.gz')), null);
  fs.writeFileSync(path.join(dir, 'bad.gz'), Buffer.from('nope'));
  assert.throws(() => loadMslLat(path.join(dir, 'bad.gz')));
});

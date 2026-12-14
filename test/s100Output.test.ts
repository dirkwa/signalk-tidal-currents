// SPDX-FileCopyrightText: 2026 signalk-tidal-currents contributors
// SPDX-License-Identifier: Apache-2.0

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { openS104 } from '@dirkwa/s-100/s104';
import { openS111 } from '@dirkwa/s-100/s111';

import { loadGribDir } from '../dist/gribcurrents.js';
import { S100_MARKER, boxAround, createS100Output, gridWindow, removeS100Output, slotsAhead } from '../dist/s100Output.js';
import { HOUR, ROOT, T0, fld, gribDirOf, uvFields } from './grid-testutil.js';

const KNOT = 0.514444;

/** A 5×5 grid at 0.1° from (50 N, 2 E), u = 1 kn east, v = 1 kn north, at T0 + 0/1/2 h; node 0 is land. */
function gribData() {
  const land = new Array(25).fill(KNOT);
  land[0] = NaN;
  const dir = gribDirOf({
    'a.grb2': [0, 1, 2].flatMap((h) => uvFields(50, 2, 0.1, 5, { u: land, v: KNOT * (h + 1), forecastHours: h })),
  });
  const data = loadGribDir(dir);
  assert.ok(data && data.series.length === 1);
  return data;
}

const folderIn = (name: string) => path.join(fs.mkdtempSync(path.join(ROOT, 's100-')), name);

test('S-111 exchange set from a GRIB grid round-trips through the reader', async () => {
  const data = gribData();
  const folder = folderIn('tidal-currents');
  const out = createS100Output({
    folder,
    radiusNm: 0,
    hoursAhead: 72,
    grib: () => data,
    position: () => null,
    log: () => {},
    now: () => T0 + HOUR / 2,
  });
  await out.tick();
  assert.deepEqual(out.status(), { datasets: 1, waiting: null, error: null });

  const names = fs.readdirSync(folder).sort();
  const h5 = names.filter((n) => n.endsWith('.h5'));
  assert.equal(h5.length, 1);
  assert.match(h5[0], /^111TCSK_1_[0-9A-F]{10}\.h5$/);
  assert.ok(names.includes('CATALOG.XML') && names.includes(S100_MARKER));

  const catalog = fs.readFileSync(path.join(folder, 'CATALOG.XML'), 'utf8');
  assert.match(catalog, new RegExp(`file:/${h5[0]}`));
  assert.match(catalog, /<S100XC:productIdentifier>S-111<\/S100XC:productIdentifier>/);
  assert.match(catalog, /<S100XC:notForNavigation>true</);
  assert.match(catalog, /<S100XC:timeInstantBegin>2026-01-10T00:00:00.000Z</);
  assert.match(catalog, /<S100XC:timeInstantEnd>2026-01-10T02:00:00.000Z</);

  const ds = await openS111(new Uint8Array(fs.readFileSync(path.join(folder, h5[0]))));
  try {
    const [series] = ds.series;
    // From the time in force at T0 + 30 min on.
    assert.deepEqual(series.times, ['2026-01-10T00:00:00Z', '2026-01-10T01:00:00Z', '2026-01-10T02:00:00Z']);
    assert.equal(series.geometry.kind, 'grid');
    if (series.geometry.kind === 'grid') {
      assert.equal(series.geometry.columns, 5);
      assert.equal(series.geometry.rows, 5);
      assert.ok(Math.abs(series.geometry.origin[0] - 2) < 1e-6 && Math.abs(series.geometry.origin[1] - 50) < 1e-6);
    }
    const first = series.read(0);
    assert.ok(Number.isNaN(first.speed[0]), 'land stays without a value');
    assert.ok(Math.abs(first.speed[1] - Math.SQRT2) < 0.01, `${first.speed[1]} kn`); // the encoder packs to 0.001 m/s
    assert.ok(Math.abs(first.direction[1] - 45) < 1e-3);
    const last = series.read(2);
    assert.ok(Math.abs(last.speed[1] - Math.hypot(1, 3)) < 0.01, `${last.speed[1]} kn`);
  } finally {
    ds.close();
  }
});

test('a passed forecast hour rewrites the set and drops the old file', async () => {
  const data = gribData();
  const folder = folderIn('set');
  let now = T0;
  const out = createS100Output({
    folder,
    radiusNm: 0,
    hoursAhead: 72,
    grib: () => data,
    position: () => null,
    log: () => {},
    now: () => now,
  });
  await out.tick();
  const before = fs.readdirSync(folder).filter((n) => n.endsWith('.h5'));
  await out.tick();
  assert.deepEqual(
    fs.readdirSync(folder).filter((n) => n.endsWith('.h5')),
    before,
    'nothing changed, nothing rewritten',
  );
  now = T0 + HOUR + 1;
  await out.tick();
  const after = fs.readdirSync(folder).filter((n) => n.endsWith('.h5'));
  assert.equal(after.length, 1);
  assert.notEqual(after[0], before[0]);
  now = T0 + 3 * HOUR;
  await out.tick();
  assert.equal(out.status().datasets, 0);
  assert.ok(!fs.existsSync(path.join(folder, 'CATALOG.XML')), 'no forecast left, no catalog');
});

test('the area follows the vessel and waits for its position', async () => {
  const data = gribData();
  const folder = folderIn('near');
  let pos: { lat: number; lon: number } | null = null;
  const out = createS100Output({ folder, radiusNm: 3, hoursAhead: 1, grib: () => data, position: () => pos, log: () => {}, now: () => T0 });
  await out.tick();
  assert.equal(out.status().waiting, 'waiting for the vessel position');
  assert.ok(!fs.existsSync(folder));
  pos = { lat: 50.2, lon: 2.2 };
  await out.tick();
  const [h5] = fs.readdirSync(folder).filter((n) => n.endsWith('.h5'));
  const ds = await openS111(new Uint8Array(fs.readFileSync(path.join(folder, h5))));
  try {
    const g = ds.series[0].geometry;
    assert.equal(g.kind, 'grid');
    if (g.kind === 'grid') assert.ok(g.columns < 5 && g.rows < 5, `${g.columns}×${g.rows} nodes`);
    assert.deepEqual(ds.series[0].times, ['2026-01-10T00:00:00Z', '2026-01-10T01:00:00Z']);
  } finally {
    ds.close();
  }
  pos = { lat: 40, lon: -30 };
  await out.tick();
  assert.equal(out.status().datasets, 0);
});

test('a folder with files of others is never written; switching off removes only our own', async () => {
  const data = gribData();
  const foreign = folderIn('charts');
  fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, 'chart.mbtiles'), 'x');
  const out = createS100Output({
    folder: foreign,
    radiusNm: 0,
    hoursAhead: 72,
    grib: () => data,
    position: () => null,
    log: () => {},
    now: () => T0,
  });
  await out.tick();
  assert.match(out.status().error ?? '', /did not write/);
  assert.deepEqual(fs.readdirSync(foreign), ['chart.mbtiles']);
  removeS100Output(foreign);
  assert.deepEqual(fs.readdirSync(foreign), ['chart.mbtiles']);

  const own = folderIn('own');
  await createS100Output({
    folder: own,
    radiusNm: 0,
    hoursAhead: 72,
    grib: () => data,
    position: () => null,
    log: () => {},
    now: () => T0,
  }).tick();
  assert.ok(fs.existsSync(own));
  removeS100Output(own);
  assert.ok(!fs.existsSync(own));
});

test('a global grid window wraps across its west edge', () => {
  const grid = { ni: 360, nj: 181, lat0: -90, lon0: 0, di: 1, dj: 1, globalLon: true };
  const w = gridWindow(grid, boxAround(0, 0.5, 120));
  assert.ok(w);
  assert.ok(w.iMin < 0, `iMin ${w.iMin}`);
  assert.equal(w.columns, 6);
  const regional = { ...grid, ni: 10, globalLon: false, lon0: 10 };
  assert.equal(gridWindow(regional, boxAround(0, 0.5, 120)), null);
});

test('a regional grid is found past the antimeridian of its west edge, and a box can take every longitude', () => {
  const regional = { ni: 201, nj: 181, lat0: -90, lon0: 0, di: 1, dj: 1, globalLon: false };
  const east = gridWindow(regional, boxAround(0, -170, 3));
  assert.ok(east);
  assert.ok(east.iMin >= 189 && east.iMin + east.columns - 1 <= 191, `${east.iMin}+${east.columns}`);
  const all = boxAround(0, 0, 10800);
  assert.deepEqual([all.west, all.east], [-180, 180]);
  const global = { ...regional, ni: 360, globalLon: true };
  assert.equal(gridWindow(global, all)?.columns, 360);
});

test('a box wider than a regional grid, crossing the antimeridian, takes the whole grid', () => {
  const regional = { ni: 11, nj: 181, lat0: -90, lon0: 10, di: 1, dj: 1, globalLon: false };
  const wide = boxAround(0, 0, 10200);
  const w = gridWindow(regional, wide);
  assert.deepEqual([w?.iMin, w?.columns], [0, 11]);
  assert.equal(gridWindow(regional, boxAround(0, -160, 60)), null);
});

test('a short horizon keeps the times around it; a series is old only when its source has ended', async () => {
  const slots = [0, 3, 6].map((h) => ({ time: T0 + h * HOUR }) as Parameters<typeof slotsAhead>[0][number]);
  assert.deepEqual(
    slotsAhead(slots, T0 + HOUR / 2, 1).map((s) => s.time),
    [T0, T0 + 3 * HOUR],
  );
  const data = gribData();
  const folder = folderIn('short-horizon');
  const out = createS100Output({
    folder,
    radiusNm: 0,
    hoursAhead: 0.25,
    grib: () => data,
    position: () => null,
    log: () => {},
    now: () => T0 + 1.5 * HOUR,
  });
  await out.tick();
  assert.equal(out.status().datasets, 1);
});

test('nothing is written once the output was switched off', async () => {
  const data = gribData();
  const folder = folderIn('switched-off');
  let on = true;
  const out = createS100Output({
    folder,
    radiusNm: 0,
    hoursAhead: 72,
    grib: () => data,
    position: () => null,
    log: () => {},
    now: () => T0,
    active: () => on,
  });
  on = false;
  await out.tick();
  assert.equal(fs.existsSync(folder), false);
});

test('slotsAhead starts at the time in force', () => {
  const slots = [0, 1, 2, 3].map((h) => ({ time: T0 + h * HOUR }) as Parameters<typeof slotsAhead>[0][number]);
  assert.deepEqual(
    slotsAhead(slots, T0 + 1.5 * HOUR, 1).map((s) => s.time),
    [T0 + HOUR, T0 + 2 * HOUR, T0 + 3 * HOUR],
  );
  assert.deepEqual(
    slotsAhead(slots, T0 - HOUR, 1).map((s) => s.time),
    [T0],
  );
});

/** Water levels (discipline 10, category 3, param 1) on a 4×4 grid at 0.2° from (49 N, 1 E): 0.5 m rising 0.25 m an hour, node 5 dry. */
function waterLevelFields(hours: number[]) {
  return hours.map((h) => {
    const values = new Array(16).fill(0.5 + 0.25 * h);
    values[5] = NaN;
    return { ...fld(1, 0, 49, 1, 0.2, 4, h), category: 3, values };
  });
}

test('GRIB water levels are kept apart from the currents', () => {
  const dir = gribDirOf({ 'cur.grb2': uvFields(50, 2, 0.1, 5), 'wl.grb2': waterLevelFields([0, 1]) });
  const data = loadGribDir(dir);
  assert.ok(data);
  assert.equal(data.series.length, 1, 'only the current grid is a current series');
  assert.equal(data.waterLevels.length, 1);
  assert.equal(data.waterLevels[0].slots.length, 2);
  assert.deepEqual(data.files.sort(), ['cur.grb2', 'wl.grb2']);
  const levelsOnly = loadGribDir(gribDirOf({ 'wl.grb2': waterLevelFields([0]) }));
  assert.ok(levelsOnly);
  assert.equal(levelsOnly.series.length, 0);
  assert.ok(!levelsOnly.warnings.some((w) => /no ocean-current fields/.test(w)), levelsOnly.warnings.join('; '));
});

test('S-104 water levels go into the same exchange set', async () => {
  const dir = gribDirOf({ 'cur.grb2': uvFields(50, 2, 0.1, 5), 'wl.grb2': waterLevelFields([0, 1, 2]) });
  const data = loadGribDir(dir);
  assert.ok(data);
  const folder = folderIn('both');
  const out = createS100Output({
    folder,
    radiusNm: 0,
    hoursAhead: 72,
    grib: () => data,
    position: () => null,
    log: () => {},
    now: () => T0,
  });
  await out.tick();
  assert.equal(out.status().datasets, 2);
  const [h5] = fs.readdirSync(folder).filter((n) => n.startsWith('104'));
  assert.match(h5, /^104TCSK_1_[0-9A-F]{10}\.h5$/);
  const catalog = fs.readFileSync(path.join(folder, 'CATALOG.XML'), 'utf8');
  assert.match(catalog, /<S100XC:productIdentifier>S-104</);
  assert.match(catalog, /<S100XC:productIdentifier>S-111</);

  const ds = await openS104(new Uint8Array(fs.readFileSync(path.join(folder, h5))));
  try {
    assert.equal(ds.verticalDatum, 3, 'mean sea level');
    const [series] = ds.series;
    assert.equal(series.times.length, 3);
    const first = series.read(0);
    assert.ok(Number.isNaN(first.height[5]), 'dry node stays without a value');
    assert.ok(Math.abs(first.height[0] - 0.5) < 1e-3);
    assert.ok(Math.abs(series.read(2).height[0] - 1) < 1e-3);
  } finally {
    ds.close();
  }
});

test('with the separation surface, S-104 water levels are written above LAT', async () => {
  const data = loadGribDir(gribDirOf({ 'wl.grb2': waterLevelFields([0, 1]) }));
  assert.ok(data);
  // LAT 2 m below MSL west of 1.3 E, no surface east of it.
  const surface = {
    header: { attribution: 'test', grids: [] },
    separation: (_lat: number, lon: number) => (lon < 1.3 ? 2 : NaN),
  };
  const folder = folderIn('lat');
  const out = createS100Output({
    folder,
    radiusNm: 0,
    hoursAhead: 72,
    grib: () => data,
    position: () => null,
    separation: () => surface,
    log: () => {},
    now: () => T0,
  });
  await out.tick();
  const [h5] = fs.readdirSync(folder).filter((n) => n.startsWith('104'));
  const ds = await openS104(new Uint8Array(fs.readFileSync(path.join(folder, h5))));
  try {
    assert.equal(ds.verticalDatum, 23, 'lowest astronomical tide');
    const first = ds.series[0].read(0);
    assert.ok(Math.abs(first.height[0] - 2.5) < 1e-3, `west node ${first.height[0]}`);
    assert.ok(Number.isNaN(first.height[3]), 'a node the surface does not reach has no level');
  } finally {
    ds.close();
  }

  // Losing the surface rewrites the set on mean sea level.
  const without = createS100Output({
    folder,
    radiusNm: 0,
    hoursAhead: 72,
    grib: () => data,
    position: () => null,
    log: () => {},
    now: () => T0,
  });
  await without.tick();
  const [again] = fs.readdirSync(folder).filter((n) => n.startsWith('104'));
  assert.notEqual(again, h5);
});

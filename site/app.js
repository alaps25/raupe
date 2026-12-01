/* RAUPE — Berlin without cars.
 * Pure deck.gl (open source, MIT) rendering of open data (OpenStreetMap ODbL, Berlin Geoportal dl-de/by-2.0).
 * No tile server, no API keys: everything is read from ./data. */
(async function () {
'use strict';
const { Deck, MapView, GeoJsonLayer, PathLayer, ScatterplotLayer, TextLayer, FlyToInterpolator, WebMercatorViewport } = deck;
const $ = (s) => document.querySelector(s);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const lerp = (a, b, t) => a + (b - a) * t;
const fmt = (n) => Math.round(n).toLocaleString('en-US');
const fmtK = (n) => n >= 1e6 ? (n / 1e6).toFixed(2) + ' M' : n >= 1e4 ? Math.round(n / 1000) + 'k' : fmt(n);
const pad2 = (n) => String(n).padStart(2, '0');
const clockStr = (s) => { s = ((s % 86400) + 86400) % 86400; return pad2(Math.floor(s / 3600)) + ':' + pad2(Math.floor((s % 3600) / 60)); };

/* ------------------------------------------------------------------ loading */
const loadbar = $('#loadbar'), loadmsg = $('#loadmsg');
let loadedParts = 0; const TOTAL_PARTS = 9;
const tick = (msg) => { loadedParts++; const pc = Math.min(100, 100 * loadedParts / TOTAL_PARTS); loadbar.style.width = pc + '%'; const lb = document.getElementById('launch'); if (lb && lb.disabled) lb.textContent = 'Loading… ' + Math.round(pc) + '%'; if (msg) loadmsg.textContent = msg; };
const getJSON = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(u + ' ' + r.status); const j = await r.json(); tick(); return j; };
const getBuf = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(u + ' ' + r.status); const b = await r.arrayBuffer(); tick(); return b; };
const getGz = async (u) => {
  // the gzip file is shipped in numbered parts (u.000, u.001, ...) because some hosts cap file size; fall back to a single file
  const parts = [];
  for (let i = 0; ; i++) { const r = await fetch(`${u}.${String(i).padStart(3, '0')}`); if (!r.ok || /text\/html/.test(r.headers.get('content-type') || '')) break; parts.push(await r.arrayBuffer()); }
  if (!parts.length) { const r = await fetch(u); if (!r.ok) throw new Error(u + ' ' + r.status); parts.push(await r.arrayBuffer()); }
  const raw = parts.length === 1 ? parts[0] : await new Blob(parts).arrayBuffer(); const m = new Uint8Array(raw, 0, 2);
  // some hosts already undo the gzip (Content-Encoding); only decompress when the bytes still start with the gzip magic number
  const b = (m[0] === 0x1f && m[1] === 0x8b) ? await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer() : raw; tick(); return b; };
const DT = { int16: Int16Array, int32: Int32Array, uint8: Uint8Array, uint16: Uint16Array, uint32: Uint32Array, float32: Float32Array, float64: Float64Array };
const views = (meta, buf) => { const o = {}; for (const [k, s] of Object.entries(meta.sections)) o[k] = new DT[s.dtype](buf, s.offset, s.length); return o; };

$('#intro-about').onclick = () => { $('#about').hidden = false; };
$('#about-close').onclick = () => { $('#about').hidden = true; };
loadmsg.textContent = 'Reading Berlin: streets, blocks, rails…';
const [gMeta, tMeta, stats, zonesGJ, water, waterways, green, rail, railSt, blocks, stations] = await Promise.all([
  getJSON('data/graph.json'), getJSON('data/trips.json'), getJSON('data/stats.json'), getJSON('data/zones.geojson'),
  getJSON('data/water.geojson'), getJSON('data/waterways.geojson'), getJSON('data/green.geojson'), getJSON('data/rail.geojson'),
  getJSON('data/rail_stations.geojson'), getJSON('data/blocks.geojson'), getJSON('data/stations.json'),
]);
const [gBuf, tBuf] = await Promise.all([getBuf('data/graph.bin'), getGz('data/trips.bin.gz')]);
loadmsg.textContent = 'Preparing the street graph…';
await new Promise(r => setTimeout(r, 30));
const g = views(gMeta, gBuf), T = views(tMeta, tBuf);
const city = stats.city, zones = stats.zones;
const SF = city.sample_factor;
const E = gMeta.E, NT = tMeta.n;

/* ------------------------------------------------------------------ street geometry as binary path data */
const P = g.gx.length;
const roadPos = new Float64Array(2 * P);
for (let i = 0; i < P; i++) { roadPos[2 * i] = g.gx[i] * 1e-6; roadPos[2 * i + 1] = g.gy[i] * 1e-6; }
const roadStart = new Uint32Array(E); for (let e = 0; e < E; e++) roadStart[e] = g.geom_off[e];
const CLASS_W = [3.5, 5, 5.5, 7, 10, 13, 17, 20];            // metres, drawn width
const roadW = new Float32Array(P); for (let e = 0; e < E; e++) { const w = CLASS_W[g.ecls[e]]; for (let i = g.geom_off[e]; i < g.geom_off[e + 1]; i++) roadW[i] = w; }

// subset: tertiary and above (collectors + corridors) for the load overlay
const loadIds = []; for (let e = 0; e < E; e++) if (g.ecls[e] >= 3) loadIds.push(e);
const NL = loadIds.length;
let loadVerts = 0; for (const e of loadIds) loadVerts += g.geom_off[e + 1] - g.geom_off[e];
const loadPos = new Float64Array(2 * loadVerts), loadStart = new Uint32Array(NL);
{ let v = 0; loadIds.forEach((e, k) => { loadStart[k] = v; for (let i = g.geom_off[e]; i < g.geom_off[e + 1]; i++) { loadPos[2 * v] = roadPos[2 * i]; loadPos[2 * v + 1] = roadPos[2 * i + 1]; v++; } }); }

/* ------------------------------------------------------------------ zone helpers */
const zoneFeat = zonesGJ.features;
function ringCentroid(ring) {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0, n = ring.length - 1; i < n; i++) { const [x0, y0] = ring[i], [x1, y1] = ring[i + 1]; const k = x0 * y1 - x1 * y0; a += k; cx += (x0 + x1) * k; cy += (y0 + y1) * k; }
  a *= 0.5; return Math.abs(a) < 1e-14 ? ring[0] : [cx / (6 * a), cy / (6 * a), Math.abs(a)];
}
function featCentroid(f) {
  const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
  let best = null; for (const p of polys) { const c = ringCentroid(p[0]); if (!best || (c[2] || 0) > (best[2] || 0)) best = c; } return best;
}
function featBounds(f) {
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
  for (const p of polys) for (const [x, y] of p[0]) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return [[x0, y0], [x1, y1]];
}
const zCent = zoneFeat.map(featCentroid);
const bezirke = {}; zoneFeat.forEach((f, i) => { const b = f.properties.bezirk; (bezirke[b] ||= { n: 0, x: 0, y: 0, name: b }); bezirke[b].n++; bezirke[b].x += zCent[i][0]; bezirke[b].y += zCent[i][1]; });
const bezirkLabels = Object.values(bezirke).map(b => ({ name: b.name, p: [b.x / b.n, b.y / b.n] }));
const zoneLabels = zoneFeat.map((f, i) => ({ name: f.properties.name, p: [zCent[i][0], zCent[i][1]], idx: i }));
const zoneById = zones; // stats.zones is indexed by idx

/* ------------------------------------------------------------------ sun & theme */
const BER = { lat: 52.52, lon: 13.405 };
function tzOffset(y, m, d) { const dt = new Date(Date.UTC(y, m, d, 12)); const h = +new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Berlin', hour: 'numeric', hour12: false }).formatToParts(dt).find(p => p.type === 'hour').value; return (h % 24) - 12; }
function sunElevation(date, secOfDay) {
  const y = date.y, m = date.m, d = date.d; const off = tzOffset(y, m, d);
  const doy = Math.floor((Date.UTC(y, m, d) - Date.UTC(y, 0, 0)) / 864e5);
  const utcH = secOfDay / 3600 - off;
  const gm = 2 * Math.PI / 365 * (doy - 1 + (utcH - 12) / 24);
  const eq = 229.18 * (0.000075 + 0.001868 * Math.cos(gm) - 0.032077 * Math.sin(gm) - 0.014615 * Math.cos(2 * gm) - 0.040849 * Math.sin(2 * gm));
  const dec = 0.006918 - 0.399912 * Math.cos(gm) + 0.070257 * Math.sin(gm) - 0.006758 * Math.cos(2 * gm) + 0.000907 * Math.sin(2 * gm) - 0.002697 * Math.cos(3 * gm) + 0.00148 * Math.sin(3 * gm);
  const tst = ((utcH * 60 + eq + 4 * BER.lon) % 1440 + 1440) % 1440;
  const ha = (tst / 4 - 180) * Math.PI / 180, la = BER.lat * Math.PI / 180;
  return Math.asin(Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(ha)) * 180 / Math.PI;
}
function sunTimes(date) {
  let rise = null, set = null, prev = sunElevation(date, 0);
  for (let s = 60; s <= 86400; s += 60) { const e = sunElevation(date, s % 86400); if (prev < -0.833 && e >= -0.833 && rise === null) rise = s; if (prev >= -0.833 && e < -0.833) set = s; prev = e; }
  return { rise, set };
}
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const now0 = new Date();
let dateObj = { y: now0.getFullYear(), m: now0.getMonth(), d: now0.getDate() };
$('#date').value = `${dateObj.y}-${pad2(dateObj.m + 1)}-${pad2(dateObj.d)}`;

/* palettes: night -> day */
const PAL = {
  bg: [[9, 11, 18], [244, 241, 234]], water: [[15, 30, 52], [178, 205, 226]], waterway: [[22, 44, 74], [160, 192, 216]],
  green: [[13, 30, 27], [208, 224, 194]], greenForest: [[11, 36, 28], [190, 214, 176]],
  roadLocal: [[54, 60, 82], [200, 196, 188]], roadMain: [[78, 88, 118], [176, 170, 160]], roadCorr: [[112, 124, 160], [146, 140, 130]],
  zoneLine: [[170, 180, 220], [60, 60, 90]], text: [[222, 227, 244], [30, 34, 48]], textHalo: [[9, 11, 18], [244, 241, 234]],
  single: [[85, 240, 255], [0, 118, 134]], convoy: [[255, 184, 64], [226, 78, 14]], waitc: [[255, 255, 255], [24, 26, 38]],
  rail: [[72, 82, 120], [150, 150, 172]], railSt: [[130, 142, 190], [110, 112, 140]], station: [[255, 184, 64], [226, 78, 14]],
  blk0: [[14, 17, 27], [240, 236, 228]], blk1: [[28, 32, 52], [232, 224, 212]], blk2: [[48, 46, 80], [221, 208, 190]], blk3: [[84, 62, 104], [204, 186, 164]],
};
let look = 1, lookKey = -1, P_ = {};
function palAt(f) { const o = {}; for (const [k, [n, d]] of Object.entries(PAL)) o[k] = [Math.round(lerp(n[0], d[0], f)), Math.round(lerp(n[1], d[1], f)), Math.round(lerp(n[2], d[2], f))]; return o; }
const daylight = (tsec) => {
  const mode = $('#theme').value; if (mode === 'day') return 1; if (mode === 'night') return 0;
  // only two looks, no in-between palettes: day while the sun is above the horizon (same -0.833 deg as the sunrise / sunset times shown), night otherwise
  return sunElevation(dateObj, ((tsec % 86400) + 86400) % 86400) > -0.833 ? 1 : 0;
};

/* ------------------------------------------------------------------ simulation engine */
const cOff = new Uint32Array(NT + 1); for (let i = 0; i < NT; i++) cOff[i + 1] = cOff[i] + T.nsteps[i];
let maxDur = 0; for (let i = 0; i < NT; i++) if (T.dur[i] > maxDur) maxDur = T.dur[i];
const GAP = 0.35, NONE = 65535, POD_LEN = 3.4;
const COSLAT = Math.cos(52.5 * Math.PI / 180), M_LAT = 110574, M_LON = 111320 * COSLAT;
const lowerBound = (arr, v) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < v) lo = m + 1; else hi = m; } return lo; };
let active = [];           // currently alive pods
let nextIdx = 0;           // next trip (by departure) to activate while playing forward

function makePod(i, shift) {
  const n = T.nsteps[i], hs = new Int32Array(n), Ts = new Float64Array(n);
  let u = T.o_node[i]; const c0 = cOff[i];
  for (let s = 0; s < n; s++) { const h = g.adj[g.adj_start[u] + T.choices[c0 + s]]; hs[s] = h; const e = h >> 1; u = (h & 1) ? g.eu[e] : g.ev[e]; }
  const a = T.a[i], b = T.b[i], has = a !== NONE;
  let tc = T.dep[i];
  for (let j = 0; j < n; j++) {
    if (has && j === a) { const tl = T.dep[i] + T.slot_off[i] + T.rank[i] * GAP; if (tl > tc) tc = tl; }
    Ts[j] = tc; const e = hs[j] >> 1; tc += (has && j >= a && j < b) ? g.tc[e] : g.ts[e];
  }
  return { i, hs, T: Ts, n, a: has ? a : -1, b: has ? b : -1, tEnd: tc, shift, j: 0 };
}
function rebuild(t) {
  active = [];
  const lo = lowerBound(T.dep, t - maxDur - 5), hi = lowerBound(T.dep, t + 1);
  for (let i = lo; i < hi; i++) if (t < T.dep[i] + T.dur[i] + 2) active.push(makePod(i, 0));
  // trips that left late yesterday and are still rolling after midnight
  if (t < maxDur + 5) { const lo2 = lowerBound(T.dep, t + 86400 - maxDur - 5); for (let i = lo2; i < NT; i++) if (t + 86400 < T.dep[i] + T.dur[i] + 2) active.push(makePod(i, 86400)); }
  nextIdx = hi;
}
function advance(t, tPrev) {
  if (t < tPrev - 1e-6 || t - tPrev > 3000) { rebuild(t); return; }
  while (nextIdx < NT && T.dep[nextIdx] <= t) { const i = nextIdx++; if (t < T.dep[i] + T.dur[i] + 2) active.push(makePod(i, 0)); }
}

// output buffers
const MAXP = 140000;
const bufS = new Float64Array(4 * MAXP), bufC = new Float64Array(4 * MAXP), bufW = new Float64Array(4 * MAXP);
const SI = new Uint32Array(MAXP); for (let k = 0; k < MAXP; k++) SI[k] = 2 * k;
let nS = 0, nC = 0, nW = 0; let refS = [], refC = [], refW = [];
const convSet = new Set();
function placePods(t) {
  nS = nC = nW = 0; refS = []; refC = []; refW = []; convSet.clear();
  const keep = [];
  for (let k = 0; k < active.length; k++) {
    const p = active[k]; const tt = t + p.shift;
    if (tt >= p.tEnd) continue;
    keep.push(p);
    const Ts = p.T, n = p.n; let j = p.j;
    while (j + 1 < n && Ts[j + 1] <= tt) j++;
    while (j > 0 && Ts[j] > tt) j--;
    p.j = j;
    const h = p.hs[j], e = h >> 1, rev = h & 1;
    const inConv = p.a >= 0 && j >= p.a && j < p.b;
    const durj = inConv ? g.tc[e] : g.ts[e];
    let f = (tt - Ts[j]) / durj, waiting = false;
    if (f >= 1) { f = 1; waiting = (j + 1 < n) && (Ts[j + 1] > tt); } else if (f < 0) f = 0;
    const s = rev ? 1 - f : f;
    let k0 = g.geom_off[e]; const k1 = g.geom_off[e + 1] - 1;
    while (k0 + 1 < k1 && g.gfrac[k0 + 1] < s) k0++;
    const f0 = g.gfrac[k0], f1 = g.gfrac[k0 + 1];
    const w = f1 > f0 ? clamp((s - f0) / (f1 - f0), 0, 1) : 0;
    const x0 = g.gx[k0], y0 = g.gy[k0], x1 = g.gx[k0 + 1], y1 = g.gy[k0 + 1];
    const lon = (x0 + (x1 - x0) * w) * 1e-6, lat = (y0 + (y1 - y0) * w) * 1e-6;
    let dx = (x1 - x0) * 1e-6 * M_LON, dy = (y1 - y0) * 1e-6 * M_LAT;
    if (rev) { dx = -dx; dy = -dy; }
    const dl = Math.hypot(dx, dy) || 1; dx /= dl; dy /= dl;
    const tl = lon - dx * POD_LEN / M_LON, tb = lat - dy * POD_LEN / M_LAT;
    let buf, idx;
    if (waiting && p.a >= 0 && j + 1 === p.a) { buf = bufW; idx = nW++; refW.push(p); }
    else if (inConv) { buf = bufC; idx = nC++; refC.push(p); convSet.add(T.conv[p.i]); }
    else { buf = bufS; idx = nS++; refS.push(p); }
    const o = idx * 4; buf[o] = lon; buf[o + 1] = lat; buf[o + 2] = tl; buf[o + 3] = tb;
  }
  active = keep;
}

/* ------------------------------------------------------------------ colour ramps */
const lerpC = (c0, c1, t) => [lerp(c0[0], c1[0], t), lerp(c0[1], c1[1], t), lerp(c0[2], c1[2], t)];
function ramp(stops, x) { // stops: [[x, [r,g,b]], ...]
  if (x <= stops[0][0]) return stops[0][1]; for (let i = 1; i < stops.length; i++) if (x <= stops[i][0]) { const [xa, ca] = stops[i - 1], [xb, cb] = stops[i]; return lerpC(ca, cb, (x - xa) / (xb - xa)); } return stops[stops.length - 1][1];
}
const SEQ = [[0, [255, 247, 220]], [0.25, [255, 214, 140]], [0.5, [247, 150, 80]], [0.75, [214, 80, 80]], [1, [120, 40, 110]]];
const SEQ_NIGHT = [[0, [30, 36, 70]], [0.25, [60, 70, 130]], [0.5, [120, 90, 170]], [0.75, [210, 100, 150]], [1, [255, 190, 110]]];
const KCOL = [[56, 200, 140], [232, 211, 90], [255, 140, 50], [235, 60, 70]];
const METRICS = {
  none: null,
  stress: { name: 'Feasibility verdict', cat: ['Comfortable', 'Busy', 'Tight', 'Needs extra capacity'], val: z => z.klass },
  density: { name: 'Residents per km²', max: 22000, unit: '/km²', val: z => z.density },
  load: { name: 'Modules per lane-km at the busiest hour', max: 18, unit: '', val: z => z.peak_per_lane_km },
  convoy: { name: 'Share of module-km in caterpillars', max: 0.6, unit: '', val: z => z.convoy_share, pct: true },
  trip: { name: 'Average door-to-door minutes', max: 30, min: 10, unit: ' min', val: z => z.mean_trip_min },
};
function metricColor(key, z, f) {
  const M = METRICS[key]; if (!M) return [0, 0, 0, 0];
  if (key === 'stress') { const c = KCOL[z.klass]; return [c[0], c[1], c[2], f > .5 ? 120 : 110]; }
  const lo = M.min || 0, t = clamp((M.val(z) - lo) / (M.max - lo), 0, 1);
  const c = f > .5 ? ramp(SEQ, t) : ramp(SEQ_NIGHT, t); return [c[0], c[1], c[2], f > .5 ? 150 : 150];
}
function loadLegend() { return S.layers.load ? `<div style="margin-top:10px">Corridor load (share of capacity)</div><div class="ramp" style="background:linear-gradient(90deg,rgb(90,220,200),rgb(236,220,80) 30%,rgb(255,150,50) 60%,rgb(240,60,70) 85%,rgb(200,40,160))"></div><div class="rl"><span>0</span><span>50%</span><span>100%+</span></div>` : ''; }
function renderLegend(key, f) {
  const el = $('#legend'), M = METRICS[key]; if (!M) { el.innerHTML = loadLegend(); return; }
  if (key === 'stress') { el.innerHTML = M.cat.map((n, i) => `<div class="cat"><i style="background:rgb(${KCOL[i].join(',')})"></i>${n}</div>`).join('') + '<div class="muted" style="margin-top:4px">Highest of street-space use and arterial utilisation at the busiest hour.</div>' + loadLegend(); return; }
  const st = f > .5 ? SEQ : SEQ_NIGHT, grad = st.map(([x, c]) => `rgb(${c.join(',')}) ${x * 100}%`).join(',');
  const lo = M.min || 0, hi = M.max; const fm = (v) => M.pct ? Math.round(v * 100) + '%' : fmt(v) + M.unit;
  el.innerHTML = `<div>${M.name}</div><div class="ramp" style="background:linear-gradient(90deg,${grad})"></div><div class="rl"><span>${fm(lo)}</span><span>${fm(hi)}+</span></div>` + loadLegend();
}
const loadColor = (u) => { // u = utilisation 0..2
  if (u < 0.04) return [0, 0, 0, 0];
  const c = ramp([[0.04, [90, 220, 200]], [0.3, [236, 220, 80]], [0.6, [255, 150, 50]], [1.0, [240, 60, 70]], [1.4, [200, 40, 160]]], u);
  return [c[0], c[1], c[2], Math.round(lerp(110, 255, clamp(u / .6, 0, 1)))];
};

/* ------------------------------------------------------------------ deck */
let view = { longitude: 13.405, latitude: 52.505, zoom: 10.25, pitch: 0, bearing: 0, minZoom: 8.8, maxZoom: 19.6, maxPitch: 65 };
const S = { t: 7.5 * 3600, playing: true, speed: 30, layers: {}, metric: 'none', hover: null, selected: null, tOld: 7.5 * 3600 };
const dk = new Deck({
  parent: $('#map'), controller: { inertia: 250, keyboard: false }, views: new MapView({ repeat: false }), viewState: view,
  onViewStateChange: ({ viewState, interactionState: is }) => { if (S.ride && S.ride.active && S.ride.follow && is && (is.isDragging || is.isPanning || is.isRotating) && !is.isZooming) { S.ride.follow = false; RIDE.sync(); } view = viewState; dk.setProps({ viewState: view }); layersDirty = true; },
  layers: [], pickingRadius: 5, useDevicePixels: Math.min(window.devicePixelRatio || 1, 2),
  onHover: onHover, onClick: onClick, getCursor: ({ isDragging, isHovering }) => S.ride && S.ride.pick ? 'crosshair' : isDragging ? 'grabbing' : isHovering ? 'pointer' : 'grab',
});
let layersDirty = true, staticLayers = [], pal = palAt(1), lookF = 1;
const fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif';

function readToggles() { for (const id of ['pods', 'roads', 'load', 'stations', 'blocks', 'rail', 'labels', 'tilt']) S.layers[id] = $('#l-' + id).checked; }
readToggles();

function buildRoadColors() {
  const col = new Uint8Array(4 * P);
  for (let e = 0; e < E; e++) {
    const c = g.ecls[e]; const rgb = c >= 4 ? pal.roadCorr : c === 3 ? pal.roadMain : pal.roadLocal, a = c >= 4 ? 255 : c === 3 ? 235 : 215;
    for (let i = g.geom_off[e], n = g.geom_off[e + 1]; i < n; i++) { col[4 * i] = rgb[0]; col[4 * i + 1] = rgb[1]; col[4 * i + 2] = rgb[2]; col[4 * i + 3] = a; }
  }
  return col;
}
let roadCols = null;
function buildStatic() {
  const f = lookF, dayish = f > .5;
  const key = Math.round(f * 30);
  roadCols = buildRoadColors();
  const blkStops = [[0, pal.blk0], [60, pal.blk1], [180, pal.blk2], [380, pal.blk3]];
  const L = [];
  if (S.layers.blocks) L.push(new GeoJsonLayer({ id: 'blocks', data: blocks, stroked: false, filled: true, pickable: false,
    getFillColor: ft => { const c = ramp(blkStops, ft.properties.d); return [c[0], c[1], c[2], 255]; }, updateTriggers: { getFillColor: [key] } }));
  L.push(new GeoJsonLayer({ id: 'green', data: green, stroked: false, filled: true, getFillColor: ft => { const c = ft.properties.k === 1 ? pal.greenForest : pal.green; return [c[0], c[1], c[2], 255]; }, updateTriggers: { getFillColor: [key] } }));
  L.push(new GeoJsonLayer({ id: 'water', data: water, stroked: false, filled: true, getFillColor: [...pal.water, 255], updateTriggers: { getFillColor: [key] } }));
  L.push(new GeoJsonLayer({ id: 'waterways', data: waterways, stroked: true, filled: false, getLineColor: [...pal.waterway, 255], getLineWidth: 14, lineWidthUnits: 'meters', lineWidthMinPixels: 0.8, updateTriggers: { getLineColor: [key] } }));
  L.push(new GeoJsonLayer({ id: 'zones-fill', data: zonesGJ, stroked: false, filled: true, pickable: true, autoHighlight: false,
    getFillColor: ft => metricColor(S.metric, zoneById[ft.properties.idx], f), updateTriggers: { getFillColor: [S.metric, key] } }));
  if (S.layers.rail) {
    L.push(new GeoJsonLayer({ id: 'rail', data: rail, stroked: true, filled: false, getLineColor: [...pal.rail, 220], getLineWidth: 7, lineWidthUnits: 'meters', lineWidthMinPixels: 0.9, updateTriggers: { getLineColor: [key] } }));
    L.push(new GeoJsonLayer({ id: 'rail-st', data: railSt, pointType: 'circle', getFillColor: [...pal.railSt, 255], getPointRadius: 30, pointRadiusUnits: 'meters', pointRadiusMinPixels: 1.6, updateTriggers: { getFillColor: [key] } }));
  }
  if (S.layers.roads) L.push(new PathLayer({ id: 'roads', data: { length: E, startIndices: roadStart, attributes: { getPath: { value: roadPos, size: 2 }, getColor: { value: roadCols, size: 4 }, getWidth: { value: roadW, size: 1 } } },
    _pathType: 'open', positionFormat: 'XY', widthUnits: 'meters', widthMinPixels: 0.45, widthMaxPixels: 30, capRounded: false, jointRounded: false, pickable: false }));
  L.push(new GeoJsonLayer({ id: 'zones-line', data: zonesGJ, stroked: true, filled: false, getLineColor: [...pal.zoneLine, dayish ? 90 : 70], getLineWidth: 1, lineWidthUnits: 'pixels', updateTriggers: { getLineColor: [key] } }));
  staticLayers = L;
}
let loadHourKey = -1, loadLayer = null;
function buildLoad(t) {
  if (!S.layers.load) { loadLayer = null; return; }
  const hf = (t / 3600) % 24, h0 = Math.floor(hf) % 24, h1 = (h0 + 1) % 24, w = hf - Math.floor(hf);
  const key = Math.floor(hf * 12); if (key === loadHourKey && loadLayer) return; loadHourKey = key;
  const col = new Uint8Array(4 * loadVerts), wid = new Float32Array(loadVerts);
  for (let k = 0; k < NL; k++) {
    const e = loadIds[k]; const u = lerp(g.util[e * 24 + h0], g.util[e * 24 + h1], w) / 100;
    const c = loadColor(u), wd = (g.ecls[e] >= 4 ? 8 : 5) + 12 * Math.min(u, 1.2);
    const v0 = loadStart[k], v1 = k + 1 < NL ? loadStart[k + 1] : loadVerts;
    for (let v = v0; v < v1; v++) { col[4 * v] = c[0]; col[4 * v + 1] = c[1]; col[4 * v + 2] = c[2]; col[4 * v + 3] = c[3]; wid[v] = wd; }
  }
  loadLayer = new PathLayer({ id: 'load', data: { length: NL, startIndices: loadStart, attributes: { getPath: { value: loadPos, size: 2 }, getColor: { value: col, size: 4 }, getWidth: { value: wid, size: 1 } } },
    _pathType: 'open', positionFormat: 'XY', widthUnits: 'meters', widthMinPixels: 0.9, widthMaxPixels: 12, capRounded: false, jointRounded: true, pickable: false });
}
function buildDynamic() {
  const D = [], RL = RIDE.layers(); D.push(...RL.lo);
  if (S.layers.stations) D.push(new ScatterplotLayer({ id: 'stations', data: stations, getPosition: d => [d.lon, d.lat], getRadius: d => 55 + Math.sqrt(d.n) * 1.4, radiusUnits: 'meters', radiusMinPixels: 3, radiusMaxPixels: 22,
    stroked: true, filled: false, getLineColor: [...pal.station, 235], lineWidthUnits: 'pixels', getLineWidth: 1.3, pickable: true, updateTriggers: { getLineColor: [Math.round(lookF * 30)] } }));
  if (S.layers.pods) {
    const mk = (id, buf, n, color, width, minPx, ref) => new PathLayer({ id, data: { length: n, startIndices: SI.subarray(0, n), attributes: { getPath: { value: buf.subarray(0, 4 * n), size: 2 } } },
      _pathType: 'open', positionFormat: 'XY', getColor: color, getWidth: width, widthUnits: 'meters', widthMinPixels: minPx, widthMaxPixels: 14, capRounded: true, pickable: true, parameters: { depthTest: false } });
    D.push(mk('pods-s', bufS, nS, [...pal.single, 240], 1.8, 2.8));
    D.push(mk('pods-w', bufW, nW, [...pal.waitc, 255], 2.0, 3.6));
    D.push(mk('pods-c', bufC, nC, [...pal.convoy, 255], 2.2, 3.5));
  }
  if (S.hover != null || S.selected != null) {
    const ids = [...new Set([S.selected, S.hover].filter(x => x != null))];
    D.push(new GeoJsonLayer({ id: 'zone-hl', data: { type: 'FeatureCollection', features: ids.map(i => zoneFeat[i]) }, stroked: true, filled: false,
      getLineColor: d => [...pal.convoy, 255], getLineWidth: 2.2, lineWidthUnits: 'pixels' }));
  }
  if (S.layers.labels) {
    const z = view.zoom, key = Math.round(lookF * 30);
    const common = { fontFamily, fontWeight: 650, getColor: [...pal.text, 235], outlineWidth: 3, outlineColor: [...pal.textHalo, 235], fontSettings: { sdf: true, buffer: 8 }, getTextAnchor: 'middle', getAlignmentBaseline: 'center', updateTriggers: { getColor: [key], outlineColor: [key] } };
    if (z < 11.1) D.push(new TextLayer({ ...common, id: 'lbl-bez', data: bezirkLabels, getPosition: d => d.p, getText: d => d.name.toUpperCase(), getSize: 12.5, characterSet: 'auto' }));
    if (z >= 11.1) D.push(new TextLayer({ ...common, id: 'lbl-zone', data: zoneLabels, getPosition: d => d.p, getText: d => d.name, getSize: z > 12.6 ? 13 : 11, characterSet: 'auto', fontWeight: 600, getColor: [...pal.text, z > 12.2 ? 230 : 170] }));
  }
  D.push(...RL.hi);
  return D;
}
function refreshLayers() {
  const dyn = buildDynamic();
  dk.setProps({ layers: [...staticLayers, ...(loadLayer ? [loadLayer] : []), ...dyn] });
}

/* ------------------------------------------------------------------ interaction */
const tip = $('#tooltip');
const PURP = { commute_out: 'Commute to work', commute_back: 'Commute home', school_out: 'To school / uni', school_back: 'Home from school / uni', errand_out: 'Errand run', errand_back: 'Errand, heading home', leisure_out: 'Out for leisure', leisure_back: 'Leisure, heading home', business: 'Business trip' };
function onHover(info) {
  const id = info.layer && info.layer.id;
  if (S.ride && S.ride.pick) { tip.hidden = true; if (S.hover != null) { S.hover = null; layersDirty = true; showZone(S.selected); } return; }
  if (id && id.startsWith('pods-') && info.index >= 0) {
    const pod = (id === 'pods-s' ? refS : id === 'pods-c' ? refC : refW)[info.index]; if (!pod) return;
    const i = pod.i, zo = zones[T.zo[i]], zd = zones[T.zd[i]];
    const st = id === 'pods-c' ? `In a caterpillar of ${T.csize[i]}${SF > 1 ? ' (sample)' : ''}` : id === 'pods-w' ? 'Waiting at the swap station to couple' : 'Driving alone';
    tip.innerHTML = `<b>${st}</b>${PURP[city.purposes[T.purpose[i]]] || ''}<br>${zo ? zo.name : '–'} → ${zd ? zd.name : '–'}<br><span class="muted">${(T.dist10[i] / 100).toFixed(1)} km · ${Math.round(T.dur[i] / 60)} min</span>`;
    tip.hidden = false; tip.style.left = Math.min(info.x + 14, innerWidth - 270) + 'px'; tip.style.top = (info.y + 14) + 'px'; return;
  }
  if (id === 'stations' && info.object) { const d = info.object; tip.innerHTML = `<b>Swap station</b>≈ ${fmt(d.n)} modules couple here per day`; tip.hidden = false; tip.style.left = (info.x + 14) + 'px'; tip.style.top = (info.y + 14) + 'px'; return; }
  tip.hidden = true;
  const zi = id === 'zones-fill' && info.object ? info.object.properties.idx : null;
  if (zi !== S.hover) { S.hover = zi; layersDirty = true; showZone(S.selected != null ? S.selected : S.hover); }
}
function onClick(info) {
  const id = info.layer && info.layer.id;
  if (S.ride && S.ride.pick && info.coordinate) { RIDE.setPoint(S.ride.pick, info.coordinate[0], info.coordinate[1]); return; }
  if (id === 'zones-fill' && info.object) { const zi = info.object.properties.idx; S.selected = S.selected === zi ? null : zi; layersDirty = true; showZone(S.selected != null ? S.selected : S.hover); }
  else if (!info.object) { S.selected = null; layersDirty = true; showZone(S.hover); }
}
function flyTo(lon, lat, zoom, pitch) {
  view = { ...view, longitude: lon, latitude: lat, zoom, pitch: pitch ?? view.pitch, bearing: 0, transitionDuration: 1800, transitionInterpolator: new FlyToInterpolator({ speed: 1.6 }) };
  dk.setProps({ viewState: view });
}
function flyToZone(i) {
  const [[x0, y0], [x1, y1]] = featBounds(zoneFeat[i]);
  const vp = new WebMercatorViewport({ ...view, width: innerWidth - 700 > 300 ? innerWidth - 700 : innerWidth, height: innerHeight - 160, pitch: 0, bearing: 0 });
  const b = vp.fitBounds([[x0, y0], [x1, y1]], { padding: 60 });
  flyTo(b.longitude, b.latitude, Math.min(b.zoom, 15.5));
  S.selected = i; layersDirty = true; showZone(i); $('#zone-select').value = String(i);
}

/* UI wiring */
const sel = $('#zone-select');
sel.innerHTML = '<option value="">Berlin (whole city)</option>' + [...zones].sort((a, b) => a.bezirk.localeCompare(b.bezirk) || a.name.localeCompare(b.name)).map(z => `<option value="${z.idx}">${z.bezirk} · ${z.name}</option>`).join('');
sel.onchange = () => { if (sel.value === '') { S.selected = null; showZone(null); flyTo(13.405, 52.505, 10.25, 0); layersDirty = true; } else flyToZone(+sel.value); };
const CHIPS = [['Mitte', 13.395, 52.518, 13.2], ['Kreuzberg', 13.42, 52.497, 13.4], ['Prenzlauer Berg', 13.425, 52.54, 13.3], ['Charlottenburg', 13.31, 52.508, 13.0], ['Neukölln', 13.44, 52.48, 13.1], ['Alexanderplatz', 13.4132, 52.5219, 15.2], ['Tempelhofer Feld', 13.404, 52.473, 13.4], ['Spandau', 13.2, 52.535, 12.3]];
$('#chips').innerHTML = CHIPS.map((c, i) => `<button class="chip" data-i="${i}">${c[0]}</button>`).join('');
$('#chips').onclick = (e) => { const b = e.target.closest('.chip'); if (b) { const c = CHIPS[+b.dataset.i]; flyTo(c[1], c[2], c[3]); } };
for (const id of ['pods', 'roads', 'load', 'stations', 'blocks', 'rail', 'labels', 'tilt']) $('#l-' + id).onchange = () => { readToggles(); loadHourKey = -1; if (id === 'tilt') { view = { ...view, pitch: S.layers.tilt ? 52 : 0, transitionDuration: 900, transitionInterpolator: new FlyToInterpolator({ speed: 1.4 }) }; dk.setProps({ viewState: view }); } buildStatic(); renderLegend(S.metric, lookF); layersDirty = true; };
$('#metric').onchange = (e) => { S.metric = e.target.value; renderLegend(S.metric, lookF); layersDirty = true; };
$('#speed').onchange = (e) => S.speed = +e.target.value;
$('#theme').onchange = () => { lookKey = -1; };
$('#date').onchange = (e) => { const [y, m, d] = e.target.value.split('-').map(Number); if (y) { dateObj = { y, m: m - 1, d }; lookKey = -1; updateSun(); } };
const slider = $('#slider'), timePick = $('#timepick');
// exact time entry: HH:MM (cleared / invalid input is ignored and the field snaps back on the next HUD tick)
timePick.onchange = () => { const m = /^(\d{1,2}):(\d{2})/.exec(timePick.value); if (!m) return;
  S.t = (+m[1] % 24) * 3600 + Math.min(59, +m[2]) * 60; S.tOld = S.t; rebuild(S.t); loadHourKey = -1; lookKey = -1; slider.value = S.t; clockEl.textContent = clockStr(S.t); partEl.textContent = daypart(S.t); };
let rebuildTimer = null;
slider.oninput = () => { S.t = +slider.value; S.tOld = S.t; rebuild(S.t); loadHourKey = -1; };
$('#play').onclick = togglePlay;
$('#now').onclick = () => { const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).reduce((o, x) => (o[x.type] = x.value, o), {});
  dateObj = { y: +p.year, m: +p.month - 1, d: +p.day }; $('#date').value = `${p.year}-${p.month}-${p.day}`; updateSun(); S.t = (+p.hour % 24) * 3600 + +p.minute * 60; rebuild(S.t); S.tOld = S.t; loadHourKey = -1; lookKey = -1; };
function togglePlay() { S.playing = !S.playing; $('#play-icon').setAttribute('d', S.playing ? 'M6 5h4v14H6zM14 5h4v14h-4z' : 'M8 5v14l11-7z'); }
$('#play-icon').setAttribute('d', 'M6 5h4v14H6zM14 5h4v14h-4z');
addEventListener('keydown', (e) => { if (e.target.tagName === 'SELECT' || e.target.tagName === 'INPUT' && e.target.type !== 'range') return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); } else if (e.code === 'ArrowRight') { S.t = (S.t + 600) % 86400; rebuild(S.t); loadHourKey = -1; } else if (e.code === 'ArrowLeft') { S.t = (S.t - 600 + 86400) % 86400; rebuild(S.t); loadHourKey = -1; } });
$('#btn-about').onclick = () => { $('#about').hidden = false; };
$('#about-close').onclick = () => { $('#about').hidden = true; };
$('#about').onclick = (e) => { if (e.target.id === 'about') $('#about').hidden = true; };
addEventListener('message', (e) => { if (e.data === 'raupe-close') $('#about').hidden = true; });
function updateSun() { const st = sunTimes(dateObj); $('#sun').innerHTML = st.rise ? `☀ ${clockStr(st.rise)}<br>☾ ${clockStr(st.set)}` : ''; }
updateSun();

/* ------------------------------------------------------------------ cards */
function daypart(s) { const h = s / 3600;
  return h < 4.5 ? 'Night · the city sleeps' : h < 6 ? 'Early morning' : h < 9.5 ? 'Morning rush' : h < 11.5 ? 'Late morning' : h < 14 ? 'Midday' : h < 16 ? 'Afternoon' : h < 19.5 ? 'Evening rush' : h < 22.5 ? 'Evening' : 'Late night'; }
function showZone(i) {
  const empty = $('#zone-empty'), body = $('#zone-body');
  if (i == null) { empty.hidden = false; body.hidden = true; return; }
  const z = zones[i]; empty.hidden = true; body.hidden = false;
  const pk = z.peak_hour; const kn = city.klass_names[z.klass];
  const sentence = z.klass === 0 ? `Plenty of room: at its busiest hour (${pad2(pk)}:00) the streets here hold about ${fmt(z.peak_modules)} modules, and the busiest arterials use ${Math.round(z.corridor_util_p90 * 100)}% of their capacity.`
    : z.klass === 1 ? `Busy but fine: about ${fmt(z.peak_modules)} modules at ${pad2(pk)}:00; arterials run at ${Math.round(z.corridor_util_p90 * 100)}% of capacity at the busiest moment.`
    : z.klass === 2 ? `Tight at ${pad2(pk)}:00: arterials reach ${Math.round(z.corridor_util_p90 * 100)}% of capacity. Needs smarter dispatch or a second lane for caterpillars.`
    : `Bottleneck: arterials exceed capacity (${Math.round(z.corridor_util_p90 * 100)}%) around ${pad2(pk)}:00. This neighbourhood needs extra convoy lanes or a bypass.`;
  body.innerHTML = `
    <div class="zhead"><div><h3>${z.name}</h3><small>${z.bezirk}</small></div><span class="verdict v${z.klass}">${kn}</span></div>
    <div class="kpis">
      <div><b>${fmt(z.pop)}</b><span>residents · ${fmt(z.density)}/km²</span></div>
      <div><b>${fmt(z.street_km)} km</b><span>existing streets · ${fmt(z.corridor_km)} km arterial</span></div>
      <div><b>${fmt(z.peak_modules)}</b><span>modules at peak (${pad2(pk)}:00)</span></div>
      <div><b>${Math.round(z.corridor_util_p90 * 100)}%</b><span>arterial use at peak</span></div>
      <div><b>${Math.round(z.convoy_share * 100)}%</b><span>of module-km in caterpillars</span></div>
      <div><b>${Math.round(z.mean_trip_min)} min</b><span>average trip from here</span></div>
      <div><b>${fmt(z.cars_est)}</b><span>cars you would not need</span></div>
      <div><b>${z.parking_freed_ha.toFixed(0)} ha</b><span>parking space freed</span></div>
    </div>
    <canvas class="zspark" id="zspark"></canvas>
    <div class="muted" style="font-size:10.5px;margin-top:2px">Modules in this neighbourhood by hour of day</div>
    <div class="zread">${sentence}</div>
    ${S.selected != null ? '<button class="pill" id="zclear" style="margin-top:8px">Clear selection</button>' : ''}`;
  drawZoneSpark(z); const c = $('#zclear'); if (c) c.onclick = () => { S.selected = null; sel.value = ''; layersDirty = true; showZone(S.hover); };
}
function setupCanvas(cv) { const r = cv.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 2); if (cv.width !== Math.round(r.width * dpr) || cv.height !== Math.round(r.height * dpr)) { cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr); } const x = cv.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0); return { x, w: r.width, h: r.height }; }
const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
function drawZoneSpark(z) {
  const cv = $('#zspark'); if (!cv) return; const { x, w, h } = setupCanvas(cv); x.clearRect(0, 0, w, h);
  const mx = Math.max(...z.occ24, 1), bw = w / 24;
  x.fillStyle = cssVar('--accent'); z.occ24.forEach((v, i) => { const hh = Math.max(1, (v / mx) * (h - 4)); x.globalAlpha = .85; x.fillRect(i * bw + 1, h - hh, bw - 2, hh); });
  x.globalAlpha = 1; const hr = Math.floor(S.t / 3600) % 24; x.fillStyle = cssVar('--text'); x.fillRect(hr * bw + 1, h - 2, bw - 2, 2);
}
// city KPI block in the empty zone card
(function cityKpis() {
  const c = city; $('#city-kpis').innerHTML = `
    <div><b>${fmtK(c.fleet_estimate)}</b><span>modules needed (vs ${fmtK(c.cars_berlin)} cars today)</span></div>
    <div><b>${(c.trips_full_scale / 1e6).toFixed(1)} M</b><span>module trips per day</span></div>
    <div><b>${Math.round(c.convoy_trip_share * 100)}%</b><span>of trips ride in a caterpillar</span></div>
    <div><b>${c.mean_speed_kmh.toFixed(0)} km/h</b><span>average door-to-door speed</span></div>
    <div><b>${c.parking_freed_km2} km²</b><span>of parking freed (≈ 2,100 football pitches)</span></div>
    <div><b>${c.zone_classes[0] + c.zone_classes[1]} / 143</b><span>neighbourhoods comfortable or busy</span></div>`;
})();

/* sparkline & day curve */
function drawSpark() {
  const cv = $('#spark'); const { x, w, h } = setupCanvas(cv); x.clearRect(0, 0, w, h);
  const A = city.active_5min, C = city.convoy_5min, mx = Math.max(...A) * 1.08, n = A.length;
  const px = (i) => i / (n - 1) * w, py = (v) => h - 12 - (v / mx) * (h - 16);
  x.beginPath(); x.moveTo(0, h - 12); A.forEach((v, i) => x.lineTo(px(i), py(v))); x.lineTo(w, h - 12); x.closePath();
  x.fillStyle = cssVar('--accent2'); x.globalAlpha = .22; x.fill(); x.globalAlpha = 1;
  x.beginPath(); C.forEach((v, i) => i ? x.lineTo(px(i), py(v)) : x.moveTo(px(i), py(v))); x.strokeStyle = cssVar('--accent'); x.lineWidth = 1.6; x.stroke();
  const cx = (S.t / 86400) * w; x.strokeStyle = cssVar('--text'); x.lineWidth = 1; x.beginPath(); x.moveTo(cx, 0); x.lineTo(cx, h - 12); x.stroke();
  x.fillStyle = cssVar('--muted'); x.font = '10px sans-serif'; ['0', '6', '12', '18', '24'].forEach((s, i) => { x.textAlign = i === 0 ? 'left' : i === 4 ? 'right' : 'center'; x.fillText(s + 'h', i * w / 4, h - 1); });
}
function drawDayCurve() {
  const cv = $('#daycurve'); const { x, w, h } = setupCanvas(cv); x.clearRect(0, 0, w, h);
  const A = city.active_5min, mx = Math.max(...A), n = A.length;
  x.beginPath(); x.moveTo(0, h); A.forEach((v, i) => x.lineTo(i / (n - 1) * w, h - 3 - (v / mx) * (h - 6))); x.lineTo(w, h); x.closePath();
  x.fillStyle = cssVar('--accent'); x.globalAlpha = .30; x.fill();
}

/* ------------------------------------------------------------------ RIDE ALONG: follow one module from A to B and race a car
 * Routes on the same street graph and with the same rules as the simulation (arterials preferred, a caterpillar only where an
 * arterial run of >= 900 m starts at a swap station). The guest module is added to the model; the chain it joins is a plausible
 * size for that hour (estimate), not a recorded convoy. The car is the report's assumption: TomTom pace + 4 min parking search. */
const RIDE = (() => {
  const MIN_RUN = city.params.min_run_m, PICKUP = 120, PARK = 240;
  const CAR_PACE = { am: 3.158, pm: 3.468, avg: 2.898 };          // min per km, TomTom Traffic Index Berlin (same numbers as the report)
  const NN = g.adj_start.length - 1;
  const nLon = new Float64Array(NN), nLat = new Float64Array(NN);
  for (let e = 0; e < E; e++) { const i0 = g.geom_off[e], i1 = g.geom_off[e + 1] - 1; nLon[g.eu[e]] = g.gx[i0] * 1e-6; nLat[g.eu[e]] = g.gy[i0] * 1e-6; nLon[g.ev[e]] = g.gx[i1] * 1e-6; nLat[g.ev[e]] = g.gy[i1] * 1e-6; }
  const CX = 300, CY = 500, grid = new Map();
  for (let n = 0; n < NN; n++) { const k = Math.floor(nLon[n] * CX) * 100000 + Math.floor(nLat[n] * CY); let a = grid.get(k); if (!a) grid.set(k, a = []); a.push(n); }
  const mdist = (lo0, la0, lo1, la1) => Math.hypot((lo1 - lo0) * M_LON, (la1 - la0) * M_LAT);
  function nearestNode(lon, lat, maxM) {
    const cx = Math.floor(lon * CX), cy = Math.floor(lat * CY); let best = -1, bd = Infinity;
    for (let r = 0; r <= 8; r++) {
      for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const a = grid.get((cx + dx) * 100000 + cy + dy); if (!a) continue;
        for (const n of a) { const d = mdist(lon, lat, nLon[n], nLat[n]); if (d < bd) { bd = d; best = n; } }
      }
      if (best >= 0 && bd <= r * 200) break;
    }
    return best >= 0 && bd <= maxM ? { n: best, d: bd } : null;
  }
  const stationNode = new Uint8Array(NN); let nSt = 0;
  for (const s of stations) { const q = nearestNode(s.lon, s.lat, 30); if (q) { stationNode[q.n] = 1; nSt++; } }

  const hsrcN = (h) => (h & 1) ? g.ev[h >> 1] : g.eu[h >> 1], hdstN = (h) => (h & 1) ? g.eu[h >> 1] : g.ev[h >> 1];
  function onEdge(h, f) {                               // [lon, lat, dirEast, dirNorth] at fraction f of half-edge h (direction of travel)
    const e = h >> 1, rev = h & 1, s = rev ? 1 - f : f;
    let k0 = g.geom_off[e]; const k1 = g.geom_off[e + 1] - 1;
    while (k0 + 1 < k1 && g.gfrac[k0 + 1] < s) k0++;
    const f0 = g.gfrac[k0], f1 = g.gfrac[k0 + 1], w = f1 > f0 ? clamp((s - f0) / (f1 - f0), 0, 1) : 0;
    const x0 = g.gx[k0], y0 = g.gy[k0], x1 = g.gx[k0 + 1], y1 = g.gy[k0 + 1];
    let dx = (x1 - x0) * 1e-6 * M_LON, dy = (y1 - y0) * 1e-6 * M_LAT; if (rev) { dx = -dx; dy = -dy; }
    const dl = Math.hypot(dx, dy) || 1;
    return [(x0 + (x1 - x0) * w) * 1e-6, (y0 + (y1 - y0) * w) * 1e-6, dx / dl, dy / dl];
  }

  /* ---- A* on the simulation's own routing cost (modules prefer arterials: convoys + green wave) ---- */
  const rc = new Float32Array(E); for (let e = 0; e < E; e++) rc[e] = g.ecls[e] >= 4 ? g.tc[e] * 1.05 + 1 : g.ts[e];
  const lenCost = new Float32Array(E); for (let e = 0; e < E; e++) lenCost[e] = g.elen[e];
  function findRoute(o, d, cost = rc, vmax = 80 / 3.6) {
    const gs = new Float32Array(NN).fill(Infinity), prev = new Int32Array(NN).fill(-1), done = new Uint8Array(NN);
    const hf = [], hn = [];
    const push = (f, n) => { let i = hf.length; hf.push(f); hn.push(n); while (i > 0) { const p = (i - 1) >> 1; if (hf[p] <= f) break; hf[i] = hf[p]; hn[i] = hn[p]; i = p; } hf[i] = f; hn[i] = n; };
    const pop = () => { const n0 = hn[0], fl = hf.pop(), nl = hn.pop(), L = hf.length; if (L) { let i = 0; for (;;) { let c = 2 * i + 1; if (c >= L) break; if (c + 1 < L && hf[c + 1] < hf[c]) c++; if (hf[c] >= fl) break; hf[i] = hf[c]; hn[i] = hn[c]; i = c; } hf[i] = fl; hn[i] = nl; } return n0; };
    const hh = (n) => mdist(nLon[n], nLat[n], nLon[d], nLat[d]) / vmax;
    gs[o] = 0; push(hh(o), o);
    while (hf.length) {
      const u = pop(); if (done[u]) continue; done[u] = 1; if (u === d) break;
      for (let k = g.adj_start[u], k1 = g.adj_start[u + 1]; k < k1; k++) {
        const h = g.adj[k], e = h >> 1, v = (h & 1) ? g.eu[e] : g.ev[e]; if (done[v]) continue;
        const ng = gs[u] + cost[e]; if (ng < gs[v]) { gs[v] = ng; prev[v] = h; push(ng + hh(v), v); }
      }
    }
    if (!done[d]) return null;
    const hs = []; for (let n = d; n !== o;) { const h = prev[n]; hs.push(h); n = hsrcN(h); }
    return hs.reverse();
  }
  // same rule as pipeline/05: the arterial run with the most length left after its first swap station, if >= 900 m
  function findDock(hs) {
    const n = hs.length, cl = new Float64Array(n + 1); for (let j = 0; j < n; j++) cl[j + 1] = cl[j] + g.elen[hs[j] >> 1];
    let best = null, j = 0;
    while (j < n) {
      if (g.ecls[hs[j] >> 1] < 4) { j++; continue; }
      const s = j; while (j < n && g.ecls[hs[j] >> 1] >= 4) j++;
      if (cl[j] - cl[s] < MIN_RUN) continue;
      let aa = -1; for (let q = s; q < j; q++) if (stationNode[hsrcN(hs[q])]) { aa = q; break; }
      if (aa < 0) continue; const rem = cl[j] - cl[aa];
      if (rem >= MIN_RUN && (!best || rem > best.rem)) best = { a: aa, b: j, rem };
    }
    return best;
  }

  /* ---- trip model: times in seconds since the module was summoned ---- */
  function plan(hs, tDep, carHs) {
    const n = hs.length, dock = findDock(hs), act = city.active_5min;
    const ratio = clamp(act[Math.floor(tDep / 300) % act.length] / Math.max(...act), 0, 1);       // how busy the city is now (0..1)
    const size = dock ? clamp(Math.round(2 + 14 * Math.pow(ratio, 0.8)), 2, 20) : 1;                   // estimate: caterpillar size at full density
    const wait = dock ? Math.round(clamp(115 - 95 * ratio, 20, 120)) : 0;                               // estimate: full -> leaves at once, quiet -> 120 s cap
    const Ts = new Float64Array(n), durs = new Float64Array(n), km0 = new Float64Array(n + 1);
    let t = PICKUP, tArr = 0, tDepart = 0;
    for (let j = 0; j < n; j++) {
      const e = hs[j] >> 1;
      if (dock && j === dock.a) { tArr = t; t += wait; tDepart = t; }
      Ts[j] = t; durs[j] = (dock && j >= dock.a && j < dock.b) ? g.tc[e] : g.ts[e]; t += durs[j]; km0[j + 1] = km0[j] + g.elen[e] / 1000;
    }
    const tEnd = t, km = km0[n];
    const hr = Math.floor(tDep / 3600) % 24, rush = (hr >= 7 && hr < 9) ? 'am' : (hr >= 16 && hr < 18) ? 'pm' : 'avg', pace = CAR_PACE[rush];
    carHs = carHs || hs;                                      // the car takes its own, shortest-distance route (conservative: no detours for the car)
    const nC = carHs.length, vCar = 1000 / (pace * 60), TsCar = new Float64Array(nC), dCar = new Float64Array(nC); let tcar = 0, kmCar = 0;
    for (let j = 0; j < nC; j++) { const e = carHs[j] >> 1; TsCar[j] = tcar; dCar[j] = g.elen[e] / vCar; tcar += dCar[j]; kmCar += g.elen[e] / 1000; }
    // the other modules in the caterpillar: they carry straight on at the end of the shared stretch while the guest, at the tail, peels off
    let chain = null, tConvEnd = tEnd;
    if (dock) {
      tConvEnd = Ts[dock.b - 1] + durs[dock.b - 1];
      if (size > 1) {
        const hsC = hs.slice(dock.a, dock.b); let cur = hs[dock.b - 1], extra = 0;
        for (let q = 0; q < 6 && extra < 1500; q++) {
          const [, , hx, hy] = onEdge(cur, 1), node = hdstN(cur); let bestH = -1, bd = -2;
          for (let k = g.adj_start[node]; k < g.adj_start[node + 1]; k++) {
            const h = g.adj[k]; if (h === (cur ^ 1) || (q === 0 && dock.b < n && h === hs[dock.b]) || g.ecls[h >> 1] < 4) continue;
            const [, , cx, cy] = onEdge(h, 0), dot = hx * cx + hy * cy; if (dot > bd) { bd = dot; bestH = h; }
          }
          if (bestH < 0 || bd < 0.2) break; hsC.push(bestH); cur = bestH; extra += g.elen[bestH >> 1];
        }
        const TsC = new Float64Array(hsC.length), dC = new Float64Array(hsC.length); let tc2 = tDepart;
        for (let j = 0; j < hsC.length; j++) { TsC[j] = tc2; dC[j] = g.tc[hsC[j] >> 1]; tc2 += dC[j]; }
        chain = { hs: hsC, Ts: TsC, durs: dC, tEnd: tc2 };
      }
    }
    const kmPre = dock ? km0[dock.a] : 0, kmConv = dock ? km0[dock.b] - km0[dock.a] : 0, kmPost = km - kmPre - kmConv;
    const steps = [{ label: 'Your module arrives at the door', sub: 'summoned, about 2 min', t0: 0, t1: PICKUP }];
    if (dock) steps.push(
      { label: 'Solo to the swap station', sub: `${kmPre.toFixed(1)} km on local streets`, t0: PICKUP, t1: tArr },
      { label: `Couple into a caterpillar of ${size}`, sub: `wait ≈ ${wait} s at the station`, t0: tArr, t1: tDepart },
      { label: 'Ride in the caterpillar', sub: `${kmConv.toFixed(1)} km at ${Math.round(kmConv / ((tConvEnd - tDepart) / 3600))} km/h`, t0: tDepart, t1: tConvEnd },
      { label: kmPost > 0.05 ? 'Peel off the tail, solo to the door' : 'Arrive', sub: kmPost > 0.05 ? `${kmPost.toFixed(1)} km` : '', t0: tConvEnd, t1: tEnd });
    else steps.push({ label: 'Solo, door to door', sub: 'a short hop: no arterial stretch long enough to couple', t0: PICKUP, t1: tEnd });
    return { hs, carHs, kmCar, dock, size, wait, Ts, durs, tEnd, tArr, tDepart, tConvEnd, km, tDep, rush, pace, TsCar, dCar, carDrive: tcar, carTotal: tcar + PARK, chain, steps };
  }
  function locate(hs, Ts, durs, tt) {
    const n = hs.length; let lo = 0, hi = n - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (Ts[m] <= tt) lo = m; else hi = m - 1; }
    const f0 = (tt - Ts[lo]) / durs[lo], [lon, lat, dx, dy] = onEdge(hs[lo], clamp(f0, 0, 1));
    return { lon, lat, dx, dy, waiting: f0 >= 1 && lo + 1 < n && Ts[lo + 1] > tt, end: f0 >= 1 && lo === n - 1 };
  }
  function stateAt(m, rel) {
    const me = locate(m.hs, m.Ts, m.durs, rel), car = locate(m.carHs, m.TsCar, m.dCar, rel), mates = [];
    if (m.chain) for (let r = 0; r < m.size - 1; r++) {
      const appear = m.tDepart - m.wait + ((r + 1) / m.size) * m.wait * 0.85; if (rel < appear) continue;
      const tt = Math.max(rel, m.tDepart) + (m.size - 1 - r) * GAP; if (tt >= m.chain.tEnd) continue;
      const p = locate(m.chain.hs, m.chain.Ts, m.chain.durs, tt); p.queue = rel < m.tDepart; mates.push(p);
    }
    return { me, car, mates, rel };
  }

  /* ---- state, camera, layers ---- */
  const R = S.ride = { A: null, B: null, pick: null, active: false, follow: true, camAt: 0, model: null, st: null, heading: 0, msg: '' };
  const el = (id) => document.getElementById(id);
  const mmss = (s) => `${Math.floor(Math.max(0, s) / 60)}:${pad2(Math.floor(Math.max(0, s) % 60))}`;
  const mins = (s) => s < 90 ? Math.round(s) + ' s' : Math.round(s / 60) + ' min';
  const relNow = () => ((S.t - R.model.tDep + 43200) % 86400 + 86400) % 86400 - 43200;

  function fly(lon, lat, zoom, pitch, bearing) { view = { ...view, longitude: lon, latitude: lat, zoom, pitch, bearing, transitionDuration: 1700, transitionInterpolator: new FlyToInterpolator({ speed: 1.5 }) }; dk.setProps({ viewState: view }); }
  function fitPoints(pts, maxZoom) {
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    const vp = new WebMercatorViewport({ ...view, width: Math.max(300, innerWidth - 640), height: Math.max(300, innerHeight - 200), pitch: 0, bearing: 0 });
    const b = vp.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: 90 });
    fly(b.longitude, b.latitude, Math.min(b.zoom, maxZoom), S.layers.tilt ? 52 : 0, 0);
  }
  function setPoint(which, lon, lat, label, maxM = 700) {
    const q = nearestNode(lon, lat, maxM);
    if (!q) { R.msg = 'That spot is outside Berlin\'s street network. Pick somewhere inside the city.'; sync(); return false; }
    R[which] = { n: q.n, lon: nLon[q.n], lat: nLat[q.n], label: (label || `Map pick · ${nLat[q.n].toFixed(3)}, ${nLon[q.n].toFixed(3)}`) + (label && q.d > 300 ? ` (nearest street ${Math.round(q.d / 10) * 10} m away)` : '') }; R.pick = null; R.msg = '';
    if (R.A && R.B) fitPoints([[R.A.lon, R.A.lat], [R.B.lon, R.B.lat]], 14);
    sync(); layersDirty = true; return true;
  }
  const PRESETS = [
    ['Kreuzberg → Spandau', [13.4208, 52.4971], [13.2000, 52.5350]],
    ['Pankow → Neukölln', [13.4040, 52.5690], [13.4400, 52.4800]],
    ['Marzahn → Charlottenburg', [13.5650, 52.5430], [13.3100, 52.5080]],
    ['Tegel → Treptow', [13.2900, 52.5880], [13.4700, 52.4900]],
    ['Prenzlauer Berg → Mitte (a short hop)', [13.4250, 52.5400], [13.4132, 52.5219]],
  ];
  function applyPreset(v) {
    let a, b;
    if (v === 'random') {
      for (let k = 0; k < 40; k++) { const i = Math.floor(Math.random() * zCent.length), j = Math.floor(Math.random() * zCent.length); a = zCent[i]; b = zCent[j]; if (mdist(a[0], a[1], b[0], b[1]) > 6000) break; }
    } else { const p = PRESETS[+v]; if (!p) return; a = p[1]; b = p[2]; }
    const qa = nearestNode(a[0], a[1], 900), qb = nearestNode(b[0], b[1], 900); if (!qa || !qb) return;
    const nm = v === 'random' ? ['Random start', 'Random destination'] : PRESETS[+v][0].replace(/\s*\(.*\)/, '').split(' → ');
    R.A = { n: qa.n, lon: nLon[qa.n], lat: nLat[qa.n], label: nm[0] }; R.B = { n: qb.n, lon: nLon[qb.n], lat: nLat[qb.n], label: nm[1] }; R.pick = null; R.msg = ''; el('ride-in-a').value = ''; el('ride-in-b').value = '';
    fitPoints([[R.A.lon, R.A.lat], [R.B.lon, R.B.lat]], 14); sync(); layersDirty = true;
  }
  function start() {
    if (!R.A || !R.B) return;
    if (R.A.n === R.B.n || mdist(R.A.lon, R.A.lat, R.B.lon, R.B.lat) < 150) { R.msg = 'A and B are almost the same spot. Pick two places further apart.'; sync(); return; }
    const hs = findRoute(R.A.n, R.B.n); if (!hs) { R.msg = 'No route between these two points on the street network.'; sync(); return; }
    const carHs = findRoute(R.A.n, R.B.n, lenCost, 1) || hs; const m = plan(hs, S.t, carHs); R.model = m; R.active = true; R.follow = true; R.msg = '';
    const path = []; const segOf = (j) => (m.dock && j >= m.dock.a && j < m.dock.b) ? 1 : 0; let seg = null;
    for (let j = 0; j < hs.length; j++) {
      const e = hs[j] >> 1, rev = hs[j] & 1, c = segOf(j);
      if (!seg || seg.c !== c) { const last = seg ? seg.path[seg.path.length - 1] : null; seg = { c, path: last ? [last] : [] }; path.push(seg); }
      const i0 = g.geom_off[e], i1 = g.geom_off[e + 1];
      for (let q = 0; q < i1 - i0; q++) { const i = rev ? i1 - 1 - q : i0 + q; seg.path.push([g.gx[i] * 1e-6, g.gy[i] * 1e-6]); }
    }
    m.segs = path; m.carPath = []; for (const h of carHs) { const e = h >> 1, rev = h & 1, i0 = g.geom_off[e], i1 = g.geom_off[e + 1]; for (let q = 0; q < i1 - i0; q++) { const i = rev ? i1 - 1 - q : i0 + q; m.carPath.push([g.gx[i] * 1e-6, g.gy[i] * 1e-6]); } }
    const [lon0, lat0, dx0, dy0] = onEdge(hs[0], 0); R.heading = Math.atan2(dx0, dy0) * 180 / Math.PI;
    if (S.speed > 60) { S.speed = 30; $('#speed').value = '30'; }
    if (!S.playing) togglePlay();
    fly(lon0, lat0, 16, 56, R.heading); R.camAt = performance.now() + 1900;
    sync(); layersDirty = true;
  }
  function exit() {
    R.active = false; R.model = null; R.st = null; R.msg = ''; sync(); layersDirty = true;
    // back to a flat, north-up view of the trip (or the 3-D tilt if that layer is on) instead of staying in the chase-cam angle
    if (R.A && R.B) fitPoints([[R.A.lon, R.A.lat], [R.B.lon, R.B.lat]], 14); else fly(view.longitude, view.latitude, Math.min(view.zoom, 12), S.layers.tilt ? 52 : 0, 0);
  }
  function replay() { if (!R.model) return; S.t = R.model.tDep; S.tOld = S.t; rebuild(S.t); loadHourKey = -1; R.follow = true; const [lon0, lat0] = onEdge(R.model.hs[0], 0); fly(lon0, lat0, 16, 56, R.heading); R.camAt = performance.now() + 1900; sync(); }
  function overview() { if (!R.model) return; R.follow = false; fitPoints([[R.A.lon, R.A.lat], [R.B.lon, R.B.lat]], 14); sync(); }

  function tick(dt, now) {
    if (!R.active || !R.model) return;
    const st = stateAt(R.model, relNow()); R.st = st;
    if (!st.me.waiting && (Math.abs(st.me.dx) + Math.abs(st.me.dy)) > 0) { const h = Math.atan2(st.me.dx, st.me.dy) * 180 / Math.PI; R.heading = h; }
    if (R.follow && now > R.camAt) {
      const k = 1 - Math.exp(-dt * 3.2), db = ((R.heading - view.bearing + 540) % 360) - 180;
      const { transitionInterpolator, transitionDuration, ...rest } = view;
      view = { ...rest, longitude: lerp(view.longitude, st.me.lon, k), latitude: lerp(view.latitude, st.me.lat, k), bearing: view.bearing + db * (1 - Math.exp(-dt * 1.8)), pitch: lerp(view.pitch, 56, k * 0.5) };
      dk.setProps({ viewState: view }); layersDirty = true;
    }
  }
  const CAR_C = [255, 64, 129];
  function setupPins() {                                        // A / B stay visible on the map as soon as they are set, before a ride starts
    const pts = [R.A && { p: [R.A.lon, R.A.lat], t: 'A', c: [90, 222, 170] }, R.B && { p: [R.B.lon, R.B.lat], t: 'B', c: [255, 120, 90] }].filter(Boolean);
    if (!pts.length) return [];
    return [new ScatterplotLayer({ id: 'pin-dots', data: pts, getPosition: d => d.p, getRadius: 13, radiusUnits: 'pixels', getFillColor: d => d.c, stroked: true, getLineColor: [255, 255, 255, 255], lineWidthUnits: 'pixels', getLineWidth: 2, parameters: { depthTest: false } }),
      new TextLayer({ id: 'pin-text', data: pts, getPosition: d => d.p, getText: d => d.t, getColor: [10, 12, 20, 255], getSize: 14, fontFamily, fontWeight: 750, getTextAnchor: 'middle', getAlignmentBaseline: 'center', fontSettings: { sdf: true, buffer: 8 }, characterSet: 'auto', parameters: { depthTest: false } })];
  }
  function layers() {
    if (!R.active || !R.model || !R.st) return { lo: [], hi: setupPins() };
    const m = R.model, st = R.st, key = Math.round(lookF * 30), out = [], lo = out, pulse = 1 + 0.18 * Math.sin(performance.now() / 260);
    const podPath = (p) => [[p.lon, p.lat], [p.lon - p.dx * POD_LEN * 1.6 / M_LON, p.lat - p.dy * POD_LEN * 1.6 / M_LAT]];
    out.push(new PathLayer({ id: 'ride-casing', data: m.segs, getPath: d => d.path, getColor: [8, 10, 18, 110], getWidth: 8, widthUnits: 'meters', widthMinPixels: 5, capRounded: true, jointRounded: true, parameters: { depthTest: false } }));
    if (m.carHs !== m.hs) out.push(new PathLayer({ id: 'ride-carroute', data: [{ path: m.carPath }], getPath: d => d.path, getColor: [255, 64, 129, 150], getWidth: 3, widthUnits: 'meters', widthMinPixels: 2, capRounded: true, parameters: { depthTest: false } }));
    out.push(new PathLayer({ id: 'ride-route', data: m.segs, getPath: d => d.path, getColor: d => [...(d.c ? pal.convoy : pal.single), 120], getWidth: 4, widthUnits: 'meters', widthMinPixels: 3, capRounded: true, jointRounded: true, parameters: { depthTest: false }, updateTriggers: { getColor: [key] } }));
    const marks = [{ p: [R.A.lon, R.A.lat], t: 'A', c: [90, 222, 170] }, { p: [R.B.lon, R.B.lat], t: 'B', c: [255, 120, 90] }];
    out.push(new ScatterplotLayer({ id: 'ride-marks', data: marks, getPosition: d => d.p, getRadius: 12, radiusUnits: 'pixels', getFillColor: d => d.c, stroked: true, getLineColor: [255, 255, 255, 255], lineWidthUnits: 'pixels', getLineWidth: 2, parameters: { depthTest: false } }));
    if (m.dock) { const [dl, dla] = onEdge(m.hs[m.dock.a], 0); out.push(new ScatterplotLayer({ id: 'ride-dock', data: [{ p: [dl, dla] }], getPosition: d => d.p, getRadius: 15, radiusUnits: 'pixels', filled: false, stroked: true, getLineColor: [...pal.convoy, 255], lineWidthUnits: 'pixels', getLineWidth: 3, parameters: { depthTest: false } })); }
    const hi = [];
    const mates = st.mates.map(p => ({ path: podPath(p), c: p.queue ? [...pal.waitc, 255] : [...pal.convoy, 255] }));
    hi.push(new PathLayer({ id: 'ride-mates-bg', data: mates, getPath: d => d.path, getColor: [8, 10, 18, 230], getWidth: 3.6, widthUnits: 'meters', widthMinPixels: 8, capRounded: true, parameters: { depthTest: false } }));
    hi.push(new PathLayer({ id: 'ride-mates', data: mates, getPath: d => d.path, getColor: d => d.c, getWidth: 2.6, widthUnits: 'meters', widthMinPixels: 6, capRounded: true, parameters: { depthTest: false } }));
    hi.push(new PathLayer({ id: 'ride-me-bg', data: [{ path: podPath(st.me) }], getPath: d => d.path, getColor: [8, 10, 18, 240], getWidth: 4.2, widthUnits: 'meters', widthMinPixels: 10, capRounded: true, parameters: { depthTest: false } }));
    hi.push(new PathLayer({ id: 'ride-me', data: [{ path: podPath(st.me) }], getPath: d => d.path, getColor: [255, 255, 255, 255], getWidth: 3, widthUnits: 'meters', widthMinPixels: 7, capRounded: true, parameters: { depthTest: false } }));
    hi.push(new ScatterplotLayer({ id: 'ride-ring', data: [{ p: [st.me.lon, st.me.lat] }], getPosition: d => d.p, getRadius: 17 * pulse, radiusUnits: 'pixels', filled: false, stroked: true, getLineColor: [...(m.dock && st.rel >= m.tDepart && st.rel < m.tConvEnd ? pal.convoy : pal.single), 255], lineWidthUnits: 'pixels', getLineWidth: 2.5, parameters: { depthTest: false } }));
    hi.push(new ScatterplotLayer({ id: 'ride-car', data: [{ p: [st.car.lon, st.car.lat] }], getPosition: d => d.p, getRadius: 7, radiusUnits: 'pixels', getFillColor: CAR_C, stroked: true, getLineColor: [255, 255, 255, 255], lineWidthUnits: 'pixels', getLineWidth: 2, parameters: { depthTest: false } }));
    const lab = [{ p: [R.A.lon, R.A.lat], t: 'A', o: [0, 0], c: [10, 12, 20, 255] }, { p: [R.B.lon, R.B.lat], t: 'B', o: [0, 0], c: [10, 12, 20, 255] },
      { p: [st.me.lon, st.me.lat], t: 'YOU', o: [0, -30], c: [...pal.text, 255] }, { p: [st.car.lon, st.car.lat], t: 'CAR', o: [0, -19], c: [...CAR_C, 255] }];
    hi.push(new TextLayer({ id: 'ride-labels', data: lab, getPosition: d => d.p, getText: d => d.t, getColor: d => d.c, getSize: d => d.t.length === 1 ? 13 : 11.5, fontFamily, fontWeight: 750, getPixelOffset: d => d.o, getTextAnchor: 'middle', getAlignmentBaseline: 'center',
      outlineWidth: 3, outlineColor: [...pal.textHalo, 235], fontSettings: { sdf: true, buffer: 8 }, characterSet: 'auto', parameters: { depthTest: false }, updateTriggers: { getColor: [key], outlineColor: [key] } }));
    return { lo, hi };
  }

  /* ---- panel ---- */
  /* address search: OpenStreetMap Nominatim (open, no key). Only runs when the visitor presses Enter, at most one request per second. */
  let lastGeo = 0;
  async function geocode(which, text) {
    const q = text.trim(); if (!q) return;
    R.msg = 'Searching…'; sync();
    const wait = lastGeo + 1100 - Date.now(); if (wait > 0) await new Promise(r => setTimeout(r, wait)); lastGeo = Date.now();
    try {
      const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&accept-language=en&countrycodes=de&bounded=1&viewbox=13.08,52.68,13.76,52.33&q=' + encodeURIComponent(/berlin/i.test(q) ? q : q + ', Berlin');
      const r = await fetch(url, { headers: { Accept: 'application/json' } }); if (!r.ok) throw new Error(r.status);
      const j = await r.json();
      if (!j.length) { R.msg = `Could not find "${q}" in Berlin. Try adding a street number or a landmark.`; sync(); return; }
      const label = j[0].display_name.split(',').map(p => p.trim()).filter(p => !/^\d+[a-z]?$/i.test(p)).slice(0, 2).join(', ');
      if (!setPoint(which, +j[0].lon, +j[0].lat, label, 1500)) { R.msg = `"${label}" is not near a street in Berlin's network. Try another spot.`; sync(); }
    } catch (err) { R.msg = 'Address search is not available right now. Use the map or a ready-made trip instead.'; sync(); }
  }
  for (const w of ['A', 'B']) el('ride-in-' + w.toLowerCase()).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); geocode(w, e.target.value); } });
  function sync() {
    el('ride-setup').hidden = R.active; el('ride-live').hidden = !R.active; el('left').classList.toggle('riding', R.active); document.body.classList.toggle('riding', R.active); if (R.active) el('ride-details').open = true;
    el('ride-pick-a').classList.toggle('on', R.pick === 'A'); el('ride-pick-b').classList.toggle('on', R.pick === 'B');
    el('ride-pick-a').textContent = R.pick === 'A' ? 'Click the map…' : 'Map'; el('ride-pick-b').textContent = R.pick === 'B' ? 'Click the map…' : 'Map';
    el('ride-a').textContent = R.A ? R.A.label : ''; el('ride-b').textContent = R.B ? R.B.label : '';
    el('ride-start').disabled = !(R.A && R.B); const note = R.msg || (R.pick ? `Click anywhere on the map to place ${R.pick}.` : ''); el('ride-msg').textContent = note; el('ride-msg').hidden = !note; el('ride-msg').classList.toggle('hint', !R.msg);
    el('ride-follow').classList.toggle('on', R.follow); el('ride-follow').textContent = R.follow ? 'Following' : 'Follow';
  }
  function hud() {
    if (!R.active || !R.model || !R.st) return;
    const m = R.model, rel = R.st.rel, done = rel >= Math.max(m.tEnd, m.carTotal);
    el('ride-head').innerHTML = `<b>${m.km.toFixed(1)} km</b> · departs ${clockStr(m.tDep)} · ${m.rush === 'avg' ? 'average traffic' : 'rush hour'}`;
    el('ride-steps').innerHTML = m.steps.map((s) => { const cls = rel >= s.t1 ? 'done' : rel >= s.t0 ? 'now' : '';
      return `<li class="${cls}"><i></i><div><b>${s.label}</b>${s.sub ? `<span>${s.sub}</span>` : ''}</div><em>${rel >= s.t0 && rel < s.t1 ? mmss(s.t1 - rel) : mins(s.t1 - s.t0)}</em></li>`; }).join('');
    const pm = clamp(rel / m.tEnd, 0, 1), pc = clamp(rel / m.carTotal, 0, 1);
    const carState = rel < m.carDrive ? 'driving' : rel < m.carTotal ? 'searching for a parking space…' : 'parked';
    el('ride-bars').innerHTML = `
      <div class="rbar"><div class="rl"><span><i class="sw" style="background:var(--accent2)"></i>RAUPE</span><b>${rel >= m.tEnd ? 'arrived · ' : ''}${mmss(Math.min(rel, m.tEnd))} / ${mins(m.tEnd)}</b></div><div class="tr"><div style="width:${pm * 100}%;background:var(--accent2)"></div></div></div>
      <div class="rbar"><div class="rl"><span><i class="sw" style="background:#ff4081"></i>Car today <small>${carState}</small></span><b>${mmss(Math.min(rel, m.carTotal))} / ${mins(m.carTotal)}</b></div><div class="tr"><div style="width:${pc * 100}%;background:#ff4081"></div></div></div>`;
    const diff = m.carTotal - m.tEnd;
    el('ride-result').hidden = !done;
    if (done) el('ride-result').innerHTML = diff >= 0
      ? `<b>RAUPE is ${Math.max(1, Math.round(diff / 60))} min faster</b> on this trip: ${mins(m.tEnd)} against ${mins(m.carTotal)} by car (${m.kmCar.toFixed(1)} km by the shortest route, ${mins(m.carDrive)} driving at ${m.pace.toFixed(1)} min/km, plus ${PARK / 60} min to find a space).`
      : `<b>The car is ${Math.max(1, Math.round(-diff / 60))} min quicker</b> here: ${mins(m.carTotal)} against ${mins(m.tEnd)} by RAUPE. Short hops are where cars hold up best; the <a href="report.html" target="_blank" rel="noopener">report</a> lists where RAUPE does not win.`;
  }
  el('ride-preset').innerHTML = '<option value="">Try a trip…</option>' + PRESETS.map((p, i) => `<option value="${i}">${p[0]}</option>`).join('') + '<option value="random">Surprise me</option>';
  el('ride-preset').onchange = (e) => { if (e.target.value !== '') applyPreset(e.target.value); e.target.value = ''; };
  const startPick = (w) => { R.pick = R.pick === w ? null : w; R.msg = ''; if (R.pick) { S.selected = null; S.hover = null; sel.value = ''; showZone(null); layersDirty = true; } sync(); };   // picking replaces any neighbourhood selection
  el('ride-pick-a').onclick = () => startPick('A'); el('ride-pick-b').onclick = () => startPick('B');
  el('ride-start').onclick = start; el('ride-exit').onclick = exit; el('ride-replay').onclick = replay; el('ride-overview').onclick = overview;
  el('ride-follow').onclick = () => { R.follow = !R.follow; if (R.follow) R.camAt = 0; sync(); };
  sync();
  return { R, tick, layers, hud, sync, setPoint, nearestNode, findRoute, plan, start, exit, applyPreset, stationCount: nSt };
})();

/* ------------------------------------------------------------------ main loop */
const kAct = $('#k-active'), kConv = $('#k-conv'), kWait = $('#k-wait'), kNcv = $('#k-ncv'), clockEl = $('#clock'), partEl = $('#daypart');
let last = performance.now(), hudT = 0, shownAct = 0, firstFrame = true;
function applyLook(f) {
  const key = Math.round(f * 30); if (key === lookKey) return; lookKey = key; lookF = key / 30; pal = palAt(lookF);
  document.documentElement.dataset.look = lookF > .5 ? 'day' : 'night';
  $('#map').style.background = `rgb(${pal.bg.join(',')})`;
  buildStatic(); renderLegend(S.metric, lookF); drawSpark(); drawDayCurve(); loadHourKey = -1; layersDirty = true;
  if (S.selected != null || S.hover != null) drawZoneSpark(zones[S.selected != null ? S.selected : S.hover]);
}
function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000); last = now;
  if (S.playing) { S.t += dt * S.speed; if (S.t >= 86400) { S.t -= 86400; rebuild(S.t); S.tOld = S.t; } }
  if (firstFrame) { rebuild(S.t); firstFrame = false; S.tOld = S.t; }
  advance(S.t, S.tOld); S.tOld = S.t;
  applyLook(daylight(S.t)); RIDE.tick(dt, now);
  placePods(S.t); buildLoad(S.t); refreshLayers();
  if (now - hudT > 120) {
    hudT = now; slider.value = Math.floor(S.t); if (document.activeElement !== timePick) timePick.value = `${pad2(Math.floor(S.t / 3600) % 24)}:${pad2(Math.floor(S.t / 60) % 60)}`; clockEl.textContent = clockStr(S.t); partEl.textContent = daypart(S.t);
    const act = (nS + nC + nW) * SF; shownAct += (act - shownAct) * 0.5; kAct.textContent = fmt(shownAct);
    kConv.textContent = fmt(nC * SF); kWait.textContent = fmt(nW * SF); kNcv.textContent = fmt(convSet.size * SF);
    RIDE.hud(); drawSpark(); const zi = S.selected != null ? S.selected : S.hover; if (zi != null && $('#zspark')) drawZoneSpark(zones[zi]);
  }
  requestAnimationFrame(frame);
}
$('#map').style.background = `rgb(${pal.bg.join(',')})`;
applyLook(daylight(S.t)); renderLegend(S.metric, lookF);
requestAnimationFrame(frame);
const launchBtn = $('#launch'), intro = $('#loading');
const go = () => { intro.classList.add('done'); setTimeout(() => intro.remove(), 800); removeEventListener('keydown', onKey); };
const onKey = (e) => { if (e.key === 'Enter' && $('#about').hidden) go(); };
intro.classList.add('ready'); launchBtn.disabled = false; launchBtn.textContent = 'Launch the experience'; launchBtn.onclick = go; launchBtn.focus();
addEventListener('keydown', onKey);
if (/[#&]launch\b/.test(location.hash)) go();
addEventListener('resize', () => { drawDayCurve(); drawSpark(); });
window.__raupe = { ride: RIDE, S, view: () => view, dk, flyTo, rebuild, stats, active: () => active.length };
})().catch(err => { console.error(err); const m = document.getElementById('loadmsg'); if (m) m.textContent = 'Error: ' + err.message; });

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
  return smooth(-7, 3, sunElevation(dateObj, ((tsec % 86400) + 86400) % 86400));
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
const S = { t: 7.5 * 3600, playing: true, speed: 120, layers: {}, metric: 'none', hover: null, selected: null, tOld: 7.5 * 3600 };
const dk = new Deck({
  parent: $('#map'), controller: { inertia: 250, keyboard: false }, views: new MapView({ repeat: false }), viewState: view,
  onViewStateChange: ({ viewState }) => { view = viewState; dk.setProps({ viewState: view }); layersDirty = true; },
  layers: [], pickingRadius: 5, useDevicePixels: Math.min(window.devicePixelRatio || 1, 2),
  onHover: onHover, onClick: onClick, getCursor: ({ isDragging, isHovering }) => isDragging ? 'grabbing' : isHovering ? 'pointer' : 'grab',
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
  const D = [];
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
  applyLook(daylight(S.t));
  placePods(S.t); buildLoad(S.t); refreshLayers();
  if (now - hudT > 120) {
    hudT = now; slider.value = Math.floor(S.t); if (document.activeElement !== timePick) timePick.value = `${pad2(Math.floor(S.t / 3600) % 24)}:${pad2(Math.floor(S.t / 60) % 60)}`; clockEl.textContent = clockStr(S.t); partEl.textContent = daypart(S.t);
    const act = (nS + nC + nW) * SF; shownAct += (act - shownAct) * 0.5; kAct.textContent = fmt(shownAct);
    kConv.textContent = fmt(nC * SF); kWait.textContent = fmt(nW * SF); kNcv.textContent = fmt(convSet.size * SF);
    drawSpark(); const zi = S.selected != null ? S.selected : S.hover; if (zi != null && $('#zspark')) drawZoneSpark(zones[zi]);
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
window.__raupe = { S, view: () => view, dk, flyTo, rebuild, stats, active: () => active.length };
})().catch(err => { console.error(err); const m = document.getElementById('loadmsg'); if (m) m.textContent = 'Error: ' + err.message; });

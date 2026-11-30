"""
06 - Neighbourhood feasibility metrics + everything the website needs (site/data/).
"""
import json, pickle, gzip, time
from pathlib import Path
import numpy as np
import shapely
from shapely.geometry import shape, mapping, LineString
from shapely.ops import unary_union

ROOT = Path(__file__).resolve().parents[1]
PROC = ROOT / "data/processed"
OUT = ROOT / "site/data"
OUT.mkdir(parents=True, exist_ok=True)
t0 = time.time()

G = np.load(PROC / "graph.npz")
S = np.load(PROC / "sim_results.npz")
ZC = pickle.load(open(PROC / "zones_cells.pkl", "rb"))
L = pickle.load(open(PROC / "osm_layers.pkl", "rb"))
stats = json.load(open(PROC / "sim_stats.json"))
SF = stats["sample_factor"]
zones = ZC["zones"]; cells = ZC["cells"]
Z = len(zones)
E, N = int(G["E"]), int(G["N"])
eu, ev, ecls, elen = G["eu"], G["ev"], G["ecls"], G["elen"]
fl = S["flow"]; flc = S["flow_c"]
e_zone = S["e_zone"]

# ====================================================================== zone feasibility metrics
DENS_CRIT = 55.0      # modules per lane-km at which a street is 'full' (~2 s headway at 25 km/h incl. module length)
zo = cells["zone"][S["o_cell"]]; zd = cells["zone"][S["d_cell"]]
trips_from = np.bincount(zo[zo >= 0], minlength=Z) * SF
trips_to = np.bincount(zd[zd >= 0], minlength=Z) * SF
tot = S["TOT"]; wait = S["WAIT"]; conv = S["CONV"] > 0
mean_min_from = np.array([tot[zo == z].mean() / 60 if (zo == z).any() else 0 for z in range(Z)])
mean_km_from = np.array([S["trip_len"][zo == z].mean() / 1000 if (zo == z).any() else 0 for z in range(Z)])
zone_occ = S["zone_occ"]                       # [Z,24] avg concurrent modules (full scale)
peak_conc = zone_occ.max(axis=1); peak_hour = zone_occ.argmax(axis=1)
lane_km = S["lane_km_zone"]; street_km = S["street_km_zone"]
dens_peak = peak_conc / np.maximum(lane_km, 1e-6)

util = S["util"]                               # [E,24] busiest direction / capacity
corr = ecls >= 4
corr_util_p90 = np.zeros(Z); corr_util_max = np.zeros(Z)
for z in range(Z):
    sel = np.flatnonzero((e_zone == z) & corr)
    if len(sel) == 0:
        continue
    u = util[sel]
    corr_util_p90[z] = np.percentile(u, 90, axis=0).max()
    corr_util_max[z] = u.max()
km_pass = (elen[:, None] * 0 + 1)  # placeholder to keep shapes explicit
f_tot = (fl[0::2] + fl[1::2]).sum(axis=1).astype(np.float64)
f_conv = (flc[0::2] + flc[1::2]).sum(axis=1).astype(np.float64)
module_km_zone = np.bincount(e_zone[e_zone >= 0], weights=(elen * f_tot)[e_zone >= 0], minlength=Z) * SF / 1000
conv_km_zone = np.bincount(e_zone[e_zone >= 0], weights=(elen * f_conv)[e_zone >= 0], minlength=Z) * SF / 1000
conv_share = conv_km_zone / np.maximum(module_km_zone, 1)

stress = np.maximum(dens_peak / DENS_CRIT, corr_util_p90)
def klass(s):
    return 0 if s < 0.25 else 1 if s < 0.5 else 2 if s < 0.8 else 3
KLASS = ["Comfortable", "Busy", "Tight", "Needs extra capacity"]

PARK_M2 = 12.5
for z, zz in enumerate(zones):
    zz.update({
        "trips_from": int(trips_from[z]), "trips_to": int(trips_to[z]),
        "mean_trip_km": round(float(mean_km_from[z]), 2), "mean_trip_min": round(float(mean_min_from[z]), 1),
        "peak_modules": int(peak_conc[z]), "peak_hour": int(peak_hour[z]),
        "peak_per_lane_km": round(float(dens_peak[z]), 2),
        "corridor_util_p90": round(float(corr_util_p90[z]), 3), "corridor_util_max": round(float(corr_util_max[z]), 3),
        "module_km_day": int(module_km_zone[z]), "convoy_share": round(float(conv_share[z]), 3),
        "stress": round(float(stress[z]), 3), "klass": klass(stress[z]), "klass_name": KLASS[klass(stress[z])],
        "parking_freed_ha": round(zz["cars_est"] * PARK_M2 / 1e4, 1),
        "modules_per_1000": round(float(peak_conc[z]) / max(zz["pop"], 1) * 1000, 1),
        "occ24": [int(x) for x in zone_occ[z]],
    })
    zz["cars_per_1000"] = round(zz["cars_est"] / max(zz["pop"], 1) * 1000, 0)

cls_counts = np.bincount([zz["klass"] for zz in zones], minlength=4)
print("zone classes:", dict(zip(KLASS, cls_counts.tolist())))
for z in sorted(zones, key=lambda z: -z["stress"])[:6]:
    print(f"  tight: {z['name']:26s} stress {z['stress']:.2f} dens/lane-km {z['peak_per_lane_km']:.1f} util90 {z['corridor_util_p90']:.2f}")
for z in sorted(zones, key=lambda z: z["stress"])[:3]:
    print(f"  calm:  {z['name']:26s} stress {z['stress']:.2f}")

# ====================================================================== city KPIs
pop = sum(z["pop"] for z in zones)
city = dict(stats)
city.update({
    "population": pop, "area_km2": round(sum(z["area_km2"] for z in zones), 1),
    "street_km": round(float(elen.sum() / 1000), 0),
    "corridor_km": round(float(elen[ecls >= 4].sum() / 1000), 0),
    "stations": int(len(G["stations"])),
    "fleet_estimate": round(stats["peak_active_modules"] * 1.25, -2),
    "fleet_range": [round(stats["peak_active_modules"] * 1.1, -2), round(stats["peak_active_modules"] * 1.5, -2)],
    "parking_freed_km2": round(1_200_000 * PARK_M2 / 1e6, 1),
    "zone_classes": cls_counts.tolist(), "klass_names": KLASS,
    "params": {
        "trips_per_person": 3.2, "module_share": 0.30, "occupancy": 1.3, "lane_capacity": 3000,
        "dens_crit": DENS_CRIT, "depart_max_wait_s": 120, "depart_full_at": 20, "convoy_speed_kmh": [45, 55, 65, 80],
        "single_speed_kmh": [10, 20, 25, 30, 35, 40, 50, 60], "min_run_m": 900, "min_shared_m": 500,
        "max_convoy_sample": 20, "park_m2": PARK_M2,
    },
    "purposes": [str(x) for x in np.load(PROC / "trips_raw.npz")["purpose_names"]],
})
# car-ish reference: hourly trips share
json.dump({"city": city, "zones": zones}, open(OUT / "stats.json", "w"), separators=(",", ":"))

# ====================================================================== zones.geojson (with metrics)
zg = json.load(open(PROC / "zones.geojson"))
slim_keys = ["idx", "id", "name", "bezirk", "pop", "density", "area_km2", "jobs", "street_km", "corridor_km", "stations",
             "rail_stops", "green_share", "trips_from", "trips_to", "peak_modules", "peak_hour", "peak_per_lane_km",
             "corridor_util_p90", "convoy_share", "stress", "klass", "mean_trip_min", "mean_trip_km", "cars_est",
             "parking_freed_ha", "modules_per_1000", "u18", "o65", "module_km_day"]
for f in zg["features"]:
    z = zones[f["properties"]["idx"]]
    f["properties"] = {k: z[k] for k in slim_keys}
json.dump(zg, open(OUT / "zones.geojson", "w"), separators=(",", ":"))

# ====================================================================== graph.bin
def lonlat_micro(a): return np.round(a * 1e6).astype(np.int32)
go = G["geom_off"]; gx = lonlat_micro(G["gx"]); gy = lonlat_micro(G["gy"])
# per-vertex cumulative fraction along each link (for placing modules)
px = G["gx"] * np.cos(np.radians(52.5)) * 111320.0; py = G["gy"] * 110574.0
seg = np.hypot(np.diff(px), np.diff(py)); seg = np.concatenate([[0], seg])
cum = np.cumsum(seg)
base = np.repeat(cum[go[:-1]], np.diff(go))
within = cum - base
tot_len = np.repeat(within[go[1:] - 1], np.diff(go))
gfrac = np.where(tot_len > 0, within / np.maximum(tot_len, 1e-9), 0).astype(np.float32)

sections = {
    "eu": eu.astype(np.int32), "ev": ev.astype(np.int32), "ecls": ecls.astype(np.uint8),
    "elen": elen.astype(np.float32), "ts": G["t_single"].astype(np.float32), "tc": G["t_convoy"].astype(np.float32),
    "adj_start": G["adj_start"].astype(np.int32), "adj": G["adj"].astype(np.int32),
    "geom_off": go.astype(np.int32), "gx": gx, "gy": gy, "gfrac": gfrac,
    "util": np.clip(np.round(util * 100), 0, 255).astype(np.uint8).reshape(-1),
}
meta = {"E": E, "N": N, "sections": {}}
buf = bytearray()
for k, a in sections.items():
    pad = (-len(buf)) % 8
    buf += b"\0" * pad
    meta["sections"][k] = {"offset": len(buf), "dtype": a.dtype.name, "length": int(a.size)}
    buf += a.tobytes()
(OUT / "graph.bin").write_bytes(bytes(buf))
json.dump(meta, open(OUT / "graph.json", "w"))
print(f"graph.bin {len(buf)/1e6:.1f} MB")

# swap stations
st = G["stations"]
conv_dock = np.bincount(S["path"][S["off"][:-1][S["CONV"] > 0] + S["A"][S["CONV"] > 0]] & 0x7FFFFFFF, minlength=2 * E)
dock_src = np.where(np.arange(2 * E) & 1, ev[np.arange(2 * E) >> 1], eu[np.arange(2 * E) >> 1])
dock_by_node = np.bincount(dock_src, weights=conv_dock, minlength=N)
stations = [{"lon": round(float(G["node_lon"][n]), 6), "lat": round(float(G["node_lat"][n]), 6),
             "n": int(dock_by_node[n] * SF)} for n in st]
json.dump(stations, open(OUT / "stations.json", "w"), separators=(",", ":"))

# ====================================================================== trips.bin(.gz)
order = np.argsort(S["dep"], kind="stable")
n = len(order)
dep = S["dep"][order].astype(np.uint32)
o_node = S["o_node"][order].astype(np.uint32)
off = S["off"]; path = S["path"]
lens = np.diff(off).astype(np.uint16)[order]
dur = np.minimum(np.ceil(S["TOT"][order]), 65535).astype(np.uint16)
A = np.where(S["CONV"][order] > 0, S["A"][order], 65535).astype(np.uint16)
B = np.where(S["CONV"][order] > 0, S["B"][order], 65535).astype(np.uint16)
slot_off = np.where(S["CONV"][order] > 0, np.clip(S["SLOT"][order] - dep, 0, 65535), 0).astype(np.uint16)
rank = S["RANK"][order].astype(np.uint8)
purpose = S["purpose"][order].astype(np.uint8)
zo_t = cells["zone"][S["o_cell"]][order].astype(np.int16); zd_t = cells["zone"][S["d_cell"]][order].astype(np.int16)
zo_t = np.where(zo_t < 0, 255, zo_t).astype(np.uint8); zd_t = np.where(zd_t < 0, 255, zd_t).astype(np.uint8)
conv_id = S["CONV"][order].astype(np.uint32)
csize = np.bincount(S["CONV"])[S["CONV"]]
csize = np.where(S["CONV"] > 0, csize, 0)[order].astype(np.uint8)
dist_m = np.minimum(S["trip_len"][order] / 10, 65535).astype(np.uint16)   # decametres

# choices: index of each half-edge in its source node's adjacency list
adj, adj_start = G["adj"], G["adj_start"]
hsrc = np.empty(2 * E, np.int32); hsrc[0::2] = eu; hsrc[1::2] = ev
hrank = np.zeros(2 * E, np.uint8)
hrank[adj] = (np.arange(2 * E) - adj_start[hsrc[adj]]).astype(np.uint8)
choices = np.empty(off[-1], np.uint8)
pos = 0
for i in order:
    seg_ = path[off[i]:off[i + 1]]
    choices[pos:pos + len(seg_)] = hrank[seg_]
    pos += len(seg_)
# sanity: re-walk a few paths from the choices
def walk(i_out, i_src):
    u = int(o_node[i_out]); s = int(np.sum(lens[:i_out], dtype=np.int64)) if False else None
rng = np.random.default_rng(1)
cum_lens = np.concatenate([[0], np.cumsum(lens.astype(np.int64))])
for k in rng.integers(0, n, 20):
    u = int(o_node[k]); good = True
    orig = path[off[order[k]]:off[order[k] + 1]]
    for step, c in enumerate(choices[cum_lens[k]:cum_lens[k + 1]]):
        h = int(adj[adj_start[u] + c]); assert h == int(orig[step]), (k, step)
        u = int(ev[h >> 1] if (h & 1) == 0 else eu[h >> 1])
print("choice encoding round-trip OK")

tsec = {"dep": dep, "o_node": o_node, "conv": conv_id, "nsteps": lens, "dur": dur, "a": A, "b": B, "slot_off": slot_off,
        "dist10": dist_m, "rank": rank, "purpose": purpose, "zo": zo_t, "zd": zd_t, "csize": csize, "choices": choices}
tmeta = {"n": int(n), "sections": {}}
buf = bytearray()
for k, a in tsec.items():
    pad = (-len(buf)) % 8
    buf += b"\0" * pad
    tmeta["sections"][k] = {"offset": len(buf), "dtype": a.dtype.name, "length": int(a.size)}
    buf += a.tobytes()
with gzip.open(OUT / "trips.bin.gz", "wb", compresslevel=6) as f:
    f.write(bytes(buf))
json.dump(tmeta, open(OUT / "trips.json", "w"))
# static hosts such as Cloudflare Pages cap single files at 25 MiB, so ship the gzip in 12 MB parts
for old in OUT.glob("trips.bin.gz.*"): old.unlink()
gz = (OUT / "trips.bin.gz").read_bytes()
PART = 12_000_000
for i in range(0, len(gz), PART):
    (OUT / f"trips.bin.gz.{i // PART:03d}").write_bytes(gz[i:i + PART])
(OUT / "trips.bin.gz").unlink()
print(f"trips.bin {len(buf)/1e6:.1f} MB raw -> {len(gz)/1e6:.1f} MB gz in parts")

# ====================================================================== basemap layers
def simp(g, tol): return shapely.simplify(g, tol, preserve_topology=True)
def gj(geom, props=None): return {"type": "Feature", "properties": props or {}, "geometry": json.loads(shapely.to_geojson(shapely.set_precision(geom, 1e-5)))}

water = [gj(simp(w["geom"], 0.00002)) for w in L["water"] if w["area"] > 5000]
json.dump({"type": "FeatureCollection", "features": water}, open(OUT / "water.geojson", "w"), separators=(",", ":"))
wl = [gj(simp(LineString(w["pts"]), 0.00003), {"k": w["kind"]}) for w in L["water_lines"]]
json.dump({"type": "FeatureCollection", "features": wl}, open(OUT / "waterways.geojson", "w"), separators=(",", ":"))
KIND = {"park": 0, "forest": 1, "grass": 2, "cemetery": 3, "allot": 4}
green = [gj(simp(g["geom"], 0.00004), {"k": KIND[g["kind"]]}) for g in L["green"] if g["area"] > 8000]
json.dump({"type": "FeatureCollection", "features": green}, open(OUT / "green.geojson", "w"), separators=(",", ":"))
rail = {}
for rl in L["rail_lines"]:
    rail.setdefault(rl["kind"], []).append(LineString(rl["pts"]))
rf = []
for k, ls in rail.items():
    m = shapely.simplify(shapely.MultiLineString(ls), 0.00002)
    rf.append(gj(m, {"k": k}))
json.dump({"type": "FeatureCollection", "features": rf}, open(OUT / "rail.geojson", "w"), separators=(",", ":"))
rs = [{"type": "Feature", "properties": {"k": s["kind"], "name": s["name"]},
       "geometry": {"type": "Point", "coordinates": [round(s["lon"], 5), round(s["lat"], 5)]}}
      for s in L["stations"] if s["kind"] in ("subway", "light_rail", "rail")]
json.dump({"type": "FeatureCollection", "features": rs}, open(OUT / "rail_stations.geojson", "w"), separators=(",", ":"))

# population blocks
ed = json.load(open(ROOT / "data/raw/stats/ed2023.json"))
bf = []
for f in ed["features"]:
    p = f["properties"]
    if (p["ew2023"] or 0) <= 0 and (p["flalle"] or 0) < 3000:
        continue
    g = simp(shape(f["geometry"]), 0.000015)
    bf.append(gj(g, {"d": int(round(p["ew_ha_2023"] or 0)), "p": int(p["ew2023"] or 0)}))
json.dump({"type": "FeatureCollection", "features": bf}, open(OUT / "blocks.geojson", "w"), separators=(",", ":"))
print("blocks", len(bf))
for fn in sorted(OUT.iterdir()):
    print(f"  {fn.name:24s} {fn.stat().st_size/1e6:7.2f} MB")
print("done", f"{time.time()-t0:.0f}s")

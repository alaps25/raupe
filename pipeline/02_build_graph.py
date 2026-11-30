"""
02 - Build the routable street graph from the OSM ways.

The graph keeps every existing street exactly as it is (the brief: "leave the current
street structure as is"). Streets are contracted to junction-to-junction links; every link is
usable in both directions because the modules are ~1.1 m wide and there are no cars.

Link classes and the network roles they play:
    corridor  motorway / trunk / primary / secondary   -> caterpillar convoys form here
    collector tertiary                                   -> single modules, medium speed
    local     unclassified / residential / living_st.   -> single modules, slow

Swap stations are picked on corridor junctions with >= STATION_SPACING between them.
"""
import pickle, json, time
from pathlib import Path
from collections import Counter

import numpy as np
import shapely
from shapely.geometry import shape
from shapely.ops import unary_union
from scipy.spatial import cKDTree
from pyproj import Transformer
import igraph as ig

ROOT = Path(__file__).resolve().parents[1]
PROC = ROOT / "data/processed"
t0 = time.time()

CLASS_MAP = {
    "living_street": 0, "residential": 1, "unclassified": 2, "tertiary": 3, "tertiary_link": 3,
    "secondary": 4, "secondary_link": 4, "primary": 5, "primary_link": 5,
    "trunk": 6, "trunk_link": 6, "motorway": 7, "motorway_link": 7,
}
CLASS_NAMES = ["living_street", "residential", "unclassified", "tertiary", "secondary", "primary", "trunk", "motorway"]
# km/h for a single module / for a module riding inside a convoy (green wave, no junction stops)
V_SINGLE = np.array([10, 20, 25, 30, 35, 40, 50, 60], dtype=np.float32)
V_CONVOY = np.array([10, 20, 25, 30, 45, 55, 65, 80], dtype=np.float32)
CORRIDOR_MIN_CLASS = 4          # secondary and above
JUNCTION_DELAY_S = 4.0          # single modules yield / negotiate at each junction
DEFAULT_LANES = {0: 1, 1: 2, 2: 2, 3: 2, 4: 2, 5: 2, 6: 4, 7: 6}   # total lanes (both directions)
STATION_SPACING = 1100.0        # metres between swap stations

roads = pickle.load(open(PROC / "osm_roads.pkl", "rb"))
bzr = json.load(open(ROOT / "data/raw/stats/bzr.json"))
berlin = unary_union([shape(f["geometry"]) for f in bzr["features"]]).buffer(0.0025)

to_utm = Transformer.from_crs(4326, 25833, always_xy=True)

# ---------------------------------------------------------------- 1. nodes & usage counts
use = Counter()
coord = {}
for w in roads:
    for ref, lon, lat in w["pts"]:
        use[ref] += 1
        coord[ref] = (lon, lat)
refs = np.array(list(coord.keys()), dtype=np.int64)
lonlat = np.array([coord[r] for r in refs])
inside = shapely.contains_xy(berlin, lonlat[:, 0], lonlat[:, 1])
inside_ref = dict(zip(refs.tolist(), inside.tolist()))
print(f"nodes {len(refs):,}, inside {inside.sum():,}  ({time.time()-t0:.0f}s)")

# ---------------------------------------------------------------- 2. split ways into links
links = []   # (ref_u, ref_v, [refs...], class, lanes)
for w in roads:
    cls = CLASS_MAP[w["hw"]]
    try:
        lanes = int(str(w["lanes"]).split(";")[0]) if w["lanes"] else None
    except ValueError:
        lanes = None
    if lanes is not None and w["oneway"] in ("yes", "true", "1", "-1"):
        lanes *= 2  # store as 'both directions' equivalent
    pts = [p[0] for p in w["pts"]]
    # contiguous runs inside the boundary
    run = []
    runs = []
    for r in pts:
        if inside_ref[r]:
            run.append(r)
        else:
            if len(run) >= 2: runs.append(run)
            run = []
    if len(run) >= 2: runs.append(run)
    for run in runs:
        cut = [0] + [i for i in range(1, len(run) - 1) if use[run[i]] > 1] + [len(run) - 1]
        for a, b in zip(cut[:-1], cut[1:]):
            seg = run[a:b + 1]
            if seg[0] == seg[-1]:
                continue  # self-loop
            links.append((seg[0], seg[-1], seg, cls, lanes))
print(f"links {len(links):,}  ({time.time()-t0:.0f}s)")

# ---------------------------------------------------------------- 3. largest connected component
used_refs = sorted({l[0] for l in links} | {l[1] for l in links})
idx = {r: i for i, r in enumerate(used_refs)}
g = ig.Graph(n=len(used_refs), edges=[(idx[l[0]], idx[l[1]]) for l in links])
comp = g.connected_components()
big = max(range(len(comp)), key=lambda i: len(comp[i]))
keep_nodes = set(comp[big])
links = [l for l in links if idx[l[0]] in keep_nodes]
used_refs = sorted({l[0] for l in links} | {l[1] for l in links})
idx = {r: i for i, r in enumerate(used_refs)}
N = len(used_refs)
E = len(links)
print(f"largest component: nodes {N:,}, links {E:,}  ({time.time()-t0:.0f}s)")

node_lon = np.array([coord[r][0] for r in used_refs])
node_lat = np.array([coord[r][1] for r in used_refs])
node_x, node_y = to_utm.transform(node_lon, node_lat)

# ---------------------------------------------------------------- 4. edge arrays + geometry (CSR, microdegrees)
eu = np.zeros(E, np.int32); ev = np.zeros(E, np.int32)
ecls = np.zeros(E, np.uint8); elen = np.zeros(E, np.float32); elanes = np.zeros(E, np.uint8)
geom_off = np.zeros(E + 1, np.int64)
gx, gy = [], []
all_refs_pts = {}
for i, (ru, rv, seg, cls, lanes) in enumerate(links):
    eu[i], ev[i], ecls[i] = idx[ru], idx[rv], cls
    elanes[i] = lanes if lanes else DEFAULT_LANES[cls]
    lon = np.fromiter((coord[r][0] for r in seg), float, len(seg))
    lat = np.fromiter((coord[r][1] for r in seg), float, len(seg))
    gx.append(lon); gy.append(lat)
    geom_off[i + 1] = geom_off[i] + len(seg)
gx = np.concatenate(gx); gy = np.concatenate(gy)
px, py = to_utm.transform(gx, gy)
seg_len = np.hypot(np.diff(px), np.diff(py))
cum = np.concatenate([[0], np.cumsum(seg_len)])
# length of each link = cum[end-1] - cum[start]
elen = (cum[geom_off[1:] - 1] - cum[geom_off[:-1]]).astype(np.float32)
elen = np.maximum(elen, 1.0)
print(f"total street length: {elen.sum()/1000:,.0f} km   points {len(gx):,}")
for c in range(8):
    m = ecls == c
    print(f"  {CLASS_NAMES[c]:14s} {m.sum():7,d} links  {elen[m].sum()/1000:8,.0f} km")

# ---------------------------------------------------------------- 5. times & routing cost
vs = V_SINGLE[ecls] / 3.6
vc = V_CONVOY[ecls] / 3.6
t_single = (elen / vs + JUNCTION_DELAY_S).astype(np.float32)
t_convoy = (elen / vc).astype(np.float32)
is_corr = ecls >= CORRIDOR_MIN_CLASS
# routing cost: modules prefer arterials (convoys + green wave), mild preference
route_cost = np.where(is_corr, t_convoy * 1.05 + 1.0, t_single).astype(np.float32)

# ---------------------------------------------------------------- 6. adjacency (CSR over half-edges)
# half-edge h = 2*e + d ; d=0: u->v, d=1: v->u
src = np.empty(2 * E, np.int32); dst = np.empty(2 * E, np.int32)
src[0::2], dst[0::2] = eu, ev
src[1::2], dst[1::2] = ev, eu
order = np.argsort(src, kind="stable")
adj = order.astype(np.int32)                 # half-edge ids sorted by source node
adj_start = np.zeros(N + 1, np.int32)
np.add.at(adj_start, src + 1, 1)
adj_start = np.cumsum(adj_start).astype(np.int32)
deg = np.diff(adj_start)
print("degree distribution:", dict(zip(*np.unique(np.minimum(deg, 6), return_counts=True))))

# ---------------------------------------------------------------- 7. swap stations on corridors
corr_deg = np.zeros(N, np.int32)
np.add.at(corr_deg, eu[is_corr], 1)
np.add.at(corr_deg, ev[is_corr], 1)
cand = np.where((corr_deg >= 2) & (deg >= 3))[0]
# priority: more corridor links first, then higher total degree
prio = corr_deg[cand] * 10 + deg[cand]
cand = cand[np.argsort(-prio, kind="stable")]
pts = np.column_stack([node_x, node_y])
chosen = []
tree_pts = []
from scipy.spatial import cKDTree
placed = np.zeros((0, 2))
grid = {}
cell = STATION_SPACING
def key(x, y): return (int(x // cell), int(y // cell))
for n in cand:
    x, y = node_x[n], node_y[n]
    kx, ky = key(x, y)
    ok = True
    for dx in (-1, 0, 1):
        for dy in (-1, 0, 1):
            for m in grid.get((kx + dx, ky + dy), ()):
                if (node_x[m] - x) ** 2 + (node_y[m] - y) ** 2 < STATION_SPACING ** 2:
                    ok = False; break
            if not ok: break
        if not ok: break
    if ok:
        chosen.append(int(n))
        grid.setdefault((kx, ky), []).append(int(n))
stations = np.array(chosen, np.int32)
print(f"swap stations: {len(stations)}  (spacing >= {STATION_SPACING:.0f} m)")
is_station = np.zeros(N, bool); is_station[stations] = True

np.savez_compressed(
    PROC / "graph.npz",
    N=N, E=E, refs=np.array(used_refs, np.int64),
    node_lon=node_lon, node_lat=node_lat, node_x=node_x, node_y=node_y,
    eu=eu, ev=ev, ecls=ecls, elen=elen, elanes=elanes,
    geom_off=geom_off, gx=gx, gy=gy,
    t_single=t_single, t_convoy=t_convoy, route_cost=route_cost,
    adj=adj, adj_start=adj_start, stations=stations,
)
print("saved", f"{time.time()-t0:.0f}s")

"""
03 - Neighbourhood statistics + demand cells.

Zones   = the 143 official Bezirksregionen (LOR 2021) of Berlin, 12 Bezirke.
Cells   = 500 m grid; every cell carries population, a jobs proxy, a leisure/shopping
          attraction proxy, an education proxy and small pools of street nodes where trips
          start and end.
"""
import json, pickle, time
from pathlib import Path
import numpy as np
import shapely
from shapely.geometry import shape
from shapely import STRtree
from scipy.spatial import cKDTree
from pyproj import Transformer

ROOT = Path(__file__).resolve().parents[1]
PROC = ROOT / "data/processed"
RNG = np.random.default_rng(7)
t0 = time.time()
to_utm = Transformer.from_crs(4326, 25833, always_xy=True)

G = np.load(PROC / "graph.npz")
node_x, node_y, node_lon, node_lat = G["node_x"], G["node_y"], G["node_lon"], G["node_lat"]
eu, ev, ecls, elen = G["eu"], G["ev"], G["ecls"], G["elen"]
N = int(G["N"])

# ---------------------------------------------------------------- zones
bzr = json.load(open(ROOT / "data/raw/stats/bzr.json"))
zones = []
for f in bzr["features"]:
    p = f["properties"]
    g = shape(f["geometry"])
    gu = shapely.transform(g, lambda c: np.column_stack(to_utm.transform(c[:, 0], c[:, 1])))
    zones.append({
        "id": p["bzr_id"], "name": p["bzr_name"], "bezirk": p["bez"].split(" - ")[1] if " - " in p["bez"] else p["bez"],
        "bez_id": p["bez"].split(" - ")[0], "geom": g, "utm": gu, "area_km2": gu.area / 1e6,
    })
zones.sort(key=lambda z: z["id"])
Z = len(zones)
zone_tree_utm = STRtree([z["utm"] for z in zones])
zone_tree_ll = STRtree([z["geom"] for z in zones])
print("zones", Z)

def zone_of_points(lon, lat):
    pts = shapely.points(lon, lat)
    ix = zone_tree_ll.query(pts, predicate="within")  # [2, k]: (point idx, zone idx)
    out = np.full(len(lon), -1, np.int32)
    out[ix[0]] = ix[1]
    return out

# ---------------------------------------------------------------- population blocks (Umweltatlas 06.06, 2023)
ed = json.load(open(ROOT / "data/raw/stats/ed2023.json"))
b_pop, b_u18, b_65, b_lon, b_lat = [], [], [], [], []
for f in ed["features"]:
    p = f["properties"]
    g = shape(f["geometry"])
    c = g.representative_point()
    b_lon.append(c.x); b_lat.append(c.y)
    b_pop.append(p["ew2023"] or 0)
    b_u18.append((p["alter_u6"] or 0) + (p["alter_6_u10"] or 0) + (p["alter_10_u18"] or 0))
    b_65.append((p["alter_65_u70"] or 0) + (p["alter_70_u75"] or 0) + (p["alter75_u80"] or 0) + (p["alter_80plus"] or 0))
b_pop = np.array(b_pop, float); b_u18 = np.array(b_u18, float); b_65 = np.array(b_65, float)
b_lon = np.array(b_lon); b_lat = np.array(b_lat)
b_x, b_y = to_utm.transform(b_lon, b_lat)
b_zone = zone_of_points(b_lon, b_lat)
print(f"population in blocks: {b_pop.sum():,.0f}  (unassigned {b_pop[b_zone<0].sum():,.0f})")

# ---------------------------------------------------------------- OSM layers -> attraction weights
L = pickle.load(open(PROC / "osm_layers.pkl", "rb"))
JOB_W = {"office": 6, "shop": 3, "restaurant": 3, "cafe": 2.5, "bar": 2.5, "pub": 2.5, "fast_food": 3, "biergarten": 2,
         "nightclub": 6, "school": 25, "kindergarten": 8, "university": 120, "college": 60, "hospital": 400,
         "clinic": 20, "doctors": 5, "dentist": 4, "pharmacy": 5, "townhall": 80, "courthouse": 80, "police": 30,
         "bank": 6, "post_office": 4, "library": 8, "cinema": 12, "theatre": 20, "arts_centre": 12, "marketplace": 15,
         "social_facility": 8, "community_centre": 5, "fitness_centre": 4, "swimming_pool": 8,
         "tourism": 10, "leisure": 4, "healthcare": 6}
LEIS_W = {"shop": 3, "restaurant": 3, "cafe": 3, "bar": 4, "pub": 4, "fast_food": 2, "biergarten": 4, "nightclub": 10,
          "cinema": 12, "theatre": 12, "arts_centre": 8, "marketplace": 12, "library": 4, "tourism": 8,
          "leisure": 5, "fitness_centre": 4, "swimming_pool": 8, "university": 8, "community_centre": 3}
EDU_W = {"school": 450, "kindergarten": 70, "university": 3000, "college": 1500}
LU_JOB_HA = {"commercial": 60, "retail": 45, "industrial": 25, "education": 30, "institutional": 40, "railway": 4, "residential": 3}
LU_LEIS_HA = {"retail": 6, "commercial": 2}

p_lon = np.array([p["lon"] for p in L["pois"]]); p_lat = np.array([p["lat"] for p in L["pois"]])
p_cat = [p["cat"] for p in L["pois"]]
p_job = np.array([JOB_W.get(c, 0) for c in p_cat], float)
p_leis = np.array([LEIS_W.get(c, 0) for c in p_cat], float)
p_edu = np.array([EDU_W.get(c, 0) for c in p_cat], float)
# stations are transfer hubs (people go there, work there)
s_lon = np.array([s["lon"] for s in L["stations"]]); s_lat = np.array([s["lat"] for s in L["stations"]])
lu_lon = np.array([l["lon"] for l in L["landuse"]]); lu_lat = np.array([l["lat"] for l in L["landuse"]])
_in = zone_of_points(lu_lon, lu_lat) >= 0
lu_lon, lu_lat = lu_lon[_in], lu_lat[_in]
lu_ha = np.array([l["area"] for l in L["landuse"]])[_in] / 1e4
lu_kind = [l["kind"] for l, k in zip(L["landuse"], _in) if k]
lu_job = np.array([LU_JOB_HA.get(k, 0) for k in lu_kind]) * lu_ha
lu_leis = np.array([LU_LEIS_HA.get(k, 0) for k in lu_kind]) * lu_ha
# parks: leisure attractor
parks = [g for g in L["green"] if g["kind"] in ("park", "forest")]
pk_pts = [g["geom"].representative_point() for g in parks]
pk_lon = np.array([p.x for p in pk_pts]); pk_lat = np.array([p.y for p in pk_pts])
pk_leis = np.array([g["area"] / 1e4 * (1.2 if g["kind"] == "park" else 0.4) for g in parks])
_in = zone_of_points(pk_lon, pk_lat) >= 0
pk_lon, pk_lat, pk_leis = pk_lon[_in], pk_lat[_in], pk_leis[_in]

# scale jobs to Berlin's order of magnitude (~2.0 M workplaces) - the *distribution* is what we model
JOBS_TOTAL = 2.0e6
all_job = p_job.sum() + lu_job.sum()
job_scale = JOBS_TOTAL / all_job
print(f"job proxy raw {all_job:,.0f} -> scale {job_scale:.2f}")

# ---------------------------------------------------------------- 500 m cells
CELL = 500.0
x0, y0 = node_x.min() - 1, node_y.min() - 1
def cell_of(x, y, nx):
    cx = ((np.asarray(x) - x0) // CELL).astype(np.int64)
    cy = ((np.asarray(y) - y0) // CELL).astype(np.int64)
    return cx, cy
nx = int((node_x.max() - x0) // CELL) + 2
ny = int((node_y.max() - y0) // CELL) + 2
def cid(x, y):
    cx, cy = cell_of(x, y, nx)
    bad = (cx < 0) | (cy < 0) | (cx >= nx) | (cy >= ny)
    out = cy * nx + cx
    out[bad] = -1
    return out

# aggregate by cell
n_cells = nx * ny
def agg(x, y, w):
    c = cid(x, y)
    m = c >= 0
    return np.bincount(c[m], weights=np.asarray(w, float)[m], minlength=n_cells)
p_x, p_y = to_utm.transform(p_lon, p_lat)
lu_x, lu_y = to_utm.transform(lu_lon, lu_lat)
pk_x, pk_y = to_utm.transform(pk_lon, pk_lat)
s_x, s_y = to_utm.transform(s_lon, s_lat)

cell_pop = agg(b_x, b_y, b_pop)
cell_u18 = agg(b_x, b_y, b_u18)
cell_65 = agg(b_x, b_y, b_65)
cell_jobs = (agg(p_x, p_y, p_job) + agg(lu_x, lu_y, lu_job) + agg(s_x, s_y, np.full(len(s_x), 25.0))) * job_scale
cell_leis = agg(p_x, p_y, p_leis) + agg(lu_x, lu_y, lu_leis) + agg(pk_x, pk_y, pk_leis) + agg(s_x, s_y, np.full(len(s_x), 12.0))
cell_edu = agg(p_x, p_y, p_edu)

# nodes eligible as trip ends (not motorway-only, not dead-end stubs)
non_mw = np.zeros(N, bool)
np.logical_or.at(non_mw, eu[ecls < 7], True); np.logical_or.at(non_mw, ev[ecls < 7], True)
deg = np.diff(G["adj_start"])
elig = np.where(non_mw & (deg >= 2))[0]
ktree = cKDTree(np.column_stack([node_x[elig], node_y[elig]]))
node_cell = cid(node_x, node_y)

def nearest_nodes(x, y):
    d, i = ktree.query(np.column_stack([x, y]), k=1)
    return elig[i], d

K = 6
active = np.where((cell_pop > 0) | (cell_jobs > 0) | (cell_leis > 0) | (cell_edu > 0))[0]
print("active cells:", len(active))

# per-cell point sets (indices into the point arrays), for node pools
def group_by_cell(cells):
    order = np.argsort(cells, kind="stable")
    order = order[cells[order] >= 0]
    sc = cells[order]
    uniq, start = np.unique(sc, return_index=True)
    end = np.append(start[1:], len(sc))
    return {int(c): order[s:e] for c, s, e in zip(uniq, start, end)}

b_cell = cid(b_x, b_y)
bn, bd = nearest_nodes(b_x, b_y)
blocks_by_cell = group_by_cell(b_cell)
# destination points: pois + landuse centroids + parks + stations, with a combined weight
d_x = np.concatenate([p_x, lu_x, pk_x, s_x]); d_y = np.concatenate([p_y, lu_y, pk_y, s_y])
d_w = np.concatenate([p_job * job_scale + p_leis + p_edu * 0.05, lu_job * job_scale + lu_leis, pk_leis, np.full(len(s_x), 30.0)])
dn, dd = nearest_nodes(d_x, d_y)
d_cell = cid(d_x, d_y)
dest_by_cell = group_by_cell(d_cell)
nodes_by_cell = group_by_cell(node_cell)

def sample_pool(idx, w, nodes, k):
    if len(idx) == 0:
        return None
    w = np.asarray(w, float)
    if w.sum() <= 0:
        w = np.ones(len(idx))
    pick = RNG.choice(len(idx), size=k, p=w / w.sum())
    return nodes[idx[pick]]

o_pool = np.zeros((len(active), K), np.int32)
d_pool = np.zeros((len(active), K), np.int32)
for ai, c in enumerate(active):
    c = int(c)
    # origin pool: nodes near population blocks
    if c in blocks_by_cell and cell_pop[c] > 0:
        idx = blocks_by_cell[c]
        o = sample_pool(idx, b_pop[idx] + 1e-3, bn, K)
    else:
        o = None
    # destination pool: nodes near attractors
    if c in dest_by_cell:
        idx = dest_by_cell[c]
        d = sample_pool(idx, d_w[idx] + 1e-3, dn, K)
    else:
        d = None
    if o is None and d is None:
        # fall back to any node in the cell, else nearest eligible node to the cell centre
        if c in nodes_by_cell:
            nn = nodes_by_cell[c]
            o = d = nn[RNG.integers(0, len(nn), K)]
        else:
            cx, cy = c % nx, c // nx
            o = d = np.full(K, nearest_nodes([x0 + (cx + .5) * CELL], [y0 + (cy + .5) * CELL])[0][0])
    o_pool[ai] = o if o is not None else d
    d_pool[ai] = d if d is not None else o

cx_c = x0 + (active % nx + 0.5) * CELL
cy_c = y0 + (active // nx + 0.5) * CELL
c_lon, c_lat = Transformer.from_crs(25833, 4326, always_xy=True).transform(cx_c, cy_c)
c_zone = zone_of_points(np.array(c_lon), np.array(c_lat))

cells = {
    "id": active, "x": cx_c, "y": cy_c, "lon": np.array(c_lon), "lat": np.array(c_lat), "zone": c_zone,
    "pop": cell_pop[active], "u18": cell_u18[active], "o65": cell_65[active],
    "jobs": cell_jobs[active], "leis": cell_leis[active], "edu": cell_edu[active],
    "o_pool": o_pool, "d_pool": d_pool,
}
print(f"cells: pop {cells['pop'].sum():,.0f} jobs {cells['jobs'].sum():,.0f} leis {cells['leis'].sum():,.0f} edu {cells['edu'].sum():,.0f}")

# ---------------------------------------------------------------- zone statistics
zs = []
z_pop = np.bincount(b_zone[b_zone >= 0], weights=b_pop[b_zone >= 0], minlength=Z)
z_u18 = np.bincount(b_zone[b_zone >= 0], weights=b_u18[b_zone >= 0], minlength=Z)
z_65 = np.bincount(b_zone[b_zone >= 0], weights=b_65[b_zone >= 0], minlength=Z)

# jobs / leisure per zone via cells
def zsum(v):
    m = c_zone >= 0
    return np.bincount(c_zone[m], weights=v[m], minlength=Z)
z_jobs = zsum(cells["jobs"]); z_leis = zsum(cells["leis"]); z_edu = zsum(cells["edu"])

# street km per zone, by class, using link midpoints
geom_off, gx, gy = G["geom_off"], G["gx"], G["gy"]
mid_idx = (geom_off[:-1] + geom_off[1:] - 1) // 2
m_lon, m_lat = gx[mid_idx], gy[mid_idx]
e_zone = zone_of_points(m_lon, m_lat)
street_km = np.zeros(Z); corr_km = np.zeros(Z); local_km = np.zeros(Z)
for z in range(Z):
    sel = e_zone == z
    street_km[z] = elen[sel].sum() / 1000
    corr_km[z] = elen[sel & (ecls >= 4)].sum() / 1000
    local_km[z] = elen[sel & (ecls <= 2)].sum() / 1000

# stations per zone
sn = G["stations"]
st_zone = zone_of_points(node_lon[sn], node_lat[sn])
z_stations = np.bincount(st_zone[st_zone >= 0], minlength=Z)

# rail stations (S/U/Tram) per zone
rail_st = [s for s in L["stations"] if s["kind"] in ("subway", "light_rail", "rail")]
rs_zone = zone_of_points(np.array([s["lon"] for s in rail_st]), np.array([s["lat"] for s in rail_st]))
z_rail = np.bincount(rs_zone[rs_zone >= 0], minlength=Z)

# green + water share (intersection area in UTM)
def cover(geoms_ll):
    out = np.zeros(Z)
    for g in geoms_ll:
        gu = shapely.transform(g, lambda c: np.column_stack(to_utm.transform(c[:, 0], c[:, 1])))
        gu = shapely.make_valid(gu)
        for zi in zone_tree_utm.query(gu, predicate="intersects"):
            out[zi] += gu.intersection(zones[zi]["utm"]).area
    return out / 1e6
z_green = cover([g["geom"] for g in L["green"] if g["kind"] in ("park", "forest", "grass")])
z_water = cover([g["geom"] for g in L["water"]])

# parking proxy: Berlin has ~1.2 M registered cars (KBA 2023) -> distribute by population
CARS_BERLIN = 1_200_000
for z in range(Z):
    zz = zones[z]
    zs.append({
        "idx": z, "id": zz["id"], "name": zz["name"], "bezirk": zz["bezirk"],
        "area_km2": round(zz["area_km2"], 3), "pop": int(z_pop[z]),
        "density": round(z_pop[z] / zz["area_km2"], 0) if zz["area_km2"] else 0,
        "u18": int(z_u18[z]), "o65": int(z_65[z]), "jobs": int(z_jobs[z]), "leis": round(float(z_leis[z]), 1),
        "edu": int(z_edu[z]), "street_km": round(float(street_km[z]), 2), "corridor_km": round(float(corr_km[z]), 2),
        "local_km": round(float(local_km[z]), 2), "stations": int(z_stations[z]), "rail_stops": int(z_rail[z]),
        "green_share": round(float(z_green[z] / zz["area_km2"]), 3), "water_share": round(float(z_water[z] / zz["area_km2"]), 3),
        "cars_est": int(CARS_BERLIN * z_pop[z] / z_pop.sum()),
    })

pickle.dump({"cells": cells, "zones": zs, "nx": nx, "x0": x0, "y0": y0},
            open(PROC / "zones_cells.pkl", "wb"))
# zone polygons for the site (simplified, lon/lat)
feats = []
for z, zz in zip(zs, zones):
    g = shapely.simplify(zz["geom"], 0.00004)
    feats.append({"type": "Feature", "id": z["idx"],
                  "properties": {k: z[k] for k in ("idx", "id", "name", "bezirk")},
                  "geometry": json.loads(shapely.to_geojson(shapely.set_precision(g, 1e-5)))})
json.dump({"type": "FeatureCollection", "features": feats}, open(PROC / "zones.geojson", "w"))
tot = sum(z["pop"] for z in zs)
print(f"total population {tot:,}; densest zones:")
for z in sorted(zs, key=lambda z: -z["density"])[:5]:
    print(f"   {z['name']:28s} {z['density']:8,.0f} /km2")
print("done", f"{time.time()-t0:.0f}s")

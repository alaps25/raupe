"""
04 - Synthetic day of module trips for Berlin, routed on the real street graph.

A doubly-constrained-ish gravity model per trip purpose:
    origins  ~ origin weight of a 500 m cell
    dest     ~ destination weight of the target cell * exp(-distance / lambda_purpose)
    time     ~ hourly profile of the purpose (smoothed to 15 min)
The model is deliberately simple and fully transparent - it is an art-project plausibility model,
not a calibrated transport model.

A sampled trip stands for SF real module trips (SF = 4): drawing all ~2.9 M trips a day would be a
slideshow, drawing 1 in 4 keeps the density of the city's rhythm while staying smooth.
"""
import pickle, time, sys
from pathlib import Path
import multiprocessing as mp
import numpy as np
import igraph as ig

ROOT = Path(__file__).resolve().parents[1]
PROC = ROOT / "data/processed"
RNG = np.random.default_rng(2026)
t0 = time.time()

# ------------------------------------------------------------------ parameters (all documented in docs/)
SF = 4                          # sample factor: 1 simulated trip = SF real module trips
OCCUPANCY = 1.3                 # persons per module trip (same order as Berlin car occupancy)
TRIPS_PER_PERSON = 3.2          # Berlin SrV ~3.1-3.4 trips/person/day
MODULE_SHARE = 0.30             # share of all trips taken by modules (former car ~26% + part of bus)
MIN_TRIP_M = 600                # shorter trips are walked / cycled

G = np.load(PROC / "graph.npz")
ZC = pickle.load(open(PROC / "zones_cells.pkl", "rb"))
cells = ZC["cells"]
N, E = int(G["N"]), int(G["E"])
eu, ev, elen, route_cost = G["eu"], G["ev"], G["elen"], G["route_cost"]

POP = cells["pop"].sum()
N_FULL = POP * TRIPS_PER_PERSON * MODULE_SHARE / OCCUPANCY
print(f"full-scale module trips/day ~ {N_FULL:,.0f}; sampled at 1:{SF} -> {N_FULL/SF:,.0f}")

# ------------------------------------------------------------------ purposes
def prof(vals):
    v = np.array(vals, float)
    return v / v.sum()

# hour-of-day profiles (typical weekday)
P_COMMUTE_OUT = prof([.2,.1,.1,.2,.8,2.5,6,9.5,8,3.5,1.8,1.5,1.5,1.2,1.2,1.0,.8,.6,.4,.3,.2,.2,.2,.2])
P_COMMUTE_BACK = prof([.3,.2,.1,.1,.1,.2,.4,.8,1.2,1.5,2,3,4,4.5,5,6.5,9,10,7,4,2.5,1.5,1,.6])
P_SCHOOL_OUT = prof([0,0,0,0,.2,1.5,6,11,5,1,.5,.4,.4,.3,.2,.2,.1,.1,.1,0,0,0,0,0])
P_SCHOOL_BACK = prof([0,0,0,0,0,0,.1,.2,.4,.6,1,2,4,7,8,6,4,2,1,.5,.3,.1,0,0])
P_ERRAND_OUT = prof([.05,0,0,0,.1,.4,1,2,4,6,7,6,5,5,6,7,6,4,2,1,.5,.2,.1,.05])
P_ERRAND_BACK = prof([.05,0,0,0,.05,.2,.6,1.2,2.5,4,5.5,6,5.5,5,5.5,6.5,7,5.5,3.5,2,1,.5,.2,.1])
P_LEIS_OUT = prof([.5,.3,.2,.1,.1,.1,.2,.4,.8,1.2,1.8,2.2,2.5,2.5,2.5,3,3.5,4.5,5.5,5.5,4.5,3.5,2.5,1.2])
P_LEIS_BACK = prof([3,2.5,1.5,.6,.2,.1,.1,.2,.3,.5,.8,1,1.3,1.6,1.8,2,2.4,3,3.5,4,4.5,5,5.5,4.5])
P_BUSINESS = prof([.1,.05,.05,.05,.1,.3,.8,2,4.5,7,8,7.5,6,7,8,7,5,3,1.5,.8,.4,.3,.2,.1])

pop, u18, o65 = cells["pop"], cells["u18"], cells["o65"]
workers = np.maximum(pop - u18 - o65, 0) + 1e-3
jobs, leis, edu = cells["jobs"] + 1e-3, cells["leis"] + 1e-3, cells["edu"] + 1e-3
kids = u18 + 1e-3
popw = pop + 1e-3
leis_d = leis / leis.sum() * 0.8 + jobs / jobs.sum() * 0.2   # errands also touch workplaces

PURPOSES = [
    # name,           share, O weight,  D weight,  lambda_km, profile
    ("commute_out",  0.18, workers, jobs,  7.0, P_COMMUTE_OUT),
    ("commute_back", 0.18, jobs,    workers, 7.0, P_COMMUTE_BACK),
    ("school_out",   0.05, kids,    edu,   2.5, P_SCHOOL_OUT),
    ("school_back",  0.05, edu,     kids,  2.5, P_SCHOOL_BACK),
    ("errand_out",   0.10, popw,    leis_d, 2.8, P_ERRAND_OUT),
    ("errand_back",  0.10, leis_d,  popw,  2.8, P_ERRAND_BACK),
    ("leisure_out",  0.10, popw,    leis,  5.0, P_LEIS_OUT),
    ("leisure_back", 0.10, leis,    popw,  5.0, P_LEIS_BACK),
    ("business",     0.14, jobs,    jobs,  5.0, P_BUSINESS),
]
assert abs(sum(p[1] for p in PURPOSES) - 1) < 1e-9
PURPOSE_NAMES = [p[0] for p in PURPOSES]

# 15-minute smoothed departure density from an hourly profile
def smooth_density(p24):
    centers = np.arange(24) + 0.5
    q = (np.arange(96) + 0.5) / 4.0
    d = np.interp(q, np.concatenate([[-0.5], centers, [24.5]]), np.concatenate([[p24[-1]], p24, [p24[0]]]))
    return d / d.sum()

# ------------------------------------------------------------------ distances between cells
cx, cy = cells["x"], cells["y"]
n_c = len(cx)
D = np.hypot(cx[:, None] - cx[None, :], cy[:, None] - cy[None, :]) * 1.3 / 1000.0   # km, circuity 1.3
np.fill_diagonal(D, 0)

# ------------------------------------------------------------------ sample trips
trip = {k: [] for k in ("dep", "o_cell", "d_cell", "o_node", "d_node", "purpose")}
for pi, (name, share, ow, dw, lam, profile) in enumerate(PURPOSES):
    n = int(round(N_FULL * share / SF))
    o_counts = RNG.multinomial(n, ow / ow.sum())
    f = np.exp(-D / lam)
    f[D < MIN_TRIP_M / 1000] = 0
    f[D > 40] = 0
    W = (f * dw[None, :]).astype(np.float64)
    cum = np.cumsum(W, axis=1)
    rows = cum[:, -1]
    oc, dc = [], []
    for i in np.nonzero(o_counts)[0]:
        if rows[i] <= 0:
            continue
        u = RNG.random(o_counts[i]) * rows[i]
        j = np.minimum(np.searchsorted(cum[i], u), n_c - 1)
        oc.append(np.full(len(j), i)); dc.append(j)
    oc = np.concatenate(oc); dc = np.concatenate(dc)
    m = len(oc)
    dens = smooth_density(profile)
    b = RNG.choice(96, size=m, p=dens)
    dep = ((b + RNG.random(m)) * 900).astype(np.int32)
    K = cells["o_pool"].shape[1]
    o_node = cells["o_pool"][oc, RNG.integers(0, K, m)]
    d_node = cells["d_pool"][dc, RNG.integers(0, K, m)]
    trip["dep"].append(dep); trip["o_cell"].append(oc); trip["d_cell"].append(dc)
    trip["o_node"].append(o_node); trip["d_node"].append(d_node)
    trip["purpose"].append(np.full(m, pi, np.int8))
    print(f"  {name:13s} {m:7,d} trips   mean crow-fly {D[oc, dc].mean()/1.3:5.2f} km")
for k in trip:
    trip[k] = np.concatenate(trip[k])
ok = trip["o_node"] != trip["d_node"]
for k in trip:
    trip[k] = trip[k][ok]
order = np.argsort(trip["dep"], kind="stable")
for k in trip:
    trip[k] = trip[k][order]
T = len(trip["dep"])
print(f"sampled trips: {T:,}  ({time.time()-t0:.0f}s)")

# ------------------------------------------------------------------ routing
g = ig.Graph(n=N, edges=list(zip(eu.tolist(), ev.tolist())))
w = route_cost.astype(float).tolist()
# half-edge lookup: (src,dst) -> cheapest half-edge
src = np.empty(2 * E, np.int64); dst = np.empty(2 * E, np.int64)
src[0::2], dst[0::2] = eu, ev
src[1::2], dst[1::2] = ev, eu
hkey = src * N + dst
hcost = np.repeat(route_cost, 2)
ordr = np.lexsort((hcost, hkey))
hkey_s = hkey[ordr]
first = np.concatenate([[True], hkey_s[1:] != hkey_s[:-1]])
ukeys = hkey_s[first]
uh = ordr[first].astype(np.int32)

o_nodes, d_nodes = trip["o_node"], trip["d_node"]
by_o = np.argsort(o_nodes, kind="stable")
bounds = np.flatnonzero(np.diff(o_nodes[by_o])) + 1
groups = np.split(by_o, bounds)
print(f"routing {len(groups):,} origin nodes ...")

def route_chunk(chunk):
    out = []
    for idxs in chunk:
        o = int(o_nodes[idxs[0]])
        targets = [int(x) for x in d_nodes[idxs]]
        uniq = sorted(set(targets))
        paths = g.get_shortest_paths(o, to=uniq, weights=w, output="vpath")
        pmap = dict(zip(uniq, paths))
        for ti, tgt in zip(idxs, targets):
            vp = np.asarray(pmap[tgt], np.int64)
            if len(vp) < 2:
                out.append((int(ti), np.zeros(0, np.int32))); continue
            keys = vp[:-1] * N + vp[1:]
            pos = np.searchsorted(ukeys, keys)
            out.append((int(ti), uh[pos]))
    return out

def run():
    n_chunks = 400
    chunks = [groups[i::n_chunks] for i in range(n_chunks)]
    ctx = mp.get_context("fork")
    res = [None] * T
    with ctx.Pool(max(2, mp.cpu_count() - 1)) as pool:
        done = 0
        for part in pool.imap_unordered(route_chunk, chunks):
            for ti, hs in part:
                res[ti] = hs
            done += 1
            if done % 50 == 0:
                print(f"   {done}/{n_chunks} chunks  ({time.time()-t0:.0f}s)", flush=True)
    return res

if __name__ == "__main__":
    res = run()
    lens = np.array([len(r) for r in res])
    path_off = np.concatenate([[0], np.cumsum(lens)]).astype(np.int64)
    path_hs = np.concatenate(res).astype(np.int32)
    # path length in metres
    e_of = path_hs >> 1
    lengths = np.add.reduceat(elen[e_of].astype(np.float64), path_off[:-1][lens > 0]) if lens.min() > 0 else None
    trip_len = np.zeros(T)
    nz = lens > 0
    trip_len[nz] = np.add.reduceat(elen[e_of].astype(np.float64), path_off[:-1][nz])
    keep = trip_len >= MIN_TRIP_M
    print(f"routed {T:,} trips; mean length {trip_len[nz].mean()/1000:.2f} km; "
          f"kept {keep.sum():,} (>= {MIN_TRIP_M} m)")
    np.savez(PROC / "trips_raw.npz",
             dep=trip["dep"], o_cell=trip["o_cell"], d_cell=trip["d_cell"], o_node=trip["o_node"],
             d_node=trip["d_node"], purpose=trip["purpose"], path_off=path_off, path_hs=path_hs,
             trip_len=trip_len, keep=keep, SF=SF, purpose_names=np.array(PURPOSE_NAMES))
    print("saved", f"{time.time()-t0:.0f}s")

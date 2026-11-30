"""
05 - The caterpillar logic.

For every trip:
  1. Find the arterial ("corridor") run of its route that is worth riding in a convoy and the first
     swap station on it  ->  the DOCK.
  2. The module drives alone (local speed) to the dock and waits at the dock until its caterpillar departs (full, or 120 s after the first module arrived).
  3. Modules leaving the same dock in the same departure batch on the same first link form a CATERPILLAR.
     They share the road as long as their routes overlap (>= MIN_SHARED m); modules whose routes
     diverge first sit at the tail and peel off - 'blocks swap through the city blocks'.
  4. After the shared stretch every module continues alone to its destination.

Then every trip is replayed with exact timings to get hourly link flows, module-hours per zone,
waiting times, convoy statistics and the city-wide pulse of the day.
"""
import os, pickle, json, time
from pathlib import Path
import multiprocessing as mp
import numpy as np
import shapely
from shapely import STRtree
from shapely.geometry import shape

ROOT = Path(__file__).resolve().parents[1]
PROC = ROOT / "data/processed"
t0 = time.time()

MIN_RUN = 900.0          # m of arterial needed after the dock to bother with a convoy
MIN_SHARED = 500.0       # m two modules must share to be coupled
SF_ASSUMED = 4           # the sample is 1:4, so 5 sampled modules stand for 20 real ones
MAX_CONVOY = 20 // SF_ASSUMED   # modules per caterpillar at sample scale (= 20 at full density)
T_MAX_WAIT = float(os.environ.get('RAUPE_T_MAX', 120))       # s: a station releases a caterpillar when it is full OR the first module has waited this long
GAP_S = 0.35             # seconds between consecutive modules leaving the dock (~4.5 m at 45 km/h)
LANE_CAP = 3000.0        # modules / hour / lane / direction (platooned, V2V-coordinated)
# departure rule ("full or 120 s, whichever first"): see docs/feasibility.md section 4b

G = np.load(PROC / "graph.npz")
R = np.load(PROC / "trips_raw.npz")
ZC = pickle.load(open(PROC / "zones_cells.pkl", "rb"))
SF = int(R["SF"])
eu, ev, ecls, elen, elanes = G["eu"], G["ev"], G["ecls"], G["elen"], G["elanes"]
t_single, t_convoy = G["t_single"], G["t_convoy"]
E, N = int(G["E"]), int(G["N"])
is_station = np.zeros(N, bool); is_station[G["stations"]] = True
# half-edge source node
hsrc = np.empty(2 * E, np.int32); hsrc[0::2] = eu; hsrc[1::2] = ev

# ------------------------------------------------------------------ kept trips -> compact path arrays
keep = R["keep"]
off_all, hs_all = R["path_off"], R["path_hs"]
lens_all = np.diff(off_all)
lens = lens_all[keep]
starts = off_all[:-1][keep]
T = int(keep.sum())
off = np.concatenate([[0], np.cumsum(lens)]).astype(np.int64)
pos = np.arange(off[-1]) - np.repeat(off[:-1], lens) + np.repeat(starts, lens)
path = hs_all[pos].astype(np.int32)
del pos
dep = R["dep"][keep].astype(np.int64)
o_node, d_node = R["o_node"][keep], R["d_node"][keep]
o_cell, d_cell, purpose = R["o_cell"][keep], R["d_cell"][keep], R["purpose"][keep]
trip_len = R["trip_len"][keep]
print(f"trips {T:,}   path steps {off[-1]:,}  ({time.time()-t0:.0f}s)")

# ------------------------------------------------------------------ phase A: dock detection (parallel)
def plan_chunk(idx):
    a = np.full(len(idx), -1, np.int32); t_end = np.zeros(len(idx), np.int32); t_arr = np.zeros(len(idx), np.float32)
    for k, ti in enumerate(idx):
        hs = path[off[ti]:off[ti + 1]]
        e = hs >> 1
        corr = ecls[e] >= 4
        if not corr.any():
            continue
        d = np.diff(np.concatenate(([0], corr.astype(np.int8), [0])))
        s_, e_ = np.flatnonzero(d == 1), np.flatnonzero(d == -1)
        cl = np.concatenate(([0.0], np.cumsum(elen[e])))
        best = None
        for s, t in zip(s_, e_):
            if cl[t] - cl[s] < MIN_RUN:
                continue
            kk = np.flatnonzero(is_station[hsrc[hs[s:t]]])
            if len(kk) == 0:
                continue
            aa = s + kk[0]
            rem = cl[t] - cl[aa]
            if rem >= MIN_RUN and (best is None or rem > best[2]):
                best = (aa, t, rem)
        if best:
            a[k], t_end[k] = best[0], best[1]
            t_arr[k] = dep[ti] + t_single[e[:best[0]]].sum()
    return idx, a, t_end, t_arr

def pmap(fn, n_items, n_chunks=44):
    chunks = np.array_split(np.arange(n_items), n_chunks)
    ctx = mp.get_context("fork")
    with ctx.Pool(max(2, mp.cpu_count() - 1)) as pool:
        return pool.map(fn, chunks)

if __name__ == "__main__":
    A = np.full(T, -1, np.int32); RUN_END = np.zeros(T, np.int32); T_ARR = np.zeros(T, np.float32)
    for idx, a, te, ta in pmap(plan_chunk, T):
        A[idx], RUN_END[idx], T_ARR[idx] = a, te, ta
    cand = np.flatnonzero(A >= 0)
    print(f"trips with a convoy candidate: {len(cand):,} ({100*len(cand)/T:.1f}%)  ({time.time()-t0:.0f}s)")

    # -------------------------------------------------------------- phase B: group into caterpillars
    dock_h = path[off[cand] + A[cand]].astype(np.int64)
    order = np.lexsort((T_ARR[cand], dock_h))           # by dock, then arrival time
    cand, dock_h = cand[order], dock_h[order]
    arr_t = T_ARR[cand].astype(np.float64)
    slot = np.zeros(len(cand))                            # departure time of the batch each module is in
    batch = np.zeros(len(cand), np.int64)
    bounds = np.r_[0, np.flatnonzero(np.diff(dock_h)) + 1, len(cand)]
    nb = 0
    for a_, b_ in zip(bounds[:-1], bounds[1:]):
        i = a_
        while i < b_:
            j = i + 1
            while j < b_ and j - i < MAX_CONVOY and arr_t[j] - arr_t[i] <= T_MAX_WAIT:
                j += 1
            slot[i:j] = arr_t[j - 1] if j - i >= MAX_CONVOY else arr_t[i] + T_MAX_WAIT
            batch[i:j] = nb; nb += 1
            i = j
    cuts = np.flatnonzero(np.diff(batch)) + 1
    groups = np.split(np.arange(len(cand)), cuts)

    B = A.copy()                                   # convoy end edge index (exclusive); B==A -> no convoy
    SLOT = np.zeros(T, np.float64)
    RANK = np.zeros(T, np.int16)
    CONV = np.zeros(T, np.int32)                   # convoy id, 0 = none
    next_id = 1
    sizes = []
    for g in groups:
        if len(g) < 2:
            B[cand[g[0]]] = A[cand[g[0]]]
            continue
        idxs = cand[g]
        seqs = [path[off[i] + A[i]: off[i] + RUN_END[i]] for i in idxs]
        srt = sorted(range(len(idxs)), key=lambda k: seqs[k].tolist())
        lcp = np.zeros(len(idxs) + 1, np.int32)    # lcp[j] = shared edges of srt[j-1], srt[j]
        for j in range(1, len(idxs)):
            x, y = seqs[srt[j - 1]], seqs[srt[j]]
            m = min(len(x), len(y))
            ne = np.flatnonzero(x[:m] != y[:m])
            lcp[j] = ne[0] if len(ne) else m
        depth = np.zeros(len(idxs), np.int32)
        for j, k in enumerate(srt):
            depth[k] = max(lcp[j], lcp[j + 1])
        members = []
        for k in range(len(idxs)):
            s = seqs[k]
            dm = elen[s[:depth[k]] >> 1].sum() if depth[k] else 0.0
            if dm >= MIN_SHARED:
                members.append(k)
            else:
                B[idxs[k]] = A[idxs[k]]
        members.sort(key=lambda k: (-depth[k], T_ARR[idxs[k]]))
        for c0 in range(0, len(members), MAX_CONVOY):
            chunk = members[c0:c0 + MAX_CONVOY]
            if len(chunk) < 2:
                for k in chunk: B[idxs[k]] = A[idxs[k]]
                continue
            for r, k in enumerate(chunk):
                i = idxs[k]
                B[i] = A[i] + depth[k]
                SLOT[i] = slot[g[k]] + 20.0 * (c0 // MAX_CONVOY)
                RANK[i] = r
                CONV[i] = next_id
            sizes.append(len(chunk)); next_id += 1
    sizes = np.array(sizes)
    in_conv = CONV > 0
    print(f"caterpillars: {len(sizes):,}  modules in convoys: {in_conv.sum():,} ({100*in_conv.mean():.1f}% of trips)"
          f"  mean size {sizes.mean():.2f}  max {sizes.max()}  ({time.time()-t0:.0f}s)")

    # -------------------------------------------------------------- phase C: exact replay
    def replay_chunk(idx):
        flow = np.zeros((2 * E, 24), np.int32)
        flow_c = np.zeros((2 * E, 24), np.int32)
        occ = np.zeros((E, 24), np.float32)          # module-seconds on each link per hour
        tot = np.zeros(len(idx), np.float32); wait = np.zeros(len(idx), np.float32)
        conv_m = np.zeros(len(idx), np.float32)
        t_cs = np.zeros(len(idx), np.float32); t_ce = np.zeros(len(idx), np.float32); t_wa = np.zeros(len(idx), np.float32)
        for k, ti in enumerate(idx):
            hs = path[off[ti]:off[ti + 1]]
            e = hs >> 1
            dur = t_single[e].astype(np.float64)
            a, b = int(A[ti]), int(B[ti])
            has = CONV[ti] > 0
            if has:
                dur[a:b] = t_convoy[e[a:b]]
            cs = np.cumsum(dur)
            start = dep[ti] + cs - dur
            w = 0.0
            if has:
                t_arr = start[a]
                t_leave = SLOT[ti] + RANK[ti] * GAP_S
                w = max(0.0, t_leave - t_arr)
                start[a:] += w
                t_cs[k] = start[a]; t_ce[k] = start[b - 1] + dur[b - 1]; t_wa[k] = t_arr
                conv_m[k] = elen[e[a:b]].sum()
            hr = ((start // 3600).astype(np.int64)) % 24
            np.add.at(flow, (hs, hr), 1)
            if has:
                np.add.at(flow_c, (hs[a:b], hr[a:b]), 1)
            np.add.at(occ, (e, hr), dur.astype(np.float32))
            if has and w > 0:
                np.add.at(occ, (e[a], int(t_arr // 3600) % 24), np.float32(w))
            tot[k] = cs[-1] + w; wait[k] = w
        return idx, flow, flow_c, occ, tot, wait, conv_m, t_cs, t_ce, t_wa

    flow = np.zeros((2 * E, 24), np.int32); flow_c = np.zeros_like(flow)
    occ = np.zeros((E, 24), np.float32)
    TOT = np.zeros(T, np.float32); WAIT = np.zeros(T, np.float32); CONV_M = np.zeros(T, np.float32)
    T_CS = np.zeros(T, np.float32); T_CE = np.zeros(T, np.float32); T_WA = np.zeros(T, np.float32)
    for idx, f, fc, oc, tot, wa, cm, cs_, ce_, wa_ in pmap(replay_chunk, T, 22):
        flow += f; flow_c += fc; occ += oc
        TOT[idx], WAIT[idx], CONV_M[idx], T_CS[idx], T_CE[idx], T_WA[idx] = tot, wa, cm, cs_, ce_, wa_
    print(f"replayed ({time.time()-t0:.0f}s)")

    # -------------------------------------------------------------- zones of links
    bzr = json.load(open(ROOT / "data/raw/stats/bzr.json"))
    zgeom = sorted([(f["properties"]["bzr_id"], shape(f["geometry"])) for f in bzr["features"]], key=lambda x: x[0])
    ztree = STRtree([g for _, g in zgeom])
    go, gx, gy = G["geom_off"], G["gx"], G["gy"]
    mid = (go[:-1] + go[1:] - 1) // 2
    pts = shapely.points(gx[mid], gy[mid])
    ix = ztree.query(pts, predicate="within")
    e_zone = np.full(E, -1, np.int32); e_zone[ix[0]] = ix[1]
    Z = len(zgeom)

    # -------------------------------------------------------------- aggregates
    lanes_dir = np.maximum(1, np.ceil(elanes / 2.0))
    fl_e = np.maximum(flow[0::2], flow[1::2]).astype(np.float64) * SF          # modules/h, busiest direction
    util = fl_e / (LANE_CAP * lanes_dir[:, None])
    occ_full = occ.astype(np.float64) * SF / 3600.0                              # avg concurrent modules per link-hour
    zone_occ = np.zeros((Z, 24))
    m = e_zone >= 0
    for h in range(24):
        zone_occ[:, h] = np.bincount(e_zone[m], weights=occ_full[m, h], minlength=Z)
    lane_km_zone = np.bincount(e_zone[m], weights=(elen[m] / 1000.0 * elanes[m]), minlength=Z)
    street_km_zone = np.bincount(e_zone[m], weights=(elen[m] / 1000.0), minlength=Z)

    # city pulse (5-min resolution), full scale
    def pulse(t_from, t_to, mask=None):
        """number of intervals [t_from, t_to) alive in each 5-min bin of a cyclic 24 h day (x SF)."""
        if mask is not None:
            t_from, t_to = t_from[mask], t_to[mask]
        s = np.floor(t_from / 300).astype(np.int64)
        e = np.maximum(np.ceil(t_to / 300).astype(np.int64), s + 1)
        length = e - s
        reps = length // 288
        s0 = s % 288
        end = s0 + (length % 288)
        d = np.zeros(290)
        np.add.at(d, s0, 1)
        fit = end <= 288
        np.add.at(d, end[fit], -1)
        wr = ~fit
        np.add.at(d, np.full(wr.sum(), 288), -1)
        np.add.at(d, np.zeros(wr.sum(), np.int64), 1)
        np.add.at(d, end[wr] - 288, -1)
        return (np.cumsum(d)[:288] + reps.sum()) * SF
    t_start = dep.astype(np.float64)
    active = pulse(t_start, t_start + TOT)
    conv_mask = CONV > 0
    in_convoy = pulse(T_CS.astype(float), T_CE.astype(float), conv_mask)
    waiting = pulse(T_WA.astype(float), T_WA.astype(float) + WAIT, conv_mask)

    peak_active = active.max()
    fleet = peak_active * 1.15
    km_total = (trip_len.sum() * SF) / 1000
    km_conv = (CONV_M.sum() * SF) / 1000
    trips_hour = np.bincount((dep // 3600).astype(int) % 24, minlength=24) * SF
    conv_hour = np.zeros(24)

    stats = {
        "sample_factor": SF, "trips_sampled": int(T), "trips_full_scale": int(T * SF),
        "persons_trips_equiv": int(T * SF * 1.3),
        "peak_active_modules": float(peak_active), "peak_active_time_min": int(np.argmax(active) * 5),
        "fleet_estimate": float(fleet),
        "module_km_day": float(km_total), "mean_trip_km": float(trip_len.mean() / 1000),
        "mean_trip_min": float(TOT.mean() / 60),
        "mean_speed_kmh": float((trip_len.sum() / 1000) / (TOT.sum() / 3600)),
        "convoy_trip_share": float(conv_mask.mean()), "convoy_km_share": float(km_conv / km_total),
        "convoy_count_sample": int(len(sizes)), "convoy_mean_size_sample": float(sizes.mean()),
        "convoy_max_size_sample": int(sizes.max()),
        "mean_dock_wait_s": float(WAIT[conv_mask].mean()) if conv_mask.any() else 0.0,
        "cars_berlin": 1_200_000,
        "trips_by_hour": trips_hour.tolist(),
        "active_5min": active.round(0).tolist(), "convoy_5min": in_convoy.round(0).tolist(),
        "waiting_5min": waiting.round(0).tolist(),
    }
    # utilisation quantiles over corridor links at peak
    corr_idx = np.flatnonzero(ecls >= 4)
    stats["corridor_util_p50_peak"] = float(np.percentile(util[corr_idx].max(axis=1), 50))
    stats["corridor_util_p90_peak"] = float(np.percentile(util[corr_idx].max(axis=1), 90))
    stats["corridor_links_over_100pct"] = int((util[corr_idx].max(axis=1) > 1).sum())
    stats["corridor_km_over_100pct"] = float(elen[corr_idx][util[corr_idx].max(axis=1) > 1].sum() / 1000)
    print(json.dumps({k: v for k, v in stats.items() if not isinstance(v, list)}, indent=1))

    np.savez(PROC / "sim_results.npz",
             dep=dep, TOT=TOT, WAIT=WAIT, A=A, B=B, SLOT=SLOT, RANK=RANK, CONV=CONV, CONV_M=CONV_M,
             o_node=o_node, d_node=d_node, o_cell=o_cell, d_cell=d_cell, purpose=purpose, trip_len=trip_len,
             path=path, off=off, flow=flow, flow_c=flow_c, util=util.astype(np.float32), fl_e=fl_e.astype(np.float32),
             occ_full=occ_full.astype(np.float32), zone_occ=zone_occ, lane_km_zone=lane_km_zone,
             street_km_zone=street_km_zone, e_zone=e_zone, lanes_dir=lanes_dir, T_CS=T_CS, T_CE=T_CE)
    json.dump(stats, open(PROC / "sim_stats.json", "w"))
    print("saved", f"{time.time()-t0:.0f}s")

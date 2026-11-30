"""
07 - How fragile is the verdict?  Re-scales the simulated link loads for other capacity / demand assumptions.

Utilisation is linear in  demand_multiplier * (3000 / lane_capacity), so no re-simulation is needed.
"""
import json
from pathlib import Path
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
PROC = ROOT / "data/processed"
S = np.load(PROC / "sim_results.npz")
G = np.load(PROC / "graph.npz")
stats = json.load(open(ROOT / "site/data/stats.json"))
zones = stats["zones"]; city = stats["city"]
ecls, elen = G["ecls"], G["elen"]
util = S["util"]                          # baseline: 3000 modules/h/lane, SF-scaled flows
corr = ecls >= 4
peak_u = util.max(axis=1)

def classes(k, dm):
    st = np.array([max(z["peak_per_lane_km"] * dm / 55.0, z["corridor_util_p90"] * k) for z in zones])
    return [int((st < .25).sum()), int(((st >= .25) & (st < .5)).sum()), int(((st >= .5) & (st < .8)).sum()), int((st >= .8).sum())]

rows = []
for name, cap, dm in [
    ("Baseline: 3,000 modules/h/lane, 30 % module share", 3000, 1.0),
    ("Cautious lane capacity (1,800/h, i.e. a car lane)", 1800, 1.0),
    ("Moderate lane capacity (2,400/h)", 2400, 1.0),
    ("Optimistic platoon capacity (4,000/h)", 4000, 1.0),
    ("Demand +30 % (module share 39 %)", 3000, 1.3),
    ("Demand +30 % and car-like capacity", 1800, 1.3),
    ("Demand -30 % (module share 21 %, more cycling)", 3000, 0.7),
]:
    k = dm * 3000.0 / cap
    over = corr & (peak_u * k > 1)
    rows.append({
        "scenario": name, "scale": round(k, 2), "corridor_km_over_capacity": round(float(elen[over].sum() / 1000), 1),
        "corridor_share_over_pct": round(float(100 * elen[over].sum() / elen[corr].sum()), 2),
        "zone_classes": classes(k, dm), "fleet": int(round(city["peak_active_modules"] * dm * 1.25, -2)),
    })
json.dump(rows, open(ROOT / "docs/sensitivity.json", "w"), indent=1)
print(f"{'scenario':58s} corridor km >100%  comfy/busy/tight/over")
for r in rows:
    print(f"{r['scenario']:58s} {r['corridor_km_over_capacity']:8.1f} km ({r['corridor_share_over_pct']:.2f}%)   {r['zone_classes']}   fleet {r['fleet']:,}")

# hot spots and calm neighbourhoods
print("\nTightest neighbourhoods:")
for z in sorted(zones, key=lambda z: -z["stress"])[:12]:
    print(f"  {z['name']:28s} {z['bezirk']:26s} stress {z['stress']:.2f}  arterial p90 {z['corridor_util_p90']:.2f}  peak {z['peak_modules']:,}  conv {z['convoy_share']:.0%}")
print("\nBy district (population-weighted):")
by = {}
for z in zones:
    d = by.setdefault(z["bezirk"], dict(pop=0, peak=0, conv=0, conv_w=0, stress=0, n=0, park=0, cars=0, tmin=0, tmin_w=0))
    d["pop"] += z["pop"]; d["peak"] += z["peak_modules"]; d["n"] += 1; d["park"] += z["parking_freed_ha"]; d["cars"] += z["cars_est"]
    d["conv"] += z["convoy_share"] * z["module_km_day"]; d["conv_w"] += z["module_km_day"]
    d["stress"] = max(d["stress"], z["stress"]); d["tmin"] += z["mean_trip_min"] * z["trips_from"]; d["tmin_w"] += z["trips_from"]
dist = []
for b, d in sorted(by.items()):
    dist.append({"bezirk": b, "pop": d["pop"], "peak_modules": d["peak"], "convoy_share": d["conv"] / max(d["conv_w"], 1), "max_stress": d["stress"],
                 "mean_trip_min": d["tmin"] / max(d["tmin_w"], 1), "cars": d["cars"], "parking_ha": d["park"]})
    print(f"  {b:28s} pop {d['pop']:8,d}  peak mods {d['peak']:7,d}  convoy km {d['conv']/max(d['conv_w'],1):.0%}  max stress {d['stress']:.2f}  trip {d['tmin']/max(d['tmin_w'],1):.1f} min")
json.dump(dist, open(ROOT / "docs/districts.json", "w"), indent=1)
# top 12 tight to docs
json.dump([{k: z[k] for k in ("name", "bezirk", "stress", "corridor_util_p90", "peak_modules", "peak_hour", "pop")} for z in sorted(zones, key=lambda z: -z["stress"])[:12]],
          open(ROOT / "docs/hotspots.json", "w"), indent=1)

# a few headline numbers for the abstract
c = city
print(f"\ntrips {c['trips_full_scale']:,}  peak on road {c['peak_active_modules']:,.0f} at {c['peak_active_time_min']//60:02d}:{c['peak_active_time_min']%60:02d}  fleet {c['fleet_estimate']:,.0f} ({c['fleet_range'][0]:,.0f}-{c['fleet_range'][1]:,.0f})")
print(f"module-km/day {c['module_km_day']/1e6:.1f} M  mean trip {c['mean_trip_km']:.1f} km {c['mean_trip_min']:.1f} min  speed {c['mean_speed_kmh']:.1f} km/h")
print(f"convoy trips {c['convoy_trip_share']:.1%}  km {c['convoy_km_share']:.1%}  dock wait {c['mean_dock_wait_s']:.0f} s  swap stations {c['stations']}  corridor km {c['corridor_km']:.0f} / street km {c['street_km']:.0f}")
print("waiting peak:", max(c["waiting_5min"]), " in convoy peak:", max(c["convoy_5min"]))
print("trip hours peak:", int(np.argmax(c["trips_by_hour"])), max(c["trips_by_hour"]))

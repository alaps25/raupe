"""
01 - Extract everything we need from the OpenStreetMap Berlin extract (ODbL).

Inputs : data/raw/osm/Berlin.osm.pbf         (BBBike extract of OpenStreetMap)
         data/raw/stats/bzr.json             (LOR Bezirksregionen, Berlin Geoportal, dl-de/by-2.0)
Outputs: data/processed/osm_roads.pkl        street ways that pods may use
         data/processed/osm_layers.pkl       water, green, rail, stations, POIs, land use
"""
import pickle, json, time, sys
from pathlib import Path

import osmium
from shapely.geometry import shape, Point, mapping
from shapely.ops import unary_union, transform
from shapely.prepared import prep
from shapely import wkb as shapely_wkb
from pyproj import Transformer

ROOT = Path(__file__).resolve().parents[1]
PBF = ROOT / "data/raw/osm/Berlin.osm.pbf"
OUT = ROOT / "data/processed"
OUT.mkdir(parents=True, exist_ok=True)

to_utm = Transformer.from_crs(4326, 25833, always_xy=True).transform

# ---------------------------------------------------------------- boundary
bzr = json.load(open(ROOT / "data/raw/stats/bzr.json"))
berlin = unary_union([shape(f["geometry"]) for f in bzr["features"]])
berlin_buf = prep(berlin.buffer(0.0025))  # ~250 m, keeps edge streets connected
berlin_prep = prep(berlin)
print("Berlin area km2:", round(transform(to_utm, berlin).area / 1e6, 1))

ROAD_CLASSES = {
    "motorway", "motorway_link", "trunk", "trunk_link", "primary", "primary_link",
    "secondary", "secondary_link", "tertiary", "tertiary_link", "unclassified",
    "residential", "living_street",
}

t0 = time.time()

# ---------------------------------------------------------------- roads
roads = []
fp = osmium.FileProcessor(str(PBF)).with_locations().with_filter(osmium.filter.KeyFilter("highway"))
for o in fp:
    if not o.is_way():
        continue
    hw = o.tags.get("highway")
    if hw not in ROAD_CLASSES:
        continue
    if o.tags.get("access") in ("no", "private") and o.tags.get("motor_vehicle") != "yes":
        continue
    if o.tags.get("area") == "yes":
        continue
    try:
        pts = [(n.ref, n.lon, n.lat) for n in o.nodes if n.location.valid()]
    except Exception:
        continue
    if len(pts) < 2:
        continue
    if not any(berlin_buf.contains(Point(p[1], p[2])) for p in pts[:: max(1, len(pts) // 4)]):
        continue
    t = o.tags
    roads.append({
        "id": o.id, "hw": hw, "name": t.get("name"),
        "oneway": t.get("oneway"), "lanes": t.get("lanes"), "maxspeed": t.get("maxspeed"),
        "bridge": t.get("bridge"), "tunnel": t.get("tunnel"), "pts": pts,
    })
print(f"roads: {len(roads):,} ways  ({time.time()-t0:.0f}s)")
pickle.dump(roads, open(OUT / "osm_roads.pkl", "wb"))

# ---------------------------------------------------------------- rail lines + stations
rail_lines, stations = [], []
fp = osmium.FileProcessor(str(PBF)).with_locations().with_filter(osmium.filter.KeyFilter("railway"))
for o in fp:
    r = o.tags.get("railway")
    if o.is_way() and r in ("subway", "light_rail", "tram", "rail"):
        if o.tags.get("service") in ("siding", "yard", "spur", "crossover"):
            continue
        pts = [(n.lon, n.lat) for n in o.nodes if n.location.valid()]
        if len(pts) >= 2 and any(berlin_buf.contains(Point(p)) for p in pts[:: max(1, len(pts) // 4)]):
            rail_lines.append({"kind": r, "pts": pts})
    elif o.is_node() and r in ("station", "halt", "tram_stop"):
        if o.location.valid() and berlin_prep.contains(Point(o.location.lon, o.location.lat)):
            kind = o.tags.get("station") or ("tram" if r == "tram_stop" else "rail")
            stations.append({"kind": kind, "name": o.tags.get("name"), "lon": o.location.lon, "lat": o.location.lat})
print(f"rail lines {len(rail_lines):,}, stations {len(stations):,}  ({time.time()-t0:.0f}s)")

# ---------------------------------------------------------------- waterways (lines)
water_lines = []
fp = osmium.FileProcessor(str(PBF)).with_locations().with_filter(osmium.filter.KeyFilter("waterway"))
for o in fp:
    if o.is_way() and o.tags.get("waterway") in ("river", "canal"):
        pts = [(n.lon, n.lat) for n in o.nodes if n.location.valid()]
        if len(pts) >= 2 and any(berlin_buf.contains(Point(p)) for p in pts[:: max(1, len(pts) // 4)]):
            water_lines.append({"kind": o.tags.get("waterway"), "pts": pts})
print(f"waterway lines {len(water_lines):,}")

# ---------------------------------------------------------------- areas: water / green / land use
wkbf = osmium.geom.WKBFactory()
WATER, GREEN, LANDUSE = [], [], []
green_kinds = {
    ("leisure", "park"): "park", ("leisure", "garden"): "park", ("leisure", "common"): "park",
    ("landuse", "forest"): "forest", ("natural", "wood"): "forest",
    ("landuse", "grass"): "grass", ("landuse", "meadow"): "grass", ("natural", "grassland"): "grass",
    ("landuse", "recreation_ground"): "park", ("landuse", "village_green"): "grass",
    ("landuse", "cemetery"): "cemetery", ("landuse", "allotments"): "allot",
    ("natural", "scrub"): "grass", ("natural", "heath"): "grass", ("leisure", "nature_reserve"): "forest",
}
lu_kinds = {"residential", "commercial", "retail", "industrial", "railway", "education", "institutional"}
fp = (osmium.FileProcessor(str(PBF))
      .with_areas(osmium.filter.KeyFilter("natural", "leisure", "landuse", "waterway"))
      .with_filter(osmium.filter.KeyFilter("natural", "leisure", "landuse", "waterway")))
n_area = 0
for o in fp:
    if not o.is_area():
        continue
    tags = o.tags
    kind = None
    is_water = tags.get("natural") == "water" or tags.get("landuse") in ("reservoir", "basin") or tags.get("waterway") == "riverbank"
    if not is_water:
        for k in ("leisure", "landuse", "natural"):
            v = tags.get(k)
            if (k, v) in green_kinds:
                kind = green_kinds[(k, v)]
                break
        if kind is None and tags.get("landuse") in lu_kinds:
            kind = "lu:" + tags.get("landuse")
    if not is_water and kind is None:
        continue
    try:
        g = shapely_wkb.loads(wkbf.create_multipolygon(o), hex=True)
    except Exception:
        continue
    if g.is_empty:
        continue
    c = g.representative_point()
    if not berlin_buf.contains(c) and not berlin_buf.intersects(g.envelope):
        continue
    area = transform(to_utm, g).area
    n_area += 1
    if is_water:
        if area > 2500:
            WATER.append({"geom": g, "area": area, "name": tags.get("name")})
    elif kind.startswith("lu:"):
        LANDUSE.append({"kind": kind[3:], "area": area, "lon": c.x, "lat": c.y})
    else:
        if area > 4000:
            GREEN.append({"kind": kind, "geom": g, "area": area, "name": tags.get("name")})
print(f"areas {n_area:,}: water {len(WATER):,} green {len(GREEN):,} landuse {len(LANDUSE):,}  ({time.time()-t0:.0f}s)")

# ---------------------------------------------------------------- POIs (nodes + building/area centroids for key tags)
POIS = []
KEYS = ("shop", "office", "amenity", "tourism", "leisure", "public_transport", "healthcare")
amenity_keep = {
    "restaurant", "cafe", "bar", "pub", "fast_food", "biergarten", "nightclub", "school", "university", "college",
    "kindergarten", "hospital", "clinic", "doctors", "dentist", "pharmacy", "cinema", "theatre", "library",
    "marketplace", "townhall", "courthouse", "police", "post_office", "bank", "arts_centre", "community_centre",
    "social_facility", "fitness_centre", "swimming_pool",
}
fp = osmium.FileProcessor(str(PBF)).with_locations().with_filter(osmium.filter.KeyFilter(*KEYS))
for o in fp:
    if not o.is_node():
        continue
    t = o.tags
    cat = None
    if t.get("amenity") in amenity_keep:
        cat = t.get("amenity")
    elif "shop" in t:
        cat = "shop"
    elif "office" in t:
        cat = "office"
    elif t.get("tourism") in ("hotel", "hostel", "museum", "attraction", "gallery", "theme_park", "zoo"):
        cat = "tourism"
    elif t.get("leisure") in ("stadium", "sports_centre", "fitness_centre", "swimming_pool", "playground"):
        cat = "leisure"
    elif t.get("healthcare"):
        cat = "healthcare"
    if cat is None or not o.location.valid():
        continue
    if berlin_prep.contains(Point(o.location.lon, o.location.lat)):
        POIS.append({"cat": cat, "lon": o.location.lon, "lat": o.location.lat})
print(f"POIs: {len(POIS):,}  ({time.time()-t0:.0f}s)")

pickle.dump({
    "rail_lines": rail_lines, "stations": stations, "water_lines": water_lines,
    "water": WATER, "green": GREEN, "landuse": LANDUSE, "pois": POIS,
}, open(OUT / "osm_layers.pkl", "wb"))
print("done", f"{time.time()-t0:.0f}s")

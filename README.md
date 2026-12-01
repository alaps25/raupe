# RAUPE — Berlin, if the car had never been invented

An art-and-research project built entirely on **open data and open-source tools**. It asks: *if cars had never existed, could a modular "caterpillar" transit system run on Berlin's existing streets?* — and answers with a simulation you can watch.

- **Single modules** (1.2 m wide, 1–2 seats) drive alone through neighbourhood streets.
- At **swap stations** on the arterials they wait (until 20 are ready or 120 s have passed) and **couple into caterpillars** (up to 20 modules) running 45–80 km/h in a green wave.
- Where routes diverge, modules at the tail **peel off** and finish alone.

**Live: <https://raupe.pages.dev>** · Source: <https://github.com/alaps25/raupe>

Read the pitch in [`docs/abstract.md`](docs/abstract.md), the analysis in [`docs/feasibility.md`](docs/feasibility.md) and the case against today's car-based Berlin (time, climate, space, safety, money) in [`docs/comparison.md`](docs/comparison.md), also at <http://localhost:8765/report.html>.

## Run it

Needs only Python 3 (standard library) for the site:

```bash
./start.sh
```

then open <http://localhost:8765>. `site/data/` already holds the computed data (~60 MB).

What you can do on the page:
- **Time of day**: drag the slider (or press <kbd>Space</kbd> to pause, <kbd>←</kbd>/<kbd>→</kbd> for ±10 min). Pick any **date**; the map and UI blend from night to day using the sun's real elevation over Berlin on that date. **Look** overrides it.
- **Zoom** anywhere with scroll/pinch; jump with *Go to*, the chips or by clicking a neighbourhood.
- **Click a neighbourhood** for its verdict (peak modules, arterial load, share of km in caterpillars, cars and parking freed).
- **Layers**: corridor load, residents per block, rails, swap stations, 3-D tilt. **Colour neighbourhoods by** feasibility, density, load, caterpillar share or trip time.
- **Ride along**: type two addresses (OpenStreetMap's Nominatim looks them up when you press Enter; this is the only request the page makes to a third party), or pick points on the map, or choose a ready-made trip, press *Start ride* and the camera follows one module from A to B: it is summoned, drives alone to a swap station, couples into a caterpillar, rides the arterial and peels off at the tail. A ghost car makes the same trip on the shortest route at today's Berlin pace plus a parking search, and the panel shows who arrives first. It is routed in the browser on the same street graph and rules as the simulation (`site/app.js`, section *RIDE ALONG*); the caterpillar size and dock wait are estimates for the time of day, and the module times have no congestion feedback (a best case).
- Hover a module for its trip; hover a ring for the station's daily volume.

## Deploy (Cloudflare Pages)

The `site/` folder is the whole website (static files, no server). Cloudflare Pages caps single files at 25 MiB, so step 06 ships the trips file as `trips.bin.gz.000`, `.001`, ... and the page stitches them together.

```bash
npx wrangler login
# run from an empty folder: wrangler writes config files into the folder you run it from
npx wrangler pages deploy /path/to/raupe/site --project-name raupe --branch main
```

## Rebuild the data (optional)

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
# download inputs (see docs/feasibility.md §7 for licences)
mkdir -p data/raw/osm data/raw/stats
curl -L -o data/raw/osm/Berlin.osm.pbf https://download.bbbike.org/osm/bbbike/Berlin/Berlin.osm.pbf
curl -o data/raw/stats/ed2023.json "https://gdi.berlin.de/services/wfs/ua_einwohnerdichte_2023?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature&TYPENAMES=ua_einwohnerdichte_2023:einwohnerdichte2023&OUTPUTFORMAT=application/json&SRSNAME=EPSG:4326"
curl -o data/raw/stats/bzr.json "https://gdi.berlin.de/services/wfs/lor_2021?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature&TYPENAMES=lor_2021:b_lor_bzr_2021&OUTPUTFORMAT=application/json&SRSNAME=EPSG:4326"
for s in 01_extract_osm 02_build_graph 03_zones_cells 04_demand_routes 05_convoys_flows 06_export_site 07_sensitivity 08_compare; do python pipeline/$s.py; done
```

Total run time about 3 minutes on an M-series Mac.

| Step | What it does |
|---|---|
| `01_extract_osm.py` | Streets, rails, water, parks, POIs, land use from the OSM extract |
| `02_build_graph.py` | Contracts ways into 103k junction-to-junction links, speeds, swap stations |
| `03_zones_cells.py` | 143 neighbourhoods, 3.88 M residents from census blocks, jobs/leisure/education proxies, 500 m demand cells |
| `04_demand_routes.py` | Gravity-model weekday of 716k sampled trips (1 = 4 real), routed with Dijkstra |
| `05_convoys_flows.py` | Docking, batch-based coupling (full or 120 s) into caterpillars, peel-off, exact replay, hourly flows |
| `06_export_site.py` | Neighbourhood verdicts and compact binary files for the site |
| `07_sensitivity.py` | Re-scales loads for other capacity/demand assumptions |
| `08_compare.py` | RAUPE vs. today's cars: writes `docs/comparison.md` and `site/report.html` (edit its PARAMS to test your own numbers) |

## Stack

Python (pyosmium, shapely, numpy, scipy, igraph, pyproj) → static files → [deck.gl](https://deck.gl) in the browser (WebGL, no tile server, no API keys). Trips are stored as turn choices at each junction (1 byte per step) and decoded on demand in the browser, so 710k trips are 27 MB gzipped.

## Data & licences

- © OpenStreetMap contributors (ODbL), extract by [BBBike](https://extract.bbbike.org).
- Amt für Statistik Berlin-Brandenburg / Einwohnerdichte 2023 (Umweltatlas), CC BY 3.0 DE.
- Amt für Statistik Berlin-Brandenburg, LOR Bezirksregionen 01.01.2021 (Berlin Geoportal), CC BY 3.0 DE.
- deck.gl: MIT. See `site/vendor/`.

Code in this repository is MIT-licensed (see `LICENSE`). Derived data in `site/data/` stays under the licences above: ODbL share-alike applies to the OSM-derived layers if you republish them, and CC BY 3.0 DE requires crediting the Amt für Statistik.

## Name options

Working title is **RAUPE**. Alternatives:

| Name | Why |
|---|---|
| **RAUPE** | German for caterpillar. Short, very Berlin, easy to say; the logo is a chain of dots with a head. (Also the name of a classic fairground ride.) |
| **Zug um Zug** | German idiom for "step by step", and literally "train by train". The pun is the whole concept. |
| **Gliederzug** | The German word for an articulated train set; a literal and slightly nerdy fit for modules that couple. |
| **Lückenlos** | "Gapless / seamless": modules couple without a gap, and so does the trip from door to door. |
| **Kupplung** | German for "coupling", and for the clutch of a car that never existed. A dry joke for a world without cars. |
| **Metamorphose** | The caterpillar becomes a butterfly: 15 km² of parking turned back into city. |
| **Segment City** | English option; every module is a segment, every trip a chain of them. |
| **Inchworm** | English option, playful; evokes a small thing that gets far by joining up. |

I avoided anything with "Caterpillar" itself (a registered trademark) and *Nimmersatt* (the famous children's book).

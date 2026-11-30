# Is RAUPE feasible in Berlin? The analysis

All numbers are produced by the pipeline in `pipeline/` from open data. They describe a **synthetic weekday**; see *Limits* before quoting anything.

## 1. The city it runs on

| | |
|---|---|
| Residents (2023, blocks) | 3,877,938 |
| Area | 891 km² |
| Street graph (OSM, no footways) | 6,315 km · 88,841 junctions · 103,483 links |
| Arterials that host caterpillars (secondary and above) | 1,577 km (25 % of street length) |
| Swap stations (arterial junctions ≥ 1.1 km apart) | 321 |
| Neighbourhoods | 143 Bezirksregionen in 12 Bezirke |

## 2. What a day looks like

| | |
|---|---|
| Module trips per day (full scale) | 2.84 M (= 3.2 trips/person × 30 % module share ÷ 1.3 people per module) |
| Module-km per day | 22.9 M |
| Average trip | 8.1 km, 18.8 min door to door, **25.8 km/h** including waiting |
| Peak load | **83,600 modules on the road at 16:40** |
| Fleet (peak + 25 % reserve for charging and rebalancing) | **≈ 104,500** (range 92,000–125,000) vs ≈ 1.2 M cars in Berlin today (~11 cars per module) |
| Trips with a caterpillar leg | 55.6 % (26 % of all kilometres) |
| Typical caterpillar | 3.4 modules in the sample, up to 5 (≈ 4× larger at full density: ≈ 13 on average, up to 20) |
| Wait at a swap station | **60 s** on average, never more than 120 s (see 2b) |
| Parking freed | 1.2 M × 12.5 m² ≈ **15 km²** (≈ 2,100 football pitches) |

The city's pulse (modules on the road, in caterpillars and waiting) is the curve on the map. The day has a morning peak around 07:50 (≈ 82,000 modules on the road), a midday plateau (≈ 64,000), a slightly higher and longer evening peak around 16:40 (≈ 83,600) and a thin night (≈ 4,700 at 03:00) in which mostly late leisure trips run.

### 2b. When does a caterpillar leave a swap station?

Riders never change vehicle: a module stays with its passengers from door to door, only its *neighbours* change. At a station a module waits in a bay and the batch departs when **either** 20 modules are ready **or** 120 s have passed since the first one arrived, whichever comes first. Within a batch, modules couple if their routes overlap by at least 500 m; the rest drive on alone.

We compared rules on the 387k modules of an earlier slot-based run (fixed departures every 150 s by day, 360 s at night, mean wait 83 s) before adopting this one:

| Rule | Mean wait | p90 wait | Size at full density | Net gain per trip* |
|---|---|---|---|---|
| Fixed slot 150 s (earlier model) | 83 s | 143 s | ≈ 16 | 246 s |
| Fixed slot 600 s | 300 s | 540 s | ≈ 19 | 30 s |
| Load only (16 modules) | 142 s | 341 s | ≈ 16 | 188 s (night: loss) |
| **Full at 20 or 90 s** | **52 s** | **90 s** | **≈ 14** | **278 s** |
| Full at 8 or 60 s | 18 s | 60 s | ≈ 7 | 312 s |

\*Mean time saved on the caterpillar leg (330 s) minus the wait. Pure load rules strand modules at night; pure timetables hold full chains at peak. The 20-or-90 s rule keeps chains large (the 3,000 modules/h/lane assumption needs tight platoons) and caps the wait.

**Re-simulated** with the full pipeline (batches are capped at 20 and the 500 m shared-route rule applies inside each batch, so chains come out smaller than in the side analysis above):

| Timer (batch also leaves when 20 are ready) | Mean wait | Trips with a caterpillar leg | Share of km in caterpillars | Mean caterpillar at full density | Mean door-to-door |
|---|---|---|---|---|---|
| Earlier model: fixed slots 150–360 s | 83 s | 54.5 % | 28.0 % | ≈ 16 | 18.8 min |
| 90 s | 49 s | 52.7 % | 24.3 % | ≈ 12.6 | 18.9 min |
| **120 s (adopted)** | **60 s** | **55.6 %** | **26.3 %** | **≈ 13.4** | **18.8 min** |
| 180 s | 78 s | 59.0 % | 28.8 % | ≈ 14.6 | 18.7 min |
| 240 s | 93 s | 60.8 % | 30.2 % | ≈ 15.4 | 18.7 min |

A longer timer does not lengthen the door-to-door time: the extra wait is paid back by riding faster in bigger chains. We adopted 120 s because it keeps the worst-case wait at two minutes and recovers most of the chain size; 180 s and 240 s would buy slightly larger chains for a wait that riders would notice. Corridor loads and the fleet estimate do not depend on the timer (peak utilisation p90 stays at 0.255).

## 3. Neighbourhood verdicts

Each Bezirksregion gets a stress index, the larger of
- **arterial stress**: 90th-percentile utilisation of its arterial links at the busiest hour (flow of the busiest direction ÷ 3,000 modules/h/lane),
- **street-space stress**: modules at the busiest hour per lane-km ÷ 55 (a jam-limit density).

| Verdict | Stress | Neighbourhoods |
|---|---|---|
| Comfortable | < 0.25 | 86 |
| Busy | 0.25–0.5 | 50 |
| Tight | 0.5–0.8 | 6 |
| Needs extra capacity | ≥ 0.8 | 1 |

Street-space stress hardly matters: it decides the verdict in only 1 of 143 neighbourhoods and never exceeds 0.3 (the busiest neighbourhood has 17 modules per lane-km at peak against a jam limit of 55). **The binding constraint is arterial throughput, not street area.**

**Hot spots (all arterial):**

| Neighbourhood | District | Stress | Peak modules |
|---|---|---|---|
| Frankfurter Allee Nord | Friedrichshain-Kreuzberg | 1.38 | 924 |
| Neu-Lichtenberg | Lichtenberg | 0.79 | 429 |
| Frankfurter Allee Süd FK | Friedrichshain-Kreuzberg | 0.75 | 1,035 |
| Helmholtzplatz | Pankow | 0.65 | 259 |
| Prenzlauer Berg Nordwest | Pankow | 0.56 | 774 |
| Osloer Straße | Mitte | 0.56 | 581 |

They cluster on the Frankfurter Allee corridor in the east and on the arterials of northern Prenzlauer Berg and Gesundbrunnen, where the street network funnels many trips through a few wide roads. Calmest are the low-density south and outskirts (e.g. Bohnsdorf, Gropiusstadt Ost, Schmargendorf).

## 4. How fragile is the verdict?

Link loads scale linearly with demand and inversely with lane capacity, so other assumptions can be tested without re-simulating (`pipeline/07_sensitivity.py`).

| Scenario | Arterial km over capacity | Comfortable / Busy / Tight / Over | Fleet |
|---|---|---|---|
| **Baseline** (3,000 modules/h/lane, 30 % share) | 1.7 km (0.11 %) | 86 / 50 / 6 / 1 | 104,500 |
| Car-like lane capacity (1,800/h) | 10.6 km (0.67 %) | 37 / 67 / 32 / 7 | 104,500 |
| 2,400/h | 3.2 km (0.20 %) | 65 / 63 / 11 / 4 | 104,500 |
| 4,000/h (tight platoons) | 0.9 km (0.06 %) | 110 / 30 / 2 / 1 | 104,500 |
| Demand +30 % (39 % module share) | 3.3 km (0.21 %) | 60 / 64 / 15 / 4 | 135,800 |
| Demand +30 % **and** car-like capacity | 33.5 km (2.12 %) | 20 / 62 / 41 / 20 | 135,800 |
| Demand −30 % (more cycling and walking) | 0 km | 116 / 24 / 2 / 1 | 73,400 |

Conclusion: the system works on today's streets under all but the harshest combination (+30 % demand and no platooning benefit), and even then 82 of 143 neighbourhoods stay comfortable or busy and only 2 % of arterial length overloads. The platooning gain (coupling modules into tight chains) is what buys the margin.

## 5. Limits

- **Synthetic demand.** A gravity model with nine trip purposes and hand-drawn hourly profiles, not observed travel (no SrV or mobile-phone data). The jobs layer is a proxy from OSM POIs and land use scaled to about 2 M workplaces.
- **All-or-nothing routing**, no congestion feedback. Real dispatch would balance load over parallel streets, so hot spots are upper bounds and the bottleneck at Frankfurter Allee is partly an artefact of everyone choosing the same shortest path.
- **Bidirectional use of every street** (modules are narrow; without cars, one-way restrictions lose their purpose) and no turn restrictions.
- **Capacity of 3,000 modules/h/lane** is an assumption for V2V-coordinated platoons, not an empirical figure.
- Rail (S/U/tram) is shown but **not simulated**; the 30 % module share is an assumption standing in for "former car trips and part of the bus trips".
- Fleet reserve (+25 %), 12.5 m² per parking space and 1.2 M cars are round numbers.
- Sample convoys are ≈ 4× smaller than at full density (the departure rule is scaled accordingly: 5 sampled modules stand for 20 real ones). The map shows a 1-in-4 sample.

## 6. What would make it a real study

Replace the gravity demand with SrV/MiD trip diaries, run a congestion-aware assignment (MATSim or SUMO), calibrate platoon capacity with trials, add the rail network as a competing mode, and model charging depots.

## 7. Data

| What | Source and licence |
|---|---|
| Streets, rails, water, parks, POIs, land use | © OpenStreetMap contributors (ODbL), extract by BBBike |
| Residents per block 2023 | Amt für Statistik Berlin-Brandenburg / Einwohnerdichte 2023 (Umweltatlas), CC BY 3.0 DE |
| Neighbourhoods (LOR Bezirksregionen 01.01.2021) | Amt für Statistik Berlin-Brandenburg, via Berlin Geoportal, CC BY 3.0 DE |

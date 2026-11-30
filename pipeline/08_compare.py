"""
08 - RAUPE vs. today's Berlin: the comparison report.

Takes the numbers the simulation produced (sim_results.npz / sim_stats.json) and sets them against
today's car-based Berlin, for the SAME trips. Every row says where its numbers come from:

  MODEL      computed by this project's simulation
  DATA+ASSUM published Berlin figure on one side, a stated assumption on the other
  ESTIMATE   simple physics / unit economics from the PARAMS below
  QUALITATIVE direction is clear, size is not quantified

Writes docs/comparison.md, docs/comparison.json and site/report.html.
Change a number in PARAMS and re-run to see how the case moves.
"""
import json, html
from pathlib import Path
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
S = np.load(ROOT / "data/processed/sim_results.npz")
ST = json.load(open(ROOT / "data/processed/sim_stats.json"))

# ------------------------------------------------------------------ parameters (edit me)
P = dict(
    # --- today's Berlin (published) ---
    cars=1_230_000,                 # passenger cars, Amt fuer Statistik Berlin-Brandenburg, 2022 (329 / 1000 inhabitants in 2024, KBA)
    tomtom_min_per_10km=dict(avg=28.98, am=31.58, pm=34.68),   # TomTom Traffic Index Berlin: 10 km by car, all day / morning / evening rush
    deaths_2024=55, deaths_2025=37, injured_2024=14_505 + 1_919, crashes_2024=133_365,   # Polizei / ASBB
    noise_ge55_lden=1_172_900, noise_share=0.319,               # residents >= 55 dB Lden (road, tram, surface U-Bahn), Laermkartierung 2022
    berlin_co2_mt=13.9, traffic_co2_mt=5.6,                     # Berlin 2023 total; traffic ~30 % (draft BEK 2022)
    nox_share_traffic=0.37, pm10_share_traffic=0.24,            # share of Berlin emissions from road traffic (2015)
    # --- assumptions on today's side ---
    park_search_walk_min=4.0,       # minutes lost looking for a space and walking from it (range 2-8)
    car_g_co2_km=150.0,             # real-world tailpipe CO2 of the Berlin car fleet, g/km (range 130-170)
    ev_car_kwh_km=0.18,             # an all-electric passenger car, kWh/km at the vehicle
    car_cost_eur_km=0.60,           # full cost of owning and driving a car (ADAC order of magnitude), EUR/km
    car_mass_t=1.5, car_local_speed=40.0,   # t, typical speed on local streets today (limits 30-50), km/h
    car_use_h=1.0,                  # hours a typical car is actually driven per day
    parking_m2=12.5,                # m2 per car incl. share of aisle
    # --- assumptions on RAUPE's side ---
    pickup_wait_min=2.0,            # minutes from "summon" until the module is at the door
    mod_kwh_km=0.09,                # kWh/km at the vehicle for a 1.2 m module
    charge_loss=0.10, platoon_saving=0.05,   # charging losses, energy saved by riding in a tight caterpillar
    grid_g_kwh=380.0, grid_g_kwh_2035=100.0,  # German grid mix 2023 (UBA) and an assumed 2035 mix
    mod_mass_t=0.45, mod_local_speed=25.0,
    depot_m2=6.0,                   # m2 per module incl. aisles and chargers
    mod_capex=15_000.0, mod_life_years=5, op_days=330,
    mod_maint_eur_km=0.03, mod_ops_eur_km=0.05, elec_eur_kwh=0.25,
    station_capex=2_000_000.0, station_life=20,
    # --- scaling ---
    days_per_year=300,              # weekday-equivalents used to annualise (conservative)
    persons_per_vehicle=1.3,
    eur_per_hour=10.0,              # illustrative value of one hour
    housing_share=0.10, plot_ratio=2.0, flat_m2=70.0,
    pitch_m2=7140.0, tempelhof_km2=3.55,
)
SF = int(ST["sample_factor"])
N = len(S["dep"])
dep, TOT, L, pu = S["dep"], S["TOT"].astype(float), S["trip_len"].astype(float), S["purpose"]
hr = (dep // 3600) % 24
km = L / 1000.0
trips_day = N * SF
mod_km_day = float(km.sum() * SF)

# ------------------------------------------------------------------ time: same trips by car vs by module
tt = P["tomtom_min_per_10km"]
pace = np.where((hr >= 7) & (hr < 9), tt["am"], np.where((hr >= 16) & (hr < 18), tt["pm"], tt["avg"])) / 10.0   # min per km
car_min = km * pace + P["park_search_walk_min"]
mod_min = TOT / 60.0 + P["pickup_wait_min"]
save = car_min - mod_min
def grp(mask):
    return dict(n=int(mask.sum() * SF), km=float(km[mask].mean()), car=float(car_min[mask].mean()), mod=float(mod_min[mask].mean()),
                save=float(save[mask].mean()), pct=float(100 * save[mask].mean() / car_min[mask].mean()))
G = dict(all=grp(hr >= 0), am=grp((hr >= 7) & (hr < 9)), pm=grp((hr >= 16) & (hr < 18)),
         commute=grp((pu == 0) | (pu == 1)), commute_am=grp(((pu == 0) | (pu == 1)) & (hr >= 7) & (hr < 9)),
         errand=grp((pu == 4) | (pu == 5)), school=grp((pu == 2) | (pu == 3)))
person_trips = trips_day * P["persons_per_vehicle"]
hours_saved_day = float(save.mean() * person_trips / 60)
hours_saved_year = hours_saved_day * P["days_per_year"]
hands_free_h_day = float(TOT.sum() * SF / 3600)            # hours per day nobody has to drive
commute_h_year = G["commute"]["save"] * 2 * 230 / 60       # one commuter, 2 trips, 230 working days (commute_out+back both counted in G)

# ------------------------------------------------------------------ fleet, space
fleet = round(ST["peak_active_modules"] * 1.25)   # peak + 25 % reserve (same as docs)
km_per_mod = mod_km_day / fleet
km_per_car = mod_km_day / P["cars"]
mean_active = float(TOT.sum() * SF / 86400)
util_mod = mean_active / fleet
car_h = km_per_car / 25.0                                   # hours driven per car-day at ~25 km/h
park_km2 = P["cars"] * P["parking_m2"] / 1e6
depot_km2 = fleet * P["depot_m2"] / 1e6
free_km2 = park_km2 - depot_km2
berlin_km2 = 891.0
flats = free_km2 * P["housing_share"] * 1e6 * P["plot_ratio"] / P["flat_m2"]

# ------------------------------------------------------------------ climate / air / energy
conv_km_share = float(ST["convoy_km_share"])
mod_kwh = P["mod_kwh_km"] * (1 + P["charge_loss"]) * (1 - P["platoon_saving"] * conv_km_share / 1.0)
mod_g = mod_kwh * P["grid_g_kwh"]
mod_g35 = mod_kwh * P["grid_g_kwh_2035"]
car_g = P["car_g_co2_km"]
ev_kwh = P["ev_car_kwh_km"] * (1 + P["charge_loss"])
ev_g, ev_g35 = ev_kwh * P["grid_g_kwh"], ev_kwh * P["grid_g_kwh_2035"]
co2_car_t_day = car_g * mod_km_day / 1e6
co2_mod_t_day = mod_g * mod_km_day / 1e6
co2_saved_mt_year = (co2_car_t_day - co2_mod_t_day) * P["days_per_year"] / 1e6
mwh_day = mod_kwh * mod_km_day / 1000

# ------------------------------------------------------------------ safety physics
energy_ratio = (P["mod_local_speed"] / P["car_local_speed"]) ** 2 * (P["mod_mass_t"] / P["car_mass_t"])

# ------------------------------------------------------------------ money
km_life = km_per_mod * P["op_days"] * P["mod_life_years"]
c_capex = P["mod_capex"] / km_life
c_energy = mod_kwh * P["elec_eur_kwh"]
c_stations = 321
c_infra = c_stations * P["station_capex"] / P["station_life"] / (mod_km_day * P["op_days"])
cost_km = c_capex + c_energy + P["mod_maint_eur_km"] + P["mod_ops_eur_km"] + c_infra
mean_km = float(km.mean())
cost_trip_mod = cost_km * mean_km / P["persons_per_vehicle"]
cost_trip_car = P["car_cost_eur_km"] * mean_km / P["persons_per_vehicle"]
capex_total = fleet * P["mod_capex"] + c_stations * P["station_capex"]

def f0(x): return f"{x:,.0f}"
def f1(x): return f"{x:,.1f}"
def pc(a, b): return f"{100 * (a - b) / b:+.0f} %"

# ------------------------------------------------------------------ the rows
# (group, aspect, today, raupe, change, basis, note)
R = []
def row(g, a, t, r, c, b, n=""): R.append(dict(group=g, aspect=a, today=t, raupe=r, change=c, basis=b, note=n))

g = "Time and comfort"
row(g, "Average door-to-door trip", f"{f1(G['all']['car'])} min", f"{f1(G['all']['mod'])} min", f"{f1(-G['all']['save'])} min ({pc(G['all']['mod'], G['all']['car'])})", "DATA+ASSUM",
    f"Same {f1(mean_km)} km trips. Car: TomTom's Berlin pace for the hour of day plus {P['park_search_walk_min']:.0f} min to park and walk. Module: simulated ride plus waiting at a swap station plus {P['pickup_wait_min']:.0f} min to be picked up.")
row(g, "Morning rush hour (07-09)", f"{f1(G['am']['car'])} min", f"{f1(G['am']['mod'])} min", f"{f1(-G['am']['save'])} min ({pc(G['am']['mod'], G['am']['car'])})", "DATA+ASSUM",
    "TomTom: 10 km takes about 31.6 min in the morning peak (19 km/h).")
row(g, "Evening rush hour (16-18)", f"{f1(G['pm']['car'])} min", f"{f1(G['pm']['mod'])} min", f"{f1(-G['pm']['save'])} min ({pc(G['pm']['mod'], G['pm']['car'])})", "DATA+ASSUM",
    "TomTom: 10 km takes about 34.7 min in the evening peak (17 km/h). The module model has no congestion feedback, so read this as best case.")
row(g, "Commute, one way (avg. " + f1(G['commute']['km']) + " km)", f"{f1(G['commute']['car'])} min", f"{f1(G['commute']['mod'])} min", f"{f1(-G['commute']['save'])} min ({pc(G['commute']['mod'], G['commute']['car'])})", "DATA+ASSUM",
    f"A daily commuter gets back roughly {commute_h_year:.0f} hours a year (2 trips x 230 days).")
row(g, "Shopping and errands", f"{f1(G['errand']['car'])} min", f"{f1(G['errand']['mod'])} min", f"{f1(-G['errand']['save'])} min ({pc(G['errand']['mod'], G['errand']['car'])})", "DATA+ASSUM",
    "Short trips gain least on the road (no caterpillar leg) but most from not parking.")
row(g, "Time nobody has to drive", f"every car trip needs a driver", f"{f0(hands_free_h_day / 1000)}k hours a day", f"≈ {f0(hands_free_h_day / 8 / 1000)}k full working days a day", "MODEL",
    "Driver-hours across all module trips. In the module it is time to read, work, sleep, or look out of the window. Not included in the minutes above.")
row(g, "Travel time saved by the city", "-", f"{f0(hours_saved_day / 1000)}k person-hours a day", f"≈ {f0(hours_saved_year / 1e6)} million hours a year (≈ €{hours_saved_year * P['eur_per_hour'] / 1e9:.1f} bn at €{P['eur_per_hour']:.0f}/h)", "ESTIMATE",
    f"Per-trip saving x {f1(person_trips / 1e6)} M person-trips x {P['days_per_year']} weekday-equivalents. The euro figure is illustrative.")
row(g, "Who can travel", "licence, health and a car (or a bus timetable)", "anyone who can press a button", "children, older people, people with disabilities", "QUALITATIVE",
    "Door-to-door service without owning or driving a vehicle. Needs accessible module designs.")

g = "Climate and air"
row(g, "Energy per kilometre", f"{ev_kwh:.2f} kWh (electric car)", f"{mod_kwh:.3f} kWh", f"{pc(mod_kwh, ev_kwh)} vs an electric car", "ESTIMATE",
    f"A 1.2 m, {P['mod_mass_t'] * 1000:.0f} kg module with {P['platoon_saving'] * 100:.0f} % platooning saving on the {conv_km_share * 100:.0f} % of km in caterpillars. A petrol car uses roughly 5-6x as much final energy per km.")
row(g, "CO₂ per kilometre (today's grid)", f"{car_g:.0f} g (today's car fleet)", f"{mod_g:.0f} g", pc(mod_g, car_g), "ESTIMATE",
    f"German grid {P['grid_g_kwh']:.0f} g/kWh. Against an all-electric car fleet the module is still {pc(mod_g, ev_g)} ({ev_g:.0f} g).")
row(g, "CO₂ per kilometre (2035 grid)", f"{car_g:.0f} g (today's car fleet)", f"{mod_g35:.0f} g", pc(mod_g35, car_g), "ESTIMATE",
    f"Assumes {P['grid_g_kwh_2035']:.0f} g/kWh. Against electric cars: {ev_g35:.0f} g.")
row(g, "CO₂ per year for these trips", f"{co2_car_t_day * P['days_per_year'] / 1e6:.2f} Mt", f"{co2_mod_t_day * P['days_per_year'] / 1e6:.2f} Mt", f"−{co2_saved_mt_year:.2f} Mt a year", "ESTIMATE",
    f"= {100 * co2_saved_mt_year / P['traffic_co2_mt']:.0f} % of Berlin's traffic CO₂ ({P['traffic_co2_mt']} Mt) and {100 * co2_saved_mt_year / P['berlin_co2_mt']:.1f} % of all Berlin CO₂ ({P['berlin_co2_mt']} Mt, 2023). Buses, trucks and vans are not included.")
row(g, "Tailpipe NOₓ and exhaust particles", "road traffic emits 37 % of Berlin's NOₓ and 24 % of its PM10 (2015)", "none from the modules", "the exhaust part of that disappears", "QUALITATIVE",
    "Cars are only part of those shares (buses, trucks and abrasion are the rest), so the city-wide drop is smaller than the share.")
row(g, "Tyre, brake and road dust", "cars of ~1.5 t on 40-50 km/h streets", f"modules of ~{P['mod_mass_t'] * 1000:.0f} kg, 25 km/h on local streets", "lower per km", "QUALITATIVE",
    "Tyre wear grows with mass and with speed; electric braking reduces brake dust. Smaller than the exhaust gain, but real.")
row(g, "Making the vehicles", f"{f0(P['cars'] / 1000)}k cars", f"{f0(fleet / 1000)}k modules", f"{pc(fleet, P['cars'])} vehicles built and scrapped", "QUALITATIVE",
    f"Modules wear out faster (≈ {km_per_mod:.0f} km a day, {km_per_mod * P['op_days'] * P['mod_life_years'] / 1000:.0f}k km in {P['mod_life_years']} years) but are lighter and simpler. Net effect per km not quantified here.")

g = "Space and city"
row(g, "Vehicles needed", f"{f0(P['cars'] / 1000)}k cars", f"{f0(fleet / 1000)}k modules", pc(fleet, P['cars']), "MODEL",
    f"Peak {f0(ST['peak_active_modules'])} on the road at {int(ST['peak_active_time_min'] // 60):02d}:{int(ST['peak_active_time_min'] % 60):02d}, plus 25 % reserve. Berlin's other vehicles (buses, trucks, vans) are not included.")
row(g, "Time a vehicle is in use", f"≈ {P['car_use_h']:.1f} h a day ({100 * P['car_use_h'] / 24:.0f} %), parked the rest", f"≈ {24 * util_mod:.1f} h a day ({100 * util_mod:.0f} %)", f"≈ {util_mod / (P['car_use_h'] / 24):.0f}x more use per vehicle", "DATA+ASSUM",
    f"A module drives {km_per_mod:.0f} km a day. Today's figure is the typical German car (about 1 hour of driving a day, assumption). That is why a tenth of the vehicles can do the work.")
row(g, "Land used by parking", f"{f1(park_km2)} km² ({100 * park_km2 / berlin_km2:.1f} % of Berlin)", f"{f1(depot_km2)} km² of depots", f"{f1(free_km2)} km² freed", "DATA+ASSUM",
    f"{P['parking_m2']} m² per car. Not all of it is street kerb: garages and courtyards count. Equal to {free_km2 / P['tempelhof_km2']:.1f} Tempelhofer Felder or {f0(free_km2 * 1e6 / P['pitch_m2'])} football pitches.")
row(g, "If 10 % became housing", "-", f"≈ {f0(flats / 1000)}k homes", "without building on a single park", "ESTIMATE",
    f"{P['housing_share'] * 100:.0f} % of freed land, plot ratio {P['plot_ratio']}, {P['flat_m2']:.0f} m² per home. Illustrative. The other 90 % could be trees, cycle lanes, play streets and water-absorbing ground.")
row(g, "Street width used by a vehicle", "1.8 m car in 3 m lane", "1.2 m module", "two modules fit abreast in one lane", "ESTIMATE",
    "Narrower vehicles let local streets keep their carriageway but give the rest to people, cycles and green.")
row(g, "Heat and rain", "asphalt for storage", "space to unseal", "cooler summer streets, less run-off", "QUALITATIVE",
    "Freed parking can be unsealed and planted. Size depends on how it is reused.")

g = "Safety, health and noise"
row(g, "Road deaths and injuries (Berlin)", f"{P['deaths_2024']} dead in 2024 ({P['deaths_2025']} in 2025), {f0(P['injured_2024'])} injured, {f0(P['crashes_2024'])} crashes", "no human driver, ≤ 25 km/h on local streets", f"crash energy per vehicle on local streets ≈ {100 * (1 - energy_ratio):.0f} % lower", "ESTIMATE",
    f"Kinetic energy ∝ mass x speed²: ({P['mod_local_speed']:.0f}/{P['car_local_speed']:.0f})² x ({P['mod_mass_t']}/{P['car_mass_t']}) = {energy_ratio:.2f}. Direction clear, size depends on how safe the autonomy is. Caterpillars at 45-80 km/h need protected crossings.")
row(g, "Noise", f"{f0(P['noise_ge55_lden'] / 1000)}k residents ({P['noise_share'] * 100:.0f} %) at ≥ 55 dB Lden from road, tram and surface U-Bahn (2022)", "electric, slower on local streets", "quieter residential streets", "QUALITATIVE",
    "Electric drive removes engine noise; below ~25-30 km/h almost all vehicle noise is gone. Arterial caterpillars still make tyre noise.")
row(g, "Walking and cycling", "share the street with fast cars", "slow, small, predictable vehicles", "safer and more pleasant", "QUALITATIVE",
    "Berlin already moves 74 % of in-city trips without a car (SrV 2018). RAUPE is aimed at the other 26 %.")
row(g, "Air next to roads", "NO₂ is mainly a traffic pollutant (Umweltatlas)", "no exhaust", "lower roadside NO₂", "QUALITATIVE", "")

g = "Money"
row(g, "Cost per kilometre", f"≈ €{P['car_cost_eur_km']:.2f} (full cost of a private car)", f"≈ €{cost_km:.2f} (vehicle, energy, upkeep, operations, stations)", f"{pc(cost_km, P['car_cost_eur_km'])}", "ESTIMATE",
    f"Module: capex €{f0(P['mod_capex'])} over {f0(km_life / 1000)}k km = €{c_capex:.3f}/km, energy €{c_energy:.3f}, upkeep €{P['mod_maint_eur_km']:.2f}, remote operations €{P['mod_ops_eur_km']:.2f}, stations €{c_infra:.3f}. Cost, not price: no profit, taxes or subsidies.")
row(g, "Cost of an average trip, per person", f"≈ €{cost_trip_car:.2f}", f"≈ €{cost_trip_mod:.2f}", pc(cost_trip_mod, cost_trip_car), "ESTIMATE", f"{f1(mean_km)} km, {P['persons_per_vehicle']} people per vehicle.")
row(g, "Upfront investment", f"{f0(P['cars'] / 1000)}k private cars already owned", f"≈ €{capex_total / 1e9:.1f} bn", "public or fleet-operator money", "ESTIMATE",
    f"{f0(fleet / 1000)}k modules x €{f0(P['mod_capex'])} plus {c_stations} swap stations x €{P['station_capex'] / 1e6:.0f} M. For scale: of the order of ten kilometres of new U-Bahn.")
row(g, "Household budget", "buying, insuring, parking, repairing a car", "pay per trip", "no ownership costs", "QUALITATIVE", "A shared fleet turns a fixed cost into a variable one.")

# ------------------------------------------------------------------ where RAUPE does not win
LOSE = [
    ("Not much faster on the road.", f"The modelled speed ({ST['mean_speed_kmh']:.0f} km/h door to door) is only modestly above today's Berlin traffic, and the model has no congestion feedback. Stress test: with the modules {100 * (G['all']['car'] / G['all']['mod'] - 1):.0f} % slower than simulated the average trip is still as fast as by car; with zero time lost to parking the break-even is {100 * ((G['all']['car'] - P['park_search_walk_min']) / G['all']['mod'] - 1):.0f} %."),
    ("Six hot-spot neighbourhoods.", "Frankfurter Allee Nord (needs extra capacity), plus Neu-Lichtenberg, Frankfurter Allee Süd, Helmholtzplatz, Prenzlauer Berg Nordwest and Osloer Straße are tight. They need extra convoy lanes or smarter load balancing."),
    ("It replaces cars, not everything.", "Buses, trucks, vans, delivery and construction traffic are not modelled. Their emissions, noise and danger remain."),
    ("It needs technology that has to work.", "Autonomous driving at city scale, reliable coupling at speed, and remote operations. The comparison assumes they do."),
    ("Capital cost sits with someone.", f"Roughly €{capex_total / 1e9:.1f} bn of vehicles and stations, plus depots and chargers on {f1(depot_km2)} km² of land."),
    ("Fewer vehicles means less spare capacity.", "A car that sits unused is a wasteful but robust reserve. A shared fleet needs rebalancing, charging and a plan for disruptions (storms, outages, big events)."),
    ("Jobs and habits change.", "Taxi, ride-hailing and professional driving jobs shrink, and car-related industries lose a market."),
    ("The comparison is a thought experiment.", "Berlin without cars would have been built differently. We compare RAUPE with the real, car-shaped Berlin for the same trips."),
]

SOURCES = [
    ("Car stock 2022 (1.23 M, 319 per 1,000) and 2024 (329 per 1,000, KBA)", "https://www.statistik-berlin-brandenburg.de/"),
    ("Modal split, SrV 2018 (26 % car, 74 % environmental modes)", "https://www.berlin.de/sen/uvk/verkehr/verkehrsdaten/zahlen-und-fakten/mobilitaet-in-staedten-srv-2018/"),
    ("TomTom Traffic Index, Berlin (10 km in ≈ 29 min, rush hour 17-19 km/h)", "https://www.tomtom.com/traffic-index/berlin-traffic/"),
    ("Polizei Berlin, Verkehrsunfallstatistik", "https://www.berlin.de/polizei/aufgaben/verkehrssicherheit/verkehrsunfallstatistik/"),
    ("Berliner Zeitung: 55 dead in 2024, 37 in 2025", "https://www.berliner-zeitung.de/article/berliner-unfallstatistik-2025-mehr-crashs-aber-deutlich-weniger-verkehrstote-10022592"),
    ("Umweltatlas Berlin: air quality and emission shares (2015)", "https://www.berlin.de/umweltatlas/luft/entwicklung-der-luftqualitaet/2018/kartenbeschreibung/"),
    ("Umweltatlas Berlin: noise map 2022", "https://www.berlin.de/umweltatlas/verkehr-laerm/laermbelastung/2022/berechnungsergebnisse-tabellarische-auswertungen/"),
    ("Berlin energy and CO₂ balance 2023 (13.9 Mt)", "https://www.berlin.de/sen/web/presse/pressemitteilungen/2025/pressemitteilung.1604764.php"),
    ("Draft Berlin Energy and Climate Programme (traffic ≈ 30 %, 5.6 Mt)", "https://www.berlin.de/sen/uvk/presse/pressemitteilungen/2022/pressemitteilung.1217480.php"),
]
ASSUME = [
    f"Same trips, same days: the {f1(trips_day / 1e6)} M module trips of the simulated weekday are what today's cars would drive. Annual figures use {P['days_per_year']} weekday-equivalents.",
    f"Parking and walking cost {P['park_search_walk_min']:.0f} min per car trip (plausible range 2-8). Module pick-up costs {P['pickup_wait_min']:.0f} min.",
    f"Car fleet: {P['car_g_co2_km']:.0f} g CO₂/km tailpipe, {P['car_mass_t']} t, {P['car_local_speed']:.0f} km/h on local streets, €{P['car_cost_eur_km']:.2f}/km full cost.",
    f"Module: {P['mod_kwh_km']} kWh/km, {P['mod_mass_t'] * 1000:.0f} kg, 25 km/h on local streets, €{f0(P['mod_capex'])} each, {P['mod_life_years']}-year life.",
    f"Grid: {P['grid_g_kwh']:.0f} g/kWh today, {P['grid_g_kwh_2035']:.0f} g/kWh in 2035 (assumed).",
    "Everything in the 'ESTIMATE' and 'QUALITATIVE' rows is a first-order calculation, not a forecast. Change PARAMS in pipeline/08_compare.py to test your own numbers.",
]

HEAD = [
    ("Fewer vehicles", f"{pc(fleet, P['cars'])}", f"{f0(fleet / 1000)}k modules instead of {f0(P['cars'] / 1000)}k cars"),
    ("Land freed", f"{f1(free_km2)} km²", f"≈ {free_km2 / P['tempelhof_km2']:.0f} Tempelhofer Felder of former parking"),
    ("Time per trip", f"{f1(G['all']['save'])} min less", f"{f1(G['commute']['save'])} min less per commute, {f1(G['pm']['save'])} less in the evening rush"),
    ("CO₂ from these trips", f"{pc(mod_g, car_g)}", f"≈ {co2_saved_mt_year:.1f} Mt a year saved on today's grid"),
    ("Crash energy", f"−{100 * (1 - energy_ratio):.0f} %", "per vehicle on local streets (mass x speed²)"),
    ("Cost per km", f"{pc(cost_km, P['car_cost_eur_km'])}", f"≈ €{cost_km:.2f} vs €{P['car_cost_eur_km']:.2f} for a private car"),
]

OUT = dict(params=P, times=G, headline=[dict(label=a, value=b, sub=c) for a, b, c in HEAD], rows=R,
           derived=dict(fleet=fleet, km_per_module=km_per_mod, km_per_car=km_per_car, util_module=util_mod, util_car=car_h / 24,
                        park_km2=park_km2, depot_km2=depot_km2, free_km2=free_km2, homes_if_10pct=flats, hours_saved_year=hours_saved_year,
                        hands_free_hours_day=hands_free_h_day, mod_g_per_km=mod_g, mod_g_per_km_2035=mod_g35, co2_saved_mt_year=co2_saved_mt_year,
                        energy_ratio_crash=energy_ratio, cost_km=cost_km, capex_total=capex_total, mwh_per_day=mwh_day))
json.dump(OUT, open(ROOT / "docs/comparison.json", "w"), indent=1, default=float)

# ------------------------------------------------------------------ markdown
BASIS = {"MODEL": "model", "DATA+ASSUM": "data + assumption", "ESTIMATE": "estimate", "QUALITATIVE": "direction only"}
md = ["# RAUPE vs. today's Berlin: the case", "",
      "Same trips, two ways of making them: in today's private cars, or in RAUPE modules and caterpillars. Numbers marked *model* come from this project's simulation; the rest combine published Berlin figures with stated assumptions. Read the *basis* column before quoting anything.", "",
      "## At a glance", "", "| | | |", "|---|---|---|"]
for a, b, c in HEAD: md.append(f"| {a} | **{b}** | {c} |")
cur = None
for r in R:
    if r["group"] != cur:
        cur = r["group"]; md += ["", f"## {cur}", "", "| Aspect | Today (cars) | RAUPE | Change | Basis |", "|---|---|---|---|---|"]
    md.append(f"| {r['aspect']} | {r['today']} | {r['raupe']} | **{r['change']}** | {BASIS[r['basis']]} |")
    if r["note"]: md.append(f"| | *{r['note']}* | | | |")
md += ["", "## Where RAUPE does not win", ""] + [f"- **{a}** {b}" for a, b in LOSE]
md += ["", "## Assumptions", ""] + [f"- {a}" for a in ASSUME]
md += ["", "## Sources", ""] + [f"- [{a}]({u})" for a, u in SOURCES]
md += ["", "Reproduce: `python pipeline/08_compare.py` (needs the outputs of steps 01-05).", ""]
(ROOT / "docs/comparison.md").write_text("\n".join(md))

# ------------------------------------------------------------------ html
e = html.escape
cards = "".join(f'<div class="card"><span>{e(a)}</span><b>{e(b)}</b><small>{e(c)}</small></div>' for a, b, c in HEAD)
tabs, cur = [], None
for r in R:
    if r["group"] != cur:
        if cur: tabs.append("</tbody></table></section>")
        cur = r["group"]
        tabs.append(f'<section><h2>{e(cur)}</h2><table><thead><tr><th>Aspect</th><th>Today (cars)</th><th>RAUPE</th><th>Change</th></tr></thead><tbody>')
    tabs.append(f'<tr><th scope="row">{e(r["aspect"])}<span class="tag t-{r["basis"].split("+")[0].lower()}">{BASIS[r["basis"]]}</span></th><td>{e(r["today"])}</td><td>{e(r["raupe"])}</td><td class="chg">{e(r["change"])}</td></tr>')
    if r["note"]: tabs.append(f'<tr class="note"><td colspan="4">{e(r["note"])}</td></tr>')
tabs.append("</tbody></table></section>")
page = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>RAUPE vs. today's Berlin</title>
<style>
:root{{--bg:#fbfaf6;--text:#1a1e2c;--muted:#636a80;--line:rgba(20,24,40,.14);--card:rgba(20,24,40,.045);--accent:#e5560f;--good:#0a7a4b}}
@media (prefers-color-scheme:dark){{:root{{--bg:#0e111b;--text:#e9ecf6;--muted:#98a0b8;--line:rgba(255,255,255,.14);--card:rgba(255,255,255,.05);--accent:#ffb840;--good:#4fe3a1}}}}
*{{box-sizing:border-box}}body{{margin:0;background:var(--bg);color:var(--text);font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}}
main{{max-width:1040px;margin:0 auto;padding:32px 16px 64px}}
h1{{font-size:clamp(26px,4vw,40px);line-height:1.15;margin:0 0 8px}}h2{{margin:40px 0 10px;font-size:22px}}
.lead{{color:var(--muted);max-width:70ch}}
.cards{{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin:24px 0}}
.card{{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 16px;display:flex;flex-direction:column;gap:2px}}
.card span{{color:var(--muted);font-size:13px}}.card b{{font-size:28px;color:var(--good);line-height:1.15}}.card small{{color:var(--muted);font-size:13px}}
table{{width:100%;border-collapse:collapse;font-size:14.5px}}th,td{{text-align:left;vertical-align:top;padding:9px 10px;border-bottom:1px solid var(--line)}}
thead th{{color:var(--muted);font-weight:600;font-size:12.5px;text-transform:uppercase;letter-spacing:.04em}}
tbody th{{font-weight:600;width:22%}}.chg{{font-weight:700;color:var(--good)}}
tr.note td{{color:var(--muted);font-size:13px;padding-top:0;border-bottom:1px solid var(--line)}}
.tag{{display:block;margin-top:3px;font-size:10.5px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}}
.t-model{{color:var(--accent)}}
.lose li,.assume li,.src li{{margin:6px 0}}a{{color:var(--accent)}}
@media (max-width:720px){{table,thead,tbody,tr,th,td{{display:block}}thead{{display:none}}tr{{border-bottom:1px solid var(--line);padding:8px 0}}th,td{{border:0;padding:3px 0}}tbody th{{width:auto}}
td:nth-of-type(1)::before{{content:"Today: ";color:var(--muted)}}td:nth-of-type(2)::before{{content:"RAUPE: ";color:var(--muted)}}tr.note{{border-bottom:1px solid var(--line)}}tr.note td::before{{content:""}}}}
</style></head><body><main>
<p><a href="index.html">← back to the map</a> · <a href="about.html">About</a></p>
<h1>RAUPE vs. today's Berlin: the case</h1>
<p class="lead">The same trips made two ways: in today's private cars, or in RAUPE modules and caterpillars. The label under each row says how solid the number is: <b>model</b> (from the simulation), <b>data + assumption</b>, <b>estimate</b> or <b>direction only</b>.</p>
<div class="cards">{cards}</div>
{"".join(tabs)}
<section class="lose"><h2>Where RAUPE does not win</h2><ul>{"".join(f"<li><b>{e(a)}</b> {e(b)}</li>" for a, b in LOSE)}</ul></section>
<section class="assume"><h2>Assumptions</h2><ul>{"".join(f"<li>{e(a)}</li>" for a in ASSUME)}</ul></section>
<section class="src"><h2>Sources</h2><ul>{"".join(f'<li><a href="{u}" target="_blank" rel="noopener">{e(a)}</a></li>' for a, u in SOURCES)}</ul></section>
<p class="lead">Generated by <code>pipeline/08_compare.py</code> from the simulation outputs. Code and data stay open; change a parameter and re-run.</p>
</main></body></html>"""
(ROOT / "site/report.html").write_text(page)
print(json.dumps({k: v for k, v in OUT["derived"].items()}, indent=1))
print("time:", {k: (round(v["car"], 1), round(v["mod"], 1), round(v["save"], 1)) for k, v in G.items()})
for a, b, c in HEAD: print(f"  {a:22s} {b:14s} {c}")

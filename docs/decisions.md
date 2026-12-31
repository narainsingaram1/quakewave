# Decisions

Short notes on choices that were open in the plan, or that changed while building.

**Stations and cities.** The network is fixed: 202 strong-motion sites that ran from July 2019 to 2024, at least 14 km apart. Every earthquake uses the same list, so the answer cannot leak into the network. Nine cities are shown, from Ridgecrest to El Centro.

**Strong motion first.** Live and replayed data use HN channels. Broadband sensors clip close to a large earthquake, which is when the warning matters most. The model is trained on both kinds.

**SCEDC instead of STEAD for training.** SCEDC's own event files and analyst picks give 23,847 clean clips from 416 earthquakes in the region the system serves, on the sensors it uses. STEAD is 85 GB, worldwide, and mostly broadband. The checks planned for STEAD (repeated channels, bad labels, gaps) run on this data.

**Redpanda's license.** The Business Source License allows everything here; it forbids only selling Redpanda itself as a service. The code uses the plain Kafka protocol, so Apache Kafka would work with a change of address.

**QuakeFlow.** Ideas only. No code was copied, so its license does not apply.

**One extra topic, `runs.v1`.** Every service needs the replay clock, and ingest needs a place to resume from. A small compacted topic does both without making the live path depend on the database.

**Two paths in the gateway.** Browsers are updated straight from the event stream. Storage follows separately and waits for the database if it must. Both apply the same pure function to the same input, so they reach the same alert states.

**Commits that trail behind.** The windower and the associator commit their position 8 and 150 seconds late on purpose. After a restart they re-read just enough to rebuild their memory. Repeats are harmless, because every message ID is derived from its content.

**Onset times.** The network decides whether there is a P-wave. An Akaike picker on the filtered trace, limited to samples already received, decides when.

**Killing a scorer.** On Kubernetes the gateway deletes a pod. RBAC cannot filter by label, so an admission policy makes the API server check the label. With Compose the scorer has a crash endpoint instead: handing the gateway the Docker socket would give it the whole machine.

**Mainshocks after foreshocks.** The first version treated the Ridgecrest mainshock as the coda of a small earthquake a few seconds earlier. Arrivals far stronger than a known earthquake can explain now stand alone. `TestMainshockRightAfterAForeshock` keeps it that way.

**Left out.** The fault-aware alert rule and its experiment belong to the research track and are not built. The benchmark, seeds and fault switches it needs are in place.

**A fix made after the first held-out run.** The search for a source used to centre on the earliest pick in the buffer, which could be a stray one far away. A live test with a longer lead-in showed the Ridgecrest alert 8 seconds late because of it. The fix (centre on the newest pick, use the stations nearest to it) was found from that replay and checked on validation earthquakes, but it came after the held-out results had been seen once, so read the benchmark with that in mind. The thresholds did not change. `TestStrayPicksDoNotDelayTheAlert` covers it.

**Three faults the failure tests found.** All three would have turned a short outage into a long one.

- A windower catching up on a backlog built batches larger than the brokers accept, and then hung while shutting down. Batches are now capped below the limit and shutdown cannot block.
- A scorer catching up used over 1 GB, was killed for it, and restarted into the same backlog for ever. It now scores 128 windows at a time and peaks near 360 MB.
- When a broker vanished, clients waited up to 34 s for a dead connection to answer. Network timeouts are now a few seconds.

**After a long outage, estimates can be rough for a moment.** Scorers work through a backlog in parallel, so old picks reach the associator out of order. The first alert during normal running is not affected.

**Your place stays in the browser.** The countdown and shaking for a visitor's own place are worked out on the page from the public event stream. The server never learns where anyone is, and the feature also works on the static site.

**Shaking from distance to the source, not to the fault.** The system knows a point and a size, not which way a fault is breaking, so the hypocentral version of Allen, Wald and Worden (2012) is the honest match. It ran high on Ridgecrest and Westmorland (0.6 and 0.8 of a level). It is used as published, because four earthquakes are too few to correct it with.

**The world from open data only.** Watch and Your place use stations whose data anyone can get, from twelve data centres, thinned to 14 km apart. That is the spacing of the network the alert timing was measured on; dense local arrays would make alerts look faster than was ever measured. Where the fourth station is over 150 km away, they show no number.

**One ID per earthquake.** An event's ID came from its first station and a 10-second slot, so a mainshock seconds after a foreshock could get the same ID and be dropped as a repeat. No California recording showed this; the 2016 Visso earthquake in Italy did. A second event in the same slot now gets its own ID. The California benchmark is unchanged. `TestForeshockAndMainshockGetTheirOwnIDs` covers it.

**Lifelines as files, not a live query.** Infrastructure is fetched once from OpenStreetMap and stored in 10-degree tiles, about 50 MB in all, so the site needs no map server and works offline. A browser loads only the tiles near an earthquake. Volunteers' data is shown as it is, apart from joining places mapped twice.

**No verdict without an alert time.** Where too few open stations exist, a lifeline is grey, not red. People can enter their own network's time instead.

**ShakeMap first.** From size and depth alone, a third of the test earthquakes were off by more than two times. USGS maps use recordings, soil and the fault, so they are used whenever they exist, and the page says which one it is showing.

**No web worker for the counting.** The largest case, the 2011 Tohoku earthquake, takes under 0.1 s on a laptop, so a worker would add loading code and save nothing anyone could notice.

**Aftershocks from the published model, fitted here.** Reasenberg and Jones (1989) with the spread between sequences of Page and others (2016) is what USGS uses, has four numbers, and can be checked. A learned model would need far more care to show it is better. It is fitted on magnitude 5 and up because catalogs are complete there worldwide. An earthquake later followed by a larger one stays in the test, because nobody could have known.

**A fault line only for simulated earthquakes.** On the ten earthquakes with USGS counts, drawing the fault as a line instead of a point brought the counts only slightly closer on average, but clearly closer for the longest faults. Its direction is not known for past earthquakes here, and most of those have a ShakeMap, so only simulations use it.

**Live opens with nothing chosen.** Opening on one earthquake hid the rest of the world, and the largest of the day is often under open sea.

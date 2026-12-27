# Architecture

```mermaid
flowchart LR
  archive[(SCEDC recordings)] --> ingest
  seedlink([EarthScope SeedLink]) --> ingest
  ingest -- waveforms.raw.v1 --> windower
  windower -- waveforms.windows.v1 --> scorer["scorer ×2+"]
  windower -- station.health.v1 --> associator
  scorer -- picks.v1 --> associator["associator (active + standby)"]
  associator -- events.v1 --> gateway["gateway ×2"]
  gateway --> db[(PostgreSQL + PostGIS)]
  gateway -- alerts.v1 --> log[(Redpanda)]
  gateway -- WebSocket --> browser
```

| Service | Language | Keeps in memory | After a crash |
|---|---|---|---|
| ingest | Go | the replay position | resumes from the last position saved in `runs.v1` |
| windower | Go | 32 s of samples per station | re-reads the last 8 s |
| scorer | Python, ONNX Runtime | nothing | another scorer takes its partitions |
| associator | Go | open earthquakes | the standby reads `events.v1`, then the last 150 s of picks, and continues with the next revision |
| gateway | Go | what browsers see | browsers reconnect and get a snapshot; storage resumes from its committed position |

## Why nothing is lost or doubled

1. A packet counts as *accepted* once a majority of brokers has it. Ingest saves its position only after that.
2. Every service publishes its output before committing its input. A crash in between means the input is read again.
3. Message IDs are derived from content (run, station, time), so a repeat has the same ID as the original.
4. The database allows one alert per run, event and revision. The alert and the message announcing it are written in one transaction, then relayed.
5. Browsers get numbered updates. A gap in the numbers makes them ask again from the last one they saw.

## Topics

| Topic | Key | Contents | Kept |
|---|---|---|---|
| `waveforms.raw.v1` | station | one-second packets, three components | 24 hours |
| `waveforms.windows.v1` | station | 4-second windows every 250 ms, 4.8 KB each | 1 hour |
| `picks.v1` | region | P and S detections with confidence | 7 days |
| `events.v1` | event | location and magnitude, by revision | 30 days |
| `alerts.v1` | event | alert state changes | 30 days |
| `station.health.v1` | station | gaps, delay, last packet | 7 days |
| `runs.v1` | run | replay clock, faults, resume points | compacted |
| `dead-letter.v1` | original key | messages that failed validation | 7 days |

Formats are in [`proto/`](../proto/quakewave/v1/quakewave.proto), registered with the schema registry at startup, and checked for compatibility on every pull request.

## Finding the earthquake

**Location.** A new pick is grouped only with picks a P-wave could physically connect it to. If at least four stations remain, a grid search looks for the source and start time that explain the most arrivals within 1.3 s, using travel times through the Hadley-Kanamori layered crust. Healthy stations near a candidate source that should have triggered and did not count against it. At least half of the stations the P-wave has passed must agree.

**Magnitude.** `M = 5.39 + 1.23 log10(Pd) + 1.38 log10(R)` (Kuyuk and Allen, 2013), where Pd is the peak vertical displacement in cm during the first seconds of the P-wave and R the distance in km. The median over stations is used. It saturates for very large earthquakes.

**Alert.** `candidate → issued → updated → ended`, or `cancelled`. An alert is issued from magnitude 3.5, unless too few nearby stations are healthy.

## Tracing

Each packet starts a trace that follows it through every service to the browser update. The collector keeps only traces that led to a pick. `make monitoring` starts it locally; open Grafana at `localhost:13000` and search Tempo for `qw.has_pick=true`.

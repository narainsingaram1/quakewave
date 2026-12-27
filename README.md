# QuakeWave

Earthquake early warning on real recordings. QuakeWave spots the first, weaker P-waves of an earthquake at several stations, works out where it is and how big, and counts down to the stronger S-waves at nearby cities. It runs on replays of real Southern California earthquakes and on a live public feed.

**This is a research simulation. It does not warn anyone.** For real alerts in California, use the MyShake app.

![The dashboard during the Ridgecrest replay](docs/images/watch.jpg)

## Try it

You need a working Docker (Docker Desktop, or `colima start`) and about 4 GB of free memory.

```bash
make demo
```

This builds the services, starts them, and replays the magnitude 7.1 Ridgecrest earthquake of July 2019 at true speed. Open <http://localhost:8090>. The first build takes a few minutes.

To start replays or break things from the page, sign in as `admin` with the password in the `.env` file that `make demo` created.

| Command | What it does |
|---|---|
| `make live` | Also follow the public live feed (about 50 stations, 5 to 10 s behind) |
| `make monitoring` | Add Grafana at <http://localhost:13000>, with metrics and traces |
| `make failure-tests` | Kill services, drop stations and delay data during a replay |
| `make kind-up` | Run the same system on a local Kubernetes cluster |
| `make down` | Stop everything |
| `make help` | List every command |

## How well does it work?

<!-- results:start -->
Measured on 19 held-out earthquakes (15 of magnitude 4 or more) and 40 quiet minutes, the quick version of the benchmark:

| | QuakeWave model | STA/LTA, the classic detector |
|---|---|---|
| Earthquakes alerted | 14 of 15 | 15 of 15 |
| False alerts | 0 | 0 |
| First alert after the earthquake began, median | 6.5 s | 6.6 s |
| Median warning in cities within 150 km | 22 s | 21 s |
| Location error, final, median | 1.2 km | 1.0 km |
| P-waves found within 2 s, single station | 97% | 88% |

At a single station the two are compared at the same rate of false picks. Once four stations have to agree, both detectors do about equally well on these earthquakes. The magnitude 7.1 Ridgecrest earthquake gets its first alert after 6.4 s, and is sized at 6.3: too low, as is typical for very large earthquakes.

Failure tests during the Ridgecrest replay: 6 of 6 passed, with 0 accepted packets lost and 0 duplicate alerts.
<!-- results:end -->

The full report, with the rules that were fixed beforehand, is in [docs/benchmark.md](docs/benchmark.md) and on the dashboard's Results page.

## How it works

```
recordings or live feed
   ingest (Go)         one-second packets per station
   windower (Go)       puts them in order, marks gaps, cuts 4-second windows
   scorer (Python)     finds P-waves and S-waves with a small neural network
   associator (Go)     needs 4 stations to agree, then locates and sizes the earthquake
   gateway (Go)        stores alerts and streams them to the browser
```

The services pass messages through Redpanda, so any one of them can crash and pick up where it stopped. [docs/architecture.md](docs/architecture.md) explains how nothing gets lost or doubled.

## What is where

| Folder | Contents |
|---|---|
| `proto/` | Message formats |
| `services/` | The five services, and `qwtool` for offline jobs |
| `ml/` | Data checks, training, export |
| `web/` | Next.js dashboard |
| `bench/` | Earthquake list, benchmark, failure tests |
| `deploy/` | Docker Compose, Helm chart, Terraform, monitoring |
| `data/` | Station network, cities, four replays (25 MB) |
| `docs/` | [Decisions](docs/decisions.md), [model card](docs/model-card.md), [AWS guide](docs/deploy-aws.md), [runbooks](docs/runbooks) |

## Developing

You also need Go 1.26, Node 24, Python 3.13, and [Buf](https://buf.build) if you change the message formats.

```bash
make venv
```
```bash
make test
```

`cd web && NEXT_PUBLIC_GATEWAY=http://localhost:8090 npm run dev` starts the dashboard with hot reload. Add `QW_ALLOWED_ORIGINS: http://localhost:3000` to the gateway in `deploy/compose/compose.yaml` first.

Some places to extend it:

- **Another earthquake:** `cd ml && .venv/bin/python -m quakewave_ml.bundle replay <SCEDC event id> --slug my-quake --title "My quake"`. It shows up in the replay list.
- **Another city:** add it to `data/targets.json` and `web/public/data/targets.json`.
- **Another model:** export an ONNX file that takes `(n, 400, 3)` and returns `(n, 400, 3)` probabilities, next to a `detector.json` card, then run `make benchmark`.
- **Another alert rule:** `services/internal/alert` is one pure function, and `services/internal/assoc` holds the association settings.

## Limits

- Places close to the source get no warning. The S-wave is there before four stations can agree.
- Very large earthquakes are underestimated at first. The estimate carries an uncertainty and is revised as data comes in.
- Warning times come from replays with a simulated network delay, not from years of live operation.
- It covers Southern California only.
- It has not been deployed to AWS yet. The Terraform validates, and the chart runs on a local cluster.
- The 24-hour soak test and the full 55-earthquake benchmark are ready to run but have not been. `make soak-test` and `QW_BENCH=full make benchmark` do so.

## Credits

The design follows [QuakeFlow](https://github.com/AI4EPS/QuakeFlow) (Zhu and others); no code was taken from it. Waveforms, picks and catalog: Southern California Earthquake Data Center, Caltech, [doi:10.7909/C3WD3xH1](https://doi.org/10.7909/C3WD3xH1), and the Southern California Seismic Network, [doi:10.7914/SN/CI](https://doi.org/10.7914/SN/CI). Live data: EarthScope. Magnitudes: Kuyuk and Allen (2013). Travel times: Hadley and Kanamori (1977). Map: Natural Earth, Mapzen terrain tiles, and GEM Global Active Faults (CC BY-SA 4.0).

Licensed under [Apache 2.0](LICENSE).

# Benchmark report

Written by `make benchmark`. Do not edit by hand.

Model `tcn-05ef6923`, earthquake list `d44676fcb954`. Ranges in brackets are 95% intervals from resampling whole earthquakes.

## Rules, fixed before the results

- Local earthquakes in the SCEDC catalog, 32-37 N, 121-114 W, magnitude 4.0 or more.
- No other earthquake of magnitude 3.5 or more in the 2 minutes before or after.
- Ridgecrest sequence (July-December 2019): the 14 largest. Everything else from the test period: all.
- Plus 8 random earthquakes of magnitude 3.0 to 3.9. An alert there is neither required nor wrong.
- Plus 8 random 20-minute periods with no cataloged earthquake of magnitude 1.8 or more, for false alerts.
- Tuning uses the same rules on January-June 2020, which shares no earthquake with the test set.
- This is the quick subset: every third test earthquake in time order plus the largest, and the first two quiet periods. `QW_BENCH=full make benchmark` runs the whole list.
- An alert is false if the catalog has no earthquake within 100 km and 30 s.
- Warning time is the S-wave arrival at a city minus the time the alert reached the gateway, including 0.05 s of processing measured on the running system. Cities within 150 km count.

## Earthquakes

| | QuakeWave model | STA/LTA, same association |
|---|---|---|
| Qualifying earthquakes alerted | 14 of 15 | 15 of 15 |
| Missed | 1 (6.7%) | 0 (0.0%) |
| False alerts during earthquake recordings | 0 | 0 |
| False alerts in quiet periods | 0 in 0.67 h | 0 in 0.67 h |
| Second alert for the same earthquake | 0 | 0 |
| First alert after the earthquake began | 6.5 s (6.0 to 6.8; worst cases 5.0 and 8.2; n=14) | 6.6 s (6.2 to 6.8; worst cases 5.0 and 8.9; n=15) |
| Radius with no warning | 20.0 km (18.0 to 21.0; worst cases 16.0 and 26.0; n=14) | 20.0 km (19.0 to 22.0; worst cases 16.0 and 28.0; n=15) |
| Median warning, cities within 150 km | +22.2 s (+16.9 to +27.0; worst cases -2.1 and +32.7; n=14) | +20.8 s (+16.2 to +27.6; worst cases -2.1 and +32.7; n=15) |
| Location error, first alert | 2.1 km (1.7 to 3.5; worst cases 0.4 and 11.6; n=14) | 2.1 km (1.7 to 3.5; worst cases 0.4 and 10.0; n=15) |
| Location error, final | 1.2 km (0.9 to 1.6; worst cases 0.5 and 2.0; n=14) | 1.0 km (0.9 to 1.6; worst cases 0.4 and 2.7; n=15) |
| Magnitude error, first alert | -0.1 (-0.1 to +0.0; worst cases -0.4 and +0.5; n=14) | -0.1 (-0.1 to -0.0; worst cases -0.4 and +0.4; n=15) |
| Magnitude error, final | -0.1 (-0.2 to +0.0; worst cases -0.3 and +0.3; n=14) | -0.1 (-0.2 to -0.0; worst cases -0.3 and +0.2; n=15) |
| Predicted S-arrival error | -0.2 s (-0.4 to +0.2; worst cases -3.7 and +2.0; n=37) | -0.0 s (-0.4 to +0.2; worst cases -3.2 and +1.3; n=39) |

## Single stations

| | QuakeWave model | STA/LTA |
|---|---|---|
| Recall, 1 s after the P-wave | 91.7% | 80.8% |
| Recall, 2 s after the P-wave | 96.8% | 87.8% |
| Recall, 4 s after the P-wave | 97.3% | 89.7% |
| Precision, 1 s after the P-wave | 77.2% | 90.8% |
| Precision, 2 s after the P-wave | 78.1% | 91.5% |
| Precision, 4 s after the P-wave | 78.2% | 91.6% |
| P-wave timing error, median | 0.03 s | 0.029 s |
| False picks per station per day, quiet data | 34.1 | 38.1 |

### By magnitude

Recall 2 s after the P-wave.

| | Stations | QuakeWave model | STA/LTA |
|---|---|---|---|
| 3.0 to 3.9 | 106 | 98.1% | 90.6% |
| 4.0 to 4.4 | 391 | 97.7% | 88.8% |
| 4.5 and up | 308 | 95.1% | 85.7% |

### By distance

Recall 2 s after the P-wave.

| | Stations | QuakeWave model | STA/LTA |
|---|---|---|---|
| under 50 km | 167 | 100.0% | 94.6% |
| 50 to 100 km | 307 | 98.7% | 93.8% |
| 100 to 200 km | 312 | 94.5% | 79.8% |
| over 200 km | 19 | 73.7% | 63.2% |

### Against PhaseNet

The 118 nearest strong-motion arrivals from every second earthquake in this benchmark. PhaseNet is the original pretrained model at its usual threshold of 0.3, reading 30 seconds at a time. It holds up very well even when cut off early, so our model's advantage is over STA/LTA, not over PhaseNet: it is smaller and needs only 4 seconds of history. Compare recall only. Precision is counted over different stretches of noise: up to 30 s for PhaseNet, at least 45 s for the other two.

| Detector | Signal after the P-wave | Recall | Precision |
|---|---|---|---|
| PhaseNet | 10 to 22 s (its full 30 s window) | 98.3% | 100.0% |
| PhaseNet | 1 s | 99.2% | 90.0% |
| PhaseNet | 2 s | 100.0% | 96.7% |
| PhaseNet | 4 s | 98.3% | 98.3% |
| QuakeWave model | 1 s | 98.3% | 73.0% |
| QuakeWave model | 2 s | 100.0% | 73.3% |
| QuakeWave model | 4 s | 100.0% | 73.3% |
| STA/LTA | 1 s | 94.9% | 92.6% |
| STA/LTA | 2 s | 95.8% | 92.6% |
| STA/LTA | 4 s | 95.8% | 92.6% |

### By sensor and damage

Validation clips, January to June 2020. Compare rows with each other.

| Condition | Clips | Recall at 2 s |
|---|---|---|
| Strong-motion sensors (HN) | 1921 | 97.3% |
| Broadband sensors (HH) | 1597 | 99.1% |
| Strong-motion subset, undamaged | 1200 | 97.2% |
| One horizontal channel missing | 1200 | 98.4% |
| Vertical channel missing | 1200 | 86.8% |
| Half-second gap just before the P-wave | 1200 | 92.9% |

## Promotion check

| Rule | Measured | Result |
|---|---|---|
| Beats STA/LTA two seconds after the P-wave arrives | 96.8% against 87.8% of arrivals found | Pass |
| At most 40 false picks per station per day on quiet data | 34.1 per station per day | Pass |
| ONNX output matches TensorFlow within 0.0001 | largest difference 3.0e-07 | Pass |

## Speed on the running system

Three-node kind cluster with three brokers on one laptop, 135 stations at true speed.

| Measure | Target | Measured |
|---|---|---|
| Window to pick, 99th percentile | under 500 ms | 39 ms |
| Fourth station's pick to alert | under 250 ms | 4 ms |
| Alert to browser, 99th percentile | under 200 ms | under 5 ms |
| Longest wait when a pod is killed | under 10 s | 5.8 s |
| Accepted packets lost | 0 | 0 |
| Duplicate alerts | 0 | 0 |

## Failure tests

The magnitude 7.1 Ridgecrest earthquake, replayed at true speed with one thing broken each time. A clean run alerts 6.3 s after the earthquake begins.

| Fault | First alert | Change | Packets lost | Duplicate alerts | Result |
|---|---|---|---|---|---|
| Kill one scorer | 6.3 s | +0.0 s | 0 | 0 | Pass |
| Kill the active associator | 6.3 s | +0.0 s | 0 | 0 | Pass |
| Stop one of three brokers | 6.3 s | +0.0 s | 0 | 0 | Pass |
| Database down for 30 s | 6.3 s | +0.0 s | 0 | 0 | Pass |
| Browser loses its connection for 10 s | 6.3 s | +0.0 s | 0 | 0 | Pass |
| 30% of stations offline | 6.8 s | +0.5 s | 0 | 0 | Pass |

## Slowest and missed

| Earthquake | Magnitude | First alert | Final magnitude |
|---|---|---|---|
| 2020-10-01, Westmorland, CA (`39641768`) | 4.1 | missed |  |
| 2021-08-27, Bodfish, CA (`40024128`) | 4.0 | 8.24 s | 4.08 |
| 2019-07-07, Searles Valley, CA (`38472279`) | 4.5 | 7.04 s | 4.43 |
| 2019-07-06, Searles Valley, CA (`38460311`) | 4.6 | 6.87 s | 4.83 |
| 2022-05-26, Trona, CA (`40027143`) | 4.3 | 6.83 s | 4.36 |
| 2020-09-30, Westmorland, CA (`39641064`) | 4.3 | 6.66 s | 4.18 |
| 2019-07-17, Coso Junction, CA (`38585023`) | 4.4 | 6.56 s | 4.2 |
| 2021-02-12, Olancha, CA (`39550567`) | 4.0 | 6.51 s | 3.89 |

## The bundled replays

Chosen because they are interesting, so they do not count towards the numbers above. The magnitude 7.1 cannot be in the benchmark: its aftershocks began at once, and the rules ask for isolated earthquakes.

| Earthquake | Magnitude | First alert | First estimate | Final estimate | Location error |
|---|---|---|---|---|---|
| Ridgecrest mainshock | 7.1 | 6.4 s | 5.8 | 6.3 | 2.4 km |
| Westmorland | 5.2 | 6.89 s | 5.7 | 5.6 | 0.5 km |
| Ojai | 5.1 | 6.45 s | 5.6 | 5.3 | 1.3 km |
| South El Monte | 4.5 | 5.73 s | 4.3 | 4.5 | 0.9 km |

## Context

ShakeAlert reported a 7.4% false alert rate and a 22.6% missed event rate for magnitude 4.5 and above in 2019-2023. Different events, stations and rules make a direct comparison invalid.

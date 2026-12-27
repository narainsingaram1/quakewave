# Model card

**What it does.** Reads 4 seconds of ground motion from one station (three components at 100 Hz) and says, for every sample, whether it looks like noise, a P-wave or an S-wave.

**What it is for.** Feeding QuakeWave's associator, which needs four stations to agree. On its own it is not an earthquake detector, and it must not be used for public safety.

**Architecture.** A causal convolutional network in Keras: one input layer, seven residual blocks with dilations 1 to 64, 32 filters, 45,315 parameters. Every convolution pads on the left only, so no output depends on later samples. A test checks this on the shipped file.

**Training data.** SCEDC event recordings and analyst picks, January 2016 to June 2019: 23,847 clips from 416 earthquakes of magnitude 2.5 and up, both strong-motion (HN) and broadband (HH). Plus 1,000 five-minute recordings with no cataloged earthquake nearby in time. The checks removed 840 clips with no visible arrival at the pick and 6 with gaps.

**Splits.** By time, so all recordings of an earthquake stay together. Validation is January to June 2020. The test period is July 2019 onward except those months, which includes the whole Ridgecrest sequence. Code refuses to train if an earthquake appears in two splits.

**Preprocessing.** Offset removal, a causal 1-20 Hz filter, and one scale per window. The live scorer and training import the same file, and a golden test compares them on a real recording that went through the Go windower.

**Augmentation.** Shifted arrivals, recorded noise from other stations, gaps, missing components, clipping, spikes and steps. After one third and two thirds of training, the quiet windows the model got wrong were added back with extra weight.

**Thresholds.** The lowest P threshold that keeps false picks on quiet validation data at or below 40 per station per day. STA/LTA is tuned to the same limit.

**Results.** See [benchmark.md](benchmark.md). That page is generated; this one is not, so numbers live there.

**Known weaknesses.**

- It learned from analyst picks, which favour clear arrivals. Weak ones are under-represented.
- S-wave picks are weaker than P-wave picks and are not used for location.
- Strong-motion noise recordings start in 2019, so older noise is mostly broadband.
- Normalising each window hides absolute size. A tiny nearby event and a large distant one can look the same until the associator compares stations.

**Reproducing it.** `make train` rebuilds data and model. Data hashes, code hash, settings and seed are in `services/scorer/models/detector.json` and in MLflow (`ml/mlruns.db`). GPU or CPU differences can change the last digits.

# Many picks but no earthquake

**What it means.** The model is firing on noise. Four stations must agree on one source before an alert, so this rarely becomes a false alert, but it hides real picks.

1. Which stations? `SELECT station, count(*) FROM picks WHERE saved_at > now() - interval '10 min' GROUP BY 1 ORDER BY 2 DESC LIMIT 10;`
2. One or two stations: a faulty sensor or nearby work. Take the station out of `data/stations/network.json` and redeploy.
3. Many stations: wind, a storm, or a distant large earthquake. Check the USGS feed.
4. After a model change: roll the model back, then add the noise to the training set.

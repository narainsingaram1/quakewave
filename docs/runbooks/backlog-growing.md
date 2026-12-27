# Backlog growing, or picks are slow

**What it means.** A consumer is reading more slowly than messages arrive. Every second of backlog is a second of lost warning.

1. Look at *Backlog by consumer* in Grafana and note which group is behind.
2. `scorer`: is *Windows scored per second* flat? Check that at least two scorers are ready (`kubectl get pods -l app.kubernetes.io/component=scorer`). If they are at their CPU limit, raise `scorer.minReplicas`. KEDA adds pods for sustained load, but new pods take longer to start than an earthquake lasts.
3. `windower` or `associator`: look for errors or a restart loop in the logs. One slow partition usually means one bad station; check `dead-letter.v1`.
4. `gateway-store`: the database is slow or down. Live alerts do not depend on it. See PostgreSQL first.
5. If the backlog is old and no earthquake is under way, you may skip ahead: `rpk group seek <group> --to end`. This drops the skipped data, so write down when and why.

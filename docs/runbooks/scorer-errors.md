# Scorer errors, or too few scorers

**What it means.** A scorer crashed or messages are being rejected. Another scorer takes over its partitions within about 7 seconds, and nothing is lost: positions are committed only after picks are safe.

1. `kubectl logs -l app.kubernetes.io/component=scorer --previous` shows the reason.
2. `picks were not accepted`: the brokers refused writes. Check the Redpanda cluster health first.
3. `model expects pre-N`: the model and the image do not match. Roll back: `make rollback`.
4. Rejected messages: read one with `rpk topic consume dead-letter.v1 -n 1`. The `reason` field says what was wrong. A burst right after a release means a format change; roll back.
5. Fewer than two scorers while pods are pending: the cluster is out of CPU. Add a node.

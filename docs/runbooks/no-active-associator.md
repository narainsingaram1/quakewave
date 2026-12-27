# No active associator, or more than one

**What it means.** Exactly one instance should own the region. With none, no earthquake can be declared. More than one for over 15 seconds should be impossible, because the owner is whoever holds the partition.

1. None: are the pods ready? A standby takes over within about 8 seconds of a crash. Longer means it cannot reach the brokers; check their health.
2. `rpk group describe associator` shows who holds each partition of `picks.v1`.
3. More than one: an old pod is cut off and has not noticed. Delete the one that `rpk group describe` does not list. Duplicate revisions are ignored by the database key, so no duplicate alert reaches anyone.

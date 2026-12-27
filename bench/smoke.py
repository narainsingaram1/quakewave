"""Replay one short earthquake on a deployed system and wait for its alert."""

import sys

from stack import Gateway, wait_for

g = Gateway(sys.argv[1])
g.sign_in()
run = g.start("ridgecrest-m71", 1, leadSeconds=20, tailSeconds=30)
found = wait_for(lambda: [e for e in g.call("GET", f"/api/runs/{run}/events") if e["magnitude"] >= 5], 90, "an alert", 2)
print("alert stored:", found[0])

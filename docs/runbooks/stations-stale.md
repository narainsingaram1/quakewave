# Many stations are not reporting

**What it means.** Over 30% of stations are silent or full of gaps. The dashboard shows "coverage reduced" and new alerts near those stations are held back. That is intended.

1. Is it everything or one area? The map marks offline stations with a cross.
2. Everything: check ingest. For the live feed, look for `live feed disconnected` in its log. It reconnects by itself with growing waits; do not restart it in a loop, because the operators ask for few connections.
3. Check the operator's status page before digging into our side. The public feed has no uptime guarantee.
4. One area: the stations' own telemetry is probably down. There is nothing to fix here.

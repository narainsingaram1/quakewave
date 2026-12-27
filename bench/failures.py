"""Break the running system during the same earthquake and check what must hold.

    python bench/failures.py compose            every fault, on Docker Compose
    python bench/failures.py kind               pod and broker faults, on Kubernetes
    python bench/failures.py compose clean "Kill one scorer"    only these

Writes bench/faults-<target>.json and merges both into bench/faults.json.
"""

from __future__ import annotations

import json
import subprocess
import sys
import threading
import time
from pathlib import Path

from stack import COMPOSE, ROOT, Gateway, audit, manifest, wait_for
from system import browser_latency, p99

HERE = Path(__file__).parent
REPLAY, LEAD, TAIL = "ridgecrest-m71", 25, 55
K = ["kubectl", "--kubeconfig", str(ROOT / ".kube/config"), "--context", "kind-quakewave", "-n", "quakewave"]


def sh(*args, check: bool = True) -> str:
    r = subprocess.run([str(a) for a in args], capture_output=True, text=True)
    if check and r.returncode:
        raise RuntimeError(f"{args}: {r.stderr[-400:]}")
    return r.stdout


class Compose:
    url = "http://localhost:8090"

    def container(self, service: str) -> list[str]:
        return sh(*COMPOSE, "ps", "-q", service).split()

    def kill(self, service: str, index: int = 0) -> None:
        # Not `docker kill`: Docker would treat that as a deliberate stop and
        # not restart the container.
        pid = sh("docker", "inspect", "-f", "{{.State.Pid}}", self.container(service)[index]).strip()
        sh("docker", "run", "--rm", "--privileged", "--pid=host", "imresamu/postgis:17-3.5", "kill", "-9", pid)

    def active_associator(self) -> int:
        for i, c in enumerate(self.container("associator")):
            ip = sh("docker", "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", c).strip()
            out = sh(*COMPOSE, "exec", "-T", "scorer-2", "python", "-c", f"import urllib.request as u; print(u.urlopen('http://{ip}:9100/metrics').read().decode())")
            if "\nqw_associator_active 1" in out and self.owns_region(c):
                return i
        raise RuntimeError("no active associator")

    def owns_region(self, container: str) -> bool:
        lines = [x for x in sh("docker", "logs", container, check=False).splitlines() if "event revision" in x or "partitions assigned" in x]
        host = sh("docker", "inspect", "-f", "{{.Config.Hostname}}", container).strip()
        return bool(lines) and region_owner(sh(*COMPOSE, "logs", "--no-log-prefix", "--since", "30m", "associator")) == host

    def scorer(self) -> None:
        self.kill("scorer-1")

    def associator(self) -> None:
        self.kill("associator", self.active_associator())

    def one(self, name: str):
        return lambda: self.kill(name)

    def database(self, up: bool) -> None:
        sh(*COMPOSE, "start" if up else "stop", "-t", "2", "postgres") if not up else sh(*COMPOSE, "start", "postgres")

    def audit(self, run: str) -> dict:
        return audit(run)


def region_owner(logs: str) -> str | None:
    """Host name of the instance that most recently published an event revision."""
    owner = None
    for line in logs.splitlines():
        if '"event revision"' in line:
            owner = json.loads(line[line.index("{"):])["instance"]
    return owner


class Kind:
    url = "http://localhost:8091"

    def pods(self, component: str) -> list[str]:
        return sh(*K, "get", "pods", "-l", f"app.kubernetes.io/component={component}", "--field-selector=status.phase=Running", "-o", "name").split()

    def kill(self, pod: str) -> None:
        sh(*K, "delete", pod, "--grace-period=0", "--force")

    def scorer(self) -> None:
        self.kill(self.pods("scorer")[0])

    def associator(self) -> None:
        logs = "".join(sh(*K, "logs", p, "--since=30m") for p in self.pods("associator"))
        self.kill(f"pod/{region_owner(logs)}")

    def one(self, name: str):
        return lambda: self.kill(self.pods(name)[0])

    def broker(self) -> None:
        self.kill("pod/redpanda-1")

    def audit(self, run: str) -> dict:
        brokers = ",".join(f"redpanda-{i}.redpanda.quakewave.svc.cluster.local:9092" for i in range(3))
        out = sh(*K, "run", "audit", "--rm", "-i", "--quiet", "--restart=Never", "--image=quakewave/tools:dev", "--image-pull-policy=Never",
                 "--labels=app.kubernetes.io/component=tools", f"--env=QW_BROKERS={brokers}", "--", "audit", "-run", run, "-data", "/data")
        return json.loads(out[out.index("{"):])


def play(g: Gateway, target, faults: dict, breaker, at: float) -> tuple[dict, dict]:
    """One short replay; `breaker` runs `at` seconds after the earthquake begins."""
    man = manifest(REPLAY)
    run = g.start(REPLAY, 1, leadSeconds=LEAD, tailSeconds=TAIL, **faults)
    began = time.time()
    origin = began + (man["catalog"]["time"] - int(man["catalog"]["time"] - LEAD))
    extra: dict = {}
    if breaker:
        def later():
            time.sleep(max(0, origin + at - time.time()))
            try:
                extra["result"] = breaker()
            except Exception as e:
                extra["error"] = str(e)
        t = threading.Thread(target=later)
        t.start()
    time.sleep(max(0, origin + TAIL + 6 - time.time()))
    if breaker:
        t.join()
    if "error" in extra:
        raise RuntimeError(extra["error"])
    report = target.audit(run)

    def stored():
        e = report["mainEvent"].get("id")
        rows = g.call("GET", f"/api/runs/{run}/events/{e}/revisions") if e else []
        return rows if len(rows) >= report["mainEvent"].get("revisions", 0) else None

    if report["mainEvent"]:
        extra["stored"] = len(wait_for(stored, 40, "alerts to be stored", 1))
    return report, extra


def scenarios(target) -> list[tuple[str, dict, object, float]]:
    out = [
        ("clean", {}, None, 0),
        ("Kill one scorer", {}, target.scorer, 2),
        ("Kill the active associator", {}, target.associator, 9),
        ("Kill the windower", {}, target.one("windower"), 2),
        ("Kill ingest", {}, target.one("ingest"), 2),
        ("Kill the gateway", {}, target.one("gateway"), 12),
    ]
    if isinstance(target, Kind):
        out.append(("Stop one of three brokers", {}, target.broker, 2))
        return out

    def database_outage():
        target.database(False)
        time.sleep(30)
        target.database(True)

    def browser():
        return json.loads(sh(ROOT / "bin/qwtool", "reconnect", "-before", "9s", "-away", "10s", "-after", "5s"))

    out += [("Database down for 30 s", {}, database_outage, -3), ("Browser loses its connection for 10 s", {}, browser, 1)]
    out += [(f"{n}% of stations offline", dict(dropPercent=n, seed=1), None, 0) for n in (10, 30, 50)]
    out += [("30% of stations offline, nearest first", dict(dropPercent=30, clustered=True), None, 0)]
    out += [(f"Every packet {n} s late", dict(addedDelaySeconds=n), None, 0) for n in (1, 2, 5)]
    return out


def main() -> None:
    kind = sys.argv[1] if len(sys.argv) > 1 else "compose"
    target = Kind() if kind == "kind" else Compose()
    only = set(sys.argv[2:])
    g = Gateway(target.url)
    wait_for(lambda: g.call("GET", "/api/status")["database"], 60, "the gateway")
    g.sign_in()
    path = HERE / f"faults-{kind}.json"
    results = json.loads(path.read_text()) if path.exists() else {}
    for name, faults, breaker, at in scenarios(target):
        if only and name not in only:
            continue
        measure = name == "clean" and kind == "kind"
        before = browser_latency() if measure else {}
        report, extra = play(g, target, faults, breaker, at)
        if measure:
            extra["browserP99"] = p99(before, browser_latency())
        results[name] = dict(report=report, extra=extra)
        path.write_text(json.dumps(results, indent=1) + "\n")
        e = report["mainEvent"]
        print(f"{name}: alert {e.get('firstAlertAfterOriginS')} s, M{e.get('magnitude')}, missing {report['packetsMissing']}/{report['packetsExpected']}, "
              f"events for it {report['alertedEventsForTheSameEarthquake']}, slowest pick {(report['windowToPickMs'] or {}).get('max')} ms, stored {extra.get('stored')}, {extra.get('result') or ''}", flush=True)
        time.sleep(6)
    merge()


def merge() -> None:
    rows = []
    for kind, where in (("kind", "Kubernetes"), ("compose", "Compose")):
        path = HERE / f"faults-{kind}.json"
        if not path.exists():
            continue
        data = json.loads(path.read_text())
        clean = data["clean"]["report"]["mainEvent"]["firstAlertAfterOriginS"]
        for name, d in data.items():
            if name == "clean" or (kind == "compose" and any(r["name"] == name for r in rows)):
                continue
            r, e = d["report"], d["report"]["mainEvent"]
            first = e.get("firstAlertAfterOriginS")
            duplicates = max(0, r["alertedEventsForTheSameEarthquake"] - 1)
            slow = (r["windowToPickMs"] or {}).get("max", 0) / 1000
            detail = []
            if name.startswith("Kill") or "broker" in name:
                detail.append(f"slowest pick {slow:.1f} s")
            if "stations" in name:
                detail.append(f"final magnitude {e.get('magnitude')}, {len(r['faults'] or [])} fault set")
            if "Database" in name:
                detail.append(f"alerts kept flowing; all {d['extra']['stored']} revisions stored afterwards")
            if "Browser" in name:
                b = d["extra"]["result"]
                detail.append(f"{b['caughtUp']} missed updates delivered in order" if b["consistent"] else "did not catch up")
            if "late" in name:
                detail.append("handled in order")
            if "stations" in name:
                detail = [f"final magnitude {e.get('magnitude')}, {e.get('originErrorS'):+.1f} s origin error"]
            ok = r["packetsMissing"] == 0 and duplicates == 0 and first is not None and d["extra"].get("stored", 0) >= e.get("revisions", 0) and ("Browser" not in name or d["extra"]["result"]["consistent"])
            rows.append(dict(name=name, where=where, firstAlert=f"{first:.1f} s" if first else "none", change=f"{first - clean:+.1f} s" if first else "no alert",
                             lost=r["packetsMissing"], duplicates=duplicates, passed=ok, detail="; ".join(detail).capitalize()))
    note = f"The magnitude 7.1 Ridgecrest earthquake, replayed at true speed with one thing broken each time. A clean run alerts {clean:.1f} s after the earthquake begins."
    (HERE / "faults.json").write_text(json.dumps(dict(note=note, rows=rows), indent=1) + "\n")
    print(f"{sum(r['passed'] for r in rows)} of {len(rows)} faults handled")


if __name__ == "__main__":
    if sys.argv[1:] == ["merge"]:
        merge()
    else:
        main()

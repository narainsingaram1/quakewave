"""Drive a running system from scripts: sign in, start replays, break things."""

from __future__ import annotations

import json
import os
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
COMPOSE = ["docker", "compose", "--env-file", str(ROOT / ".env"), "-f", str(ROOT / "deploy/compose/compose.yaml")]


def env() -> dict[str, str]:
    return dict(line.split("=", 1) for line in (ROOT / ".env").read_text().splitlines() if "=" in line)


class Gateway:
    def __init__(self, url: str = "http://localhost:8090"):
        self.url, self.cookie = url, ""

    def call(self, method: str, path: str, body: dict | None = None, timeout: float = 15):
        r = urllib.request.Request(self.url + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                   headers={"Content-Type": "application/json", "Cookie": self.cookie})
        with urllib.request.urlopen(r, timeout=timeout) as res:
            if c := res.headers.get("Set-Cookie"):
                self.cookie = c.split(";")[0]
            raw = res.read()
        return json.loads(raw) if raw else None

    def sign_in(self) -> None:
        e = env()
        self.call("POST", "/api/session", dict(user=e["QW_ADMIN_USER"], password=e["QW_ADMIN_PASSWORD"]))

    def start(self, replay: str, speed: float = 1, **faults) -> str:
        for attempt in range(8):
            try:
                return self.call("POST", "/api/admin/replay", dict(action="start", replayId=replay, speed=speed) | faults)["runId"]
            except (urllib.error.URLError, OSError):
                if attempt == 7:
                    raise
                time.sleep(2)
        raise AssertionError

    def command(self, **body) -> None:
        self.call("POST", "/api/admin/replay", body)


def audit(run: str, brokers: str = "localhost:19092") -> dict:
    out = subprocess.run([ROOT / "bin/qwtool", "audit", "-run", run, "-data", ROOT / "data"], capture_output=True, text=True, env=os.environ | {"QW_BROKERS": brokers})
    if out.returncode:
        raise RuntimeError(out.stderr)
    return json.loads(out.stdout)


def manifest(replay: str) -> dict:
    return json.loads((ROOT / "data/replays" / replay / "manifest.json").read_text())


def wait_for(ready, seconds: float, what: str, every: float = 0.5):
    end = time.time() + seconds
    while time.time() < end:
        try:
            if got := ready():
                return got
        except (OSError, urllib.error.URLError):
            pass
        time.sleep(every)
    raise TimeoutError(f"waited {seconds} s for {what}")

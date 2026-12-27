"""Turn benchmark results into docs/benchmark.md."""

from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path


def rng(x: dict, unit: str = "", signed: bool = False) -> str:
    if not x.get("n"):
        return "none"
    f = "{:+.1f}" if signed else "{:.1f}"
    return f"{f.format(x['median'])}{unit} ({f.format(x['low'])} to {f.format(x['high'])}; worst cases {f.format(x['min'])} and {f.format(x['max'])}; n={x['n']})"


def write(r: dict, path: Path) -> None:
    m, s = r["detectors"]["model"], r["detectors"]["stalta"]
    both = lambda f: f"| {f(m)} | {f(s)} |"  # noqa: E731
    row = lambda name, f: f"| {name} {both(f)}"  # noqa: E731
    out = [
        "# Benchmark report", "",
        "Written by `make benchmark`. Do not edit by hand.", "",
        f"Model `{r['model']}`, earthquake list `{r['listHash']}`. Ranges in brackets are 95% intervals from resampling whole earthquakes.", "",
        "## Rules, fixed before the results", "", *[f"- {x}" for x in r["rules"]],
        f"- An alert is false if the catalog has no earthquake within {r['falseRule']['km']} km and {r['falseRule']['seconds']} s.",
        f"- Warning time is the S-wave arrival at a city minus the time the alert reached the gateway, including {r['processingSeconds']} s of processing measured on the running system. Cities within {r['cityKm']} km count.", "",
        "## Earthquakes", "", "| | QuakeWave model | STA/LTA, same association |", "|---|---|---|",
        row("Qualifying earthquakes alerted", lambda d: f"{d['summary']['alerted']} of {d['summary']['qualifying']}"),
        row("Missed", lambda d: f"{d['summary']['missed']} ({d['summary']['missedRate']:.1%})"),
        row("False alerts during earthquake recordings", lambda d: d["summary"]["falseAlerts"]),
        row("False alerts in quiet periods", lambda d: f"{d['summary']['quietFalseAlerts']} in {d['summary']['quietHours']} h"),
        row("Second alert for the same earthquake", lambda d: d["summary"]["extraAlerts"]),
        row("First alert after the earthquake began", lambda d: rng(d["summary"]["alertAfter"], " s")),
        row("Radius with no warning", lambda d: rng(d["summary"]["blindKm"], " km")),
        row(f"Median warning, cities within {r['cityKm']} km", lambda d: rng(d["summary"]["cityWarning"], " s", True)),
        row("Location error, first alert", lambda d: rng(d["summary"]["firstErrorKm"], " km")),
        row("Location error, final", lambda d: rng(d["summary"]["finalErrorKm"], " km")),
        row("Magnitude error, first alert", lambda d: rng(d["summary"]["firstMagnitudeError"], "", True)),
        row("Magnitude error, final", lambda d: rng(d["summary"]["finalMagnitudeError"], "", True)),
        row("Predicted S-arrival error", lambda d: rng(d["summary"]["arrivalError"], " s", True)), "",
        "## Single stations", "", "| | QuakeWave model | STA/LTA |", "|---|---|---|",
        *[row(f"{k}, {t} s after the P-wave", lambda d, k=k, t=t: f"{d['stations'][f'{k.lower()}{t}']:.1%}") for k in ("Recall", "Precision") for t in (1, 2, 4)],
        row("P-wave timing error, median", lambda d: f"{d['stations']['timingMedianAbs']} s"),
        row("False picks per station per day, quiet data", lambda d: d["stations"]["falsePicksPerStationDay"]), "",
    ]
    for key, title in (("magnitude", "By magnitude"), ("distance", "By distance")):
        out += [f"### {title}", "", "Recall 2 s after the P-wave.", "", "| | Stations | QuakeWave model | STA/LTA |", "|---|---|---|---|"]
        for k, v in m["breakdown"][key].items():
            if v["stations"]:
                out.append(f"| {k} | {v['stations']} | {v['recall2']:.1%} | {s['breakdown'][key][k]['recall2']:.1%} |")
        out.append("")
    if "phasenet" in r:
        p = r["phasenet"]
        out += ["### Against PhaseNet", "", p["note"], "", "| Detector | Signal after the P-wave | Recall | Precision |", "|---|---|---|---|",
                *[f"| {x['detector']} | {x['after']} | {x['recall']:.1%} | {x['precision']:.1%} |" for x in p["rows"]], ""]
    if "clips" in r:
        c = r["clips"]
        out += ["### By sensor and damage", "", c["note"], "", "| Condition | Clips | Recall at 2 s |", "|---|---|---|", *[f"| {x['name']} | {x['n']} | {x['recall2']:.1%} |" for x in c["rows"]], ""]
    out += ["## Promotion check", "", "| Rule | Measured | Result |", "|---|---|---|", *[f"| {p['rule']} | {p['value']} | {'Pass' if p['passed'] else '**Fail**'} |" for p in r["promotion"]], ""]
    if "system" in r:
        out += ["## Speed on the running system", "", r["system"]["note"], "", "| Measure | Target | Measured |", "|---|---|---|", *[f"| {x['measure']} | {x['target']} | {x['value']} |" for x in r["system"]["rows"]], ""]
    if "faults" in r:
        f = r["faults"]
        out += ["## Failure tests", "", f["note"], "", "| Fault | First alert | Change | Packets lost | Duplicate alerts | Result |", "|---|---|---|---|---|---|",
                *[f"| {x['name']} | {x['firstAlert']} | {x['change']} | {x['lost']} | {x['duplicates']} | {'Pass' if x['passed'] else '**Fail**'} |" for x in f["rows"]], ""]
    worst = sorted((e for e in m["earthquakes"] if e["magnitude"] >= r["qualifyingMagnitude"]), key=lambda e: (e["alerted"], -(e.get("alertAfter") or 0)))[:8]
    out += ["## Slowest and missed", "", "| Earthquake | Magnitude | First alert | Final magnitude |", "|---|---|---|---|"]
    for e in worst:
        day = datetime.fromtimestamp(e["time"], UTC).strftime("%Y-%m-%d")
        out.append(f"| {day}, {e['place'].split(' from ')[-1]} (`{e['id']}`) | {e['magnitude']:.1f} | {str(e['alertAfter']) + ' s' if e['alerted'] else 'missed'} | {e.get('finalMagnitude', '')} |")
    out += ["", "## The bundled replays", "", "Chosen because they are interesting, so they do not count towards the numbers above. The magnitude 7.1 cannot be in the benchmark: its aftershocks began at once, and the rules ask for isolated earthquakes.", "",
            "| Earthquake | Magnitude | First alert | First estimate | Final estimate | Location error |", "|---|---|---|---|---|---|"]
    for e in r["showcase"]:
        out.append(f"| {e['place']} | {e['magnitude']:.1f} | " + (f"{e['alertAfter']} s | {e['firstMagnitude']:.1f} | {e['finalMagnitude']:.1f} | {e['finalErrorKm']} km |" if e["alerted"] else "missed | | | |"))
    out += ["", "## Context", "", "ShakeAlert reported a 7.4% false alert rate and a 22.6% missed event rate for magnitude 4.5 and above in 2019-2023. Different events, stations and rules make a direct comparison invalid.", ""]
    path.parent.mkdir(exist_ok=True)
    path.write_text("\n".join(out))


def readme(r: dict, path: Path) -> None:
    """Refresh the numbers in the README, between its two markers."""
    m, s = r["detectors"]["model"], r["detectors"]["stalta"]
    a, b = m["summary"], s["summary"]
    quake = next((e for e in r["showcase"] if e["magnitude"] >= 7), None)
    lines = [
        f"Measured on {a['earthquakes']} held-out earthquakes ({a['qualifying']} of magnitude {r['qualifyingMagnitude']:g} or more) and {round(a['quietHours'] * 60)} quiet minutes{', the quick version of the benchmark' if r['quick'] else ''}:", "",
        "| | QuakeWave model | STA/LTA, the classic detector |", "|---|---|---|",
        f"| Earthquakes alerted | {a['alerted']} of {a['qualifying']} | {b['alerted']} of {b['qualifying']} |",
        f"| False alerts | {a['falseAlerts'] + a['quietFalseAlerts']} | {b['falseAlerts'] + b['quietFalseAlerts']} |",
        f"| First alert after the earthquake began, median | {a['alertAfter']['median']:.1f} s | {b['alertAfter']['median']:.1f} s |",
        f"| Median warning in cities within {r['cityKm']} km | {a['cityWarning']['median']:.0f} s | {b['cityWarning']['median']:.0f} s |",
        f"| Location error, final, median | {a['finalErrorKm']['median']:.1f} km | {b['finalErrorKm']['median']:.1f} km |",
        f"| P-waves found within 2 s, single station | {m['stations']['recall2']:.0%} | {s['stations']['recall2']:.0%} |", "",
        "At a single station the two are compared at the same rate of false picks." + (
            " Once four stations have to agree, both detectors do about equally well on these earthquakes." if abs(a["alertAfter"]["median"] - b["alertAfter"]["median"]) < 0.5 else ""),
    ]
    if quake:
        lines[-1] += f" The magnitude {quake['magnitude']:.1f} Ridgecrest earthquake gets its first alert after {quake['alertAfter']:.1f} s, and is sized at {quake['finalMagnitude']:.1f}: too low, as is typical for very large earthquakes."
    if "faults" in r:
        ok = [f for f in r["faults"]["rows"] if f["passed"]]
        lines += ["", f"Failure tests during the Ridgecrest replay: {len(ok)} of {len(r['faults']['rows'])} passed, with {sum(f['lost'] for f in r['faults']['rows'])} accepted packets lost and {sum(f['duplicates'] for f in r['faults']['rows'])} duplicate alerts."]
    text = path.read_text()
    head, rest = text.split("<!-- results:start -->")
    _, tail = rest.split("<!-- results:end -->")
    path.write_text(f"{head}<!-- results:start -->\n" + "\n".join(lines) + f"\n<!-- results:end -->{tail}")

"""Scorer: reads windows, publishes P-wave and S-wave picks.

The position in the topic is committed only after the brokers have accepted the
picks. If this process dies first, another one scores the same windows again;
pick IDs are deterministic, so the repeats are harmless.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import signal
import socket
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import decide
import numpy as np
from confluent_kafka import Consumer, KafkaException, Producer
from engine import Engine, unpack
from gen.quakewave.v1 import quakewave_pb2 as pb
from preprocess import RATE, WINDOW
from prometheus_client import CONTENT_TYPE_LATEST, Counter, Histogram, generate_latest

WINDOWS, PICKS, DEAD = "waveforms.windows.v1", "picks.v1", "dead-letter.v1"
REGION = "socal"
BATCH, BATCH_WAIT = 512, 0.020  # at most 20 ms
INSTANCE = socket.gethostname()

BUCKETS = (0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.35, 0.5, 0.75, 1, 2, 5, 10)
SCORED = Counter("qw_windows_scored_total", "Windows scored")
PICKED = Counter("qw_picks_total", "Picks published", ["phase"])
ERRORS = Counter("qw_scorer_errors_total", "Batches that failed")
INFER = Histogram("qw_inference_seconds", "Model time per batch", buckets=BUCKETS)
LATENCY = Histogram("qw_window_to_pick_seconds", "Window published to pick accepted", buckets=BUCKETS)

log = logging.getLogger("scorer")
ready = threading.Event()
stop = threading.Event()


class JsonFormatter(logging.Formatter):
    def format(self, r: logging.LogRecord) -> str:
        out = dict(time=self.formatTime(r), level=r.levelname, msg=r.getMessage(), service="scorer", instance=INSTANCE)
        if r.exc_info:
            out["error"] = self.formatException(r.exc_info)
        return json.dumps(out)


class Internal(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path == "/metrics":
            self._send(200, generate_latest(), CONTENT_TYPE_LATEST)
        elif self.path == "/healthz":
            self._send(200, b"ok")
        elif self.path == "/readyz":
            self._send(200 if ready.is_set() else 503, b"ready" if ready.is_set() else b"starting")
        else:
            self._send(404, b"")

    def do_POST(self) -> None:
        # Local failure tests only. On Kubernetes the gateway deletes the pod.
        token = os.environ.get("QW_INTERNAL_TOKEN", "")
        allowed = os.environ.get("QW_ALLOW_CRASH") == "true" and token
        if self.path == "/v1/crash" and allowed and self.headers.get("Authorization") == f"Bearer {token}":
            self._send(202, b"crashing")
            log.warning("crash requested by a failure test")
            sys.stdout.flush()
            os._exit(137)
        self._send(404, b"")

    def _send(self, code: int, body: bytes, kind: str = "text/plain") -> None:
        self.send_response(code)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_: object) -> None:
        pass


def setup_tracing():
    if not os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT"):
        return None
    from opentelemetry import trace
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    provider = TracerProvider(resource=Resource.create({"service.name": "quakewave-scorer", "service.instance.id": INSTANCE}))
    provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
    trace.set_tracer_provider(provider)
    return trace.get_tracer("quakewave")


def kafka_config() -> dict:
    cfg = {"bootstrap.servers": os.environ.get("QW_BROKERS", "localhost:19092"), "client.id": "quakewave-scorer",
           # A vanished broker never answers. Give up on it quickly and ask the
           # others who took over, instead of waiting the default 30 to 60 s.
           "socket.connection.setup.timeout.ms": 2000, "socket.timeout.ms": 4000, "socket.keepalive.enable": True,
           "reconnect.backoff.ms": 100, "reconnect.backoff.max.ms": 1000, "topic.metadata.refresh.fast.interval.ms": 100}
    if os.environ.get("QW_KAFKA_USER"):
        cfg |= {
            "security.protocol": "SASL_SSL" if os.environ.get("QW_KAFKA_TLS") == "true" else "SASL_PLAINTEXT",
            "sasl.mechanism": "SCRAM-SHA-256",
            "sasl.username": os.environ["QW_KAFKA_USER"],
            "sasl.password": os.environ["QW_KAFKA_PASSWORD"],
        }
    elif os.environ.get("QW_KAFKA_TLS") == "true":
        cfg["security.protocol"] = "SSL"
    if os.environ.get("QW_KAFKA_CA"):
        cfg["ssl.ca.location"] = os.environ["QW_KAFKA_CA"]
    return cfg


def schema_id(subject: str) -> int:
    """The registry's newest schema for a topic. The Go services register them."""
    base = os.environ.get("QW_SCHEMA_REGISTRY", "http://localhost:18081")
    while not stop.is_set():
        try:
            with urllib.request.urlopen(f"{base}/subjects/{subject}-value/versions/latest", timeout=5) as r:
                return int(json.load(r)["id"])
        except OSError as e:
            log.info("waiting for the schema of %s: %s", subject, e)
            stop.wait(1)
    raise SystemExit(0)


def varint(n: int) -> bytes:
    n <<= 1  # zigzag; indexes are never negative
    out = bytearray()
    while n > 0x7F:
        out.append(n & 0x7F | 0x80)
        n >>= 7
    out.append(n)
    return bytes(out)


def frame(schema: int, message) -> bytes:
    """Confluent wire format, the same one the Go services use."""
    index = list(message.DESCRIPTOR.file.message_types_by_name).index(message.DESCRIPTOR.name)
    path = b"\x00" if index == 0 else varint(1) + varint(index)
    return b"\x00" + schema.to_bytes(4, "big") + path + message.SerializeToString()


def unframe(raw: bytes) -> bytes:
    if len(raw) < 6 or raw[0] != 0:
        raise ValueError("not in wire format")
    i = 5
    count, i = _read_varint(raw, i)
    for _ in range(count):
        _, i = _read_varint(raw, i)
    return raw[i:]


def _read_varint(b: bytes, i: int) -> tuple[int, int]:
    n = shift = 0
    while True:
        n |= (b[i] & 0x7F) << shift
        i += 1
        if b[i - 1] < 0x80:
            return n >> 1, i
        shift += 7


def make_pick(w: pb.Window, d: decide.Detection, version: str, received: int) -> pb.Pick:
    onset = w.end_time_ns - (WINDOW - d.onset) * (1_000_000_000 // RATE)
    phase = pb.PHASE_P if d.phase == decide.P else pb.PHASE_S
    ident = hashlib.sha256(f"pick {w.meta.run_id} {w.station} {phase} {w.end_time_ns}".encode()).hexdigest()[:20]
    p = pb.Pick(
        region=REGION, station=w.station, sensor=w.sensor, phase=phase, onset_time_ns=onset, window_end_ns=w.end_time_ns,
        confidence=d.confidence, peak_displacement_m=d.peak_displacement, displacement_window_s=d.displacement_window,
        model_version=version, available_time_ns=w.available_time_ns,
    )
    p.meta.CopyFrom(w.meta)
    p.meta.message_id, p.meta.sensor_time_ns = ident, onset
    p.meta.hops.add(service="scorer", instance=INSTANCE, received_ns=received, published_ns=time.time_ns())
    return p


def main() -> None:
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())
    logging.basicConfig(level=logging.INFO, handlers=[handler])
    for s in (signal.SIGTERM, signal.SIGINT):
        signal.signal(s, lambda *_: stop.set())
    host, _, port = os.environ.get("QW_INTERNAL_ADDR", ":9100").rpartition(":")
    threading.Thread(target=ThreadingHTTPServer((host, int(port)), Internal).serve_forever, daemon=True).start()

    engine = Engine(Path(os.environ.get("QW_MODEL", Path(__file__).parent / "models" / "detector.onnx")),
                    threads=int(os.environ.get("QW_THREADS", "2")))
    log.info("model %s loaded", engine.version)
    tracer = setup_tracing()
    ids = {t: schema_id(t) for t in (PICKS, DEAD)}

    producer = Producer(kafka_config() | {"enable.idempotence": True, "acks": "all", "linger.ms": 0, "compression.type": "lz4", "request.timeout.ms": 3000})
    session = int(float(os.environ.get("QW_SESSION_SECONDS", "6")) * 1000)
    consumer = Consumer(kafka_config() | {
        "group.id": "scorer", "enable.auto.commit": False, "auto.offset.reset": "latest",
        "partition.assignment.strategy": "cooperative-sticky", "session.timeout.ms": session,
        "heartbeat.interval.ms": session // 6, "fetch.wait.max.ms": 20, "fetch.min.bytes": 1, "queued.max.messages.kbytes": 2048, "fetch.message.max.bytes": 1048576,
        "topic.metadata.refresh.interval.ms": 5000, "max.poll.interval.ms": 60000,
    })
    consumer.subscribe([WINDOWS], on_assign=lambda _, ps: log.info("assigned %d partitions", len(ps)))
    failed: list[str] = []

    def delivered(err, _msg) -> None:
        if err is not None:
            failed.append(str(err))

    ready.set()
    try:
        while not stop.is_set():
            messages = consumer.consume(BATCH, timeout=BATCH_WAIT)
            if not messages:
                continue
            received = time.time_ns()
            windows, xs, ms, sources = [], [], [], []
            for m in messages:
                if m.error():
                    if m.error().fatal():
                        raise KafkaException(m.error())
                    log.warning("consume: %s", m.error())
                    continue
                try:
                    w = pb.Window.FromString(unframe(m.value()))
                    x, mask = unpack(w.samples, w.mask)
                except Exception as e:  # anything unreadable goes to the dead-letter topic
                    dead = pb.DeadLetter(source_topic=WINDOWS, service="scorer", reason=f"undecodable window: {e}"[:200], payload=m.value())
                    dead.meta.schema_version = 1
                    producer.produce(DEAD, frame(ids[DEAD], dead), key=m.key(), on_delivery=delivered)
                    continue
                windows.append(w)
                xs.append(x)
                ms.append(mask)
                sources.append(m)
            if windows:
                t = time.perf_counter()
                accel = np.array([w.sensor == pb.SENSOR_TYPE_STRONG_MOTION for w in windows])
                found = engine.score(np.stack(xs), np.stack(ms), accel)
                INFER.observe(time.perf_counter() - t)
                SCORED.inc(len(windows))
                for d in found:
                    w = windows[d.index]
                    p = make_pick(w, d, engine.version, received)
                    headers = sources[d.index].headers()
                    if tracer:
                        headers = traced(tracer, headers, w.station, received)
                    producer.produce(PICKS, frame(ids[PICKS], p), key=REGION, headers=headers, on_delivery=delivered)
                    PICKED.labels("P" if d.phase == decide.P else "S").inc()
            # Safe first, then move on.
            if producer.flush(30) or failed:
                raise RuntimeError(f"picks were not accepted: {failed[:3]}")
            if windows:
                for d in found:
                    LATENCY.observe((time.time_ns() - windows[d.index].meta.hops[-1].published_ns) / 1e9)
            consumer.commit(asynchronous=True)
    except Exception:
        ERRORS.inc()
        log.exception("scorer stopped")
        raise SystemExit(1) from None
    finally:
        ready.clear()
        consumer.close()
    log.info("clean shutdown")


def traced(tracer, headers, station: str, started: int):
    from opentelemetry import propagate

    carrier = {k: v.decode() for k, v in headers or []}
    ctx = propagate.extract(carrier)
    span = tracer.start_span("score window", ctx, start_time=started, attributes={"qw.station": station, "qw.has_pick": True})
    from opentelemetry import trace

    out: dict[str, str] = {}
    propagate.inject(out, trace.set_span_in_context(span, ctx))
    span.end()
    return [(k, v.encode()) for k, v in out.items()]


if __name__ == "__main__":
    main()

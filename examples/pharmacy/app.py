"""Pharmacy refill service: a second, unrelated app guarded by Tripwire.

It exists to show reuse. Different language (Python), different SDK (flagsmith-python), different
flag (fast_refill), different metric names (refill_requests_total). The only contract with Tripwire is
the same one ClinicQ follows: label every metric with the variant Flagsmith served for that patient.

POST /refill {"patientId": "..."}   repeat-prescription refill
GET  /metrics                       Prometheus
POST /admin/chaos {"mode": "errors"|"off", "rate": 0.2}   demo fault injection (new flow only)
"""
import json
import os
import random
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from flagsmith import Flagsmith
from flagsmith.models import DefaultFlag
from prometheus_client import CONTENT_TYPE_LATEST, Counter, Histogram, generate_latest

FLAG = "fast_refill"
PORT = int(os.environ.get("PORT", "8001"))
LOAD_RPS = float(os.environ.get("LOAD_RPS", "20"))
BASELINE_ERROR_RATE = float(os.environ.get("BASELINE_ERROR_RATE", "0.01"))


def environment_key() -> str:
    path = os.environ.get("TRIPWIRE_BOOTSTRAP", "/config/bootstrap.json")
    with open(path) as f:
        return json.load(f)["environmentKey"]


flagsmith = Flagsmith(
    environment_key=environment_key(),
    api_url=os.environ.get("FLAGSMITH_SDK_URL", "http://flagsmith:8000/api/v1/"),
    request_timeout_seconds=2,
    # Flagsmith unreachable → everyone gets the current flow. Never fail a refill because of a flag lookup.
    default_flag_handler=lambda _name: DefaultFlag(enabled=True, value="control"),
)

REQUESTS = Counter("refill_requests_total", "Refill requests by outcome", ["outcome", "variant", "source"])
SECONDS = Histogram("refill_seconds", "Refill latency", ["variant"], buckets=(0.025, 0.05, 0.1, 0.2, 0.4, 0.8, 1.6, 3.2))
chaos = {"mode": "off", "rate": 0.0}


def variant_for(patient_id: str) -> str:
    flags = flagsmith.get_identity_flags(identifier=patient_id)
    return "treatment" if flags.get_feature_value(FLAG) == "treatment" else "control"


def refill(patient_id: str, source: str) -> tuple[int, dict]:
    started = time.perf_counter()
    variant = variant_for(patient_id)
    # control: the pharmacist checks every repeat prescription. treatment: auto-approve known repeats.
    time.sleep(random.uniform(0.08, 0.2) if variant == "control" else random.uniform(0.02, 0.06))
    if variant == "treatment" and chaos["mode"] == "errors" and random.random() < chaos["rate"]:
        status, body = 500, {"error": "stock reservation failed for auto-approved refill"}
    elif random.random() < BASELINE_ERROR_RATE:
        status, body = 503, {"error": "pharmacy system timeout, please retry"}
    else:
        status, body = 200, {"ok": True, "ref": f"RX-{random.randrange(16**6):06X}"}
    REQUESTS.labels("ok" if status == 200 else "error", variant, source).inc()
    SECONDS.labels(variant).observe(time.perf_counter() - started)
    return status, {**body, "variant": variant}


class Handler(BaseHTTPRequestHandler):
    def _send(self, status: int, body, content_type="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", content_type)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _json(self) -> dict:
        n = int(self.headers.get("content-length") or 0)
        try:
            return json.loads(self.rfile.read(min(n, 4096)) or b"{}")
        except ValueError:
            return {}

    def do_GET(self):
        if self.path == "/metrics":
            return self._send(200, generate_latest(), CONTENT_TYPE_LATEST)
        if self.path == "/healthz":
            return self._send(200, {"ok": True})
        if self.path == "/admin/chaos":
            return self._send(200, chaos)
        self._send(404, {"error": "not found"})

    def do_POST(self):
        body = self._json()
        if self.path == "/refill":
            pid = str(body.get("patientId", ""))
            if not (3 <= len(pid) <= 64):
                return self._send(400, {"error": "patientId required"})
            return self._send(*refill(pid, "real"))
        if self.path == "/admin/chaos":
            mode = body.get("mode")
            if mode not in ("off", "errors"):
                return self._send(400, {"error": "mode: off|errors"})
            chaos["mode"] = mode
            chaos["rate"] = 0.0 if mode == "off" else max(0.0, min(1.0, float(body.get("rate", 0.2))))
            print(f"[pharmacy] chaos → {chaos['mode']} {chaos['rate']}", flush=True)
            return self._send(200, chaos)
        self._send(404, {"error": "not found"})

    def log_message(self, *_):  # keep the container log for events, not every request
        pass


def synthetic_load():
    """Simulated repeat-prescription patients, labelled source="synthetic"."""
    def one():
        try:
            refill(f"rx-sim-{random.randrange(4000)}", "synthetic")
        except Exception as e:  # a failed flag lookup must not stop the load
            print(f"[pharmacy] load error: {e}", flush=True)
    while True:
        threading.Thread(target=one, daemon=True).start()
        time.sleep(1 / LOAD_RPS)


if __name__ == "__main__":
    if LOAD_RPS > 0:
        threading.Thread(target=synthetic_load, daemon=True).start()
    print(f"[pharmacy] {FLAG} · :{PORT} · synthetic load {LOAD_RPS} req/s", flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()

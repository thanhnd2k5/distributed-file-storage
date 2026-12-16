"""The gateway's per-machine answer time (FLEETCAST_SERVE_TIMEOUT): unset keeps 4 x rpc_timeout; the
demo, where every machine shares one llama, waits for the answer instead of re-asking."""

from fleetcast.config import demo_spec
from fleetcast.eventlog import LogSink
from fleetcast.gateway import Gateway, serve_timeout


def test_unset_or_zero_keeps_four_rpc_timeouts(monkeypatch):
    monkeypatch.delenv("FLEETCAST_SERVE_TIMEOUT", raising=False)
    assert serve_timeout(1.0) == 4.0
    monkeypatch.setenv("FLEETCAST_SERVE_TIMEOUT", "0")
    assert serve_timeout(0.5) == 2.0
    monkeypatch.setenv("FLEETCAST_SERVE_TIMEOUT", "soon")
    assert serve_timeout(1.0) == 4.0


def test_the_demo_setting_reaches_the_gateway(monkeypatch):
    monkeypatch.setenv("FLEETCAST_SERVE_TIMEOUT", "45")
    spec = demo_spec(timing="normal")
    gateway = Gateway(spec, spec.gateways[0].id, None, LogSink())
    assert gateway.serve_timeout == 45.0

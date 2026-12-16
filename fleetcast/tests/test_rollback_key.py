"""The rollback key (the Telegram bot's role): what Raft lets it do and what it refuses.

It may roll back from the current version to one of the last 3 versions that were current (not
revoked, not one people already left by a rollback), and quarantine one machine. It can never
publish, approve, revoke, or go further back. A repeated request id is applied once.
"""

import pytest

from fleetcast.crypto import Signer, Verifier, generate_keypair
from fleetcast.raft import CommandRejected
from fleetcast.state import FleetState, Keys, effective_manifest, rollback_targets_of

ROLES = ("origin", "operator", "validator", "rollback")
FLEET = {"A": ["A1", "A2", "A3"], "B": ["B1", "B2", "B3"], "C": ["C1", "C2", "C3"]}


def _state(fleet=None):
    keys = {role: generate_keypair() for role in ROLES}
    signers = {role: Signer(seed) for role, (seed, _) in keys.items()}
    state = FleetState(Keys(*(Verifier(keys[r][1]) for r in ROLES)), fleet=fleet)
    return signers, state


def _manifest(version: int) -> dict:
    digest = f"{version:x}".rjust(64, "a")
    return {"version": version, "label": f"v{version}", "chunks": [digest], "sizes": {digest: 1},
            "files": []}


class Log:
    """Applies commands at increasing Raft indexes, like the leader would."""

    def __init__(self, state):
        self.state = state
        self.index = 0

    def apply(self, command):
        self.index += 1
        return self.state.apply(self.index, command)


def _release(log, signers, version, participants=("A1",)):
    manifest = signers["operator"].sign("manifest", _manifest(version))
    log.apply({"type": "create_version", "manifest": manifest})
    log.apply({"type": "set_trial", "version": version})
    log.apply({"type": "verdict", "signed": signers["validator"].sign(
        "verdict", {"version": version, "baseline": log.state.current, "verdict": "pass"})})
    _commit(log, version, participants)


def _commit(log, version, participants=("A1",)):
    log.apply({"type": "tpc_start", "txid": f"t{version}-{log.index}", "version": version,
               "participants": list(participants)})
    txid = next(t for t, tx in log.state.tpc.items() if tx["state"] == "started")
    log.apply({"type": "tpc_decide", "txid": txid, "decision": "commit"})


def _rollback(signer, source, target, request_id="al-1", **extra):
    doc = {"from": source, "to": target, "request_id": request_id, "alert_id": request_id,
           "by": 4242, "name": "Người trực", "at": 1_700_000_000_000, **extra}
    return {"type": "rollback", "signed": signer.sign("rollback", doc), "cmd_id": f"rb-{request_id}"}


def test_rollback_key_rolls_back_to_a_recent_good_version_once():
    signers, state = _state()
    log = Log(state)
    for version in (1, 2, 3):
        _release(log, signers, version)
    assert state.rollback_targets() == [2, 1]  # keep_versions = 3: v1's files are still kept
    result = log.apply(_rollback(signers["rollback"], 3, 2))
    assert result["version"] == 4 and result["to"] == 2 and result["signed_by"] == "rollback"
    info = state.versions[4]
    assert info["state"] == "approved" and info["rollback_of"] == 2
    assert info["rollback"]["by"] == 4242 and info["rollback"]["alert_id"] == "al-1"
    assert info["rollback"]["at"] == 1_700_000_000_000
    assert info["manifest"] == state.versions[2]["manifest"]  # operator-signed content, never new
    assert state.manifests[4]["chunks"] == state.manifests[2]["chunks"]
    # two presses, or two people on the same alert: one rollback
    again = log.apply(_rollback(signers["rollback"], 3, 2))
    assert again["duplicate"] and again["version"] == 4 and state.latest_version() == 4
    _commit(log, 4)
    assert state.current == 4 and state.history == [1, 2, 3, 4]  # the current version only increases
    # the version people rolled back from is no longer "good"
    assert 3 not in state.rollback_targets() and 3 in state.summary()["abandoned"]
    view = state.summary()
    assert rollback_targets_of(view) == state.rollback_targets()
    body = effective_manifest(4, view["versions"]["4"], _manifest(2))
    assert body["version"] == 4 and body["rollback_of"] == 2 and body["label"] == "v4 (= v2)"


def test_rollback_key_cannot_publish_approve_revoke_or_go_far_back():
    signers, state = _state()
    log = Log(state)
    for version in (1, 2, 3, 4, 5):
        _release(log, signers, version)
    bot = signers["rollback"]
    # no new content, no approval, no revocation with the bot's key
    with pytest.raises(CommandRejected):
        log.apply({"type": "create_version", "manifest": bot.sign("manifest", _manifest(6))})
    log.apply({"type": "create_version", "manifest": signers["operator"].sign("manifest", _manifest(6))})
    log.apply({"type": "set_trial", "version": 6})
    with pytest.raises(CommandRejected):
        log.apply({"type": "approve", "signed": bot.sign("approve", {"version": 6, "baseline": 5})})
    with pytest.raises(CommandRejected):
        log.apply({"type": "verdict", "signed": bot.sign(
            "verdict", {"version": 6, "baseline": 5, "verdict": "pass"})})
    with pytest.raises(CommandRejected):
        log.apply({"type": "revoke", "signed": bot.sign("revoke", {"version": 6})})
    with pytest.raises(CommandRejected, match="in flight"):  # not while v6 is on trial
        log.apply(_rollback(bot, 5, 4, "al-busy"))
    log.apply({"type": "revoke", "signed": signers["operator"].sign("revoke", {"version": 6})})
    assert state.lifecycle(6) == "dead"
    # only the last 3 current versions before v5 (v4, v3, v2), and only those still kept
    assert state.rollback_targets() == [4, 3]
    with pytest.raises(CommandRejected, match="last 3"):
        log.apply(_rollback(bot, 5, 1, "al-far"))
    with pytest.raises(CommandRejected, match="last 3"):
        log.apply(_rollback(bot, 5, 2, "al-gone"))  # among the last 3, but its chunks are dropped
    with pytest.raises(CommandRejected, match="last 3"):
        log.apply(_rollback(bot, 5, 6, "al-dead"))  # revoked
    with pytest.raises(CommandRejected, match="stale"):
        log.apply(_rollback(bot, 4, 3, "al-stale"))  # the alert was about an older version
    # a signature of someone else, or a body changed after signing
    stranger = Signer(generate_keypair()[0])
    with pytest.raises(CommandRejected, match="not signed"):
        log.apply(_rollback(stranger, 5, 4, "al-x"))
    forged = _rollback(bot, 5, 4, "al-y")
    forged["signed"]["body"] = forged["signed"]["body"].replace('"to":4', '"to":1')
    with pytest.raises(CommandRejected, match="not signed"):
        log.apply(forged)
    assert state.latest_version() == 6 and state.current == 5


def test_revoked_versions_are_never_a_target():
    signers, state = _state()
    log = Log(state)
    for version in (1, 2, 3):
        _release(log, signers, version)
    log.apply({"type": "revoke", "signed": signers["operator"].sign("revoke", {"version": 2})})
    assert state.rollback_targets() == [1]
    with pytest.raises(CommandRejected):
        log.apply(_rollback(signers["rollback"], 3, 2))
    assert log.apply(_rollback(signers["rollback"], 3, 1))["version"] == 4


def test_operator_key_may_use_the_same_command():
    signers, state = _state()
    log = Log(state)
    for version in (1, 2):
        _release(log, signers, version)
    result = log.apply(_rollback(signers["operator"], 2, 1, "screen-1"))
    assert result["signed_by"] == "operator" and state.versions[3]["rollback_of"] == 1


def test_rollback_key_quarantines_one_machine_at_a_time():
    signers, state = _state(FLEET)
    log = Log(state)
    every = [m for ids in FLEET.values() for m in ids]
    for room, ids in FLEET.items():
        log.apply({"type": "members", "group": room, "live": ids, "leader": ids[0]})
    _release(log, signers, 1, every)
    bot = signers["rollback"]

    def quarantine(signer, node, request_id):
        doc = {"node": node, "request_id": request_id, "alert_id": request_id, "by": 4242}
        return {"type": "quarantine", "signed": signer.sign("quarantine", doc), "cmd_id": f"qt-{request_id}"}

    with pytest.raises(CommandRejected, match="not a fleet machine"):
        log.apply(quarantine(bot, "Z9", "q0"))
    result = log.apply(quarantine(bot, "B3", "q1"))
    assert result == {"node": "B3", "index": log.index, "signed_by": "rollback"}
    assert "B3" in state.quarantined and state.held["B3"]["by"] == 4242
    assert log.apply(quarantine(bot, "B3", "q1"))["duplicate"]  # the same press again
    with pytest.raises(CommandRejected, match="already holds"):
        log.apply(quarantine(bot, "C3", "q2"))  # one machine at a time for the bot
    # the operator keeps its power; unquarantine frees the bot's slot
    log.apply(quarantine(signers["operator"], "C3", "q3"))
    log.apply({"type": "unquarantine", "node": "B3"})
    assert "B3" not in state.held
    log.apply(quarantine(bot, "A3", "q4"))
    assert set(state.quarantined) == {"A3", "C3"}
    # never a quarantine that would leave a barrier without quorum
    log.apply({"type": "unquarantine", "node": "A3"})
    log.apply({"type": "members", "group": "A", "live": ["A1"], "leader": "A1"})
    log.apply({"type": "members", "group": "B", "live": ["B1", "B2"], "leader": "B1"})
    with pytest.raises(CommandRejected, match="would stop releases"):
        log.apply(quarantine(bot, "A1", "q5"))

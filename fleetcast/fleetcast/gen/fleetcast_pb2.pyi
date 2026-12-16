from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class Empty(_message.Message):
    __slots__ = ()
    def __init__(self) -> None: ...

class Ack(_message.Message):
    __slots__ = ("ok", "detail")
    OK_FIELD_NUMBER: _ClassVar[int]
    DETAIL_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    detail: str
    def __init__(self, ok: _Optional[bool] = ..., detail: _Optional[str] = ...) -> None: ...

class VoteRequest(_message.Message):
    __slots__ = ("term", "candidate", "last_log_index", "last_log_term", "pre_vote")
    TERM_FIELD_NUMBER: _ClassVar[int]
    CANDIDATE_FIELD_NUMBER: _ClassVar[int]
    LAST_LOG_INDEX_FIELD_NUMBER: _ClassVar[int]
    LAST_LOG_TERM_FIELD_NUMBER: _ClassVar[int]
    PRE_VOTE_FIELD_NUMBER: _ClassVar[int]
    term: int
    candidate: str
    last_log_index: int
    last_log_term: int
    pre_vote: bool
    def __init__(self, term: _Optional[int] = ..., candidate: _Optional[str] = ..., last_log_index: _Optional[int] = ..., last_log_term: _Optional[int] = ..., pre_vote: _Optional[bool] = ...) -> None: ...

class VoteReply(_message.Message):
    __slots__ = ("term", "granted")
    TERM_FIELD_NUMBER: _ClassVar[int]
    GRANTED_FIELD_NUMBER: _ClassVar[int]
    term: int
    granted: bool
    def __init__(self, term: _Optional[int] = ..., granted: _Optional[bool] = ...) -> None: ...

class LogEntry(_message.Message):
    __slots__ = ("term", "index", "command_json")
    TERM_FIELD_NUMBER: _ClassVar[int]
    INDEX_FIELD_NUMBER: _ClassVar[int]
    COMMAND_JSON_FIELD_NUMBER: _ClassVar[int]
    term: int
    index: int
    command_json: str
    def __init__(self, term: _Optional[int] = ..., index: _Optional[int] = ..., command_json: _Optional[str] = ...) -> None: ...

class AppendRequest(_message.Message):
    __slots__ = ("term", "leader", "prev_log_index", "prev_log_term", "entries", "leader_commit")
    TERM_FIELD_NUMBER: _ClassVar[int]
    LEADER_FIELD_NUMBER: _ClassVar[int]
    PREV_LOG_INDEX_FIELD_NUMBER: _ClassVar[int]
    PREV_LOG_TERM_FIELD_NUMBER: _ClassVar[int]
    ENTRIES_FIELD_NUMBER: _ClassVar[int]
    LEADER_COMMIT_FIELD_NUMBER: _ClassVar[int]
    term: int
    leader: str
    prev_log_index: int
    prev_log_term: int
    entries: _containers.RepeatedCompositeFieldContainer[LogEntry]
    leader_commit: int
    def __init__(self, term: _Optional[int] = ..., leader: _Optional[str] = ..., prev_log_index: _Optional[int] = ..., prev_log_term: _Optional[int] = ..., entries: _Optional[_Iterable[_Union[LogEntry, _Mapping]]] = ..., leader_commit: _Optional[int] = ...) -> None: ...

class AppendReply(_message.Message):
    __slots__ = ("term", "success", "match_index", "conflict_index")
    TERM_FIELD_NUMBER: _ClassVar[int]
    SUCCESS_FIELD_NUMBER: _ClassVar[int]
    MATCH_INDEX_FIELD_NUMBER: _ClassVar[int]
    CONFLICT_INDEX_FIELD_NUMBER: _ClassVar[int]
    term: int
    success: bool
    match_index: int
    conflict_index: int
    def __init__(self, term: _Optional[int] = ..., success: _Optional[bool] = ..., match_index: _Optional[int] = ..., conflict_index: _Optional[int] = ...) -> None: ...

class SubmitRequest(_message.Message):
    __slots__ = ("command_json", "signed_json")
    COMMAND_JSON_FIELD_NUMBER: _ClassVar[int]
    SIGNED_JSON_FIELD_NUMBER: _ClassVar[int]
    command_json: str
    signed_json: str
    def __init__(self, command_json: _Optional[str] = ..., signed_json: _Optional[str] = ...) -> None: ...

class SubmitReply(_message.Message):
    __slots__ = ("ok", "result_json", "index", "leader_hint", "error")
    OK_FIELD_NUMBER: _ClassVar[int]
    RESULT_JSON_FIELD_NUMBER: _ClassVar[int]
    INDEX_FIELD_NUMBER: _ClassVar[int]
    LEADER_HINT_FIELD_NUMBER: _ClassVar[int]
    ERROR_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    result_json: str
    index: int
    leader_hint: str
    error: str
    def __init__(self, ok: _Optional[bool] = ..., result_json: _Optional[str] = ..., index: _Optional[int] = ..., leader_hint: _Optional[str] = ..., error: _Optional[str] = ...) -> None: ...

class StateRequest(_message.Message):
    __slots__ = ("requester", "known_index", "confirmed")
    REQUESTER_FIELD_NUMBER: _ClassVar[int]
    KNOWN_INDEX_FIELD_NUMBER: _ClassVar[int]
    CONFIRMED_FIELD_NUMBER: _ClassVar[int]
    requester: str
    known_index: int
    confirmed: bool
    def __init__(self, requester: _Optional[str] = ..., known_index: _Optional[int] = ..., confirmed: _Optional[bool] = ...) -> None: ...

class StateReply(_message.Message):
    __slots__ = ("state_json", "leader", "term", "applied_index", "lease_ms")
    STATE_JSON_FIELD_NUMBER: _ClassVar[int]
    LEADER_FIELD_NUMBER: _ClassVar[int]
    TERM_FIELD_NUMBER: _ClassVar[int]
    APPLIED_INDEX_FIELD_NUMBER: _ClassVar[int]
    LEASE_MS_FIELD_NUMBER: _ClassVar[int]
    state_json: str
    leader: str
    term: int
    applied_index: int
    lease_ms: int
    def __init__(self, state_json: _Optional[str] = ..., leader: _Optional[str] = ..., term: _Optional[int] = ..., applied_index: _Optional[int] = ..., lease_ms: _Optional[int] = ...) -> None: ...

class DecisionRequest(_message.Message):
    __slots__ = ("txid",)
    TXID_FIELD_NUMBER: _ClassVar[int]
    txid: str
    def __init__(self, txid: _Optional[str] = ...) -> None: ...

class DecisionReply(_message.Message):
    __slots__ = ("decision", "signed_json", "raft_index")
    DECISION_FIELD_NUMBER: _ClassVar[int]
    SIGNED_JSON_FIELD_NUMBER: _ClassVar[int]
    RAFT_INDEX_FIELD_NUMBER: _ClassVar[int]
    decision: str
    signed_json: str
    raft_index: int
    def __init__(self, decision: _Optional[str] = ..., signed_json: _Optional[str] = ..., raft_index: _Optional[int] = ...) -> None: ...

class BeatMsg(_message.Message):
    __slots__ = ("sender", "group", "incarnation", "active_version", "known_index")
    SENDER_FIELD_NUMBER: _ClassVar[int]
    GROUP_FIELD_NUMBER: _ClassVar[int]
    INCARNATION_FIELD_NUMBER: _ClassVar[int]
    ACTIVE_VERSION_FIELD_NUMBER: _ClassVar[int]
    KNOWN_INDEX_FIELD_NUMBER: _ClassVar[int]
    sender: str
    group: str
    incarnation: int
    active_version: int
    known_index: int
    def __init__(self, sender: _Optional[str] = ..., group: _Optional[str] = ..., incarnation: _Optional[int] = ..., active_version: _Optional[int] = ..., known_index: _Optional[int] = ...) -> None: ...

class BeatReply(_message.Message):
    __slots__ = ("ok", "leader", "applied_index", "group_leader", "assign_index")
    OK_FIELD_NUMBER: _ClassVar[int]
    LEADER_FIELD_NUMBER: _ClassVar[int]
    APPLIED_INDEX_FIELD_NUMBER: _ClassVar[int]
    GROUP_LEADER_FIELD_NUMBER: _ClassVar[int]
    ASSIGN_INDEX_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    leader: str
    applied_index: int
    group_leader: str
    assign_index: int
    def __init__(self, ok: _Optional[bool] = ..., leader: _Optional[str] = ..., applied_index: _Optional[int] = ..., group_leader: _Optional[str] = ..., assign_index: _Optional[int] = ...) -> None: ...

class VerdictRequest(_message.Message):
    __slots__ = ("signed_json",)
    SIGNED_JSON_FIELD_NUMBER: _ClassVar[int]
    signed_json: str
    def __init__(self, signed_json: _Optional[str] = ...) -> None: ...

class PutChunkRequest(_message.Message):
    __slots__ = ("hash", "data")
    HASH_FIELD_NUMBER: _ClassVar[int]
    DATA_FIELD_NUMBER: _ClassVar[int]
    hash: str
    data: bytes
    def __init__(self, hash: _Optional[str] = ..., data: _Optional[bytes] = ...) -> None: ...

class PutChunkReply(_message.Message):
    __slots__ = ("hash", "already_had")
    HASH_FIELD_NUMBER: _ClassVar[int]
    ALREADY_HAD_FIELD_NUMBER: _ClassVar[int]
    hash: str
    already_had: bool
    def __init__(self, hash: _Optional[str] = ..., already_had: _Optional[bool] = ...) -> None: ...

class GetChunkRequest(_message.Message):
    __slots__ = ("hash", "requester")
    HASH_FIELD_NUMBER: _ClassVar[int]
    REQUESTER_FIELD_NUMBER: _ClassVar[int]
    hash: str
    requester: str
    def __init__(self, hash: _Optional[str] = ..., requester: _Optional[str] = ...) -> None: ...

class GetChunkReply(_message.Message):
    __slots__ = ("hash", "data")
    HASH_FIELD_NUMBER: _ClassVar[int]
    DATA_FIELD_NUMBER: _ClassVar[int]
    hash: str
    data: bytes
    def __init__(self, hash: _Optional[str] = ..., data: _Optional[bytes] = ...) -> None: ...

class HasChunksRequest(_message.Message):
    __slots__ = ("hashes",)
    HASHES_FIELD_NUMBER: _ClassVar[int]
    hashes: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, hashes: _Optional[_Iterable[str]] = ...) -> None: ...

class HasChunksReply(_message.Message):
    __slots__ = ("present",)
    PRESENT_FIELD_NUMBER: _ClassVar[int]
    present: _containers.RepeatedScalarFieldContainer[bool]
    def __init__(self, present: _Optional[_Iterable[bool]] = ...) -> None: ...

class HeartbeatMsg(_message.Message):
    __slots__ = ("sender", "group", "assign_index", "leader", "incarnation", "uploads", "active_version")
    SENDER_FIELD_NUMBER: _ClassVar[int]
    GROUP_FIELD_NUMBER: _ClassVar[int]
    ASSIGN_INDEX_FIELD_NUMBER: _ClassVar[int]
    LEADER_FIELD_NUMBER: _ClassVar[int]
    INCARNATION_FIELD_NUMBER: _ClassVar[int]
    UPLOADS_FIELD_NUMBER: _ClassVar[int]
    ACTIVE_VERSION_FIELD_NUMBER: _ClassVar[int]
    sender: str
    group: str
    assign_index: int
    leader: str
    incarnation: int
    uploads: int
    active_version: int
    def __init__(self, sender: _Optional[str] = ..., group: _Optional[str] = ..., assign_index: _Optional[int] = ..., leader: _Optional[str] = ..., incarnation: _Optional[int] = ..., uploads: _Optional[int] = ..., active_version: _Optional[int] = ...) -> None: ...

class HaveMsg(_message.Message):
    __slots__ = ("sender", "hashes")
    SENDER_FIELD_NUMBER: _ClassVar[int]
    HASHES_FIELD_NUMBER: _ClassVar[int]
    sender: str
    hashes: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, sender: _Optional[str] = ..., hashes: _Optional[_Iterable[str]] = ...) -> None: ...

class NoticeMsg(_message.Message):
    __slots__ = ("sender", "assign_index", "state_json", "applied_index")
    SENDER_FIELD_NUMBER: _ClassVar[int]
    ASSIGN_INDEX_FIELD_NUMBER: _ClassVar[int]
    STATE_JSON_FIELD_NUMBER: _ClassVar[int]
    APPLIED_INDEX_FIELD_NUMBER: _ClassVar[int]
    sender: str
    assign_index: int
    state_json: str
    applied_index: int
    def __init__(self, sender: _Optional[str] = ..., assign_index: _Optional[int] = ..., state_json: _Optional[str] = ..., applied_index: _Optional[int] = ...) -> None: ...

class PrepareRequest(_message.Message):
    __slots__ = ("txid", "version", "coordinator", "raft_term")
    TXID_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    COORDINATOR_FIELD_NUMBER: _ClassVar[int]
    RAFT_TERM_FIELD_NUMBER: _ClassVar[int]
    txid: str
    version: int
    coordinator: str
    raft_term: int
    def __init__(self, txid: _Optional[str] = ..., version: _Optional[int] = ..., coordinator: _Optional[str] = ..., raft_term: _Optional[int] = ...) -> None: ...

class PrepareReply(_message.Message):
    __slots__ = ("vote", "reason", "have", "total")
    VOTE_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    HAVE_FIELD_NUMBER: _ClassVar[int]
    TOTAL_FIELD_NUMBER: _ClassVar[int]
    vote: str
    reason: str
    have: int
    total: int
    def __init__(self, vote: _Optional[str] = ..., reason: _Optional[str] = ..., have: _Optional[int] = ..., total: _Optional[int] = ...) -> None: ...

class DecideRequest(_message.Message):
    __slots__ = ("txid", "decision", "signed_json", "raft_index")
    TXID_FIELD_NUMBER: _ClassVar[int]
    DECISION_FIELD_NUMBER: _ClassVar[int]
    SIGNED_JSON_FIELD_NUMBER: _ClassVar[int]
    RAFT_INDEX_FIELD_NUMBER: _ClassVar[int]
    txid: str
    decision: str
    signed_json: str
    raft_index: int
    def __init__(self, txid: _Optional[str] = ..., decision: _Optional[str] = ..., signed_json: _Optional[str] = ..., raft_index: _Optional[int] = ...) -> None: ...

class PeerStatus(_message.Message):
    __slots__ = ("id", "group", "active_version", "loaded", "complete", "app_host", "assign_index", "group_leader", "dead", "view_index", "quarantined")
    ID_FIELD_NUMBER: _ClassVar[int]
    GROUP_FIELD_NUMBER: _ClassVar[int]
    ACTIVE_VERSION_FIELD_NUMBER: _ClassVar[int]
    LOADED_FIELD_NUMBER: _ClassVar[int]
    COMPLETE_FIELD_NUMBER: _ClassVar[int]
    APP_HOST_FIELD_NUMBER: _ClassVar[int]
    ASSIGN_INDEX_FIELD_NUMBER: _ClassVar[int]
    GROUP_LEADER_FIELD_NUMBER: _ClassVar[int]
    DEAD_FIELD_NUMBER: _ClassVar[int]
    VIEW_INDEX_FIELD_NUMBER: _ClassVar[int]
    QUARANTINED_FIELD_NUMBER: _ClassVar[int]
    id: str
    group: str
    active_version: int
    loaded: _containers.RepeatedScalarFieldContainer[int]
    complete: _containers.RepeatedScalarFieldContainer[int]
    app_host: bool
    assign_index: int
    group_leader: str
    dead: _containers.RepeatedScalarFieldContainer[int]
    view_index: int
    quarantined: bool
    def __init__(self, id: _Optional[str] = ..., group: _Optional[str] = ..., active_version: _Optional[int] = ..., loaded: _Optional[_Iterable[int]] = ..., complete: _Optional[_Iterable[int]] = ..., app_host: _Optional[bool] = ..., assign_index: _Optional[int] = ..., group_leader: _Optional[str] = ..., dead: _Optional[_Iterable[int]] = ..., view_index: _Optional[int] = ..., quarantined: _Optional[bool] = ...) -> None: ...

class ServeRequest(_message.Message):
    __slots__ = ("request_id", "question", "version", "shadow", "raft_index")
    REQUEST_ID_FIELD_NUMBER: _ClassVar[int]
    QUESTION_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    SHADOW_FIELD_NUMBER: _ClassVar[int]
    RAFT_INDEX_FIELD_NUMBER: _ClassVar[int]
    request_id: str
    question: str
    version: int
    shadow: bool
    raft_index: int
    def __init__(self, request_id: _Optional[str] = ..., question: _Optional[str] = ..., version: _Optional[int] = ..., shadow: _Optional[bool] = ..., raft_index: _Optional[int] = ...) -> None: ...

class ServeReply(_message.Message):
    __slots__ = ("request_id", "version", "answer", "served_by")
    REQUEST_ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    ANSWER_FIELD_NUMBER: _ClassVar[int]
    SERVED_BY_FIELD_NUMBER: _ClassVar[int]
    request_id: str
    version: int
    answer: str
    served_by: str
    def __init__(self, request_id: _Optional[str] = ..., version: _Optional[int] = ..., answer: _Optional[str] = ..., served_by: _Optional[str] = ...) -> None: ...

class AskRequest(_message.Message):
    __slots__ = ("question", "group", "request_id", "min_index", "session")
    QUESTION_FIELD_NUMBER: _ClassVar[int]
    GROUP_FIELD_NUMBER: _ClassVar[int]
    REQUEST_ID_FIELD_NUMBER: _ClassVar[int]
    MIN_INDEX_FIELD_NUMBER: _ClassVar[int]
    SESSION_FIELD_NUMBER: _ClassVar[int]
    question: str
    group: str
    request_id: str
    min_index: int
    session: str
    def __init__(self, question: _Optional[str] = ..., group: _Optional[str] = ..., request_id: _Optional[str] = ..., min_index: _Optional[int] = ..., session: _Optional[str] = ...) -> None: ...

class AskReply(_message.Message):
    __slots__ = ("request_id", "version", "answer", "served_by", "raft_index")
    REQUEST_ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    ANSWER_FIELD_NUMBER: _ClassVar[int]
    SERVED_BY_FIELD_NUMBER: _ClassVar[int]
    RAFT_INDEX_FIELD_NUMBER: _ClassVar[int]
    request_id: str
    version: int
    answer: str
    served_by: str
    raft_index: int
    def __init__(self, request_id: _Optional[str] = ..., version: _Optional[int] = ..., answer: _Optional[str] = ..., served_by: _Optional[str] = ..., raft_index: _Optional[int] = ...) -> None: ...

class PairMsg(_message.Message):
    __slots__ = ("question", "current_version", "current_answer", "trial_version", "trial_answer", "request_id")
    QUESTION_FIELD_NUMBER: _ClassVar[int]
    CURRENT_VERSION_FIELD_NUMBER: _ClassVar[int]
    CURRENT_ANSWER_FIELD_NUMBER: _ClassVar[int]
    TRIAL_VERSION_FIELD_NUMBER: _ClassVar[int]
    TRIAL_ANSWER_FIELD_NUMBER: _ClassVar[int]
    REQUEST_ID_FIELD_NUMBER: _ClassVar[int]
    question: str
    current_version: int
    current_answer: str
    trial_version: int
    trial_answer: str
    request_id: str
    def __init__(self, question: _Optional[str] = ..., current_version: _Optional[int] = ..., current_answer: _Optional[str] = ..., trial_version: _Optional[int] = ..., trial_answer: _Optional[str] = ..., request_id: _Optional[str] = ...) -> None: ...

class ValidatorStatus(_message.Message):
    __slots__ = ("status_json",)
    STATUS_JSON_FIELD_NUMBER: _ClassVar[int]
    status_json: str
    def __init__(self, status_json: _Optional[str] = ...) -> None: ...

class FaultRequest(_message.Message):
    __slots__ = ("delay_s", "rate_bps", "corrupt_next", "judge_blocked", "judge", "block", "unblock_all", "hold", "release_verdict", "corrupt_prompt")
    DELAY_S_FIELD_NUMBER: _ClassVar[int]
    RATE_BPS_FIELD_NUMBER: _ClassVar[int]
    CORRUPT_NEXT_FIELD_NUMBER: _ClassVar[int]
    JUDGE_BLOCKED_FIELD_NUMBER: _ClassVar[int]
    JUDGE_FIELD_NUMBER: _ClassVar[int]
    BLOCK_FIELD_NUMBER: _ClassVar[int]
    UNBLOCK_ALL_FIELD_NUMBER: _ClassVar[int]
    HOLD_FIELD_NUMBER: _ClassVar[int]
    RELEASE_VERDICT_FIELD_NUMBER: _ClassVar[int]
    CORRUPT_PROMPT_FIELD_NUMBER: _ClassVar[int]
    delay_s: float
    rate_bps: float
    corrupt_next: bool
    judge_blocked: int
    judge: str
    block: _containers.RepeatedScalarFieldContainer[str]
    unblock_all: bool
    hold: int
    release_verdict: bool
    corrupt_prompt: int
    def __init__(self, delay_s: _Optional[float] = ..., rate_bps: _Optional[float] = ..., corrupt_next: _Optional[bool] = ..., judge_blocked: _Optional[int] = ..., judge: _Optional[str] = ..., block: _Optional[_Iterable[str]] = ..., unblock_all: _Optional[bool] = ..., hold: _Optional[int] = ..., release_verdict: _Optional[bool] = ..., corrupt_prompt: _Optional[int] = ...) -> None: ...

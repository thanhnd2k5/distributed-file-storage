"""V2 PostgreSQL HA engine helpers, multi-host libpq parsing, and commit-safety guards."""

import logging
import os
import re
import weakref
from threading import Lock
from weakref import WeakKeyDictionary

from sqlalchemy import create_engine, event, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import SQLAlchemyError

log = logging.getLogger(__name__)

# SQLSTATEs signaling role demotion, failover, or severed server connectivity.
FAILOVER_SQLSTATES = frozenset(
    {
        "25006",  # read_only_sql_transaction (demoted primary / standby)
        "57P01",  # admin_shutdown
        "57P02",  # crash_shutdown
        "57P03",  # cannot_connect_now
        "08000",  # connection_exception
        "08001",  # sqlclient_unable_to_establish_sqlconnection
        "08003",  # connection_does_not_exist
        "08006",  # connection_failure
    }
)

_SYNC_REP_CANCEL_MARKERS = (
    "canceling wait for synchronous replication",
    "might not have been replicated to the standby",
)

_ENGINE_STATS_LOCK = Lock()
_ENGINE_DISCONNECTS: WeakKeyDictionary = WeakKeyDictionary()
_PORT_RE = re.compile(r"[1-9][0-9]{0,4}")


def env_flag(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    lowered = raw.strip().lower()
    if lowered in ("1", "true", "yes", "on"):
        return True
    if lowered in ("0", "false", "no", "off"):
        return False
    raise ValueError(f"Invalid boolean environment value for {name}")


def _split_host_port(entry: str) -> tuple[str, str]:
    token = entry.strip()
    if not token:
        raise ValueError("Empty host entry in multi-host database URL")
    if token.startswith("["):
        end = token.find("]")
        if end <= 1:
            raise ValueError("Invalid IPv6 host in database URL")
        host = token[1:end]
        rest = token[end + 1 :]
        if not rest:
            return host, "5432"
        if not rest.startswith(":"):
            raise ValueError("Invalid IPv6 host:port entry in database URL")
        port = rest[1:]
    elif ":" in token:
        host, port = token.rsplit(":", 1)
        if not host:
            raise ValueError("Missing host before port in database URL")
    else:
        return token, "5432"
    if not _PORT_RE.fullmatch(port) or not 1 <= int(port) <= 65535:
        raise ValueError("Invalid port in multi-host database URL")
    return host, port


def parse_database_url(raw_url: str) -> tuple[str, dict[str, str]]:
    """Normalize libpq comma-separated multi-host PostgreSQL URLs for SQLAlchemy + psycopg."""
    if "://" not in raw_url:
        raise ValueError("Database URL must include scheme")
    scheme, remainder = raw_url.split("://", 1)
    slash = remainder.find("/")
    qmark = remainder.find("?")
    cut_candidates = [idx for idx in (slash, qmark) if idx != -1]
    cut = min(cut_candidates) if cut_candidates else len(remainder)
    authority = remainder[:cut]
    tail = remainder[cut:]

    if "@" in authority:
        userinfo, hostlist = authority.rsplit("@", 1)
    else:
        userinfo, hostlist = None, authority

    if "," not in hostlist:
        make_url(raw_url)
        return raw_url, {}

    hosts = []
    ports = []
    for entry in hostlist.split(","):
        host, port = _split_host_port(entry)
        hosts.append(host)
        ports.append(port)

    rebuilt = f"{scheme}://{userinfo + '@' if userinfo is not None else ''}{tail or '/'}"
    make_url(rebuilt)
    return rebuilt, {"host": ",".join(hosts), "port": ",".join(ports)}


def is_sync_rep_cancel_warning(diag) -> bool:
    """Detect PostgreSQL warnings indicating a local-only commit after canceled sync wait."""
    if diag is None:
        return False
    parts = [
        getattr(diag, "message_primary", None) or "",
        getattr(diag, "message_detail", None) or "",
    ]
    combined = " ".join(parts).lower()
    return any(marker in combined for marker in _SYNC_REP_CANCEL_MARKERS)


def clear_sync_rep_warning(conn) -> None:
    info = getattr(conn, "info", None)
    if info is not None:
        info["sync_rep_canceled"] = False


def consume_sync_rep_warning(conn) -> bool:
    info = getattr(conn, "info", None)
    if info is None:
        return False
    flagged = bool(info.get("sync_rep_canceled", False))
    info["sync_rep_canceled"] = False
    return flagged


def _exception_sqlstate(exc) -> str | None:
    if exc is None:
        return None
    for attr in ("sqlstate", "pgcode"):
        value = getattr(exc, attr, None)
        if isinstance(value, str) and value:
            return value
    cause = getattr(exc, "__cause__", None)
    if cause is not None and cause is not exc:
        return _exception_sqlstate(cause)
    return None


def _record_disconnect(engine) -> None:
    with _ENGINE_STATS_LOCK:
        _ENGINE_DISCONNECTS[engine] = _ENGINE_DISCONNECTS.get(engine, 0) + 1


def engine_failover_disconnects(engine) -> int:
    with _ENGINE_STATS_LOCK:
        return int(_ENGINE_DISCONNECTS.get(engine, 0))


def build_engine(
    url: str,
    *,
    pool_size: int = 8,
    max_overflow: int = 0,
    pool_timeout: int = 5,
    pool_recycle: int | None = None,
    connect_timeout: int = 5,
    ha_mode: bool | None = None,
    on_disconnect=None,
):
    """Build a failover-aware SQLAlchemy engine for V2 services and scripts."""
    ha = env_flag("V2_DB_HA_MODE", False) if ha_mode is None else bool(ha_mode)
    normalized_url, host_args = parse_database_url(url)
    parsed = make_url(normalized_url)
    query_keys = set(parsed.query.keys())
    is_pg = parsed.get_backend_name().startswith("postgresql")
    effective_pool_recycle = (
        (45 if (ha or host_args) else 300) if pool_recycle is None else int(pool_recycle)
    )

    engine_kwargs = {
        "pool_recycle": effective_pool_recycle,
        "pool_pre_ping": True,
    }
    if is_pg:
        connect_args = {"connect_timeout": connect_timeout, **host_args}
        if ha or host_args:
            if "target_session_attrs" not in query_keys:
                connect_args["target_session_attrs"] = "read-write"
            if "keepalives" not in query_keys:
                connect_args["keepalives"] = 1
                connect_args["keepalives_idle"] = 5
                connect_args["keepalives_interval"] = 2
                connect_args["keepalives_count"] = 3
            if os.name == "posix" and "tcp_user_timeout" not in query_keys:
                connect_args["tcp_user_timeout"] = 15000
        engine_kwargs.update(
            pool_size=pool_size,
            max_overflow=max_overflow,
            pool_timeout=pool_timeout,
            connect_args=connect_args,
        )

    engine = create_engine(normalized_url, **engine_kwargs)
    with _ENGINE_STATS_LOCK:
        _ENGINE_DISCONNECTS[engine] = 0

    @event.listens_for(engine, "connect")
    def _on_connect(dbapi_conn, connection_record):
        connection_record.info["sync_rep_canceled"] = False
        add_handler = getattr(dbapi_conn, "add_notice_handler", None)
        if callable(add_handler):

            def _notice_handler(diag):
                if is_sync_rep_cancel_warning(diag):
                    connection_record.info["sync_rep_canceled"] = True
                    log.error(
                        "PostgreSQL synchronous replication wait canceled: %s (%s)",
                        getattr(diag, "message_primary", ""),
                        getattr(diag, "message_detail", ""),
                    )

            add_handler(_notice_handler)

    @event.listens_for(engine, "checkout")
    def _on_checkout(dbapi_conn, connection_record, _connection_proxy):
        connection_record.info["sync_rep_canceled"] = False

    engine_ref = weakref.ref(engine)

    @event.listens_for(engine, "handle_error")
    def _on_error(exception_context):
        if getattr(exception_context, "is_pre_ping", False):
            return
        sqlstate = _exception_sqlstate(exception_context.original_exception)
        if exception_context.is_disconnect or sqlstate in FAILOVER_SQLSTATES:
            exception_context.is_disconnect = True
            exception_context.invalidate_pool_on_disconnect = True
            target = engine_ref()
            if target is not None:
                _record_disconnect(target)
            if callable(on_disconnect):
                try:
                    on_disconnect()
                except Exception:
                    log.warning("V2 DB disconnect callback failed", exc_info=True)

    return engine


def query_db_ha_status(engine) -> dict:
    """Read-only probe of recovery role and streaming synchronous standby count."""
    status = {
        "in_recovery": None,
        "sync_standbys": None,
        "failover_disconnects": engine_failover_disconnects(engine),
    }
    try:
        with engine.connect() as conn:
            trans = conn.begin()
            try:
                conn.execute(text("SET TRANSACTION ISOLATION LEVEL READ COMMITTED READ ONLY"))
                conn.execute(text("SET LOCAL statement_timeout='3s'"))
                in_recovery = conn.execute(text("SELECT pg_is_in_recovery()")).scalar_one()
                status["in_recovery"] = bool(in_recovery)
                try:
                    with conn.begin_nested():
                        sync_count = conn.execute(
                            text(
                                "SELECT COUNT(*)::int FROM pg_stat_replication "
                                "WHERE state = 'streaming' AND sync_state IN ('sync', 'quorum')"
                            )
                        ).scalar_one()
                    status["sync_standbys"] = int(sync_count)
                except SQLAlchemyError:
                    status["sync_standbys"] = None
                trans.commit()
            except BaseException:
                if trans.is_active:
                    trans.rollback()
                raise
    except SQLAlchemyError:
        log.warning("V2 DB HA status probe unavailable", exc_info=True)
    return status

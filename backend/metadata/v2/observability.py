"""Read-only V2 observability queries and public HTTP routes (G1)."""

import re
from contextlib import contextmanager
from datetime import datetime, timezone

from fastapi import Request, Response

from metadata.v2.db import query_db_ha_status
from metadata.v2.repository import DomainError, execute

_JOB_KINDS = frozenset({"FINALIZE", "RECONCILE", "CLEANUP", "REPAIR", "SCRUB", "HEALTH"})
_JOB_STATES = frozenset({"READY", "RUNNING", "RETRY", "DEAD", "DONE"})
_INT_RE = re.compile(r"0|[1-9][0-9]{0,15}")

PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8"


def _iso(value):
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    return str(value)


def _strict_query(request: Request, allowed: set[str]):
    params = {}
    for key, value in request.query_params.multi_items():
        if key not in allowed:
            raise ValueError("Unknown query")
        if key in params:
            raise ValueError("Duplicate query")
        params[key] = value
    return params


def _strict_limit(raw: str | None, *, default=50, maximum=100) -> int:
    if raw is None:
        return default
    if not _INT_RE.fullmatch(raw):
        raise ValueError("Invalid limit")
    value = int(raw)
    if not 1 <= value <= maximum:
        raise ValueError("Limit out of bounds")
    return value


def _safe_error(value):
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    token = text.split()[0][:64]
    return re.sub(r"[^A-Za-z0-9_.:-]", "_", token)


@contextmanager
def read_snapshot(repo):
    """Run strictly read-only SQL without acquiring row locks."""
    with repo.engine.begin() as db:
        execute(db, "SET TRANSACTION ISOLATION LEVEL READ COMMITTED READ ONLY")
        execute(db, f'SET LOCAL search_path TO "{repo.schema}"')
        execute(db, "SET LOCAL lock_timeout='3s'")
        execute(db, "SET LOCAL statement_timeout='10s'")
        if getattr(repo, "require_primary_reads", False):
            if execute(db, "SELECT pg_is_in_recovery()").scalar_one():
                db.invalidate()
                raise DomainError("METADATA_UNAVAILABLE")
        control = (
            execute(
                db,
                "SELECT namespace_id,recovery_epoch,mode FROM cluster_control WHERE singleton=1",
            )
            .mappings()
            .one()
        )
        if (control["namespace_id"], control["recovery_epoch"]) != (
            repo.namespace_id,
            repo.epoch,
        ):
            raise DomainError("RECOVERY_REQUIRED")
        yield db, control


def list_nodes(repo):
    """Return public per-node capacity, health, and active-incarnation allocation counts."""
    with read_snapshot(repo) as (db, _):
        rows = (
            execute(
                db,
                """
                WITH alloc_stats AS (
                    SELECT
                        a.node_id,
                        a.incarnation,
                        COUNT(*) FILTER (WHERE a.state = 'STORED')::bigint AS stored_allocations,
                        COUNT(*) FILTER (
                            WHERE a.state IN ('RESERVED','WRITING','UNKNOWN','STORED')
                              AND a.replica_health = 'CORRUPT'
                        )::bigint AS corrupt_allocations,
                        COUNT(*) FILTER (
                            WHERE a.state IN ('RESERVED','WRITING','UNKNOWN','STORED')
                              AND a.replica_health = 'MISSING'
                        )::bigint AS missing_allocations,
                        COUNT(*) FILTER (
                            WHERE a.state = 'DELETE_PENDING'
                        )::bigint AS cleanup_pending_allocations
                    FROM allocations a
                    WHERE a.state != 'RELEASED'
                    GROUP BY a.node_id, a.incarnation
                )
                SELECT
                    sn.node_id,
                    sn.failure_domain,
                    sn.enabled,
                    sn.health_state,
                    ni.state AS incarnation_state,
                    nhp.writable,
                    COALESCE(nb.allocatable_bytes, 0)::bigint AS allocatable_bytes,
                    COALESCE(nb.charged_bytes, 0)::bigint AS charged_bytes,
                    GREATEST(
                        0,
                        COALESCE(nb.allocatable_bytes, 0) - COALESCE(nb.charged_bytes, 0)
                    )::bigint AS available_budget_bytes,
                    sn.available_bytes,
                    sn.health_observed_at,
                    COALESCE(nhp.consecutive_failures, 0)::bigint AS consecutive_failures,
                    COALESCE(nhp.consecutive_successes, 0)::bigint AS consecutive_successes,
                    COALESCE(st.stored_allocations, 0)::bigint AS stored_allocations,
                    COALESCE(st.corrupt_allocations, 0)::bigint AS corrupt_allocations,
                    COALESCE(st.missing_allocations, 0)::bigint AS missing_allocations,
                    COALESCE(st.cleanup_pending_allocations, 0)::bigint
                        AS cleanup_pending_allocations
                FROM storage_nodes sn
                JOIN node_incarnations ni
                    ON ni.node_id = sn.node_id AND ni.incarnation = sn.active_incarnation
                LEFT JOIN node_budgets nb
                    ON nb.node_id = sn.node_id AND nb.incarnation = sn.active_incarnation
                LEFT JOIN node_health_polls nhp
                    ON nhp.node_id = sn.node_id
                LEFT JOIN alloc_stats st
                    ON st.node_id = sn.node_id AND st.incarnation = sn.active_incarnation
                ORDER BY sn.node_id ASC
                """,
            )
            .mappings()
            .all()
        )
    return {
        "nodes": [
            {
                "node_id": row["node_id"],
                "failure_domain": row["failure_domain"],
                "enabled": bool(row["enabled"]),
                "health_state": row["health_state"],
                "incarnation_state": row["incarnation_state"],
                "writable": row["writable"],
                "allocatable_bytes": int(row["allocatable_bytes"]),
                "charged_bytes": int(row["charged_bytes"]),
                "available_budget_bytes": int(row["available_budget_bytes"]),
                "available_bytes": (
                    int(row["available_bytes"]) if row["available_bytes"] is not None else None
                ),
                "health_observed_at": _iso(row["health_observed_at"]),
                "consecutive_failures": int(row["consecutive_failures"]),
                "consecutive_successes": int(row["consecutive_successes"]),
                "stored_allocations": int(row["stored_allocations"]),
                "corrupt_allocations": int(row["corrupt_allocations"]),
                "missing_allocations": int(row["missing_allocations"]),
                "cleanup_pending_allocations": int(row["cleanup_pending_allocations"]),
            }
            for row in rows
        ]
    }


def cluster_summary(repo):
    """Return read-only cluster capacity, session, node, chunk health, and job backlog."""
    with read_snapshot(repo) as (db, control):
        node_row = (
            execute(
                db,
                """
                SELECT
                    COUNT(*)::bigint AS total,
                    COUNT(*) FILTER (WHERE sn.health_state = 'ACTIVE')::bigint AS active,
                    COUNT(*) FILTER (WHERE sn.health_state = 'SUSPECTED')::bigint AS suspected,
                    COUNT(*) FILTER (WHERE sn.health_state = 'DOWN')::bigint AS down,
                    COUNT(*) FILTER (WHERE sn.health_state = 'QUARANTINED')::bigint AS quarantined,
                    COUNT(*) FILTER (WHERE NOT sn.enabled)::bigint AS disabled,
                    COUNT(*) FILTER (
                        WHERE sn.enabled AND sn.health_state = 'ACTIVE' AND nhp.writable IS TRUE
                    )::bigint AS writable,
                    COUNT(DISTINCT sn.failure_domain)::bigint AS configured_domains,
                    COUNT(DISTINCT sn.failure_domain) FILTER (
                        WHERE sn.enabled AND sn.health_state = 'ACTIVE' AND ni.state = 'ACTIVE'
                    )::bigint AS active_domains,
                    COALESCE(SUM(nb.allocatable_bytes), 0)::bigint AS allocatable_bytes,
                    COALESCE(SUM(nb.charged_bytes), 0)::bigint AS charged_bytes,
                    COALESCE(
                        SUM(
                            GREATEST(
                                0,
                                COALESCE(nb.allocatable_bytes, 0) - COALESCE(nb.charged_bytes, 0)
                            )
                        ),
                        0
                    )::bigint AS available_budget_bytes,
                    COALESCE(
                        SUM(sn.available_bytes) FILTER (WHERE sn.available_bytes IS NOT NULL),
                        0
                    )::bigint AS reported_free_bytes
                FROM storage_nodes sn
                JOIN node_incarnations ni
                    ON ni.node_id = sn.node_id AND ni.incarnation = sn.active_incarnation
                LEFT JOIN node_budgets nb
                    ON nb.node_id = sn.node_id AND nb.incarnation = sn.active_incarnation
                LEFT JOIN node_health_polls nhp
                    ON nhp.node_id = sn.node_id
                """,
            )
            .mappings()
            .one()
        )
        file_row = (
            execute(
                db,
                """
                SELECT
                    COUNT(*) FILTER (WHERE state = 'AVAILABLE')::bigint AS available,
                    COUNT(*) FILTER (WHERE state = 'UPLOADING')::bigint AS uploading,
                    COUNT(*) FILTER (WHERE state = 'VERIFYING')::bigint AS verifying,
                    COUNT(*) FILTER (WHERE state = 'DELETING')::bigint AS deleting,
                    COUNT(*) FILTER (WHERE state = 'FAILED')::bigint AS failed,
                    COALESCE(SUM(size_bytes) FILTER (WHERE state = 'AVAILABLE'), 0)::bigint
                        AS total_available_bytes
                FROM files
                """,
            )
            .mappings()
            .one()
        )
        session_row = (
            execute(
                db,
                """
                SELECT
                    COUNT(*) FILTER (WHERE state = 'OPEN')::bigint AS open,
                    COUNT(*) FILTER (WHERE state = 'FINALIZING')::bigint AS finalizing
                FROM upload_sessions
                """,
            )
            .mappings()
            .one()
        )
        admission_row = (
            execute(
                db,
                "SELECT held_count,limit_count FROM admission_counters "
                "WHERE resource_key='upload_sessions'",
            )
            .mappings()
            .one()
        )
        active_reads = int(
            execute(
                db,
                """
                SELECT COUNT(*)::bigint FROM download_leases
                WHERE state = 'ACTIVE'
                  AND expires_at > clock_timestamp()
                  AND absolute_expires_at > clock_timestamp()
                """,
            ).scalar_one()
        )
        chunk_row = (
            execute(
                db,
                """
                WITH chunk_health AS (
                    SELECT
                        mp.chunk_id,
                        us.replication_factor,
                        us.min_distinct_domains,
                        COUNT(a.allocation_id) FILTER (
                            WHERE a.state = 'STORED'
                              AND a.replica_health NOT IN ('MISSING', 'CORRUPT')
                              AND sn.enabled
                              AND sn.health_state = 'ACTIVE'
                              AND ni.state = 'ACTIVE'
                              AND a.incarnation = sn.active_incarnation
                              AND a.recovery_epoch = :epoch
                        )::bigint AS healthy_replicas,
                        COUNT(DISTINCT a.failure_domain_snapshot) FILTER (
                            WHERE a.state = 'STORED'
                              AND a.replica_health NOT IN ('MISSING', 'CORRUPT')
                              AND sn.enabled
                              AND sn.health_state = 'ACTIVE'
                              AND ni.state = 'ACTIVE'
                              AND a.incarnation = sn.active_incarnation
                              AND a.recovery_epoch = :epoch
                        )::bigint AS healthy_domains
                    FROM manifest_parts mp
                    JOIN files f ON f.version_id = mp.version_id
                    JOIN upload_sessions us ON us.file_id = f.file_id
                    LEFT JOIN allocations a ON a.chunk_id = mp.chunk_id
                    LEFT JOIN storage_nodes sn ON sn.node_id = a.node_id
                    LEFT JOIN node_incarnations ni
                        ON ni.node_id = sn.node_id AND ni.incarnation = sn.active_incarnation
                    WHERE f.state = 'AVAILABLE'
                    GROUP BY mp.chunk_id, us.replication_factor, us.min_distinct_domains
                )
                SELECT
                    COUNT(*)::bigint AS available_chunks,
                    COUNT(*) FILTER (
                        WHERE healthy_replicas >= replication_factor
                          AND healthy_domains >= min_distinct_domains
                    )::bigint AS healthy_chunks,
                    COUNT(*) FILTER (
                        WHERE healthy_replicas > 0 AND healthy_replicas < replication_factor
                    )::bigint AS under_replicated_chunks,
                    COUNT(*) FILTER (
                        WHERE healthy_replicas >= replication_factor
                          AND healthy_domains < min_distinct_domains
                    )::bigint AS domain_degraded_chunks,
                    COUNT(*) FILTER (WHERE healthy_replicas = 0)::bigint AS unavailable_chunks,
                    COUNT(*) FILTER (
                        WHERE healthy_replicas > replication_factor
                    )::bigint AS over_replicated_chunks
                FROM chunk_health
                """,
                epoch=repo.epoch,
            )
            .mappings()
            .one()
        )
        alloc_row = (
            execute(
                db,
                """
                SELECT
                    COUNT(*) FILTER (
                        WHERE state IN ('RESERVED','WRITING','UNKNOWN','STORED')
                          AND replica_health = 'CORRUPT'
                    )::bigint AS corrupt_allocations,
                    COUNT(*) FILTER (
                        WHERE state IN ('RESERVED','WRITING','UNKNOWN','STORED')
                          AND replica_health = 'MISSING'
                    )::bigint AS missing_allocations,
                    COUNT(*) FILTER (WHERE state = 'DELETE_PENDING')::bigint
                        AS cleanup_pending_allocations
                FROM allocations
                WHERE state != 'RELEASED'
                """,
            )
            .mappings()
            .one()
        )
        job_rows = (
            execute(
                db,
                """
                SELECT
                    kind,
                    state,
                    COUNT(*)::bigint AS total,
                    COALESCE(
                        MAX(GREATEST(0.0, EXTRACT(EPOCH FROM (clock_timestamp() - created_at)))),
                        0.0
                    )::double precision AS oldest_age_seconds
                FROM jobs
                WHERE state IN ('READY', 'RUNNING', 'RETRY', 'DEAD')
                GROUP BY kind, state
                """,
            )
            .mappings()
            .all()
        )

    by_kind = {
        kind: {"ready": 0, "running": 0, "retry": 0, "dead": 0} for kind in sorted(_JOB_KINDS)
    }
    totals = {"ready": 0, "running": 0, "retry": 0, "dead": 0}
    oldest_age = 0.0
    for row in job_rows:
        state_key = row["state"].lower()
        count = int(row["total"])
        by_kind[row["kind"]][state_key] = count
        totals[state_key] += count
        oldest_age = max(oldest_age, float(row["oldest_age_seconds"] or 0.0))

    return {
        "cluster_mode": control["mode"],
        "chunk_size_bytes": repo.policy.chunk_size_bytes,
        "replication_factor": repo.policy.replication_factor,
        "min_distinct_domains": repo.policy.min_distinct_domains,
        "max_parallel_parts": repo.policy.max_parallel_parts,
        "max_file_bytes": repo.policy.max_file_bytes,
        "max_job_backlog": repo.max_job_backlog,
        "capacity": {
            "allocatable_bytes": int(node_row["allocatable_bytes"]),
            "charged_bytes": int(node_row["charged_bytes"]),
            "available_budget_bytes": int(node_row["available_budget_bytes"]),
            "reported_free_bytes": int(node_row["reported_free_bytes"]),
        },
        "sessions": {
            "active_upload_sessions": int(admission_row["held_count"]),
            "upload_sessions_limit": int(admission_row["limit_count"]),
            "open": int(session_row["open"]),
            "finalizing": int(session_row["finalizing"]),
        },
        "downloads": {"active_read_leases": active_reads},
        "files": {
            "available": int(file_row["available"]),
            "uploading": int(file_row["uploading"]),
            "verifying": int(file_row["verifying"]),
            "deleting": int(file_row["deleting"]),
            "failed": int(file_row["failed"]),
            "total_available_bytes": int(file_row["total_available_bytes"]),
        },
        "nodes": {
            "total": int(node_row["total"]),
            "active": int(node_row["active"]),
            "suspected": int(node_row["suspected"]),
            "down": int(node_row["down"]),
            "quarantined": int(node_row["quarantined"]),
            "disabled": int(node_row["disabled"]),
            "writable": int(node_row["writable"]),
            "configured_domains": int(node_row["configured_domains"]),
            "active_domains": int(node_row["active_domains"]),
        },
        "chunks": {
            "available_chunks": int(chunk_row["available_chunks"]),
            "healthy_chunks": int(chunk_row["healthy_chunks"]),
            "under_replicated_chunks": int(chunk_row["under_replicated_chunks"]),
            "domain_degraded_chunks": int(chunk_row["domain_degraded_chunks"]),
            "unavailable_chunks": int(chunk_row["unavailable_chunks"]),
            "over_replicated_chunks": int(chunk_row["over_replicated_chunks"]),
            "corrupt_allocations": int(alloc_row["corrupt_allocations"]),
            "missing_allocations": int(alloc_row["missing_allocations"]),
            "cleanup_pending_allocations": int(alloc_row["cleanup_pending_allocations"]),
        },
        "jobs": {
            **totals,
            "backlog": sum(totals.values()),
            "by_kind": by_kind,
        },
        "_oldest_job_age_seconds": oldest_age,
    }


def public_cluster_summary(repo):
    summary = cluster_summary(repo)
    summary.pop("_oldest_job_age_seconds", None)
    return summary


def list_jobs(repo, *, kind=None, state=None, limit=50):
    """List bounded public-safe background job rows."""
    if kind is not None and kind not in _JOB_KINDS:
        raise ValueError("Invalid job kind")
    if state is not None and state not in _JOB_STATES:
        raise ValueError("Invalid job state")
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 100:
        raise ValueError("Invalid job limit")

    clauses = []
    params = {"limit": limit}
    if kind is not None:
        clauses.append("kind = :kind")
        params["kind"] = kind
    if state is not None:
        clauses.append("state = :state")
        params["state"] = state
    else:
        clauses.append("state IN ('READY', 'RUNNING', 'RETRY', 'DEAD')")
    where = "WHERE " + " AND ".join(clauses)
    order = (
        "ORDER BY created_at DESC, job_id DESC"
        if state == "DONE"
        else "ORDER BY created_at ASC, job_id ASC"
    )
    with read_snapshot(repo) as (db, _):
        rows = (
            execute(
                db,
                f"""
                SELECT
                    job_id,
                    kind,
                    state,
                    target_id,
                    attempts,
                    run_after,
                    created_at,
                    lease_expires_at,
                    last_error
                FROM jobs
                {where}
                {order}
                LIMIT :limit
                """,
                **params,
            )
            .mappings()
            .all()
        )
    return {
        "items": [
            {
                "job_id": str(row["job_id"]),
                "kind": row["kind"],
                "state": row["state"],
                "target_id": str(row["target_id"]),
                "attempts": int(row["attempts"]),
                "run_after": _iso(row["run_after"]),
                "created_at": _iso(row["created_at"]),
                "lease_expires_at": _iso(row["lease_expires_at"]),
                "last_error": _safe_error(row["last_error"]),
            }
            for row in rows
        ]
    }


def collect_cluster_metrics(repo):
    """Convert cluster_summary snapshot into Prometheus metric tuples."""
    summary = cluster_summary(repo)
    gauges = [
        ("v2_cluster_mode_active", {}, 1 if summary["cluster_mode"] == "ACTIVE" else 0),
        (
            "v2_cluster_upload_sessions_active",
            {},
            summary["sessions"]["active_upload_sessions"],
        ),
        (
            "v2_cluster_download_leases_active",
            {},
            summary["downloads"]["active_read_leases"],
        ),
        ("v2_cluster_oldest_job_age_seconds", {}, summary["_oldest_job_age_seconds"]),
        (
            "v2_cluster_available_bytes_total",
            {},
            summary["files"]["total_available_bytes"],
        ),
    ]
    for metric, value in summary["capacity"].items():
        gauges.append(("v2_cluster_capacity_bytes", {"metric": metric}, value))
    for state, value in summary["files"].items():
        if state != "total_available_bytes":
            gauges.append(("v2_cluster_files", {"state": state}, value))
    for key in ("active", "suspected", "down", "quarantined", "disabled"):
        gauges.append(("v2_cluster_nodes", {"health_state": key}, summary["nodes"][key]))
    for key in ("healthy", "under_replicated", "domain_degraded", "unavailable", "over_replicated"):
        gauges.append(("v2_cluster_chunks", {"status": key}, summary["chunks"][f"{key}_chunks"]))
    for key in ("corrupt", "missing", "cleanup_pending"):
        gauges.append(
            ("v2_cluster_allocations", {"status": key}, summary["chunks"][f"{key}_allocations"])
        )
    for kind, counts in summary["jobs"]["by_kind"].items():
        for state, value in counts.items():
            gauges.append(("v2_cluster_jobs", {"kind": kind, "state": state}, value))
    gauges.extend(collect_db_ha_metrics(repo))
    return gauges


def collect_db_ha_metrics(repo):
    """Emit internal DB HA role/replication gauges for Prometheus scraping."""
    status = query_db_ha_status(repo.engine)
    gauges = [
        ("v2_db_failover_disconnects_total", {}, status["failover_disconnects"]),
    ]
    if status["in_recovery"] is not None:
        gauges.append(("v2_db_in_recovery", {}, 1 if status["in_recovery"] else 0))
    if status["sync_standbys"] is not None:
        gauges.append(("v2_db_sync_standbys", {}, status["sync_standbys"]))
    return gauges


def register_observability_routes(app, repo, *, registry=None, internal=False):
    """Attach /metrics (all API roles) and public read-only observatory endpoints."""
    if registry is not None:

        @app.get("/metrics")
        def metrics_endpoint(request: Request):
            _strict_query(request, set())
            return Response(registry.render(), media_type=PROMETHEUS_CONTENT_TYPE)

    if internal:
        return

    @app.get("/api/v2/nodes")
    def nodes_endpoint(request: Request):
        _strict_query(request, set())
        return list_nodes(repo)

    @app.get("/api/v2/cluster")
    def cluster_endpoint(request: Request):
        _strict_query(request, set())
        return public_cluster_summary(repo)

    @app.get("/api/v2/jobs")
    def jobs_endpoint(request: Request):
        params = _strict_query(request, {"kind", "state", "limit"})
        return list_jobs(
            repo,
            kind=params.get("kind"),
            state=params.get("state"),
            limit=_strict_limit(params.get("limit"), default=50, maximum=100),
        )

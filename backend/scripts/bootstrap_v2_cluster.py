"""Explicit, idempotent V2 cluster migration and node bootstrap command."""

import json
import os
import time
from uuid import UUID

import grpc
import v2_storage_pb2 as pb
import v2_storage_pb2_grpc as rpc

from metadata.v2.db import build_engine, env_flag, query_db_ha_status
from metadata.v2.migrate import migrate
from metadata.v2.repository import Policy, Repository


def _verify_node_health(
    host, port, *, namespace_id, epoch, node_id, incarnation, domain, timeout=30.0
):
    deadline = time.monotonic() + timeout
    last_error = None
    req = pb.HealthCheckRequest(
        scope=pb.NodeScope(
            namespace_id=str(namespace_id),
            recovery_epoch=str(epoch),
            node_id=node_id,
            node_incarnation=str(incarnation),
        )
    )
    while time.monotonic() < deadline:
        try:
            with grpc.insecure_channel(f"{host}:{port}") as channel:
                res = rpc.StorageServiceStub(channel).HealthCheck(req, timeout=2.0)
            if (
                res.scope != req.scope
                or res.failure_domain != domain
                or not res.writable
                or res.recovery_required
            ):
                raise RuntimeError(
                    f"Health/scope/domain check failed for {node_id} at {host}:{port}"
                )
            return
        except (grpc.RpcError, RuntimeError) as exc:
            last_error = exc
            time.sleep(0.5)
    raise RuntimeError(
        f"Timed out waiting for Storage node {node_id} ({host}:{port}): {last_error}"
    )


def _wait_for_primary(engine, *, require_sync_standby: bool, timeout: float = 90.0):
    deadline = time.monotonic() + timeout
    last_status = None
    while time.monotonic() < deadline:
        status = query_db_ha_status(engine)
        last_status = status
        if status["in_recovery"] is False and (
            not require_sync_standby
            or (status["sync_standbys"] is not None and status["sync_standbys"] >= 1)
        ):
            return
        time.sleep(1.0)
    raise RuntimeError(
        f"Timed out waiting for writable PostgreSQL primary (last_status={last_status})"
    )


def main():
    url = os.environ["V2_DATABASE_URL"]
    schema = os.environ.get("V2_DATABASE_SCHEMA", "public")
    namespace_id = UUID(os.environ["V2_NAMESPACE_ID"])
    epoch = UUID(os.environ["V2_RECOVERY_EPOCH"])
    session_limit = int(os.environ.get("V2_SESSION_LIMIT", "128"))
    wait_sync = env_flag("V2_WAIT_FOR_SYNC_STANDBY", False)

    engine = build_engine(url, pool_size=2, connect_timeout=5)
    try:
        if wait_sync or env_flag("V2_DB_HA_MODE", False):
            _wait_for_primary(engine, require_sync_standby=wait_sync)
        changed = migrate(
            engine,
            namespace_id,
            epoch,
            schema=schema,
            session_limit=session_limit,
        )
        print("V2 migration applied" if changed else "V2 migration already current")

        nodes_raw = os.environ.get("V2_BOOTSTRAP_NODES_JSON", "[]")
        nodes = json.loads(nodes_raw)
        repo = Repository(
            engine,
            namespace_id,
            epoch,
            schema=schema,
            policy=Policy(
                chunk_size_bytes=int(os.environ.get("V2_POLICY_CHUNK_SIZE_BYTES", "8388608")),
                replication_factor=int(os.environ.get("V2_POLICY_REPLICATION_FACTOR", "2")),
                min_distinct_domains=int(os.environ.get("V2_POLICY_MIN_DISTINCT_DOMAINS", "2")),
                max_parallel_parts=int(os.environ.get("V2_POLICY_MAX_PARALLEL_PARTS", "4")),
                max_file_bytes=int(os.environ.get("V2_POLICY_MAX_FILE_BYTES", str(64 * 1024**3))),
                max_parts=int(os.environ.get("V2_POLICY_MAX_PARTS", "131072")),
            ),
        )
        skip_probe = os.environ.get("V2_BOOTSTRAP_SKIP_STORAGE_PROBE", "") == "1"
        for spec in nodes:
            node_id = spec["node_id"]
            incarnation = UUID(spec["incarnation"])
            host = spec["host"]
            port = int(spec["port"])
            domain = spec["failure_domain"]
            budget = int(spec["budget_bytes"])

            created = repo.provision_node(
                node_id,
                incarnation,
                host=host,
                port=port,
                failure_domain=domain,
                budget=budget,
            )
            if created:
                if not skip_probe:
                    _verify_node_health(
                        host,
                        port,
                        namespace_id=namespace_id,
                        epoch=epoch,
                        node_id=node_id,
                        incarnation=incarnation,
                        domain=domain,
                    )
                repo.activate_node(
                    node_id,
                    incarnation,
                    observed_namespace=namespace_id,
                    observed_epoch=epoch,
                )
                print(f"V2 node {node_id} ({domain}) provisioned and activated")
            else:
                print(f"V2 node {node_id} already registered; preserved existing state")
    finally:
        engine.dispose()


if __name__ == "__main__":
    main()

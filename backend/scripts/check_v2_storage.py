"""V2 Storage container health check: verify gRPC HealthCheck scope and domain."""

import os

import grpc
import v2_storage_pb2 as pb
import v2_storage_pb2_grpc as rpc


def main():
    port = int(os.environ["V2_GRPC_PORT"])
    scope = pb.NodeScope(
        namespace_id=os.environ["V2_NAMESPACE_ID"],
        recovery_epoch=os.environ["V2_RECOVERY_EPOCH"],
        node_id=os.environ["NODE_ID"],
        node_incarnation=os.environ["V2_NODE_INCARNATION"],
    )
    with grpc.insecure_channel(f"127.0.0.1:{port}") as channel:
        response = rpc.StorageServiceStub(channel).HealthCheck(
            pb.HealthCheckRequest(scope=scope), timeout=2
        )
    if (
        response.scope != scope
        or response.failure_domain != os.environ["FAILURE_DOMAIN"]
        or not response.writable
        or response.recovery_required
    ):
        raise SystemExit("V2 Storage health/scope check failed")


if __name__ == "__main__":
    main()

"""Regenerate fleetcast/gen/fleetcast_pb2.py from proto/fleetcast.proto.

Only message classes are generated: services are served through generic gRPC
handlers built from the descriptor (fleetcast/net/grpc_net.py), so no *_grpc.py.
"""

import pathlib
import sys

from grpc_tools import protoc

ROOT = pathlib.Path(__file__).resolve().parents[1]

if __name__ == "__main__":
    out = ROOT / "fleetcast" / "gen"
    out.mkdir(parents=True, exist_ok=True)
    (out / "__init__.py").touch()
    code = protoc.main(
        [
            "protoc",
            f"-I{ROOT / 'proto'}",
            f"--python_out={out}",
            f"--pyi_out={out}",
            str(ROOT / "proto" / "fleetcast.proto"),
        ]
    )
    sys.exit(code)

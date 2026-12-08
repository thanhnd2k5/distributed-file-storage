# Backend testing commands — Distributed File Storage (V2)

Follow the repository-wide test gate in [../AGENTS.md](../AGENTS.md).
This file supplies backend/deployment commands and environment details for the
active **V2** stack (V1 is archived under `../legacy/v1/` and excluded from
active builds and CI). Read the relevant contracts and milestone plan in
`../docs/` before changing service behavior.

## Native Python checks

Run from `backend/` using its Python 3.12 `.venv`:

```powershell
.\.venv\Scripts\python.exe scripts/check_v2_contract.py
.\.venv\Scripts\python.exe -m pytest -q tests/test_v2_h1.py
.\.venv\Scripts\python.exe -m ruff check metadata storage transfer scripts tests
.\.venv\Scripts\python.exe -m ruff format --check metadata storage transfer scripts tests
```

Select the actual affected test file/name; `test_v2_h1.py` is an example, not a
required suite for every change. Narrow lint/format to affected paths when
sufficient. Native gRPC loopback timed out during initial Windows setup; Docker
Linux is the verified integration environment.

## Docker integration (V2)

Run Docker commands from the repository root. Read-only preflight:

```powershell
docker info
docker compose -f deploy/compose.v2-metadata-tests.yml ps
```

Check only required dependencies. PostgreSQL/gRPC/HTTP integration tests use the
isolated V2 test stack (`deploy/compose.v2-metadata-tests.yml`, plus optional
overlays `deploy/compose.v2-tests.yml` for tmpfs disk-full and
`deploy/compose.v2-http-tests.yml` for real Nginx ingress). Each test uses an
isolated schema (`test_v2_<uuid>`).

Focused integration example:

```powershell
docker compose -f deploy/compose.v2-metadata-tests.yml -f deploy/compose.v2-tests.yml -f deploy/compose.v2-http-tests.yml build tests
docker compose -f deploy/compose.v2-metadata-tests.yml -f deploy/compose.v2-tests.yml -f deploy/compose.v2-http-tests.yml run --rm --no-deps tests python -m pytest -v tests/test_v2_h1_integration.py
```

Use `--no-deps` so a test-only request does not implicitly start infrastructure.
PostgreSQL tests require `postgres` in `dfs-v2-tests` to be healthy before
running. Rebuild the `tests` image whenever included code, dependencies, or
Dockerfile configuration changes; do not treat a stale image as evidence.

If `postgres` in `dfs-v2-tests` is not running, report this recovery command
from the repository root:

```powershell
docker compose -f deploy/compose.v2-metadata-tests.yml up -d --wait postgres
```

## Runtime stacks (V2)

- Local V2 stack (`http://127.0.0.1:18080`):
  ```powershell
  docker compose -f deploy/compose.v2-local.yml up -d --build --wait
  ```
- HA V2 stack (`http://127.0.0.1:18090`):
  ```powershell
  docker compose --env-file deploy/.env.v2-ha.example -f deploy/compose.v2-ha.yml up -d --build --wait
  ```

See [../docs/V2_LOCAL_TESTS.md](../docs/V2_LOCAL_TESTS.md) for the full list of
milestone gates, HA failover/PITR drills, and benchmark commands.

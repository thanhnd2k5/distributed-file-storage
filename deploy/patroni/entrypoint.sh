#!/usr/bin/env bash
set -euo pipefail

mkdir -p /var/lib/postgresql/patroni /var/lib/postgresql/wal-archive
chmod 0700 /var/lib/postgresql/patroni

python3 - <<'PY'
import json
import os
import re
from pathlib import Path
from string import Template

ident_re = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,62}$")
host_re = re.compile(r"^[A-Za-z0-9._-]+$")

patroni_name = os.environ["PATRONI_NAME"]
if not host_re.fullmatch(patroni_name):
    raise ValueError(f"Invalid PATRONI_NAME: {patroni_name!r}")

db_name = os.environ["V2_POSTGRES_DB"]
db_user = os.environ["V2_POSTGRES_USER"]
for label, val in (("V2_POSTGRES_DB", db_name), ("V2_POSTGRES_USER", db_user)):
    if not ident_re.fullmatch(val):
        raise ValueError(f"Invalid PostgreSQL identifier for {label}: {val!r}")

yml_env = dict(os.environ)
for key in (
    "PATRONI_REPL_PASSWORD",
    "PATRONI_SUPERUSER_PASSWORD",
    "PATRONI_REWIND_PASSWORD",
    "PATRONI_FAILURE_DOMAIN",
):
    yml_env[key] = json.dumps(os.environ[key])

yml = Path("/etc/patroni/patroni.yml.tmpl").read_text(encoding="utf-8")
Path("/tmp/patroni.yml").write_text(Template(yml).substitute(yml_env), encoding="utf-8")


def _sql_str(value: str) -> str:
    return value.replace("'", "''")


post = Path("/usr/local/bin/patroni-post-bootstrap.sh").read_text(encoding="utf-8")
rendered_post = (
    post.replace("__V2_POSTGRES_DB__", db_name)
    .replace("__V2_POSTGRES_USER__", db_user)
    .replace("__V2_POSTGRES_PASSWORD__", _sql_str(os.environ["V2_POSTGRES_PASSWORD"]))
    .replace("__PATRONI_REWIND_PASSWORD__", _sql_str(os.environ["PATRONI_REWIND_PASSWORD"]))
)
post_out = Path("/tmp/patroni-post-bootstrap.sh")
post_out.write_text(rendered_post, encoding="utf-8")
post_out.chmod(0o700)
PY

exec /opt/patroni/bin/patroni /tmp/patroni.yml

#!/usr/bin/env bash
set -euo pipefail

WAL_NAME="${1:?Missing WAL filename}"
WAL_PATH="${2:?Missing WAL path}"
DST="/var/lib/postgresql/wal-archive/${WAL_NAME}"

if [ -f "${DST}" ]; then
    cmp -s "${WAL_PATH}" "${DST}"
    exit $?
fi

TMP="${DST}.tmp.$$"
cp "${WAL_PATH}" "${TMP}"
mv "${TMP}" "${DST}"

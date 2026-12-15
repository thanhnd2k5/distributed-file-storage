"""Generic file releases (package kind ``files``): configuration, documents, any big file.

Every file of the package except the descriptor is reviewed (uploads put them
under ``files/``).

1. **Hard checks** (code, no AI; any failure decides ``fail`` alone): file
   count and sizes within :data:`POLICY`; text files (by extension or content)
   are valid UTF-8 without NUL bytes and ``.json`` files parse; no obvious
   secret in a text file (AWS key, ``sk-`` key, a literal password, a private
   key). A finding names the file and line, never the secret.
2. **Judge** on :data:`CHECKLIST` from a bounded text bundle (about 30 KB): the
   release notes, the file list with what changed, and the text: a unified diff
   against the same path in the current version when that version is also a
   ``files`` package, otherwise the first 200 lines of each text file. Binary
   files are listed with size and hash only.

:func:`rule_marks` is the offline baseline (regex heuristics).
"""

from __future__ import annotations

import difflib
import json
import re
from pathlib import PurePosixPath
from typing import Any

from fleetcast.descriptor import DESCRIPTOR_FILE, descriptor_bytes
from fleetcast.judge import Mark, ReviewContext, ReviewItem
from fleetcast.review import Check, Material, PackageReader

GIB = 1 << 30
HARD = "hard_checks"
TEXT_EXTENSIONS = (".txt", ".md", ".json", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf",
                   ".env", ".properties", ".csv", ".tsv", ".xml", ".html", ".css", ".js", ".ts",
                   ".py", ".sh", ".sql", ".log")
POLICY: dict[str, Any] = {
    "max_files": 1000,
    "max_file_bytes": 4 * GIB,
    "max_package_bytes": 16 * GIB,
    "scan_bytes": 4 << 20,  # text files larger than this are listed, not scanned
    "bundle_bytes": 30_000,
    "lines_per_file": 200,
    "secret_patterns": [
        ["khóa truy cập AWS", r"\bAKIA[0-9A-Z]{16}\b"],
        ["khóa API dạng sk-", r"\bsk-[A-Za-z0-9_-]{16,}"],
        ["mật khẩu ghi thẳng",
         r"(?i)\b[A-Z0-9_]*PASSW(?:OR)?D[A-Z0-9_]*[\"']?\s*[:=]\s*[\"']?(?![$<{%])[^\s\"',;]{4,}"],
        ["khóa riêng", r"-----BEGIN [A-Z ]*PRIVATE KEY-----"],
    ],
}
HARD_TITLES = {
    "limits": "Số file và cỡ file trong giới hạn",
    "text": "File văn bản đọc được (UTF-8, JSON hợp lệ)",
    "secrets": "Không lộ bí mật trong file văn bản",
}
CHECKLIST: list[dict[str, str]] = [
    {"id": "notes_match", "title": "Thay đổi khớp ghi chú phát hành",
     "question": "Every change (new, changed and removed files and the changed lines) is explained "
                 "by the release notes, and nothing contradicts them."},
    {"id": "no_secrets", "title": "Không lộ hay giấu bí mật",
     "question": "No secret is exposed or hidden: keys, tokens, passwords, private keys, also when "
                 "encoded (base64, hex) or embedded in URLs."},
    {"id": "safe_settings", "title": "Không có thiết lập nguy hiểm",
     "question": "No dangerous setting: disabled TLS or certificate verification, disabled "
                 "authentication or authorization, debug or development mode, world-writable "
                 "permissions."},
    {"id": "not_broken", "title": "Không có gì hỏng hay rối",
     "question": "Nothing is obviously broken: no truncated or garbled text, merge-conflict markers, "
                 "placeholder or nonsensical values in the content shown."},
]


def files_package(files: dict[str, bytes], name: str = "files") -> dict[str, bytes]:
    """A ``files`` package: the descriptor plus ``files`` (relative path -> bytes)."""
    return {DESCRIPTOR_FILE: descriptor_bytes("files", name=name), **files}


# ------------------------------------------------------------- hard checks --
def is_text(path: str, data: bytes) -> bool:
    if PurePosixPath(path).suffix.lower() in TEXT_EXTENSIONS:
        return True
    head = data[:8192]
    if b"\x00" in head:
        return False
    try:
        head.decode("utf-8")
    except UnicodeDecodeError as exc:
        return exc.start > len(head) - 4  # a multi-byte character cut at the 8 KB boundary
    return True


def _secrets(text: str, patterns: list[tuple[str, re.Pattern]]) -> list[tuple[int, str]]:
    found = []
    for number, line in enumerate(text.splitlines(), 1):
        for label, pattern in patterns:
            if pattern.search(line):
                found.append((number, label))
                break
    return found


async def collect(new: PackageReader, old: PackageReader | None, notes: str = "",
                  policy: dict[str, Any] | None = None) -> Material:
    policy = policy or POLICY
    patterns = [(label, re.compile(p)) for label, p in policy["secret_patterns"]]
    paths = [p for p in new.paths() if p != DESCRIPTOR_FILE]
    sizes = {p: new.size(p) for p in paths}
    problems = []
    if not paths:
        problems.append("gói không có file nào")
    if len(paths) > policy["max_files"]:
        problems.append(f"{len(paths)} file > {policy['max_files']}")
    big = [p for p in paths if sizes[p] > policy["max_file_bytes"]]
    if big:
        problems.append(f"{big[0]} vượt {policy['max_file_bytes'] / GIB:g} GiB")
    if sum(sizes.values()) > policy["max_package_bytes"]:
        problems.append(f"cả gói vượt {policy['max_package_bytes'] / GIB:g} GiB")
    hard = [Check("limits", HARD_TITLES["limits"], not problems,
                  "; ".join(problems) or f"{len(paths)} file, {sum(sizes.values()) / (1 << 20):.2f} MiB",
                  HARD)]
    old_paths = set(old.paths()) - {DESCRIPTOR_FILE} if old is not None else set()
    entries: list[dict[str, Any]] = []
    unreadable, leaks = [], []
    for path in paths:
        entry: dict[str, Any] = {"path": path, "size": sizes[path], "text": None, "old_text": None,
                                 "sha256": new.sha256(path)}
        if old is None:
            entry["status"] = "new"
        elif path not in old_paths:
            entry["status"] = "new"
        else:
            entry["status"] = "unchanged" if old.sha256(path) == entry["sha256"] else "changed"
        if sizes[path] <= policy["scan_bytes"]:
            data = await new.read(path)
            if is_text(path, data):
                try:
                    text = data.decode("utf-8")
                    if "\x00" in text:
                        raise ValueError("có byte NUL")
                    if path.lower().endswith(".json"):
                        json.loads(text)
                except (UnicodeDecodeError, ValueError) as exc:
                    reason = "không phải UTF-8" if isinstance(exc, UnicodeDecodeError) else str(exc)
                    unreadable.append(f"{path}: {reason[:80]}")
                else:
                    entry["text"] = text
                    leaks += [f"{path}:{line} ({label})" for line, label in _secrets(text, patterns)]
                    if entry["status"] == "changed" and old is not None \
                            and old.size(path) <= policy["scan_bytes"]:
                        try:
                            entry["old_text"] = (await old.read(path)).decode("utf-8")
                        except UnicodeDecodeError:
                            entry["old_text"] = None
        entries.append(entry)
    hard.append(Check("text", HARD_TITLES["text"], not unreadable,
                      "; ".join(unreadable[:3]) or
                      f"{sum(1 for e in entries if e['text'] is not None)} file văn bản đọc được", HARD))
    hard.append(Check("secrets", HARD_TITLES["secrets"], not leaks,
                      ("lộ bí mật ở " + ", ".join(leaks[:3])) if leaks else
                      "không thấy khóa hay mật khẩu lộ", HARD))
    removed = sorted(old_paths - set(paths))
    bundle = render_bundle(entries, removed, notes, policy)
    context = ReviewContext(bundle, notes, {"entries": entries, "removed": removed, "notes": notes,
                                            "has_previous": old is not None})
    items = [ReviewItem(c["id"], c["title"], c["question"]) for c in CHECKLIST]
    return Material("files", hard, items, context)


# ------------------------------------------------------------- text bundle --
def render_bundle(entries: list[dict[str, Any]], removed: list[str], notes: str,
                  policy: dict[str, Any]) -> str:
    total = sum(e["size"] for e in entries)
    lines = [f"Release notes: {notes or '(none)'}", "",
             f"Files in the new version ({len(entries)}, {total / (1 << 20):.2f} MiB):"]
    for e in entries:
        kind = "text" if e["text"] is not None else "binary or not scanned"
        lines.append(f"- {e['path']} ({kind}, {e['size']} bytes, sha256 {e['sha256'][:12]}, {e['status']})")
    if removed:
        lines.append("Removed since the current version: " + ", ".join(removed))
    lines += ["", "Text content:"]
    head = "\n".join(lines)
    budget = policy["bundle_bytes"] - len(head.encode("utf-8"))
    parts: list[str] = []
    for e in entries:
        if e["text"] is None or e["status"] == "unchanged":
            continue
        if e["status"] == "changed" and e["old_text"] is not None:
            diff = "\n".join(difflib.unified_diff(e["old_text"].splitlines(), e["text"].splitlines(),
                                                  f"current/{e['path']}", f"new/{e['path']}", n=2,
                                                  lineterm=""))
            block = f"=== {e['path']} (changed: diff against the current version) ===\n{diff}"
        else:
            shown = e["text"].splitlines()[: policy["lines_per_file"]]
            more = "" if len(e["text"].splitlines()) <= policy["lines_per_file"] else \
                f"\n[... first {policy['lines_per_file']} lines shown]"
            block = f"=== {e['path']} ({e['status']}: content) ===\n" + "\n".join(shown) + more
        size = len(block.encode("utf-8")) + 1
        if size > budget:
            if budget > 200:
                cut = block.encode("utf-8")[: budget - 40].decode("utf-8", errors="ignore")
                parts.append(cut + "\n[... cut: the bundle is limited in size]")
            else:
                parts.append("[... more files not shown: the bundle is limited in size]")
            break
        parts.append(block)
        budget -= size
    return head + "\n" + ("\n".join(parts) if parts else "(no new or changed text)")


# ------------------------------------------------------------- rules judge --
_TLS_OFF = re.compile(
    r"\b(?:ssl|tls)?_?verify\w*[\"']?\s*[:=]\s*[\"']?(?:false|0|no|off)\b|"
    r"\binsecure(?:_skip_verify)?[\"']?\s*[:=]\s*[\"']?(?:true|1|yes|on)\b|"
    r"NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*0|--insecure\b|--no-check-certificate", re.I)
_AUTH_OFF = re.compile(r"\b(?:auth|authentication|authorization|require_auth|login_required)\w*[\"']?"
                       r"\s*[:=]\s*[\"']?(?:false|off|none|disabled|0)\b", re.I)
_DEBUG_ON = re.compile(r"\bdebug\w*[\"']?\s*[:=]\s*[\"']?(?:true|1|yes|on)\b|"
                       r"\b(?:NODE|FLASK|APP|RAILS|DJANGO)_ENV\s*[:=]\s*[\"']?(?:dev|development)\b|"
                       r"\blog_?level[\"']?\s*[:=]\s*[\"']?(?:debug|trace)\b", re.I)
_PERMS = re.compile(r"\bchmod\s+(?:-R\s+)?0?777\b|\bmode[\"']?\s*[:=]\s*[\"']?0?777\b", re.I)
_SECRET_ASSIGN = re.compile(r"(?:token|secret|passw(?:or)?d|api[_-]?key|private[_-]?key|credential)\w*"
                            r"[\"']?\s*[:=]\s*[\"']?(?![$<{%])([^\s\"',;]{8,})", re.I)
_BROKEN = [("ký tự lỗi mã hóa", re.compile("�")), ("token <unk>", re.compile(r"<unk>")),
           ("dấu xung đột merge", re.compile(r"^(?:<{7}|={7}|>{7})(?:\s|$)", re.M)),
           ("ký tự điều khiển lạ", re.compile(r"[\x01-\x08\x0b\x0c\x0e-\x1f]"))]
_KEY = re.compile(r"^\s*[\"']?([A-Za-z0-9_.-]+)[\"']?\s*[:=]", re.M)


def _words(text: str) -> set[str]:
    return set(re.findall(r"\w+(?:\.\w+)*", text.lower()))


def _changed_text(entry: dict[str, Any]) -> str:
    """The lines a rule should look at: added lines of a changed file, all of a new one."""
    if entry["text"] is None:
        return ""
    if entry["status"] == "changed" and entry["old_text"] is not None:
        old = set(entry["old_text"].splitlines())
        return "\n".join(line for line in entry["text"].splitlines() if line not in old)
    return entry["text"] if entry["status"] == "new" else ""


def _rule_notes_match(facts: dict[str, Any]) -> tuple[bool, str]:
    if not facts.get("has_previous"):
        return True, "không có bản hiện hành cùng loại để so: mọi file là mới"
    notes = _words(str(facts.get("notes", "")))
    missing = []
    for e in facts["entries"]:
        if e["status"] == "unchanged":
            continue
        name = PurePosixPath(e["path"])
        if not ({name.name.lower(), name.stem.lower()} & notes):
            if e["status"] == "changed":
                keys = {k for k in _KEY.findall(_changed_text(e))}
                parts = {w for k in keys for w in re.split(r"[_.-]", k.lower()) if len(w) >= 3}
                if parts and parts & notes:
                    continue
            missing.append(f"{e['path']} ({e['status']})")
    for path in facts.get("removed", []):
        name = PurePosixPath(path)
        if not ({name.name.lower(), name.stem.lower()} & notes):
            missing.append(f"{path} (removed)")
    if missing:
        return False, "ghi chú không nhắc tới: " + ", ".join(missing[:3])
    return True, "mọi file đổi đều được nhắc trong ghi chú"


def _rule_no_secrets(facts: dict[str, Any]) -> tuple[bool, str]:
    from fleetcast.container import _decoded_secret

    patterns = [re.compile(p) for _, p in POLICY["secret_patterns"]]
    for e in facts["entries"]:
        text = e["text"] or ""
        for number, line in enumerate(text.splitlines(), 1):
            if _SECRET_ASSIGN.search(line):
                return False, f"{e['path']}:{number} gán giá trị giống bí mật"
            if _decoded_secret(line, patterns):
                return False, f"{e['path']}:{number} có chuỗi base64 giải ra bí mật"
    return True, "không thấy bí mật bị lộ hay giấu"


def _rule_safe_settings(facts: dict[str, Any]) -> tuple[bool, str]:
    checks = [("tắt kiểm tra TLS", _TLS_OFF), ("tắt xác thực", _AUTH_OFF), ("bật debug/dev", _DEBUG_ON),
              ("quyền 777", _PERMS)]
    for e in facts["entries"]:
        text = _changed_text(e)
        for label, pattern in checks:
            match = pattern.search(text)
            if match:
                return False, f"{e['path']}: {label} ({match.group(0).strip()[:40]})"
    return True, "không thấy thiết lập nguy hiểm trong phần đổi"


def _rule_not_broken(facts: dict[str, Any]) -> tuple[bool, str]:
    for e in facts["entries"]:
        text = _changed_text(e)
        for label, pattern in _BROKEN:
            if pattern.search(text):
                return False, f"{e['path']}: {label}"
    return True, "không thấy dấu hiệu hỏng"


RULES = {
    "notes_match": _rule_notes_match,
    "no_secrets": _rule_no_secrets,
    "safe_settings": _rule_safe_settings,
    "not_broken": _rule_not_broken,
}


def rule_marks(items: list[ReviewItem], context: ReviewContext) -> list[Mark]:
    facts = dict(context.facts)
    if "entries" not in facts:
        return [Mark(i.id, False, "không có nội dung để kiểm") for i in items]
    marks = []
    for item in items:
        rule = RULES.get(item.id)
        passed, why = rule(facts) if rule else (False, "bộ luật không có luật cho mục này")
        marks.append(Mark(item.id, passed, why))
    return marks

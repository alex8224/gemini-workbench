#!/usr/bin/env python3
"""Offline read-only helper to derive Gemini Workbench adapter assets for a new Gemini build.

Reads an unmodified Gemini installation directory (e.g. %LOCALAPPDATA%\\Google\\Gemini\\app-1.28.0),
locates the minified remote-debugging-port guard in resources/app.asar (main.js), computes the
loopback-only patch, shifts subsequent ASAR entry offsets, verifies ASAR block/file integrity,
patches Gemini.exe's embedded ASAR header digest in memory, and outputs:
  - zig_adapter_<ver>.bin (when --write-bin is specified)
  - adapters.json entry
  - zig_adapter.zig constants & test values
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import struct
import sys
from pathlib import Path
from typing import Any

GUARD_RE = re.compile(
    rb"function\s+([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)\)\{"
    rb"if\(!Array\.isArray\(\2\)\)return null;"
    rb"for\(let ([A-Za-z_$][\w$]*) of \2\)\{"
    rb"let ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(\3\);"
    rb"if\(\4&&([A-Za-z_$][\w$]*)\.includes\(\4\)\)return \4"
    rb"\}return null\}"
)


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def parse_build_info(source_dir: Path) -> tuple[str, str]:
    info_path = source_dir / "GEMINI_BUILD_INFO.txt"
    if not info_path.is_file():
        raise FileNotFoundError(f"Missing GEMINI_BUILD_INFO.txt in {source_dir}")
    version = None
    arch = None
    for raw_line in info_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw_line.strip()
        if line.startswith("version="):
            version = line[len("version="):]
        elif line.startswith("arch="):
            arch = line[len("arch="):]
    if not version or not arch:
        raise ValueError(f"Invalid GEMINI_BUILD_INFO.txt in {source_dir}: version={version!r}, arch={arch!r}")
    return version, arch


def parse_asar_header(raw: bytes) -> tuple[int, int, dict[str, Any]]:
    if len(raw) < 32:
        raise ValueError("ASAR file too small")
    _, header_len, _, json_len = struct.unpack_from("<IIII", raw, 0)
    orig_base = 8 + header_len
    if orig_base > len(raw) or 16 + json_len > orig_base:
        raise ValueError("Invalid ASAR header lengths")
    header_json = json.loads(raw[16 : 16 + json_len].decode("utf-8"))
    return orig_base, json_len, header_json


def build_asar_header_bytes(header_json: dict[str, Any]) -> bytes:
    json_bytes = json.dumps(header_json, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    json_len = len(json_bytes)
    header_len = 8 + json_len
    pickle_len = 4 + json_len
    return struct.pack("<IIII", 4, header_len, pickle_len, json_len) + json_bytes


def find_guard_anchor(main_bytes: bytes) -> tuple[bytes, bytes]:
    matches = list(GUARD_RE.finditer(main_bytes))
    if len(matches) == 1:
        m = matches[0]
        fn_name, arr_var, elem_var, parsed_var, parser_fn, list_var = m.groups()
        old_anchor = m.group(0)
        new_anchor = (
            b"function " + fn_name + b"(" + arr_var + b"){"
            b"if(!Array.isArray(" + arr_var + b"))return null;"
            b"for(let " + elem_var + b" of " + arr_var + b"){"
            b"let " + parsed_var + b"=" + parser_fn + b"(" + elem_var + b");"
            b"if(" + parsed_var + b"&&" + list_var + b".includes(" + parsed_var + b")"
            b"&&!(" + parsed_var + b'==="remote-debugging-port"&&'
            + elem_var + b'==="--remote-debugging-port=9222"&&'
            + arr_var + b'.includes("--remote-debugging-address=127.0.0.1"))'
            b")return " + parsed_var + b"}return null}"
        )
        return old_anchor, new_anchor
    if len(matches) > 1:
        raise ValueError(f"Expected 1 guard match in main.js, found {len(matches)}")
    # Fallback diagnostic: show context around "remote-debugging-port" so an agent can inspect manually
    idx = main_bytes.find(b"remote-debugging-port")
    snippet = ""
    if idx != -1:
        start = max(0, idx - 160)
        end = min(len(main_bytes), idx + 200)
        snippet = main_bytes[start:end].decode("utf-8", errors="replace")
    raise ValueError(
        "Guard function pattern not matched in main.js. "
        + (f"Context around 'remote-debugging-port': {snippet}" if snippet else "'remote-debugging-port' not found.")
    )


def replace_unique(data: bytes, needle: bytes, replacement: bytes, label: str) -> bytes:
    idx = data.find(needle)
    if idx == -1:
        raise ValueError(f"{label}: anchor not found")
    if data.find(needle, idx + len(needle)) != -1:
        raise ValueError(f"{label}: anchor is not unique")
    return data[:idx] + replacement + data[idx + len(needle) :]


def iter_file_entries(node: dict[str, Any]):
    files = node.get("files")
    if not isinstance(files, dict):
        return
    for name, entry in files.items():
        if not isinstance(entry, dict):
            continue
        if "files" in entry:
            yield from iter_file_entries(entry)
        else:
            yield name, entry


def verify_asar_bytes(asar_bytes: bytes) -> None:
    base, json_len, header_json = parse_asar_header(asar_bytes)
    for name, entry in iter_file_entries(header_json):
        if "offset" not in entry or "size" not in entry:
            continue
        offset = int(entry["offset"])
        size = int(entry["size"])
        if base + offset + size > len(asar_bytes):
            raise ValueError(f"ASAR entry {name!r} out of bounds: {base}+{offset}+{size} > {len(asar_bytes)}")
        integrity = entry.get("integrity")
        if isinstance(integrity, dict) and "hash" in integrity:
            got = sha256_hex(asar_bytes[base + offset : base + offset + size])
            if got != integrity["hash"]:
                raise ValueError(f"ASAR integrity mismatch for {name!r}: got {got}, want {integrity['hash']}")


def lookup_asar_entry(header_json: dict[str, Any], rel_path: str) -> dict[str, Any] | None:
    cleaned = rel_path.replace("\\", "/").lstrip("/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    parts = [p for p in cleaned.split("/") if p]
    if not parts:
        return None
    node: Any = header_json
    for part in parts:
        files = node.get("files") if isinstance(node, dict) else None
        if not isinstance(files, dict) or part not in files:
            return None
        node = files[part]
    if not isinstance(node, dict) or "files" in node:
        return None
    return node


def resolve_main_entry(
    asar_raw: bytes, orig_base: int, header_json: dict[str, Any]
) -> tuple[str, dict[str, Any]]:
    candidates: list[str] = []
    pkg_entry = lookup_asar_entry(header_json, "package.json")
    if pkg_entry is not None and "offset" in pkg_entry and "size" in pkg_entry:
        pkg_off = int(pkg_entry["offset"])
        pkg_sz = int(pkg_entry["size"])
        if orig_base + pkg_off + pkg_sz <= len(asar_raw):
            try:
                pkg_json = json.loads(
                    asar_raw[orig_base + pkg_off : orig_base + pkg_off + pkg_sz].decode("utf-8")
                )
                main_field = pkg_json.get("main") if isinstance(pkg_json, dict) else None
                if isinstance(main_field, str) and main_field.strip():
                    candidates.append(main_field.strip())
            except (UnicodeDecodeError, json.JSONDecodeError):
                pass
    for fallback in ("main.js", "src/main.js"):
        if fallback not in candidates:
            candidates.append(fallback)
    for rel_path in candidates:
        entry = lookup_asar_entry(header_json, rel_path)
        if entry is not None:
            return rel_path, entry
    raise ValueError(f"ASAR header missing main entry (tried: {', '.join(candidates)})")


def derive_for_source(
    source_dir: Path,
    old_anchor_override: bytes | None = None,
    new_anchor_override: bytes | None = None,
) -> dict[str, Any]:
    version, arch = parse_build_info(source_dir)
    if arch != "x64":
        raise ValueError(f"Unsupported arch {arch!r}; only 'x64' is supported")

    exe_path = source_dir / "Gemini.exe"
    asar_path = source_dir / "resources" / "app.asar"
    if not exe_path.is_file() or not asar_path.is_file():
        raise FileNotFoundError(f"Missing Gemini.exe or resources/app.asar in {source_dir}")

    exe_raw = exe_path.read_bytes()
    asar_raw = asar_path.read_bytes()

    orig_base, orig_json_len, header_json = parse_asar_header(asar_raw)
    main_path, main_entry = resolve_main_entry(asar_raw, orig_base, header_json)
    orig_offset = int(main_entry["offset"])
    orig_size = int(main_entry["size"])
    if orig_base + orig_offset + orig_size > len(asar_raw):
        raise ValueError(f"{main_path} slice out of bounds in source app.asar")

    main_bytes = asar_raw[orig_base + orig_offset : orig_base + orig_offset + orig_size]
    if old_anchor_override is not None and new_anchor_override is not None:
        old_anchor, new_anchor = old_anchor_override, new_anchor_override
    else:
        old_anchor, new_anchor = find_guard_anchor(main_bytes)

    patched_main = replace_unique(main_bytes, old_anchor, new_anchor, main_path)
    delta = len(patched_main) - orig_size

    # Update main entry
    main_entry["size"] = len(patched_main)
    integrity = main_entry.get("integrity")
    if isinstance(integrity, dict):
        block_size = int(integrity.get("blockSize", 4194304))
        integrity["hash"] = sha256_hex(patched_main)
        integrity["blocks"] = [
            sha256_hex(patched_main[i : i + block_size])
            for i in range(0, len(patched_main), block_size)
        ]

    # Shift offsets for every entry located after the main module
    end_of_orig_main = orig_offset + orig_size
    for _, entry in iter_file_entries(header_json):
        if entry is main_entry:
            continue
        if "offset" in entry:
            entry_offset = int(entry["offset"])
            if entry_offset >= end_of_orig_main:
                entry["offset"] = str(entry_offset + delta)

    new_header = build_asar_header_bytes(header_json)
    new_base = len(new_header)
    new_json_len = struct.unpack_from("<I", new_header, 12)[0]

    patched_asar = (
        new_header
        + asar_raw[orig_base : orig_base + orig_offset]
        + patched_main
        + asar_raw[orig_base + orig_offset + orig_size :]
    )
    verify_asar_bytes(patched_asar)

    old_header_sha = sha256_hex(asar_raw[16 : 16 + orig_json_len])
    new_header_sha = sha256_hex(new_header[16 : 16 + new_json_len])

    marker_old = f'"value":"{old_header_sha}"'.encode("utf-8")
    marker_new = f'"value":"{new_header_sha}"'.encode("utf-8")
    patched_exe = replace_unique(exe_raw, marker_old, marker_new, "Gemini.exe")

    fixture_bytes = struct.pack("<IIII", new_base, orig_offset, orig_size, new_base) + new_header

    return {
        "version": version,
        "arch": arch,
        "main_path": main_path,
        "old_anchor": old_anchor.decode("utf-8"),
        "new_anchor": new_anchor.decode("utf-8"),
        "delta": delta,
        "orig_offset": orig_offset,
        "orig_size": orig_size,
        "new_size": len(patched_main),
        "new_base": new_base,
        "new_json_len": new_json_len,
        "new_header_sha": new_header_sha,
        "main_hash": main_entry.get("integrity", {}).get("hash", ""),
        "fixture_bytes": fixture_bytes,
        "hashes": {
            "arch": arch,
            "source": {
                "Gemini.exe": sha256_hex(exe_raw),
                "resources/app.asar": sha256_hex(asar_raw),
            },
            "patched": {
                "Gemini.exe": sha256_hex(patched_exe),
                "resources/app.asar": sha256_hex(patched_asar),
            },
        },
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Derive adapter assets for a new Gemini desktop build.")
    parser.add_argument("--source", required=True, help="Path to unmodified Gemini app-<version> directory")
    parser.add_argument("--write-bin", action="store_true", help="Write zig_adapter_<ver>.bin into --out-dir")
    parser.add_argument("--out-dir", default=".", help="Output directory for --write-bin (default: .)")
    parser.add_argument("--old-anchor", help="Optional explicit old anchor string if minified shape changed")
    parser.add_argument("--new-anchor", help="Optional explicit new anchor string if minified shape changed")
    args = parser.parse_args(argv)

    if bool(args.old_anchor) != bool(args.new_anchor):
        parser.error("--old-anchor and --new-anchor must be provided together")

    old_ov = args.old_anchor.encode("utf-8") if args.old_anchor else None
    new_ov = args.new_anchor.encode("utf-8") if args.new_anchor else None

    result = derive_for_source(Path(args.source), old_ov, new_ov)
    ver = result["version"]
    ver_id = ver.replace(".", "_")
    bin_name = f"zig_adapter_{ver_id}.bin"

    if args.write_bin:
        out_path = Path(args.out_dir) / bin_name
        out_path.write_bytes(result["fixture_bytes"])
        print(f"Wrote {out_path} ({len(result['fixture_bytes'])} bytes)")

    print("\n=== adapters.json entry ===")
    print(json.dumps({ver: result["hashes"]}, indent=2))

    print("\n=== zig_adapter.zig constants ===")
    print(f'const fixture_{ver_id} = @embedFile("{bin_name}");')
    print(f'const old_{ver_id} = {json.dumps(result["old_anchor"])};')
    print(f'const new_{ver_id} = {json.dumps(result["new_anchor"])};')
    print(
        f'.{{ .version = "{ver}", .fixture_res = fixture_{ver_id}, '
        f'.old = old_{ver_id}, .new = new_{ver_id}, .legacy_original = false }},'
    )
    print("\n=== fixture summary ===")
    print(
        f"main={result['main_path']} base={result['new_base']} offset={result['orig_offset']} "
        f"size={result['orig_size']} -> {result['new_size']} (delta=+{result['delta']}) "
        f"json_len={result['new_json_len']} header_sha={result['new_header_sha']} "
        f"main_hash={result['main_hash']}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())

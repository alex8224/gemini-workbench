import hashlib
import json
import struct
import tempfile
import unittest
from pathlib import Path

import derive_adapter


def make_synthetic_asar(main_js: bytes, tail_js: bytes) -> tuple[bytes, str]:
    main_hash = hashlib.sha256(main_js).hexdigest()
    tail_hash = hashlib.sha256(tail_js).hexdigest()
    header_obj = {
        "files": {
            "main.js": {
                "size": len(main_js),
                "offset": "0",
                "integrity": {
                    "algorithm": "SHA256",
                    "hash": main_hash,
                    "blockSize": 4194304,
                    "blocks": [main_hash],
                },
            },
            "sub": {
                "files": {
                    "tail.js": {
                        "size": len(tail_js),
                        "offset": str(len(main_js)),
                        "integrity": {
                            "algorithm": "SHA256",
                            "hash": tail_hash,
                            "blockSize": 4194304,
                            "blocks": [tail_hash],
                        },
                    }
                }
            },
        }
    }
    header_bytes = derive_adapter.build_asar_header_bytes(header_obj)
    json_len = struct.unpack_from("<I", header_bytes, 12)[0]
    header_sha = hashlib.sha256(header_bytes[16 : 16 + json_len]).hexdigest()
    return header_bytes + main_js + tail_js, header_sha


class DeriveAdapterTests(unittest.TestCase):
    def test_derive_for_synthetic_build_shifts_offsets_and_updates_exe(self):
        main_js = (
            b'const x=1;'
            b'function iB(t){if(!Array.isArray(t))return null;for(let e of t){let n=z9(e);if(n&&w9.includes(n))return n}return null}'
            b'const y="remote-debugging-port";'
        )
        tail_js = b"console.log('tail');"
        asar_bytes, header_sha = make_synthetic_asar(main_js, tail_js)
        exe_bytes = b"MZ\x00\x00" + f'{{"value":"{header_sha}"}}'.encode("utf-8") + b"\x00\x00"

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "app-1.28.0"
            (root / "resources").mkdir(parents=True)
            (root / "GEMINI_BUILD_INFO.txt").write_text("version=1.28.0\narch=x64\n", encoding="utf-8")
            (root / "Gemini.exe").write_bytes(exe_bytes)
            (root / "resources" / "app.asar").write_bytes(asar_bytes)

            res = derive_adapter.derive_for_source(root)
            self.assertEqual(res["version"], "1.28.0")
            self.assertEqual(res["arch"], "x64")
            self.assertEqual(res["delta"], 120)
            self.assertIn('e==="--remote-debugging-port=9222"&&t.includes("--remote-debugging-address=127.0.0.1")', res["new_anchor"])

            fx = res["fixture_bytes"]
            base, offset, size, newbase = struct.unpack_from("<IIII", fx, 0)
            self.assertEqual(len(fx), 16 + newbase)
            self.assertEqual(base, newbase)
            self.assertEqual(offset, 0)
            self.assertEqual(size, len(main_js))

            header = fx[16:]
            json_len = struct.unpack_from("<I", header, 12)[0]
            parsed = json.loads(header[16 : 16 + json_len].decode("utf-8"))
            self.assertEqual(parsed["files"]["main.js"]["size"], len(main_js) + 120)
            self.assertEqual(parsed["files"]["sub"]["files"]["tail.js"]["offset"], str(len(main_js) + 120))
            self.assertNotEqual(res["hashes"]["source"]["Gemini.exe"], res["hashes"]["patched"]["Gemini.exe"])
            self.assertNotEqual(res["hashes"]["source"]["resources/app.asar"], res["hashes"]["patched"]["resources/app.asar"])

    def test_derive_for_nested_main_from_package_json(self):
        pkg_bytes = b'{"name":"gemini","main":"src/main.js"}'
        main_js = (
            b'const x=1;'
            b'function t2(t){if(!Array.isArray(t))return null;for(let e of t){let n=HJ(e);if(n&&UJ.includes(n))return n}return null}'
            b'const y="remote-debugging-port";'
        )
        tail_js = b"console.log('after-src-main');"
        pkg_hash = hashlib.sha256(pkg_bytes).hexdigest()
        main_hash = hashlib.sha256(main_js).hexdigest()
        tail_hash = hashlib.sha256(tail_js).hexdigest()
        header_obj = {
            "files": {
                "package.json": {
                    "size": len(pkg_bytes),
                    "offset": "0",
                    "integrity": {
                        "algorithm": "SHA256",
                        "hash": pkg_hash,
                        "blockSize": 4194304,
                        "blocks": [pkg_hash],
                    },
                },
                "src": {
                    "files": {
                        "main.js": {
                            "size": len(main_js),
                            "offset": str(len(pkg_bytes)),
                            "integrity": {
                                "algorithm": "SHA256",
                                "hash": main_hash,
                                "blockSize": 4194304,
                                "blocks": [main_hash],
                            },
                        },
                        "tail.js": {
                            "size": len(tail_js),
                            "offset": str(len(pkg_bytes) + len(main_js)),
                            "integrity": {
                                "algorithm": "SHA256",
                                "hash": tail_hash,
                                "blockSize": 4194304,
                                "blocks": [tail_hash],
                            },
                        },
                    }
                },
            }
        }
        header_bytes = derive_adapter.build_asar_header_bytes(header_obj)
        json_len = struct.unpack_from("<I", header_bytes, 12)[0]
        header_sha = hashlib.sha256(header_bytes[16 : 16 + json_len]).hexdigest()
        asar_bytes = header_bytes + pkg_bytes + main_js + tail_js
        exe_bytes = b"MZ\x00\x00" + f'{{"value":"{header_sha}"}}'.encode("utf-8") + b"\x00\x00"

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "app-1.29.3"
            (root / "resources").mkdir(parents=True)
            (root / "GEMINI_BUILD_INFO.txt").write_text("version=1.29.3\narch=x64\n", encoding="utf-8")
            (root / "Gemini.exe").write_bytes(exe_bytes)
            (root / "resources" / "app.asar").write_bytes(asar_bytes)

            res = derive_adapter.derive_for_source(root)
            self.assertEqual(res["main_path"], "src/main.js")
            self.assertEqual(res["orig_offset"], len(pkg_bytes))
            self.assertEqual(res["delta"], 120)
            header = res["fixture_bytes"][16:]
            new_json_len = struct.unpack_from("<I", header, 12)[0]
            parsed = json.loads(header[16 : 16 + new_json_len].decode("utf-8"))
            self.assertEqual(parsed["files"]["package.json"]["offset"], "0")
            self.assertEqual(parsed["files"]["src"]["files"]["main.js"]["size"], len(main_js) + 120)
            self.assertEqual(
                parsed["files"]["src"]["files"]["tail.js"]["offset"],
                str(len(pkg_bytes) + len(main_js) + 120),
            )

    def test_rejects_non_x64_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "app-1.28.0"
            root.mkdir(parents=True)
            (root / "GEMINI_BUILD_INFO.txt").write_text("version=1.28.0\narch=arm64\n", encoding="utf-8")
            with self.assertRaises(ValueError):
                derive_adapter.derive_for_source(root)


if __name__ == "__main__":
    unittest.main()

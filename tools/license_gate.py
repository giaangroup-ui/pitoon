#!/usr/bin/env python3
"""PiToon License Gate (phía công cụ Python) — đọc chung providers/registry.json với app web.
Chặn model/engine/kỹ thuật cấm (edge-tts, mms-tts-vie, rubberband, asetrate/pitch-formant shift, NC models...)."""
import json, os, re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REGISTRY = os.path.join(ROOT, "providers", "registry.json")


class LicenseGateError(RuntimeError):
    pass


def registry():
    with open(REGISTRY, encoding="utf-8") as f:
        return json.load(f)


def audio_standard():
    return registry()["audio_standard"]


def loudnorm_filter():
    a = audio_standard()
    return f"loudnorm=I={a['target_lufs']}:TP={a['loudnorm_target_tp']}:LRA={a.get('loudnorm_lra', 11)}"


def find_banned(name, reg=None):
    reg = reg or registry(); n = str(name or "").strip().lower()
    if not n: return None
    tail = n.split("/")[-1]
    for b in reg["banned_models"]:
        for a in [b["id"], *b.get("aliases", [])]:
            a = a.lower()
            if a in (n, tail) or n.endswith("/" + a) or (len(a) >= 6 and a in n): return b
    return None


def assert_model_allowed(model_id, reg=None):
    reg = reg or registry(); b = find_banned(model_id, reg)
    if b: raise LicenseGateError(f"License Gate: CẤM '{model_id}' — {b['reason']} ({b['license']})")
    m = reg["models"].get(model_id)
    if not m: raise LicenseGateError(f"License Gate: '{model_id}' không có trong allowlist thương mại (providers/registry.json)")
    if m["license"].lower() in [x.lower() for x in reg["license_policy"]["blocked_license_tags"]]:
        raise LicenseGateError(f"License Gate: giấy phép '{m['license']}' của '{model_id}' bị chặn")
    return m


_DSP = re.compile(r"asetrate|rubberband|formant|pitch", re.I)


def assert_filter_clean(af):
    if af and _DSP.search(af): raise LicenseGateError(f"License Gate: CẤM bộ lọc kéo pitch/formant: {af}")
    return True

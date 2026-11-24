#!/usr/bin/env python3
"""PiToon License Gate (phía công cụ Python) — ngang bằng providers/license-gate.js, đọc chung providers/registry.json.

Kiểm tra: model cấm (id/alias), allowlist thương mại, nhãn giấy phép cho phép/chặn (NC, GPL phía client, ToS-risk, unknown),
đúng loại khâu (kind), thuộc cấu hình (profile), đồng ý phụ huynh khi clone giọng; kỹ thuật cấm (rubberband, pitch/formant,
playbackRate, genMusic…); payload giọng (pitch/formant/playbackRate/engine cấm). loudnorm_filter() sinh động từ audio_standard.
Chạy `python3 tools/license_gate.py --self-test` để tự kiểm."""
import json, os, re, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REGISTRY = os.path.join(ROOT, "providers", "registry.json")


class LicenseGateError(RuntimeError):
    def __init__(self, msg, code="LICENSE_GATE"):
        super().__init__(msg)
        self.code = code


_REG = None


def registry(path=None):
    global _REG
    if path:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    if _REG is None:
        with open(REGISTRY, encoding="utf-8") as f:
            _REG = json.load(f)
    return _REG


def audio_standard(reg=None):
    return (reg or registry())["audio_standard"]


def loudnorm_filter(measured=None, reg=None, linear=True, tail=""):
    """Bộ lọc loudnorm chuẩn duy nhất (−14 LUFS ±1, TP ≤ −1 dBTP) lấy từ registry.
    measured: dict JSON lượt 1 của loudnorm (input_i, input_tp, input_lra, input_thresh, target_offset) → lượt 2 tuyến tính.
    tail: chuỗi bộ lọc nối thêm (vd ',aresample=48000')."""
    a = audio_standard(reg)
    base = f"loudnorm=I={a['target_lufs']}:TP={a['loudnorm_target_tp']}:LRA={a.get('loudnorm_lra', 11)}"
    if measured:
        base += (f":measured_I={measured['input_i']}:measured_TP={measured['input_tp']}:measured_LRA={measured['input_lra']}"
                 f":measured_thresh={measured['input_thresh']}:offset={measured['target_offset']}:linear={'true' if linear else 'false'}")
    return base + (tail or "")


def loudnorm_measure_filter(reg=None):
    return loudnorm_filter(reg=reg) + ":print_format=json"


def _norm(s):
    return str(s if s is not None else "").strip().lower()


def find_banned(name, reg=None):
    reg = reg or registry(); n = _norm(name)
    if not n: return None
    tail = n.split("/")[-1]
    for b in reg["banned_models"]:
        for a in [b["id"], *b.get("aliases", [])]:
            a = _norm(a)
            if a in (n, tail) or n.endswith("/" + a) or (len(a) >= 6 and a in n): return b
    return None


_NC = re.compile(r"(^|[-_ ])nc($|[-_ ])|non-?commercial|tos-risk")


def assert_model_allowed(model_id, reg=None, kind=None, profile=None, client_side=True, server_isolated=False,
                         clone_from_sample=False, consent=None):
    reg = reg or registry()
    if not model_id: raise LicenseGateError("License Gate: thiếu mã model", "NO_MODEL")
    b = find_banned(model_id, reg)
    if b and not (b.get("allowed_if") == "server_isolated" and server_isolated and not client_side):
        raise LicenseGateError(f"License Gate: CẤM '{model_id}' — {b['reason']} ({b['license']})", "BANNED_MODEL")
    m = reg["models"].get(model_id)
    if not m: raise LicenseGateError(f"License Gate: '{model_id}' không có trong allowlist thương mại (providers/registry.json)", "NOT_ALLOWLISTED")
    lic = _norm(m.get("license"))
    pol = reg.get("license_policy", {})
    blocked = [_norm(x) for x in pol.get("blocked_license_tags", [])]
    allowed = [_norm(x) for x in pol.get("allowed_license_tags", [])]
    if lic in blocked or _NC.search(lic) or ("gpl" in lic and client_side):
        raise LicenseGateError(f"License Gate: '{model_id}' mang giấy phép '{m['license']}' bị chặn cho sản phẩm thương mại", "BLOCKED_LICENSE")
    if lic not in allowed:
        raise LicenseGateError(f"License Gate: giấy phép '{m['license']}' của '{model_id}' chưa nằm trong danh sách cho phép", "UNKNOWN_LICENSE")
    if kind and m.get("kind") != kind:
        raise LicenseGateError(f"License Gate: '{model_id}' là model {m.get('kind')}, không dùng cho khâu {kind}", "WRONG_KIND")
    if profile:
        p = reg.get("profiles", {}).get(profile)
        if not p: raise LicenseGateError(f"License Gate: không có cấu hình '{profile}'", "NO_PROFILE")
        ids = set()
        for s in p.get("stages", {}).values():
            ids.update([s.get("primary"), s.get("voice_clone"), *s.get("alternates", []), *s.get("pilot_controls", []), *s.get("hero_shots", [])])
        if model_id not in ids:
            raise LicenseGateError(f"License Gate: '{model_id}' không thuộc cấu hình {profile}", "NOT_IN_PROFILE")
    if "parent_consent_id" in m.get("requires", []) and clone_from_sample and not consent:
        raise LicenseGateError(f"License Gate: '{model_id}' clone giọng bắt buộc có parent_consent_id", "NO_CONSENT")
    return m


def assert_technique_allowed(tech, reg=None):
    reg = reg or registry(); t = _norm(tech)
    for b in reg.get("banned_techniques", []):
        if t in [_norm(x) for x in [b["id"], *b.get("aliases", [])]]:
            raise LicenseGateError(f"License Gate: CẤM kỹ thuật '{tech}' — {b['reason']}", "BANNED_TECHNIQUE")
    return True


_DSP = re.compile(r"asetrate|rubberband|formant|pitch", re.I)
_ENGINE = re.compile(r"edge[-_ ]?tts|read ?aloud|mms-tts|vi-VN-(HoaiMy|NamMinh)Neural|rubberband", re.I)
_PITCH_KEYS = {"pitch", "pitch_shift", "pitchshift", "semitones", "formant", "formant_shift", "formantshift", "asetrate", "rubberband", "pitch_hz"}


def assert_filter_clean(af):
    if af and _DSP.search(af): raise LicenseGateError(f"License Gate: CẤM bộ lọc kéo pitch/formant: {af}", "PITCH_SHIFT")
    return True


def assert_speech_payload_clean(payload, reg=None):
    """Ngang assertSpeechPayloadClean (JS): cấm pitch/formant ≠ 0, playbackRate ≠ 1, engine cấm, model cấm."""
    reg = reg or registry()

    def walk(o, path=""):
        if isinstance(o, dict):
            for k, v in o.items():
                kl = k.lower(); p = f"{path}.{k}" if path else k
                if kl in ("playbackrate", "playback_rate") and float(v) != 1:
                    raise LicenseGateError(f"License Gate: CẤM {p}={v} — playbackRate giả giọng", "PLAYBACK_RATE_HACK")
                if kl in _PITCH_KEYS:
                    bad = v if isinstance(v, bool) else (isinstance(v, (int, float)) and v != 0 and not ("formant" in kl and v == 1)) or (isinstance(v, str) and v != "")
                    if bad: raise LicenseGateError(f"License Gate: CẤM {p}={v!r} — kéo pitch/formant", "PITCH_SHIFT")
                if isinstance(v, str) and _ENGINE.search(v) and kl not in ("text", "prompt", "input"):
                    raise LicenseGateError(f"License Gate: CẤM engine '{v}' tại {p}", "BANNED_ENGINE")
                if kl in ("filter", "af", "audio_filter") and isinstance(v, str): assert_filter_clean(v)
                if kl in ("model", "engine", "voice_engine", "provider") and isinstance(v, str) and find_banned(v, reg):
                    raise LicenseGateError(f"License Gate: CẤM {p}='{v}'", "BANNED_MODEL")
                walk(v, p)
        elif isinstance(o, list):
            for i, v in enumerate(o): walk(v, f"{path}[{i}]")
    walk(payload)
    return True


def _self_test():
    reg = registry()
    for bad in ["Xenova/mms-tts-vie", "edge-tts", "vi-VN-HoaiMyNeural", "FLUX.1-dev"]:
        try: assert_model_allowed(bad, reg); raise SystemExit(f"FAIL: {bad} lọt gate")
        except LicenseGateError as e: assert e.code == "BANNED_MODEL", e.code
    for mid in reg["models"]: assert_model_allowed(mid, reg)
    assert_model_allowed("xai/grok-imagine-video/v1.5/lite/image-to-video", reg, kind="video", profile="pro-api")
    for args in [dict(kind="tts"), dict(profile="free-hybrid")]:
        try: assert_model_allowed("xai/grok-imagine-video/v1.5/lite/image-to-video", reg, **args); raise SystemExit("FAIL kind/profile")
        except LicenseGateError: pass
    r2 = json.loads(json.dumps(reg)); r2["models"]["x-nc"] = {"kind": "image", "license": "cc-by-nc"}; r2["models"]["x-gpl"] = {"kind": "tts", "license": "gpl-3.0"}; r2["models"]["x-tos"] = {"kind": "tts", "license": "tos-risk"}; r2["models"]["x-unk"] = {"kind": "tts", "license": "weird"}
    for mid, code in [("x-nc", "BLOCKED_LICENSE"), ("x-gpl", "BLOCKED_LICENSE"), ("x-tos", "BLOCKED_LICENSE"), ("x-unk", "UNKNOWN_LICENSE")]:
        try: assert_model_allowed(mid, r2); raise SystemExit(f"FAIL {mid}")
        except LicenseGateError as e: assert e.code == code, (mid, e.code)
    for t in ["rubberband", "playbackRate", "asetrate", "genMusic"]:
        try: assert_technique_allowed(t, reg); raise SystemExit(f"FAIL tech {t}")
        except LicenseGateError: pass
    for p in [{"voice_setting": {"pitch": 3}}, {"playbackRate": 1.26}, {"engine": "vi-VN-HoaiMyNeural"}, {"af": "asetrate=48000*1.2"}]:
        try: assert_speech_payload_clean(p, reg); raise SystemExit(f"FAIL payload {p}")
        except LicenseGateError: pass
    assert_speech_payload_clean({"prompt": "Chào em", "voice_setting": {"pitch": 0, "speed": 1}}, reg)
    a = reg["audio_standard"]
    assert loudnorm_filter() == f"loudnorm=I={a['target_lufs']}:TP={a['loudnorm_target_tp']}:LRA={a['loudnorm_lra']}"
    lf = loudnorm_filter({"input_i": -20, "input_tp": -3, "input_lra": 5, "input_thresh": -30, "target_offset": 0.2}, tail=",aresample=48000")
    assert ":measured_I=-20:" in lf and lf.endswith(",aresample=48000") and "I=-14:" in lf
    print("license_gate.py self-test: OK —", len(reg["models"]), "model qua gate;", loudnorm_filter())


if __name__ == "__main__":
    if "--self-test" in sys.argv: _self_test()
    else: print(loudnorm_filter())

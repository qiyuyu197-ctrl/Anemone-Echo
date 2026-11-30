"""Smoke-test the v5 pet voice over the same HTTP contract the app uses."""

import json
import sys
import time
import urllib.request
from pathlib import Path

REF = Path(r"D:\Anemone-Echo\public\assets\memento\personas\refs\CHR_000140.wav")
# personas 里 neutral 参考的音量/音色最稳；转写取官方日文原文。
PROMPT = "ああ、いつ視ても素敵よ……。大切な大切な、愛しいあなた……。"
TEXT = "こんにちは。今日も、あなたのそばにいるよ。"
OUT = Path(r"D:\GPT-SoVITS\dataset\anemone\logs\smoke_anemone.wav")

body = {
    "text": TEXT,
    "text_lang": "ja",
    "ref_audio_path": str(REF),
    "prompt_text": PROMPT,
    "prompt_lang": "ja",
    "top_k": 5,
    "top_p": 1,
    "temperature": 0.6,
    "repetition_penalty": 1.35,
    "speed_factor": 1.0,
    "text_split_method": "cut5",
    "fragment_interval": 0.2,
    "seed": 100140,
    "parallel_infer": False,
    "streaming_mode": False,
    "media_type": "wav",
}

req = urllib.request.Request(
    "http://127.0.0.1:9880/tts",
    data=json.dumps(body).encode("utf-8"),
    headers={"Content-Type": "application/json"},
)
started = time.time()
try:
    with urllib.request.urlopen(req, timeout=300) as resp:
        raw = resp.read()
except Exception as exc:  # noqa: BLE001
    if hasattr(exc, "read"):
        print("HTTP", exc.code, exc.read().decode("utf-8", "replace")[:600])
    else:
        print("ERR", type(exc).__name__, str(exc)[:400])
    sys.exit(1)

elapsed = time.time() - started
OUT.write_bytes(raw)
ok = raw[:4] == b"RIFF" and raw[8:12] == b"WAVE"
print(f"status=ok bytes={len(raw)} riff={ok} elapsed={elapsed:.1f}s -> {OUT}")

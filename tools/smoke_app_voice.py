"""Exercise the app's own pet-voice endpoints against the running v5 engine."""
import json
import time
import urllib.request

BASE = "http://127.0.0.1:5290"
HEADERS = {"X-Anemone-Pet": "1", "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin"}


def call(path, body=None, raw=False, timeout=300):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, headers=HEADERS,
                                 method="POST" if data else "GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        payload = resp.read()
        return payload if raw else json.loads(payload.decode("utf-8"))


cid = "CHR_000140"
status = call(f"/api/pet/voice-status?characterId={cid}")
print("engine found   :", status.get("engine", {}).get("found"), status.get("engine", {}).get("dir"))
print("engine running :", status.get("engine", {}).get("running"))
print("hasProfile     :", status.get("hasProfile"), "profiles:", status.get("profiles"))
print("available      :", status.get("available"), "error:", status.get("error") or "-")

started = time.time()
wav = call("/api/pet/speak", {
    "characterId": cid,
    "text": "おかえりなさい。今日は少し、疲れているみたいね。",
    "mood": "soft",
    "rate": 1.0,
}, raw=True, timeout=400)
print(f"speak bytes={len(wav)} riff={wav[:4] == b'RIFF'} in {time.time() - started:.1f}s")
open(r"D:\Anemone-Echo\.tmp\pet-v5-app.wav", "wb").write(wav)

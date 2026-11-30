"""Cold-start test: with no TTS server running, the app must launch the v5 engine."""
import json
import subprocess
import time
import urllib.request

BASE = "http://127.0.0.1:5290"
HEADERS = {"X-Anemone-Pet": "1", "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin"}


def call(path, body=None, timeout=420):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, headers=HEADERS,
                                 method="POST" if data else "GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


before = call("/api/pet/voice-status?characterId=CHR_000140")
print("before: running =", before.get("engine", {}).get("running"),
      "found =", before.get("engine", {}).get("found"))

started = time.time()
result = call("/api/pet/start-voice", {}, timeout=420)
print(f"start-voice took {time.time() - started:.1f}s")
print("after : running =", result.get("running"), "dir =", result.get("dir"))

time.sleep(1)
wav = urllib.request.urlopen(urllib.request.Request(
    BASE + "/api/pet/speak",
    data=json.dumps({"characterId": "CHR_000140", "text": "ただいま。待っていましたよ。", "mood": "soft"}).encode(),
    headers=HEADERS, method="POST"), timeout=420).read()
print("speak bytes =", len(wav), "riff =", wav[:4] == b"RIFF")

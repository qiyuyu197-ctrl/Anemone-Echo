"""Time the app's real /api/pet/speak path, cache-cold and cache-warm."""
import json
import time
import urllib.request

BASE = "http://127.0.0.1:5290"
HEADERS = {"X-Anemone-Pet": "1", "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin"}


def speak(text, character="CHR_000140", mood="soft"):
    body = json.dumps({"characterId": character, "text": text, "mood": mood, "rate": 1.0}).encode()
    req = urllib.request.Request(BASE + "/api/pet/speak", data=body, headers=HEADERS, method="POST")
    started = time.time()
    with urllib.request.urlopen(req, timeout=300) as resp:
        data = resp.read()
    return time.time() - started, len(data)


TEXTS = [
    "おかえりなさい。今日は少し疲れているみたいね。",
    "もう夜遅いのに、まだ起きているの？少し休みましょうか、ね？",
    "そう。なら、少しだけ一緒にいてあげる。何か話して？",
]

print("engine warm (server already running)")
for text in TEXTS:
    dt, size = speak(text)
    print(f"  cold-cache {dt:5.2f}s  {size // 1024:4d} KB  {text[:18]}…")

print("\nrepeat (cache hit):")
for text in TEXTS:
    dt, size = speak(text)
    print(f"  cached     {dt:5.2f}s  {size // 1024:4d} KB")

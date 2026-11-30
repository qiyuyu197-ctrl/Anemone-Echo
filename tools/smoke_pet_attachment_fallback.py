"""Check the text-only model fallback and the file-text path."""
import base64
import json
import urllib.request

BASE = "http://127.0.0.1:5399"
HEADERS = {"X-Anemone-Pet": "1", "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin"}


def call(path, body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, headers=HEADERS,
                                 method="POST" if data else "GET")
    with urllib.request.urlopen(req, timeout=120) as resp:
        return json.loads(resp.read().decode("utf-8"))


def set_model(model):
    call("/api/pet/dialogue-config", {"url": "http://127.0.0.1:9123/v1", "model": model})


CID = "CHR_000003"
png = base64.b64encode(bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    "0000000a49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082"
)).decode()

set_model("mock-novision")
res = call("/api/pet/chat", {
    "characterId": CID,
    "message": "看这张图",
    "attachments": [{"kind": "image", "name": "a.png", "type": "image/png",
                     "dataUrl": f"data:image/png;base64,{png}", "sizeText": "70 B"}],
})
print("novision source :", res.get("source"))
print("novision text   :", res.get("text"))
print("novision hint   :", res.get("hintVision", ""))

set_model("mock-tools")
res2 = call("/api/pet/chat", {
    "characterId": CID,
    "message": "笔记给你",
    "attachments": [{"kind": "text", "name": "note.md", "type": "text/markdown",
                     "text": "# 周会\n- 记得交报告", "sizeText": "20 B"}],
})
print("file text       :", res2.get("text"))

"""Exercise the pet agent: tool loop, action fallback, and attachments."""
import base64
import json
import urllib.request

BASE = "http://127.0.0.1:5399"
HEADERS = {"X-Anemone-Pet": "1", "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin"}


def call(path, body=None, timeout=120):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, headers=HEADERS,
                                 method="POST" if data else "GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def set_model(model):
    return call("/api/pet/dialogue-config", {"url": "http://127.0.0.1:9123/v1", "model": model})


CID = "CHR_000002"

# 1) tool-calling path
set_model("mock-tools")
res = call("/api/pet/chat", {"characterId": CID, "message": "帮我放首歌，顺便记住我养了只猫"})
print("tools text      :", res.get("text"))
print("usedTools       :", res.get("usedTools"))
print("actions         :", [(a.get("action"), a.get("query") or a.get("text")) for a in res.get("actions", [])])
facts = call(f"/api/pet/facts?characterId={CID}")
print("facts after     :", [f["text"] for f in facts.get("facts", [])])

# 2) image attachment
png = base64.b64encode(bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    "0000000a49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082"
)).decode()
res2 = call("/api/pet/chat", {
    "characterId": CID,
    "message": "看看这张图",
    "attachments": [{"kind": "image", "name": "shot.png", "type": "image/png",
                     "dataUrl": f"data:image/png;base64,{png}", "sizeText": "70 B"}],
})
print("image text      :", res2.get("text"))
print("image echoed    :", [(a.get("kind"), a.get("name")) for a in res2.get("attachments", [])])

# 3) text file attachment
res3 = call("/api/pet/chat", {
    "characterId": CID,
    "message": "这份笔记你看下",
    "attachments": [{"kind": "text", "name": "note.md", "type": "text/markdown",
                     "text": "# 周会\n- 记得交报告", "sizeText": "20 B"}],
})
print("file text       :", res3.get("text"))

# 4) action-protocol fallback (endpoint rejects tools)
set_model("mock-actions")
res4 = call("/api/pet/chat", {"characterId": CID, "message": "记一下我下周三交毕设"})
print("fallback text   :", res4.get("text"))
facts2 = call(f"/api/pet/facts?characterId={CID}")
print("facts after fb  :", [f["text"] for f in facts2.get("facts", [])])

# 5) history keeps an attachment trace
hist = call(f"/api/pet/history?characterId={CID}")
print("history last    :", hist["turns"][-2] if len(hist.get("turns", [])) >= 2 else hist.get("turns"))

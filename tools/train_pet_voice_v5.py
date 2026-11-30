"""Train a GPT-SoVITS v5 voice for the desktop pet.

Runs the four stock GPT-SoVITS stages with the repo's own recipe:

  1-get-text.py         phonemes + BERT features (Japanese via pyopenjtalk)
  2-get-hubert-wav32k   SSL features, 32 kHz
  3-get-semantic.py     semantic tokens
  s2_train.py           SoVITS (v5turbo generator initialised from the v5 base)
  s1_train.py           GPT (initialised from s1v3)

Everything lands under the GPT-SoVITS checkout in <repo>/logs/<exp>, and the
caller receives the two final weight paths in stdout as JSON.

Usage:
  py tools/train_pet_voice_v5.py --dataset D:\GPT-SoVITS\dataset\anemone\dataset.list \
      --exp anemone --epochs-s2 8 --epochs-s1 15
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

import yaml

REPO = Path(r"D:\GPT-SoVITS")
PYTHON = Path(r"D:\sp\gpt-sovits-train\env310\python.exe")
DATASET = Path(r"D:\GPT-SoVITS\dataset\anemone")
LOG_DIR = Path(r"D:\GPT-SoVITS\dataset\anemone\logs")
# 预处理脚本用 ffmpeg-python 解码，需要 PATH 上能找到 ffmpeg.exe。
FFMPEG_DIR = Path(r"D:\Shiroha-Portable-1.3.6\tts\Shiroha\runtime-data\v1\runtime\bin")
_t0 = time.time()


def log(msg: str) -> None:
    print(f"[{time.time() - _t0:7.1f}s] {msg}", flush=True)


def run(cmd: list[str], env: dict[str, str], logfile: Path) -> int:
    logfile.parent.mkdir(parents=True, exist_ok=True)
    log(f"$ {' '.join(str(c) for c in cmd)}")
    # 子脚本 import 的是 GPT_SoVITS 内的顶层包（text / module / feature_extractor），
    # 所以必须把 GPT_SoVITS 本身放进 PYTHONPATH，而不是仓库根目录。
    child_env = {**os.environ, **env}
    child_env["PYTHONPATH"] = os.pathsep.join(
        [str(REPO / "GPT_SoVITS"), str(REPO), child_env.get("PYTHONPATH", "")]
    ).strip(os.pathsep)
    # ffmpeg / ffprobe：仓库根目录没有时，把包里自带的那份放进 PATH。
    child_env["PATH"] = os.pathsep.join(
        [str(FFMPEG_DIR), str(REPO), child_env.get("PATH", "")]
    ).strip(os.pathsep)
    with logfile.open("w", encoding="utf-8") as fh:
        proc = subprocess.run(
            [str(c) for c in cmd], cwd=str(REPO), env=child_env,
            stdout=fh, stderr=subprocess.STDOUT,
        )
    log(f"  exit={proc.returncode} → {logfile.name}")
    if proc.returncode != 0:
        tail = logfile.read_text(encoding="utf-8", errors="replace").strip().splitlines()[-12:]
        log("  最后几行：")
        for line in tail:
            log(f"    {line}")
    return proc.returncode


def stage_env(dataset: Path, exp: str, *, version: str = "v5turbo", bert: str, cnhubert: str) -> dict[str, str]:
    opt_dir = REPO / "logs" / exp
    return {
        "inp_text": str(dataset),
        "inp_wav_dir": str(DATASET / "wav32k"),
        "exp_name": exp,
        "opt_dir": str(opt_dir),
        "i_part": "0",
        "all_parts": "1",
        "bert_pretrained_dir": bert,
        "cnhubert_base_dir": cnhubert,
        "is_half": "True",
        "_CUDA_VISIBLE_DEVICES": "0",
        "version": version,
        "hz": "25hz",
        "sv_path": "GPT_SoVITS/pretrained_models/sv/pretrained_eres2netv2w24s4ep4.ckpt",
        "language": "zh_CN",
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dataset", default=str(DATASET / "dataset.list"))
    parser.add_argument("--exp", default="anemone")
    parser.add_argument("--version", default="v5turbo", choices=["v5turbo", "v5dev"])
    parser.add_argument("--epochs-s2", type=int, default=8)
    parser.add_argument("--epochs-s1", type=int, default=15)
    parser.add_argument("--batch-s2", type=int, default=4)
    parser.add_argument("--batch-s1", type=int, default=4)
    parser.add_argument("--lr-s2", type=float, default=1.0e-4)
    parser.add_argument("--date", default=time.strftime("%b%d").lower())
    parser.add_argument("--skip-prepare", action="store_true")
    args = parser.parse_args()

    dataset = Path(args.dataset)
    if not dataset.exists():
        raise SystemExit(f"找不到数据集清单：{dataset}")
    opt_dir = REPO / "logs" / args.exp
    opt_dir.mkdir(parents=True, exist_ok=True)

    bert = "GPT_SoVITS/pretrained_models/chinese-roberta-wwm-ext-large"
    cnhubert = "GPT_SoVITS/pretrained_models/chinese-hubert-base"
    for relative in (bert, cnhubert):
        if not (REPO / relative).exists():
            raise SystemExit(f"缺少预训练模型：{REPO / relative}")

    env = stage_env(dataset, args.exp, version=args.version, bert=bert, cnhubert=cnhubert)

    if not args.skip_prepare:
        # 1) 音素 + BERT
        log("① 音素与 BERT 特征…")
        if run([PYTHON, "-s", "GPT_SoVITS/prepare_datasets/1-get-text.py"], env, LOG_DIR / "1-get-text.log"):
            return 1
        shards = sorted(opt_dir.glob("2-name2text-*.txt"))
        merged = opt_dir / "2-name2text.txt"
        with merged.open("w", encoding="utf-8") as out:
            for shard in shards:
                out.write(shard.read_text(encoding="utf-8").rstrip("\n") + "\n")
                shard.unlink()
        log(f"  音素行数：{len(merged.read_text(encoding='utf-8').strip().splitlines())}")

        # 2) SSL 特征
        log("② 语音自监督特征…")
        if run([PYTHON, "-s", "GPT_SoVITS/prepare_datasets/2-get-hubert-wav32k.py"], env, LOG_DIR / "2-get-hubert.log"):
            return 1

        # 3) 语义 token
        log("③ 语义 token…")
        # 3-get-semantic.py 用 pretrained_s2G 的体积猜模型版本（>700MB 视为 v3 结构），
        # v5 生成器也是这个体量，正好落在同一分支；同时要给出 s2 配置路径。
        env["pretrained_s2G"] = str(REPO / f"GPT_SoVITS/pretrained_models/gsv-v5-pretrained/s2G{args.version}.pth")
        env["s2config_path"] = str(REPO / "GPT_SoVITS/configs/s2.json")
        if run([PYTHON, "-s", "GPT_SoVITS/prepare_datasets/3-get-semantic.py"], env, LOG_DIR / "3-get-semantic.log"):
            return 1

    # 3-get-semantic 输出的是分片名 6-name2semantic-0.tsv，s1 要的是合并后的名字。
    shards = sorted(opt_dir.glob("6-name2semantic-*.tsv"))
    semantic = opt_dir / "6-name2semantic.tsv"
    if shards and not semantic.exists():
        with semantic.open("w", encoding="utf-8") as out:
            for shard in shards:
                out.write(shard.read_text(encoding="utf-8").rstrip("\n") + "\n")
        log(f"  语义分片已合并：{semantic.name}")
    phoneme = opt_dir / "2-name2text.txt"
    if not semantic.exists() or not phoneme.exists():
        raise SystemExit("预处理产物缺失（2-name2text.txt / 6-name2semantic.tsv）")
    rows = max(1, len(semantic.read_text(encoding="utf-8").strip().splitlines()))
    log(f"训练样本：{rows} 条")

    # 4) SoVITS：以 v5 基座初始化，走 s2.json 配方但换成 v5 的结构。
    epochs_s2 = 2 if rows < 50 else (4 if rows < 120 else args.epochs_s2)
    log(f"④ SoVITS 训练（{epochs_s2} epoch，{rows} 条）…")
    # s2_train 只在保存权重时 mkdir，训练和 checkpoint 目录要先建好。
    for sub in (f"logs_s2_{args.version}", "eval"):
        (opt_dir / sub).mkdir(parents=True, exist_ok=True)
    (REPO / "SoVITS_weights").mkdir(parents=True, exist_ok=True)
    (REPO / "GPT_weights").mkdir(parents=True, exist_ok=True)
    s2_config = build_s2_config(args, rows, epochs_s2)
    if run([PYTHON, "-s", "GPT_SoVITS/s2_train.py", "--config", str(s2_config)], env, LOG_DIR / "s2_train.log"):
        return 1

    # 5) GPT
    log(f"⑤ GPT 训练（{args.epochs_s1} epoch）…")
    s1_config = build_s1_config(args)
    if run([PYTHON, "-s", "GPT_SoVITS/s1_train.py", "--config_file", str(s1_config)], env, LOG_DIR / "s1_train.log"):
        return 1

    sovits = pick_weight(REPO / "SoVITS_weights", "anemone", ".pth")
    gpt = pick_weight(REPO / "GPT_weights", "anemone", ".ckpt")
    result = {"sovits": str(sovits) if sovits else "", "gpt": str(gpt) if gpt else "", "rows": rows}
    log(f"完成：{json.dumps(result, ensure_ascii=False)}")
    print("RESULT " + json.dumps(result, ensure_ascii=False), flush=True)
    return 0 if sovits and gpt else 1


def pick_weight(root: Path, exp: str, suffix: str) -> Path | None:
    candidates = sorted(root.glob(f"*{exp}*{suffix}"), key=lambda p: p.stat().st_mtime)
    if not candidates:
        candidates = sorted(root.glob(f"*{suffix}"), key=lambda p: p.stat().st_mtime)
    return candidates[-1] if candidates else None


def build_s2_config(args, rows: int, epochs: int) -> Path:
    template = REPO / "GPT_SoVITS/configs/s2.json"
    data = json.loads(template.read_text(encoding="utf-8"))
    exp_dir = REPO / "logs" / args.exp
    data["train"].update({
        "batch_size": max(1, args.batch_s2),
        "epochs": epochs,
        "learning_rate": args.lr_s2,
        "fp16_run": True,
        "text_low_lr_rate": 0.4,
        "pretrained_s2G": f"GPT_SoVITS/pretrained_models/gsv-v5-pretrained/s2G{args.version}.pth",
        "pretrained_s2D": "",
        "if_save_latest": True,
        "if_save_every_weights": True,
        "save_every_epoch": 1,
        "gpu_numbers": "0",
        "log_interval": 20,
        "eval_interval": max(50, rows),
    })
    data["data"]["exp_dir"] = str(exp_dir)
    data["s2_ckpt_dir"] = str(exp_dir)
    data["save_weight_dir"] = "SoVITS_weights"
    data["name"] = args.exp
    # v5 走 CFM/DiT 结构，模板里的 v2 卷积参数由 s2_train 按 version 覆盖。
    data["version"] = args.version
    data["model"]["version"] = args.version
    path = exp_dir / "tmp_s2.json"
    path.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    return path


def build_s1_config(args) -> Path:
    """s1longer-v2.yaml 的键都是扁平的（output_dir 在顶层，batch_size/epochs 在 train: 下）。"""
    template = REPO / "GPT_SoVITS/configs/s1longer-v2.yaml"
    exp_dir = REPO / "logs" / args.exp
    text = template.read_text(encoding="utf-8")
    data = yaml.safe_load(text)
    data.setdefault("train", {})
    data["train"]["batch_size"] = max(1, args.batch_s1)
    data["train"]["epochs"] = args.epochs_s1
    data["train"]["save_every_n_epoch"] = max(1, min(2, args.epochs_s1))
    data["train"]["if_save_every_weights"] = True
    data["train"]["if_save_latest"] = True
    data["train"]["half_weights_save_dir"] = str(REPO / "GPT_weights")
    data["train"]["exp_name"] = args.exp
    data["train"]["seed"] = 1234
    data["train"]["precision"] = "16-mixed"
    data["output_dir"] = str(exp_dir / "logs_s1")
    data["pretrained_s1"] = "GPT_SoVITS/pretrained_models/s1v3.ckpt"
    data["train_phoneme_path"] = str(exp_dir / "2-name2text.txt")
    data["train_semantic_path"] = str(exp_dir / "6-name2semantic.tsv")
    data.setdefault("data", {})
    data["data"]["num_workers"] = 2
    path = exp_dir / "tmp_s1.yaml"
    path.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False), encoding="utf-8")
    return path


if __name__ == "__main__":
    sys.exit(main())

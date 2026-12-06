# 原生高保真音频引擎（打包时随包发布）

`tools/package-desktop.mjs` 会把这个目录整个复制到产物里的 **`<安装目录>\resources\audio-engine\`**，
渲染层的 `app/desktop/twilight-audio.cjs` 就从那里加载（查找顺序见该文件 `resolveEngineDir`）。

## 这里应该放什么

| 文件 | 作用 |
| --- | --- |
| `twilight-audio-engine.dll` | C++20 核心：FFmpeg 解码、WASAPI 共享/独占、ASIO、DSD/DoP、DSP |
| `libtwilight-soxr.dll` | SoX 重采样 |
| 其余依赖 DLL / 运行时 | 引擎构建产物里带出来的那些，原样放进来 |

**这些二进制不进 Git**（见 `.gitignore`），只在打包机上放着；缺了不影响普通播放，
只是「设置 → 音频 → 高保真音频引擎」这一档会用不了（`twilight:overview` 会报没有引擎）。

## 怎么拿到

1. 从引擎自己的构建产物里取（C++ 工程输出的 `bin/Release/*.dll`）；
2. 或者从任意一份**带引擎的旧安装**里复制：`<安装目录>\resources\audio-engine\`。

放好之后重新跑 `node tools/package-desktop.mjs`，构建日志里会打出
`+ audio-engine: N 个文件`；如果这里还是空的，构建会显式警告
`! resources/audio-engine 不存在 / 为空：高保真音频引擎不会进包`，不会再静默漏掉。

# ANEMONE ECHO · 记忆回声

> 把 MementoMori 的角色、歌声、回忆与桌宠，装进一台只属于你的纸页放映机。

Anemone Echo 是从 **LUCKY KOI** 中单独拆出的 MementoMori 播放器：保留 Live2D 角色舞台、角色歌曲、桌宠和本地素材优先的工程思路，并把界面重做成 **MementoMori 游戏内的明亮纸页风格**。首页直接让 Live2D 站在全屏水彩里；回忆剧场改成游戏 Memory 的白底视觉小说构图；桌宠则保留角色本体和对话气泡，去掉常驻铭牌。

启动时先播一段从游戏开场动画剪出的 6 秒无声片段（点击可跳过），再落到 MementoMori 标题画面：花田水彩循环、官方字标与「点击开始」，点下去才化入纸页舞台。

![开场 · MEMENTO MORI 标题画面](docs/screenshots/00-opening.png)

![回声舞台](docs/screenshots/01-stage.png)

| 回忆剧场 | 换人抽屉 |
| --- | --- |
| ![回忆剧场](docs/screenshots/05-memory-theater.png) | ![换人抽屉](docs/screenshots/03-cast.png) |

| 角色歌曲书 | 角色档案 |
| --- | --- |
| ![角色歌曲书](docs/screenshots/09-songs.png) | ![角色档案](docs/screenshots/06-archive.png) |

| 挽情诗页 | 名册核对 |
| --- | --- |
| ![挽情诗页](docs/screenshots/02-poem.png) | ![名册核对](docs/screenshots/08-sync.png) |

| 回忆目录 | 桌宠 |
| --- | --- |
| ![回忆目录](docs/screenshots/04-memory-archive.png) | ![桌宠](docs/screenshots/12-pet.png) |

---

## 现在能做什么

### 开场 · MEMENTO MORI（Opening → Title）

- 第一幕是从游戏 88 秒开场动画 `Opening.mp4` 里剪出的 6.3 秒画面片段（原片无音轨，主题曲单独播放）：流复制、不二次转码（1.6 MB），画面从提灯少女、持剑少女、雾中披风人走到花田与白色虚影，正好接上标题画面的花田。
- 开场主题曲换成游戏标题曲 **Anemone**（佐々木恵梨，JP）：取 `BGM_025`（73.8 秒的标题画面版本），转成 168 kbps AAC（1.6 MB）；在片段与标题画面下循环，42% 音量淡入，进入时 1.2 秒淡出。
- 第二幕直接使用游戏本体的标题素材：`Title.mp4` 花田循环、官方 `Memento Mori` 水彩字标与金粉装饰；片段在 1.05 秒内交叉溶解到标题画面，字标取自 `UI/TitleLogo/image_title_logo_White_zhCN.png`。
- 标题画面循环背景上叠纸雾、暖光、纸纹与胶片颗粒；36 粒金粉与 16 片白花瓣在运行时按固定种子生成，每次启动构图一致。
- 片段播放时只在底部留一行「点击任意处 · 跳过开场」；落到标题画面后，若素材仍在加载，底部显示带朱红游标的细线与「正在唤醒回声…」，就绪后再换成「点击开始」。
- 播放片段时点击任意处或按 `ESC` / `Enter` / 空格会跳到标题画面；标题画面会一直等「点击开始」，点击任意处或按 `ESC` / `Enter` / 空格才进入，不再自动跳转。
- 点下去之后有一小段收束：金色涟漪从点击处扩散、一道光掠过纸面、金尘浮起，随后纸白柔光从点击处绽开，舞台以水彩显影的方式对上焦；`prefers-reduced-motion` 下不播片段与循环视频，只保留静态标题帧。
- 页脚按游戏标题画面放 `© Bank of Innovation, Inc.` 与 `Ver.1.4.2`（版本号随 bootstrap 更新）。

![开场片段](docs/screenshots/00-opening-clip.png)

### 1. MEMENTO 回声舞台

- **138 位本地 Live2D 角色**：点击角色触发首页语音、口型、眨眼、视线跟随与说话动作。
- **138 首角色歌曲**：日语 / English 双音轨与双语 LRC 歌词；点击歌词跳转、播放进度高亮。
- 首页是整页舞台：角色直接浮在水彩纸页上，没有边框、没有卡片式立绘；角色大图只作为柔焦环境光，不再出现矩形裁切。
- 背景按游戏 MyPage 重做：角色大图分两层交叉淡入柔焦铺底，再叠上以她的剪影为中心的光晕、星芒与角色配色水彩 bokeh；角色专属特效纹理被裁成单个气泡后当作氛围粒子（不再把 2×2 素材图整张贴上去）。光晕、颜色与粒子都锚定在角色实际站位上，换人时整套氛围跟着换配色。模型自带的 MyPage 背景层（花海、火焰、星尘等）保留显示，不同角色的舞台氛围不一样。左上角的品牌图标、角色名卡与角色元信息都已删除，舞台只留角色与大图背景；角色档案从底部导航的「档案」进入。右上工具、窗口按钮与歌词列也不再套纸框，歌词直接浮在水彩上，只靠文字阴影保证可读。
- **人物比例直接用游戏 MyPage 的相机**：把 MOC 的 8000px 安全画布中央 4000px 区域映射成一个舞台高度 —— `scale = 舞台高 / (originalHeight × 0.5) × CharacterBasePoint.scale`，角色以「画布中心 + 游戏作者的角色基点偏移」落在舞台中央，和 **lucky-koi 的 memento 模式是同一套数学**。这样持杖、带翅膀或同伴的角色不再被可见包围盒缩小，四个角色实测身高占舞台 1.09–1.41 倍（游戏里本来就是头顶到画布底部、腿部被下方 UI 盖住的比例）；舞台左右通栏、角色真正居中，不再为右侧歌词列让位。横屏下只对头顶做最小限度的下移（1.5% 舞台高）以免头发被页眉切掉。桌宠仍用包围盒特写（`frameMode: 'fit'`）。字号滑块改为缓动缩放（280ms）。
- **动作按游戏的三层合成播放**：游戏 MyPage 不是一段动画，而是同时跑三层 —— 身体循环 `Idle`（90–277 条曲线）+ 特效 / 挂件 `EFIdle`（2–178 条）+ 一段小型 MyPage 循环 `HomeIdle / Loop2 / Loop3 / Loop4`（1–57 条，`sourceLoopTypes 0–3` 一次只放一段）；另外 14 位角色还有一层面部待机 `IdleExpression`。播放器用引擎的并行动作层按 `EFIdle → HomeIdle/Loop2.. → IdleExpression` 顺序叠加，身体层再垫在下面，所以身体、挂件、特效、表情会同时动，而不会像单动作播放那样只有十几条曲线在动、人却僵着。实测同一角色活跃参数从 22 条提升到 239 条。
- **淡化时长用游戏自己作者的数值**：游戏在 `model3.json` 的 `FileReferences.Motions[group][0].FadeInTime` 里写好了每一组的淡入时间（`Idle 0.55 / IdleAction 0.70 / TalkIn 0.24 / TalkLoop 0.30 / TalkOut 0.50 / Memory* 0.50 / Face* 0.12–0.15 / EFIdle 0.20 / 首页小循环 0.25 / MonologueLoop 0.30`），但动作文件里的 `FadeInTime` 是 0，引擎会以 0 为准而出现「跳帧」。播放器改为读取模型上的作者数值再写回动作实例，所以切换节奏与游戏一致。
- **首页待机**：身体循环常驻，小型 MyPage 循环在它自己的循环边界换成下一段；偶尔插入一段 `IdleAction` 专属待机动作（作者时长 3.6–33 s），演完再换回循环，然后留出 22–47 s 的安静时间；外加一层「动作停了就回循环」的兜底，切路由或语音被打断都不会僵在原地。特效图层忽略身体参数，不会拽动她的身体。
- 换人时旧模型淡出 620ms、新模型淡入 520ms，背景水彩同时双层交叉淡化，不会白屏或硬切。
- Live2D 大小只在 **设置** 中调整，滑块范围 62% — 180%；`H` 键进入无界面模式。
- 右侧歌词是一列直接浮在水彩上的双语歌词，没有纸卷或卡片边框；当前行酒红放大、点击跳转，改词入口是播放器右侧的笔形按钮。动作菜单的「抒情诗」或右上方的 ♪ 独白徽记会打开角色 Lament 诗页，有 `Monologue_Loop` 素材的角色会切到专属独白姿态。
- 拥有 `Monologue_Loop` 的 71 位角色，会在她的右上方浮出游戏里的 ♪ 独白徽记（带一圈金线呼吸光，`H` 无界面模式下自动隐藏）；点开即 Poem 诗页 + 专属独白姿态，关掉诗页会淡回待机。没有独白动作的角色不显示这枚徽记。
- 页面导航搬到屏幕底部，按游戏内 footer 的墨迹横幅与白色线描图标重做：舞台 / 歌曲 / 回忆 / 档案 / 名册，激活项带暖金晕光与金色下划线。播放器作为一条撕边纸页停靠在导航上方，不再遮挡页面内容。

### 2. 回忆剧场

- 内置 **138 位角色 · 950 个回忆章节 · 8,606 个阅读节拍 · 8,219 条日语原声** 的完整脚本与语音。
- 画面按游戏 Memory 重做：全屏水彩光、角色按原游戏 Memory 布局站在右侧、台词以游戏级大字号落在左侧；每句交叉淡入淡出，最后一行用酒红强调。开场有章节标题卡，读完后有合上书页的收束卡。
- 镜头按原游戏的 `Memory Chest / Face / Left / Right` 语义切换：`Chest Right` 时角色在右、台词在左，`Face Left` 时角色在左、台词在右；镜头位移有平滑过渡。
- 回忆剧场播放 `MemoryIn / MemoryLoop / MemoryOut / MemoryOutEnd`，按节拍切换情绪、镜头和原声。读完时先播终章动作，再显示完成卡。
- 点击画面、`SPACE`、`→` 或 `PageDown` 继续；`←` / `PageUp` 回上一句；`S` 跳过本话；`ESC` 离场。进度、已读章节和上次台词都会记录。
- 语音播完自动接下一句，并预加载后 3 句原声；无操作 4 秒后标题栏与底部控件自动隐去，移动鼠标即恢复，阅读时只留下画面与台词。
- 简中字幕 / 日本語字幕切换；自动播放可随时开关。

### 3. 角色歌曲书

- 搜索角色、歌名、歌手；日本語 / English 切换。
- 全部歌曲来自本地 `public/assets/memento/songs`；134 首保留 lucky-koi 的原始 OGG，新增的 4 首从游戏 CDN 直接提取，不做二次有损转码。
- 单曲循环 / 列表播放、上一首 / 下一首、进度拖动、音量与静音。

### 4. 歌词删改

- 「编辑歌词」打开逐行编辑器：改时间、改文本、删除行、补新行、导入 `.lrc`、导出 `.lrc`。
- 保存后立即作用于舞台歌词；恢复官方歌词只需一键。
- 网页版歌词修改写入项目的 `data/lyrics-overrides.json`，桌面版写入 `%APPDATA%\Anemone Echo\data\lyrics-overrides.json`。

### 5. 角色档案

- **138 位角色的完整名册**：每位都展示 Live2D 大图、生日 / 身高 / 声优 / 职业、完整角色故事与首页语音。
- 舞台的「动作」菜单只展示当前模型支持的预览动作，播放结束后回到首页待机。
- 新增的 **阿尔托莉亚、亚历珊卓、埃尔芙琳黛、拉米斯** 已从 5.2.0 Addressables 重新解包，含模型、贴图、图标、动作、首页语音与角色曲。

### 6. GAME → LIBRARY 同步检查

- 三方对照：**Anemone Echo 本地 138 位** / **游戏 CharacterMB 母库 138 位** / **Addressables 与 `D:\MementoMori_Unpacked` 的 MOC3 素材**。
- 当前覆盖率 **100.0%**、缺口 0；「重新核对」会重新扫描本地已经导入的章节并刷新统计。
- 回忆完整度仪表：角色、章节、原声语音、导入错误。

### 7. 桌宠

- 独立 Electron 透明窗口：透明、置顶、可拖动、可调大小、可换角色、点击说话、右键设置、隐藏 / 唤出。
- **按 lucky-koi 的桌宠效果重做**：不再显示常驻名字牌、编号、品牌标或纸卡边框；角色放大到窗口主体，只保留临时对话气泡和悬停时出现的工具。
- 首页 Live2D 与桌宠共用同一套 MementoMori Live2D 和 MyPage 语音。
- 浏览器预览会退化成纸面卡片；桌面模式下才是真透明与置顶。

### 8. 桌面安装

- 桌面快捷方式 **`Anemone Echo`** 指向独立程序，运行时和本地媒体随安装目录一起部署。
- 应用图标已更新为 `docs/icon-source.jpg`（近景头像），`tools/make-icon.py` 可重新生成各尺寸 PNG 与 ICO；窗口、任务栏与桌面快捷方式统一使用它。
- 关闭主窗口但桌宠仍在时，再次点桌面快捷方式会把主窗口找回来，不会因为单实例锁而“点了没反应”；从带有 `ELECTRON_RUN_AS_NODE` 的终端启动时也会自动修正并拉起 GUI。
- 桌面版会优先使用独立显卡：启动参数带 `force_high_performance_gpu`，PIXI 使用 `high-performance`；桌宠窗口改为按需创建，没唤出时不会多跑一个 Live2D。
- 新手引导已全部删除：没有首次启动引导层、没有顶栏问号按钮，也没有设置里的「重看引导」。

---

## 启动

### 桌面版（推荐）

双击桌面快捷方式 **`Anemone Echo`**。

或在项目目录运行：

```powershell
cd D:\Anemone-Echo
start-desktop.cmd
```

也可以直接运行：

```powershell
node app\desktop\launch.cjs
```

桌面版通过应用内部协议读取本地素材，无需启动 HTTP 服务。桌宠可从主窗口的「桌宠」按钮唤起。

如需从工作区生成一份新的独立桌面版，可执行 `npm run dist -- "D:\Apps\Anemone Echo Build"`。目标目录须为新目录。完成后双击其中的 `Anemone Echo.exe` 即可启动。

### 网页版

```powershell
cd D:\Anemone-Echo
node server.mjs
```

打开 <http://127.0.0.1:5290>。也可以双击 `start.cmd`。

---

## 快捷键

| 按键 | 作用 |
| --- | --- |
| `SPACE` | 播放 / 暂停歌曲；回忆剧场中下一句 |
| `→` / `PageDown` | 回忆剧场下一句 |
| `←` / `PageUp` | 回忆剧场上一句 |
| `H` 或 `F` | 隐藏 / 恢复界面 |
| `Esc` | 退出回忆剧场、关闭抽屉 / 设置、退出无界面模式 |

---

## 素材与路径

项目不重复占用 5.7 GB 素材空间，而是用 **NTFS 硬链接** 把 LUCKY KOI 中已经整理好的 MementoMori 资产镜像成自己的独立路径：

```text
public/assets/memento/
  characters/                138 位角色 Live2D（134 位硬链接 + 4 位新解包）
  songs/                     276 条日 / 英 OGG（134 首硬链接 + 4 首新解包）
  fonts/  vendor/  ui/       显示层资源（硬链接镜像）
  personas/                  138 位角色档案
  art/                       138 张 1024+ 角色大立绘
  title/                     开场片段、主题曲、标题循环 + poster + 官方字标
  memory/                    本项目生成的剧情、语音、故事与审计
  ../gameui/                 游戏内 UI 图标、按钮、纸纹与墨迹
```

硬链接只共享磁盘块，不共享逻辑路径；`D:\lucky-koi` 被移动或删除后，Anemone Echo 仍可独立运行。若在新机器上重建，执行：

```powershell
py tools/import_missing_characters.py
py -3 tools/import_memory.py
```

`title/` 里的开场片段、主题曲与标题循环视频分别从游戏 `Opening.mp4`、`BGM_025.wav`、`Title.mp4` 导出，标题字标复用 `gameui/memento_logo_cn.png`；素材缺失时开场会退回纯纸色背景，不影响启动。

游戏安装位置通过环境变量 `MEMENTOMORI_DIR` 覆盖，默认 `D:\MementoMori`。已导入的素材与剧情不会因为游戏更新而自动删除；重新运行导入器会覆盖同名记录并保留歌词修改。

自检：

```powershell
cd D:\Anemone-Echo
node tools/check.mjs
```

当前检查会覆盖角色 / 歌曲 / 回忆 / 语音 / 歌词 / 静音素材 / 页面资源。

---

## 当前数据

| 项目 | 数量 |
| --- | ---: |
| 角色 | 138 / 138 |
| 角色歌曲 | 138 |
| 回忆章节 | 950 |
| 阅读节拍 | 8,606 |
| 日语回忆语音 | 8,219 |
| 官方简中文本 | 950 章 |
| 挽情诗 / 独白 | 138 + 138 |
| 缺失角色 | 0 |

---

## 目录

```text
Anemone-Echo/
├─ server.mjs                 本地静态服务器 + JSON API（支持 Range）
├─ public/
│  ├─ index.html              主界面
│  ├─ pet.html                透明桌宠窗口
│  ├─ styles/app.css          主视觉
│  ├─ styles/pet.css          桌宠视觉
│  ├─ src/app.js              主状态机、页面路由、播放器
│  ├─ src/bootintro.js        开场（片段 → 标题画面 → 纸页）
│  ├─ src/live2d.js           Live2D Actor（动作、口型、表情、构图）
│  ├─ src/memory.js           回忆剧场
│  ├─ src/lyrics.js           LRC 解析 / 渲染 / 编辑器
│  ├─ src/audio.js            歌曲 + 语音双元素 WebAudio 分析
│  ├─ src/pet.js              桌宠页面
│  └─ assets/                 素材链接 + memory 数据 + 图标 + SE
├─ tools/
│  ├─ import_memory.py        完整回忆导入器
│  ├─ import_missing_characters.py  从当前 Addressables 补齐新角色
│  ├─ snapshot_memory_manifest.py 快速清单 / 审计刷新
│  └─ check.mjs               自检
└─ app/desktop/               Electron 主进程、preload、桌宠窗口
   └─ node_modules/electron/  本地 Electron 运行时
```

---

## 实现说明与边界

- **素材完整度**：脚本与文本来自游戏 Master / Addressables；语音为游戏内日语原声（Vorbis，共 **8,219 条 / 约 430 MB**）。如果某条 CDN 资源失效，导入器会保留已成功的部分并在 `audit.json` 记录；重新运行即可续传。
- **素材独立性**：角色、歌曲、字体、Live2D 运行时、UI 与画像都已经通过硬链接落到 Anemone Echo 自己的目录中，因此不依赖 LUCKY KOI 在运行时保持存在。
- **回忆镜头**：按游戏 `Memory Face / Chest / Left / Right` 构图族还原角色站位、缩放和台词侧，并做平滑过渡；不是逐帧搬运 Unity 的 `Live2d.Transform`。原游戏的场景淡入、BGM、语音与情绪 Flag 仍随节拍播放。
- **首页取景**：`scale = 舞台高 / (originalHeight × 0.5) × CharacterBasePoint.scale`、位置取「画布中心 + 基点偏移」，与 lucky-koi 的 memento 模式一致；它复刻的是游戏相机而不是逐角色搬运 Unity 的 `Live2d.Transform`，横屏下额外做了一次 1.5% 舞台高的头顶保护（游戏在竖屏手机上会直接裁掉一点头发）。
- **动作淡化**：淡入时间取自游戏写在模型上的 `FadeInTime`，动作叠加顺序按数据推断为「身体 → 特效 → 小型 MyPage 循环 → 面部待机」；游戏内部的动画调度器（何时换 loop 类型、何时播 IdleAction）没有公开数据，这里按动作时长与 `sourceLoopTypes` 的语义近似，不是逐帧复刻。
- **表情动作**：剧情表情由游戏 `EmotionFlags` 驱动面部参数叠加，因此不会打断 `MemoryLoop` 的坐姿 / 身体动作。
- **Live2D 背景层**：新角色 154–157 的模型带有游戏技能用的背景特效层；播放器在首页与回忆剧场会自动隐藏这些矩形背板，只保留角色本体与衣装 / 氛围层，避免出现「画中画」。
- **桌宠**：浏览器无法真正做到透明置顶；需要 Electron 桌面版。桌面版窗口为无边框透明窗口，可拖动，右键打开设置。桌宠与首页共用同一套三层动作、取景与淡化，只是站位改为居中、允许轻微出血以便近距离特写。
- **开场流程**：先播游戏开场动画的 6.3 秒流复制片段，再交叉溶解到游戏标题画面；片段与标题循环都取自解包素材，运行时只额外生成金粉、花瓣与加载细线。视频不加载或系统要求减少动效时退回同帧 poster，加载慢时会停在标题画面继续显示进度。
- **素材版权**：所有 MementoMori 角色、语音、剧情、音乐、Live2D 模型与 UI 素材版权归 **Bank of Innovation, Inc.** 所有。本项目仅用于你在本机整理、读取自己已经拥有的游戏素材，不随附、不上传、不再分发任何游戏资源。

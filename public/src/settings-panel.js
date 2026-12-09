import { Storage, esc } from './util.js';
import { importEqText } from './eq-import.js';
import {
  PROACTIVE_INTERVAL_DEFAULT, PROACTIVE_INTERVAL_MAX, PROACTIVE_INTERVAL_MIN,
  readProactiveEnabled, readProactiveInterval, writeProactiveEnabled, writeProactiveInterval,
} from './pet-dialogue.js';
import {
  FONT_SCALE_MAX, FONT_SCALE_MIN, normalizeFontScale, saveFontScale,
} from './font-scale.js';
import {
  UI_SCALE_MAX, UI_SCALE_MIN, UI_SCALE_STEP, UI_SCALE_DEFAULT,
  normalizeUiScaleMode, normalizeUiScalePercent, readUiScalePref,
  estimateAutoUiScale, describeUiScale,
} from './ui-scale.js';

/** 设置面板里「界面缩放」用的当前值：桌面版以主进程回执为准。 */
function readUiScaleValues() {
  const pref = readUiScalePref();
  const report = window.__anemone?.state?.uiScaleReport || null;
  const applied = Number(report?.applied) > 0
    ? report.applied
    : (pref.mode === 'manual'
      ? pref.percent
      : estimateAutoUiScale({ width: window.screen?.width, height: window.screen?.height }));
  return { mode: pref.mode, percent: pref.percent, applied, report };
}

const TABS = [
  { id: 'general', label: '通用' },
  { id: 'playback', label: '播放' },
  { id: 'audio', label: '音频' },
  { id: 'wallpaper', label: '壁纸' },
  { id: 'pet', label: '桌宠' },
  { id: 'update', label: '更新' },
  { id: 'global', label: '全局' },
];

const PANEL_MARKUP = `
  <div class="settings-panel">
    <div class="settings-panel__tabs" role="tablist" aria-label="设置分类">
      ${TABS.map((tab, index) => `<button type="button" class="settings-panel__tab${index === 0 ? ' is-active' : ''}" role="tab" data-settings-tab="${tab.id}" aria-selected="${index === 0}">${tab.label}</button>`).join('')}
    </div>
    <div class="settings-panel__body">
      <section class="settings-panel__pane is-active" role="tabpanel" data-settings-pane="general">
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>按钮音效</strong><p>使用游戏内 UI 音效（SE_001001–001005）。</p></div>
          <label class="switch"><input type="checkbox" data-setting="sfx"><span></span></label>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>启动时跳过开场</strong><p>直接进入舞台，不播片头与标题画面；壁纸模式本来就会跳过。</p></div>
          <label class="switch"><input type="checkbox" data-setting="skipIntro"><span></span></label>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>界面缩放</strong><p data-setting-hint="uiScale">整个界面按显示器换算：布局、按钮、间距、字号和画面一起变，换更大的屏幕会自动重算。</p></div>
          <div class="segmented" data-setting-segment="uiScaleMode">
            <button type="button" data-value="auto">跟随显示器</button><button type="button" data-value="manual">手动</button>
          </div>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>缩放比例</strong><p>在界面缩放之上再单独放大文字之外的一切；拖动即切到手动。</p></div>
          <div class="settings-panel__range">
            <input type="range" min="${UI_SCALE_MIN}" max="${UI_SCALE_MAX}" step="${UI_SCALE_STEP}" data-setting-range="uiScale">
            <output data-setting-output="uiScale">100%</output>
          </div>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>界面字号</strong><p>所有页面文字一起缩放，含回忆字幕与桌宠窗口；在界面缩放之上再调。</p></div>
          <div class="settings-panel__range">
            <input type="range" min="${FONT_SCALE_MIN}" max="${FONT_SCALE_MAX}" step="1" data-setting-range="fontScale">
            <output data-setting-output="fontScale">100%</output>
          </div>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>Live2D 大小</strong><p>舞台、回忆剧场与桌宠共享偏好。</p></div>
          <div class="settings-panel__range">
            <input type="range" min="62" max="180" step="1" data-setting-range="scale">
            <output data-setting-output="scale">100%</output>
          </div>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>回忆自动播放</strong><p>语音结束后自动进入下一句。</p></div>
          <label class="switch"><input type="checkbox" data-setting="autoMemory"><span></span></label>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>回忆字幕语言</strong><p>官方简体中文或日文原文；字幕与配音是两件事。</p></div>
          <div class="segmented" data-setting-segment="memoryLang">
            <button type="button" data-value="cn">简中</button><button type="button" data-value="jp">日本語</button>
          </div>
        </div>
        <div class="settings-panel__row" data-setting-row="voice">
          <div class="settings-panel__copy"><strong>角色配音</strong><p data-setting-hint="voice">首页语音、回忆语音与桌宠共用的配音语种。</p></div>
          <div class="segmented" data-setting-segment="voiceLang">
            <button type="button" data-value="jp">日语原声</button><button type="button" data-value="us">英语配音</button>
          </div>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>弱化环境装饰</strong><p>减少纸张纹理与金箔层，适合低配设备。</p></div>
          <label class="switch"><input type="checkbox" data-setting="lowMode"><span></span></label>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>主动搭话</strong><p>安静一段时间后，她会自己开口说一句；有互动就重新计时。</p></div>
          <label class="switch"><input type="checkbox" data-setting="proactive"><span></span></label>
        </div>
        <div class="settings-panel__row" data-proactive-interval-row>
          <div class="settings-panel__copy"><strong>主动搭话间隔</strong><p data-setting-hint="proactiveInterval">安静多少分钟后她开口。桌宠窗口与首页共用这个值。</p></div>
          <div class="settings-panel__range">
            <input type="range" min="${PROACTIVE_INTERVAL_MIN}" max="${PROACTIVE_INTERVAL_MAX}" step="1" data-setting-range="proactiveInterval">
            <output data-setting-output="proactiveInterval" data-output-unit="分钟">${PROACTIVE_INTERVAL_DEFAULT}分钟</output>
          </div>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>播放面板</strong><p>左边一张方形封面、右边滚动歌词（快捷键 C）；面板打开时不显示角色立绘，两种歌词显示方式通用。</p></div>
          <label class="switch"><input type="checkbox" data-setting="coverMode"><span></span></label>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>显示角色立绘</strong><p>关掉之后舞台上只剩封面与字幕，适合纯听歌（快捷键 L）。</p></div>
          <label class="switch"><input type="checkbox" data-setting="stageLive2d"><span></span></label>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>自定义背景</strong><p>导入自己的图片当舞台背景，最多 12 张；不支持内置图库。</p></div>
          <div class="settings-backdrop__actions">
            <button type="button" class="settings-panel__action" data-backdrop-import>选择图片</button>
            <button type="button" class="settings-panel__action" data-backdrop-clear>恢复默认</button>
          </div>
        </div>
        <div class="settings-panel__row" data-backdrop-row>
          <div class="settings-panel__copy"><strong>幻灯片轮播</strong><p>把导入的图当成一个合集，按顺序切换（至少导入 2 张）。切换时淡入淡出，窗口最小化时暂停。</p></div>
          <label class="switch"><input type="checkbox" data-setting="backdropSlideshow"><span></span></label>
        </div>
        <div class="settings-panel__row" data-backdrop-row>
          <div class="settings-panel__copy"><strong>轮播间隔</strong><p>每张停留多久，5 ~ 600 秒都能填。只有打开轮播时才生效。</p></div>
          <div class="settings-panel__range">
            <input type="range" min="5" max="600" step="1" data-setting-range="backdropInterval">
            <input class="settings-panel__number" type="number" min="5" max="600" step="1" data-setting-number="backdropInterval" aria-label="轮播间隔（秒）">
            <output data-setting-output="backdropInterval" data-output-unit=" 秒">30 秒</output>
          </div>
        </div>
        <div class="settings-panel__row" data-backdrop-row>
          <div class="settings-panel__copy"><strong>背景清晰度</strong><p>100 用原图；往下会烘焙一层模糊，低配机更省一点。</p></div>
          <div class="settings-panel__range">
            <input type="range" min="0" max="100" step="1" data-setting-range="backdropClarity">
            <output data-setting-output="backdropClarity">100%</output>
          </div>
        </div>
        <div class="settings-backdrop" data-backdrop-list></div>
        <p class="settings-panel__note" data-backdrop-note hidden></p>
      </section>

      <section class="settings-panel__pane" role="tabpanel" data-settings-pane="playback" hidden>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>角色与音乐绑定</strong><p>换角色时切到她的角色曲；播放角色曲时也切到对应角色。只在舞台或壁纸正在展示时生效。</p></div>
          <label class="switch"><input type="checkbox" data-setting="characterMusicBound"><span></span></label>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>展示时停止轮换</strong><p>隐藏界面（H）或回忆剧场正在展示时，歌曲结束后停在当前曲；桌面壁纸和普通界面照常进入下一首。</p></div>
          <label class="switch"><input type="checkbox" data-setting="presentationStop"><span></span></label>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>播放淡入淡出</strong><p>播放与暂停时音量平滑过渡，避免爆音；切歌不受影响。</p></div>
          <label class="switch"><input type="checkbox" data-setting="playbackFade"><span></span></label>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>歌曲页</strong><p>浏览角色曲、调整歌单与播放顺序。</p></div>
          <button type="button" class="settings-panel__action" data-settings-action="open-songs">打开歌曲页</button>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>风格偏好</strong><p>给歌曲打风格标签，随机播放会优先选择相近口味。</p></div>
          <button type="button" class="settings-panel__action" data-settings-action="open-style">编辑风格</button>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>字幕模式</strong><p>歌词改成剧中字幕的样子，显示在画面中下方、一次一句；关掉则用右侧的滚动歌词。</p></div>
          <div class="segmented" data-setting-segment="lyricDisplay">
            <button type="button" data-value="side">滚动歌词</button><button type="button" data-value="cinema">字幕模式</button>
          </div>
        </div>
      </section>

      <section class="settings-panel__pane" role="tabpanel" data-settings-pane="wallpaper" hidden>
        <p class="settings-panel__note" data-wallpaper-note hidden>壁纸设置只在桌面版可用。</p>
        <div class="settings-panel__row" data-wallpaper-row>
          <div class="settings-panel__copy"><strong>桌面壁纸模式</strong><p>把首页挂进桌面壁纸层：角色在桌面图标下面，鼠标移上去仍能点她说话、拖动画面。</p></div>
          <label class="switch"><input type="checkbox" data-setting="wallpaper"><span></span></label>
        </div>
        <div class="settings-panel__row" data-wallpaper-row="mouse">
          <div class="settings-panel__copy"><strong>壁纸模式保留交互</strong><p>用系统鼠标钩子把点击与悬停转发进壁纸层；关掉后只做纯展示。</p></div>
          <label class="switch"><input type="checkbox" data-setting="wallpaperMouse"><span></span></label>
        </div>
        <div class="settings-panel__row" data-wallpaper-row>
          <div class="settings-panel__copy"><strong>壁纸性能</strong><p>互动时始终满帧。<b>流畅</b>＝静止 30fps；<b>均衡</b>＝静止 20fps、30 秒后停帧；<b>省电</b>＝静止 12fps、8 秒后停帧。停帧后桌面完全不再重绘，鼠标一移上去立刻恢复。</p></div>
          <div class="segmented" data-setting-segment="wallpaperFps">
            <button type="button" data-value="60">流畅</button><button type="button" data-value="50">均衡</button><button type="button" data-value="30">省电</button>
          </div>
        </div>
        <div class="settings-panel__row" data-wallpaper-row>
          <div class="settings-panel__copy"><strong>壁纸模式隐藏歌词</strong><p>桌面上只留人物与台词；需要看歌词时点右上角面板里的「歌词」。</p></div>
          <label class="switch"><input type="checkbox" data-setting="wallpaperHideLyrics"><span></span></label>
        </div>
        <div class="settings-panel__row" data-wallpaper-row>
          <div class="settings-panel__copy"><strong>壁纸满幅</strong><p>收掉模型自带的画框背景，让立绘裁到四边铺满整屏。关掉则保留原来「画挂在墙上」的构图。</p></div>
          <label class="switch"><input type="checkbox" data-setting="wallpaperFullBleed"><span></span></label>
        </div>
        <div class="settings-panel__row" data-wallpaper-row>
          <div class="settings-panel__copy"><strong>开机自启动桌面壁纸</strong><p>开机后自动启动并直接进入桌面壁纸模式，不弹普通窗口。</p></div>
          <label class="switch"><input type="checkbox" data-setting="wallpaperAutoStart"><span></span></label>
        </div>
        <div class="settings-panel__row" data-wallpaper-row>
          <div class="settings-panel__copy"><strong>主窗口</strong><p>退出壁纸并回到完整界面。</p></div>
          <button type="button" class="settings-panel__action" data-settings-action="show-main">显示主窗口</button>
        </div>
        <div class="settings-panel__row" data-wallpaper-row>
          <div class="settings-panel__copy"><strong>退出壁纸模式</strong><p>保留主窗口，只把舞台从桌面壁上摘下来。</p></div>
          <button type="button" class="settings-panel__action settings-panel__action--danger" data-settings-action="exit-wallpaper">退出壁纸</button>
        </div>
      </section>

      <section class="settings-panel__pane" role="tabpanel" data-settings-pane="pet" hidden>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>桌宠 AI</strong><p>接入兼容接口；首页「对话」与桌宠窗口共用这套设置。</p></div>
          <button type="button" class="settings-panel__action" data-settings-action="dialogue-settings">对话设置</button>
        </div>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>桌宠位置</strong><p>如果它跑到屏幕外，可以放回主显示器右下角。</p></div>
          <button type="button" class="settings-panel__action" data-settings-action="reset-pet">重置桌宠位置</button>
        </div>
      </section>

      <section class="settings-panel__pane" role="tabpanel" data-settings-pane="global" hidden>
        <div class="settings-panel__row">
          <div class="settings-panel__copy"><strong>全局快捷键</strong><p>在任意应用里都能控制播放、音量与切歌。</p></div>
          <button type="button" class="settings-panel__action" data-settings-action="retry-shortcuts">重试</button>
        </div>
        <ul class="settings-shortcuts" data-settings-shortcuts></ul>
      </section>

      <section class="settings-panel__pane" role="tabpanel" data-settings-pane="audio" hidden>
        <div class="settings-panel__row">
          <div class="settings-panel__copy">
            <strong>高保真音频引擎</strong>
            <p data-audio-hint="state">WASAPI 独占 / ASIO 直通、DSD（SACD ISO、DSF、DFF）、DoP 与原生 DSP。首次开启时才加载原生模块。</p>
          </div>
          <label class="switch"><input type="checkbox" data-setting="hifiEnabled"><span></span></label>
        </div>
        <div class="settings-panel__row" data-audio-row>
          <div class="settings-panel__copy"><strong>输出后端</strong><p>独占输出会独占总线，系统提示音和其它播放器会被静音；ASIO 走专业声卡驱动。</p></div>
          <div class="segmented" data-audio-backends></div>
        </div>
        <div class="settings-panel__row" data-audio-row>
          <div class="settings-panel__copy"><strong>输出设备</strong><p>选「系统默认」跟随 Windows 默认设备切换。</p></div>
          <select class="settings-panel__select" data-audio-devices></select>
        </div>
        <div class="settings-panel__row" data-audio-row>
          <div class="settings-panel__copy"><strong>DSD 输出方式</strong><p>PCM＝转成普通采样率；DoP＝用 PCM 帧封装 DSD 位流直送 DAC；原生＝直接送 DSD。需要 DAC 支持，下面会显示本机能力。</p></div>
          <select class="settings-panel__select" data-audio-dsd>
            <option value="pcm">PCM</option>
            <option value="dop">DoP</option>
            <option value="native">原生 DSD</option>
          </select>
        </div>
        <div class="settings-panel__row" data-audio-row>
          <div class="settings-panel__copy"><strong>均衡器模式</strong><p>图形＝10 段固定频点推子，调起来直观；参量＝自定义频点/增益/Q/滤波类型，精确但需要懂。</p></div>
          <div class="segmented" data-audio-eqmode>
            <button type="button" data-eqmode="graphic">图形</button>
            <button type="button" data-eqmode="parametric">参量</button>
          </div>
        </div>
        <div class="settings-panel__row" data-audio-row>
          <div class="settings-panel__copy"><strong>均衡器开关与前置增益</strong><p>前置增益抵消提升带来的削波；自动按钮会按当前曲线算一个安全值。</p></div>
          <div class="settings-audio-inline">
            <label class="switch"><input type="checkbox" data-audio-eq-enabled><span></span></label>
            <input type="number" class="settings-audio-number" data-audio-eq-preamp min="-24" max="24" step="0.5" value="0" aria-label="前置增益 dB">
            <span class="settings-audio-unit">dB</span>
            <button type="button" class="settings-panel__action" data-audio-eq-autopreamp>自动</button>
          </div>
        </div>

        <section class="settings-audio-eq" data-audio-graphic>
          <div class="settings-audio-eq__head"><span>图形均衡器</span><em data-audio-graphic-note>10 段</em></div>
          <div class="settings-audio-graphic" data-audio-graphic-bands></div>
        </section>

        <section class="settings-audio-eq" data-audio-parametric hidden>
          <div class="settings-audio-eq__head">
            <span>参量均衡器</span>
            <em data-audio-param-note>0 段</em>
            <button type="button" class="settings-panel__action" data-audio-param-add>加一段</button>
            <button type="button" class="settings-panel__action" data-audio-param-clear>清空</button>
          </div>
          <div class="settings-audio-param" data-audio-param-bands></div>
        </section>

        <section class="settings-audio-eq">
          <div class="settings-audio-eq__head"><span>耳机补偿（OPRA）</span><em data-audio-opra-note>未加载</em></div>
          <div class="settings-audio-inline">
            <input type="search" class="settings-audio-search" data-audio-opra-input placeholder="搜品牌或型号，比如 Sony / HD600" aria-label="搜索耳机补偿曲线">
            <button type="button" class="settings-panel__action" data-audio-opra-search>搜索</button>
            <button type="button" class="settings-panel__action" data-audio-opra-clear>清除</button>
          </div>
          <div class="settings-audio-opra-list" data-audio-opra-list hidden></div>
          <div class="settings-audio-import">
            <textarea class="settings-audio-import__box" data-audio-import rows="5" spellcheck="false"
              placeholder="粘贴别处的数据：&#10;· Equalizer APO / AutoEQ 参数段（Filter 1: ON PK Fc 105 Hz Gain 5.5 dB Q 0.70）&#10;· 测量站导出的频响曲线（每行 频率,增益）&#10;· 本应用的 JSON"></textarea>
            <div class="settings-audio-inline">
              <button type="button" class="settings-panel__action" data-audio-import-apply>导入并应用</button>
              <button type="button" class="settings-panel__action" data-audio-import-clear>清空</button>
              <span class="settings-audio-import__hint" data-audio-import-hint>支持 APO / AutoEQ / CSV 曲线 / JSON</span>
            </div>
          </div>
        </section>

        <div class="settings-panel__row" data-audio-row>
          <div class="settings-panel__copy"><strong>DSP 处理</strong><p>交叉馈送给耳机用；ReplayGain 按响度统一音量。</p></div>
          <div class="segmented" data-audio-dsp>
            <button type="button" data-dsp-toggle="crossfeed">交叉馈送</button>
            <button type="button" data-dsp-toggle="replaygain">ReplayGain</button>
          </div>
        </div>
        <div class="settings-panel__row" data-audio-row>
          <div class="settings-panel__copy"><strong>音频分析</strong><p>实时读出引擎报告的格式、位深、采样率与响度。</p></div>
          <button type="button" class="settings-panel__action" data-settings-action="audio-analyze">读取</button>
        </div>
        <pre class="settings-audio-report" data-audio-report hidden></pre>
      </section>

      <section class="settings-panel__pane" role="tabpanel" data-settings-pane="update">
        <div class="settings-panel__row">
          <div class="settings-panel__copy">
            <strong>版本</strong>
            <p>当前 <b data-update-current>—</b><span data-update-latest></span></p>
          </div>
          <button type="button" class="settings-panel__action" data-update-check>检查更新</button>
        </div>

        <p class="settings-panel__note" data-update-status>点「检查更新」联网查询最新版本；没有网络时可以直接用离线更新包。</p>
        <pre class="settings-update__notes" data-update-notes hidden></pre>
        <div class="settings-panel__row" data-update-download hidden>
          <div class="settings-panel__copy">
            <strong>下载并安装</strong>
            <p data-update-package>—</p>
          </div>
          <button type="button" class="settings-panel__action" data-update-install-online>下载并安装</button>
        </div>
        <div class="settings-update__progress" data-update-progress hidden><span></span></div>

        <div class="settings-panel__row">
          <div class="settings-panel__copy">
            <strong>离线更新包</strong>
            <p>选择一个 .zip 补丁包，逐文件校验 sha256 通过后才会覆盖安装并重启，不需要联网。</p>
          </div>
          <button type="button" class="settings-panel__action" data-update-pick>选择安装包</button>
        </div>
        <p class="settings-panel__note" data-update-package-state>还没有选择安装包。</p>
        <button type="button" class="settings-panel__action settings-update__apply" data-update-apply hidden>安装并重启</button>
        <p class="settings-panel__note settings-update__hint" data-update-backup hidden></p>
      </section>

      <div class="settings-panel__foot">
        <button type="button" class="settings-panel__action" data-settings-action="open-data">查看数据目录</button>
        <span class="settings-panel__version" data-settings-version></span>
      </div>
    </div>
  </div>
`;

function readBoolean(key, fallback) {
  return Storage.read(key, fallback) !== false;
}

/**
 * 滑块右侧那个数值。默认按百分比显示（界面缩放、字号、Live2D 大小都是百分数），
 * 主动搭话间隔是分钟，靠 data-output-unit 换单位。
 */
function formatRangeOutput(output, value) {
  const unit = output?.dataset?.outputUnit || '%';
  const key = output?.dataset?.settingOutput || '';
  const number = Number(value);
  // 轮播间隔顺便说人话：90 秒 → "90 秒（1 分 30 秒）"，填大数时不用自己换算。
  if (key === 'backdropInterval' && Number.isFinite(number) && number >= 60) {
    const min = Math.floor(number / 60);
    const rest = number % 60;
    return `${number}${unit}（${rest ? `${min} 分 ${rest} 秒` : `${min} 分钟`}）`;
  }
  return `${value}${unit}`;
}

function readPresentationStop() {
  return Storage.read('presentationStop', false) === true;
}

function readValues() {
  const uiScale = readUiScaleValues();
  return {
    sfx: readBoolean('sfx', true),
    skipIntro: readBoolean('skipIntro', false),
    autoMemory: readBoolean('autoMemory', true),
    lowMode: readBoolean('lowMode', false),
    proactive: readProactiveEnabled(),
    proactiveInterval: readProactiveInterval(),
    // 封面播放面板 / 立绘开关 / 背景清晰度：都存在各自的键里。
    coverMode: Storage.read('coverMode', false) === true,
    stageLive2d: Storage.read('stageNoLive2d', false) !== true,
    backdropSlideshow: Storage.read('customBackdropSlideshow', false) === true,
    backdropInterval: (() => {
      const value = Number(Storage.read('customBackdropInterval', 30));
      return Number.isFinite(value) ? Math.min(600, Math.max(5, Math.round(value))) : 30;
    })(),
    backdropClarity: (() => {
      const value = Number(Storage.read('customBackdropClarity', 100));
      return Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : 100;
    })(),
    characterMusicBound: readBoolean('characterMusicBound', true),
    presentationStop: readPresentationStop(),
    playbackFade: readBoolean('playbackFade', true),
    // 壁纸歌词默认显示（和 app.js 的 wallpaperHideLyrics() 保持一致）：
    // 这项是"隐藏歌词"的开关，没设置过时应该是关着的。
    wallpaperHideLyrics: readBoolean('wallpaperHideLyrics', false),
    wallpaperFullBleed: readBoolean('wallpaperFullBleed', true),
    fontScale: normalizeFontScale(Storage.read('fontScale', 100)),
    scale: Math.max(62, Math.min(180, Number(Storage.read('scale', 100)) || 100)),
    // 界面缩放：模式看偏好，滑块与数字显示"实际生效"的倍率。
    uiScaleMode: uiScale.mode,
    uiScale: uiScale.applied,
    // 字幕模式：side / cinema（我们这条线的字幕层）。
    lyricDisplay: Storage.read('lyricDisplay', 'side') === 'cinema' ? 'cinema' : 'side',
    memoryLang: Storage.read('memoryLang', 'cn') === 'jp' ? 'jp' : 'cn',
    voiceLang: Storage.read('voiceLang', 'jp') === 'us' ? 'us' : 'jp',
    wallpaperFps: [60, 50, 30].includes(Number(Storage.read('wallpaperFps', 50)))
      ? Number(Storage.read('wallpaperFps', 50)) : 50,
  };
}

function shortcutLabel(accelerator) {
  return String(accelerator || '')
    .replaceAll('CommandOrControl', 'Ctrl')
    .replaceAll('Up', '↑')
    .replaceAll('Down', '↓')
    .replaceAll('Left', '←')
    .replaceAll('Right', '→');
}

export function mountSettingsPanel(host, adapter = {}) {
  if (!host) return null;
  host.innerHTML = PANEL_MARKUP;

  const bridge = window.anemone?.wallpaper || null;
  const panel = host.querySelector('.settings-panel');
  const state = { tab: Storage.read('settingsTab', 'general') };
  let wallpaperState = { available: Boolean(bridge), desired: false, phase: 'off', forwardMouse: true };
  let busy = false;

  const find = (selector) => panel.querySelector(selector);
  const toast = (text, ms) => adapter.toast?.(text, ms);

  /**
   * 主动搭话间隔：写进 `anemone.petProactive`，再通知当前界面的对话实例重排计时器。
   *
   * 两个窗口各有一份 `bindPetDialogue`，写 localStorage 会触发对方的 storage 事件，
   * 所以桌宠窗口那一份不用额外通知。
   */
  function applyProactiveInterval(value, { refresh = false } = {}) {
    const minutes = writeProactiveInterval(value);
    adapter.apply?.('proactiveInterval', minutes);
    if (refresh) refreshGeneral();
    return minutes;
  }

  function setTab(id) {
    const next = TABS.some((tab) => tab.id === id) ? id : 'general';
    state.tab = next;
    Storage.write('settingsTab', next);
    panel.querySelectorAll('[data-settings-tab]').forEach((button) => {
      const active = button.dataset.settingsTab === next;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', String(active));
    });
    panel.querySelectorAll('[data-settings-pane]').forEach((pane) => {
      const active = pane.dataset.settingsPane === next;
      pane.classList.toggle('is-active', active);
      pane.hidden = !active;
    });
  }

  function refreshGeneral(values = readValues()) {
    panel.querySelectorAll('[data-setting]').forEach((input) => {
      const key = input.dataset.setting;
      if (!(key in values)) return;
      if (input.type === 'checkbox') input.checked = Boolean(values[key]);
    });
    panel.querySelectorAll('[data-setting-segment]').forEach((group) => {
      const key = group.dataset.settingSegment;
      const wanted = values[key];
      group.querySelectorAll('button[data-value]').forEach((button) => {
        button.classList.toggle('is-active', String(button.dataset.value) === String(wanted));
      });
    });
    panel.querySelectorAll('[data-setting-range]').forEach((input) => {
      const key = input.dataset.settingRange;
      if (key in values) input.value = String(values[key]);
    });
    // 下拉框（目前只有背景轮播间隔）：按值回填。
    panel.querySelectorAll('[data-setting-select]').forEach((select) => {
      const key = select.dataset.settingSelect;
      if (!(key in values)) return;
      const wanted = String(values[key]);
      const has = [...select.options].some((option) => option.value === wanted);
      if (has) select.value = wanted;
    });
    // 与滑块配对的可填数字框。
    panel.querySelectorAll('[data-setting-number]').forEach((field) => {
      const key = field.dataset.settingNumber;
      if (key in values) field.value = String(values[key]);
    });
    panel.querySelectorAll('[data-setting-output]').forEach((output) => {
      const key = output.dataset.settingOutput;
      if (key in values) output.textContent = formatRangeOutput(output, values[key]);
    });

    // 主动搭话关掉时，间隔滑块跟着变灰：避免看着能调却永远不生效。
    const intervalRow = find('[data-proactive-interval-row]');
    if (intervalRow) {
      const on = Boolean(values.proactive);
      intervalRow.classList.toggle('is-muted', !on);
      const slider = intervalRow.querySelector('[data-setting-range]');
      if (slider) slider.disabled = !on;
      const hint = find('[data-setting-hint="proactiveInterval"]');
      if (hint) {
        hint.textContent = on
          ? '安静多少分钟后她开口。桌宠窗口与首页共用这个值。'
          : '主动搭话已关闭，打开上面的开关后这项才生效。';
      }
    }

    const usButton = panel.querySelector('[data-setting-segment="voiceLang"] button[data-value="us"]');
    const voiceAvailable = adapter.voiceAvailableUs
      ? adapter.voiceAvailableUs()
      : Storage.read('voiceAvailableUs', false) === true;
    if (usButton) usButton.disabled = !voiceAvailable;
    const voiceHint = find('[data-setting-hint="voice"]');
    if (voiceHint) {
      voiceHint.textContent = voiceAvailable
        ? '首页语音、回忆语音与桌宠共用的配音语种。'
        : '当前素材没有英语配音，英语选项不可用。';
    }

    // 界面缩放：桌面版才可调；浏览器预览里说明去哪儿调。
    const uiScaleSupported = Boolean(window.anemone?.display?.setScale);
    const uiHint = find('[data-setting-hint="uiScale"]');
    if (uiHint) {
      uiHint.textContent = uiScaleSupported
        ? describeUiScale(readUiScaleValues().report)
        : '浏览器预览没有这层能力，请用浏览器自己的 Ctrl + 滚轮缩放；桌面版会按显示器自动换算。';
    }
    const uiRange = panel.querySelector('[data-setting-range="uiScale"]');
    if (uiRange) uiRange.disabled = !uiScaleSupported;
    panel.querySelectorAll('[data-setting-segment="uiScaleMode"] button[data-value]').forEach((button) => {
      button.disabled = !uiScaleSupported;
    });
  }

  function setSwitch(key, value) {
    // 主动搭话开关和桌宠窗口共用 `anemone.petProactive`，不能按 key 直接写。
    if (key === 'proactive') {
      const enabled = writeProactiveEnabled(value);
      adapter.apply?.('proactive', enabled);
      return;
    }
    // 背景轮播的存在 customBackdrop* 键里（和 custom-backdrop.js 保持一致）。
    if (key === 'backdropSlideshow') {
      const on = value === true;
      Storage.write('customBackdropSlideshow', on);
      adapter.apply?.('backdropSlideshow', on);
      return;
    }
    if (key === 'backdropInterval') {
      const seconds = Math.min(600, Math.max(5, Math.round(Number(value) || 30)));
      Storage.write('customBackdropInterval', seconds);
      adapter.apply?.('backdropInterval', seconds);
      return;
    }
    if (key === 'backdropClarity') {
      const clarity = Math.min(100, Math.max(0, Math.round(Number(value) || 0)));
      Storage.write('customBackdropClarity', clarity);
      adapter.apply?.('backdropClarity', clarity);
      return;
    }
    Storage.write(key, value);
    adapter.apply?.(key, value);
  }

  function applyWallpaperState(report = {}) {
    wallpaperState = { ...wallpaperState, ...report };
    const available = Boolean(bridge);
    const wanted = wallpaperState.desired ?? wallpaperState.enabled ?? false;
    const phase = wallpaperState.phase || 'off';
    const transitioning = phase === 'attaching' || phase === 'detaching';
    const on = phase === 'on';

    find('[data-wallpaper-note]').hidden = available;
    panel.querySelectorAll('[data-wallpaper-row]').forEach((row) => { row.hidden = !available; });
    const mouseRow = find('[data-wallpaper-row="mouse"]');
    if (mouseRow) mouseRow.hidden = !available || !wanted;

    const toggle = find('[data-setting="wallpaper"]');
    if (toggle) {
      toggle.checked = Boolean(wanted);
      toggle.disabled = !available || busy || transitioning;
    }
    const mouse = find('[data-setting="wallpaperMouse"]');
    if (mouse) {
      mouse.checked = wallpaperState.forwardMouse !== false;
      mouse.disabled = !available || busy || !wanted || !on;
    }
    const auto = find('[data-setting="wallpaperAutoStart"]');
    if (auto) auto.disabled = !available;
    const main = find('[data-settings-action="show-main"]');
    if (main) main.disabled = busy || (!wanted && phase === 'off');
    const exit = find('[data-settings-action="exit-wallpaper"]');
    if (exit) exit.disabled = busy || (!wanted && phase === 'off');
  }

  async function refreshWallpaper() {
    if (!bridge) { applyWallpaperState({ available: false }); return; }
    try {
      applyWallpaperState(await bridge.state() || {});
    } catch {
      applyWallpaperState({ available: false });
    }
    try {
      const auto = await bridge.autoStart();
      const input = find('[data-setting="wallpaperAutoStart"]');
      if (input) input.checked = auto?.enabled === true;
    } catch {
      const input = find('[data-setting="wallpaperAutoStart"]');
      if (input) input.checked = false;
    }
  }

  async function setWallpaper(enabled) {
    if (!bridge || busy) return;
    busy = true;
    applyWallpaperState({});
    try {
      const result = await bridge.set(enabled);
      applyWallpaperState(result || {});
      if (result?.error) toast(result.error, 3600);
    } catch (error) {
      toast(`切换失败：${error.message}`, 3600);
    } finally {
      busy = false;
      applyWallpaperState({});
    }
  }

  async function setForwardMouse(enabled) {
    if (!bridge || busy) return;
    try {
      applyWallpaperState(await bridge.setForwardMouse(enabled) || {});
      toast(enabled ? '壁纸保留鼠标交互。' : '壁纸变成纯展示。', 2000);
    } catch (error) {
      toast(`切换失败：${error.message}`, 3200);
      await refreshWallpaper();
    }
  }

  async function setAutoStart(enabled) {
    if (!bridge?.autoStart) return;
    try {
      const result = await bridge.autoStart(enabled);
      const input = find('[data-setting="wallpaperAutoStart"]');
      if (input) input.checked = result?.enabled === true;
      toast(enabled ? '下次登录会直接进入壁纸。' : '已关闭开机自启。', 2200);
    } catch (error) {
      toast(`设置失败：${error.message}`, 3200);
      await refreshWallpaper();
    }
  }

  function renderShortcuts(report) {
    const list = find('[data-settings-shortcuts]');
    if (!list) return;
    list.textContent = '';
    const entries = Object.values(report?.status || {});
    if (!entries.length) {
      const item = document.createElement('li');
      item.textContent = '全局快捷键不可用。';
      list.append(item);
      return;
    }
    for (const entry of entries) {
      const item = document.createElement('li');
      if (!entry.ok) item.classList.add('is-blocked');
      const name = document.createElement('span');
      name.textContent = entry.label || '';
      const key = document.createElement('kbd');
      key.textContent = entry.ok ? shortcutLabel(entry.accelerator) : '被占用';
      item.append(name, key);
      list.append(item);
    }
  }

  async function refreshShortcuts() {
    const api = window.anemone?.shortcuts;
    if (!api) {
      renderShortcuts(null);
      return;
    }
    try {
      renderShortcuts(await api.status());
    } catch {
      renderShortcuts(null);
    }
  }

  async function refreshVersion() {
    const node = find('[data-settings-version]');
    if (!node) return;
    let version = '';
    try {
      version = await adapter.version?.();
      node.textContent = version ? `Anemone Echo ${version}` : '';
    } catch {
      node.textContent = '';
    }
    const current = find('[data-update-current]');
    if (current) current.textContent = version ? `v${version}` : '—';
  }

  /* ── 更新：在线检查 + 离线补丁包 ─────────────────────────────────────
   * 检查走 GitHub release；安装只认 anemone-patch 格式的 zip，
   * 每个文件先对 sha256，全部通过才写盘，写完重启。 */
  const updateState = { report: null, pkg: null, busy: false };
  const updateApi = () => window.anemone?.updates || null;

  function setUpdateStatus(text, kind = '') {
    const node = find('[data-update-status]');
    if (!node) return;
    node.textContent = text || '';
    node.dataset.state = kind;
  }

  function setUpdateBusy(busy) {
    updateState.busy = Boolean(busy);
    for (const selector of ['[data-update-check]', '[data-update-pick]', '[data-update-install-online]', '[data-update-apply]']) {
      const node = find(selector);
      if (node) node.disabled = updateState.busy;
    }
  }

  function renderUpdateReport(report) {
    const latest = find('[data-update-latest]');
    const downloadRow = find('[data-update-download]');
    const packageText = find('[data-update-package]');
    const notes = find('[data-update-notes]');
    if (latest) {
      latest.textContent = report?.latest && report.latest !== report.current ? ` → 最新 v${report.latest}` : '';
    }
    if (notes) {
      const text = String(report?.notes || '').trim();
      notes.textContent = text;
      notes.hidden = !text;
    }
    const available = Boolean(report?.hasUpdate && report?.package?.url);
    if (downloadRow) downloadRow.hidden = !available;
    if (packageText && available) {
      const mb = report.package.size ? `${(report.package.size / 1024 / 1024).toFixed(2)} MB` : '';
      packageText.textContent = `${report.package.name}${mb ? ` · ${mb}` : ''}${report.package.sha256 ? ' · 已带校验值' : ''}`;
    }
  }

  async function checkUpdates() {
    const api = updateApi();
    if (!api) {
      setUpdateStatus('更新只在桌面版（安装版）里可用；当前是浏览器预览。', 'warn');
      return;
    }
    if (updateState.busy) return;
    setUpdateBusy(true);
    setUpdateStatus('正在查询最新版本…');
    try {
      const report = await api.check();
      updateState.report = report;
      if (!report?.ok) {
        setUpdateStatus(report?.error || '检查失败，请稍后再试。', 'error');
        renderUpdateReport(null);
        return;
      }
      renderUpdateReport(report);
      if (report.hasUpdate) {
        setUpdateStatus(report.package?.url
          ? `发现新版本 v${report.latest}，可以下载安装，也可以使用离线更新包。`
          : `发现新版本 v${report.latest}，发布页里没有补丁包，请到发布页下载安装包。`, 'ok');
      } else {
        setUpdateStatus(`已是最新版本（v${report.current}）。`, 'ok');
      }
    } catch (error) {
      setUpdateStatus(`检查失败：${error?.message || error}`, 'error');
    } finally {
      setUpdateBusy(false);
    }
  }

  function renderUpdateProgress(progress) {
    const bar = find('[data-update-progress]');
    if (!bar) return;
    const total = Number(progress?.total) || 0;
    const received = Number(progress?.received) || 0;
    if (!received) { bar.hidden = true; return; }
    bar.hidden = false;
    const span = bar.querySelector('span');
    const ratio = total ? Math.min(1, received / total) : 0;
    if (span) span.style.width = `${Math.round(ratio * 100)}%`;
    bar.dataset.label = total
      ? `${(received / 1024 / 1024).toFixed(1)} / ${(total / 1024 / 1024).toFixed(1)} MB`
      : `${(received / 1024 / 1024).toFixed(1)} MB`;
  }

  async function installOnline() {
    const api = updateApi();
    const report = updateState.report;
    if (!api || !report?.package?.url) return;
    if (updateState.busy) return;
    setUpdateBusy(true);
    setUpdateStatus('正在下载更新包…');
    try {
      const downloaded = await api.download(report.package);
      if (!downloaded?.ok) {
        setUpdateStatus(`下载失败：${downloaded?.error || '未知原因'}`, 'error');
        return;
      }
      const applied = await api.apply(downloaded.file, { allowSame: false });
      if (!applied?.ok) {
        setUpdateStatus(`安装失败：${applied?.error || '未知原因'}`, 'error');
        return;
      }
      setUpdateStatus(`已安装 v${applied.version}（${applied.written} 个文件），正在重启…`, 'ok');
      setTimeout(() => { void api.relaunch?.(); }, 800);
    } catch (error) {
      setUpdateStatus(`安装失败：${error?.message || error}`, 'error');
    } finally {
      setUpdateBusy(false);
      renderUpdateProgress(null);
    }
  }

  function renderPickedPackage(state) {
    const node = find('[data-update-package-state]');
    const applyButton = find('[data-update-apply]');
    const backup = find('[data-update-backup]');
    if (backup) { backup.hidden = true; backup.textContent = ''; }
    if (!state?.report) {
      if (node) node.textContent = '还没有选择安装包。';
      if (applyButton) applyButton.hidden = true;
      return;
    }
    const report = state.report;
    if (!report.ok) {
      if (node) node.textContent = `这个包不能用：${report.error || '校验失败'}`;
      if (applyButton) applyButton.hidden = true;
      return;
    }
    const same = report.same;
    const older = report.older;
    const mb = `${(report.bytes / 1024 / 1024).toFixed(2)} MB`;
    if (node) {
      node.textContent = `v${report.version} · ${report.files} 个文件 · ${mb} · 校验通过`
        + (older ? '（比当前版本旧）' : same ? '（与当前版本相同）' : '');
    }
    if (applyButton) {
      applyButton.hidden = older;
      applyButton.textContent = same ? '重新安装并重启' : '安装并重启';
    }
  }

  async function pickPackage() {
    const api = updateApi();
    if (!api) {
      setUpdateStatus('更新只在桌面版（安装版）里可用；当前是浏览器预览。', 'warn');
      return;
    }
    if (updateState.busy) return;
    try {
      const picked = await api.pick();
      if (!picked || picked.canceled) return;
      updateState.pkg = picked.report || null;
      renderPickedPackage(updateState.pkg ? { report: updateState.pkg } : null);
      if (picked.report?.ok) setUpdateStatus('安装包校验通过，点下面的按钮安装并重启。', 'ok');
    } catch (error) {
      setUpdateStatus(`读取安装包失败：${error?.message || error}`, 'error');
    }
  }

  async function applyPackage() {
    const api = updateApi();
    const report = updateState.pkg;
    if (!api || !report?.ok) return;
    if (updateState.busy) return;
    setUpdateBusy(true);
    setUpdateStatus('正在安装…');
    try {
      const applied = await api.apply(report.file, { allowSame: report.same });
      if (!applied?.ok) {
        setUpdateStatus(`安装失败：${applied?.error || '未知原因'}`, 'error');
        return;
      }
      const backup = find('[data-update-backup]');
      if (backup) {
        backup.hidden = false;
        backup.textContent = applied.written
          ? `已替换 ${applied.written} 个文件${applied.skipped ? `，${applied.skipped} 个未变` : ''}${applied.backupDir ? `；原文件备份在 ${applied.backupDir}` : ''}。`
          : '所有文件都已经是这个版本，未做改动。';
      }
      setUpdateStatus(`已安装 v${applied.version}，正在重启…`, 'ok');
      setTimeout(() => { void api.relaunch?.(); }, 900);
    } catch (error) {
      setUpdateStatus(`安装失败：${error?.message || error}`, 'error');
    } finally {
      setUpdateBusy(false);
    }
  }

  function bindUpdateProgress() {
    const api = updateApi();
    if (!api?.onProgress) return;
    try { api.onProgress(renderUpdateProgress); } catch { /* 旧版 preload */ }
  }

  /* ── 高保真音频（原生引擎） ─────────────────────────────────────────
   * 原生模块只在主进程里，渲染层通过 window.anemone.audio 转发。
   * 这里负责把引擎报告的能力如实呈现：DoP / 原生 DSD 能不能用取决于
   * 解码器与 DAC，引擎自己会说，界面不替它吹。 */
  const audioState = { loaded: false, overview: null, busy: false };

  const audioApi = () => window.anemone?.audio || null;

  const callEngine = async (method, ...args) => {
    const api = audioApi();
    if (!api) return { ok: false, error: '当前环境没有原生音频引擎（浏览器预览）' };
    return api.call(method, ...args) || { ok: false, error: '调用没有返回' };
  };

  function renderAudioReport(lines) {
    const node = find('[data-audio-report]');
    if (!node) return;
    if (!lines || !lines.length) { node.hidden = true; node.textContent = ''; return; }
    node.hidden = false;
    node.textContent = lines.join('\n');
  }

  function renderAudioBackends(overview) {
    const host = find('[data-audio-backends]');
    if (!host) return;
    const list = Array.isArray(overview?.backends) ? overview.backends : [];
    if (!list.length) {
      host.innerHTML = '<button type="button" disabled>不可用</button>';
      return;
    }
    const current = Storage.read('hifiBackend', 'wasapi');
    host.innerHTML = list.map((item) => `
      <button type="button" data-audio-backend="${esc(item.id)}"${item.id === current ? ' class="is-active"' : ''}>${esc(item.label || item.id)}</button>
    `).join('');
  }

  function renderAudioDevices(overview, { enabled = true } = {}) {
    const host = find('[data-audio-devices]');
    if (!host) return;
    const list = Array.isArray(overview?.devices) ? overview.devices : [];
    const current = Storage.read('hifiDevice', 'auto');
    // 引擎没开 / 引擎不可用时也要有内容：下拉框空着看着像坏了。
    if (!enabled) {
      host.disabled = true;
      host.innerHTML = '<option value="auto">系统默认（高保真引擎未开启）</option>';
      return;
    }
    if (overview && overview.available === false) {
      host.disabled = true;
      host.innerHTML = `<option value="auto">系统默认（引擎离线：${esc(overview.reason || '不可用')}）</option>`;
      return;
    }
    host.disabled = false;
    const items = list.length ? list : [{ id: 'auto', label: '系统默认' }];
    host.innerHTML = items.map((item) => `
      <option value="${esc(item.id)}"${item.id === current ? ' selected' : ''}>
        ${esc(item.label || item.lastKnownLabel || item.id)}${item.supportsExclusive ? '' : '（仅共享）'}
      </option>
    `).join('');
  }

  function renderAudioCapability(overview) {
    const node = find('[data-audio-hint="state"]');
    if (!node) return;
    if (!overview) { node.textContent = '正在读取音频引擎…'; return; }
    if (!overview.available) {
      node.textContent = `音频引擎不可用：${overview.reason || '未知原因'}`;
      return;
    }
    const caps = overview.capabilities || {};
    const dsd = caps.dsd || {};
    const features = caps.features || {};
    const bits = [];
    if (features.wasapi) bits.push('WASAPI 共享/独占');
    bits.push(features.asio ? 'ASIO' : 'ASIO 不可用');
    bits.push(features.ffmpeg ? 'FFmpeg 解码' : '无 FFmpeg');
    bits.push(dsd.sacdIso ? 'SACD ISO' : '无 SACD ISO');
    bits.push(dsd.sacdIsoDst ? 'DST 解压' : '无 DST');
    bits.push(dsd.dop ? 'DoP 可用' : 'DoP 未启用');
    bits.push(dsd.native ? '原生 DSD 可用' : '原生 DSD 未启用');
    if (features.ebur128 || features.loudnessAnalysis) bits.push('EBU R128 响度');
    node.textContent = bits.join(' · ');
  }

  async function refreshAudio() {
    const api = audioApi();
    const enabled = readBoolean('hifiEnabled', false);
    const toggle = find('[data-setting="hifiEnabled"]');
    if (toggle) toggle.checked = enabled;
    // 均衡器面板只依赖本地存储，引擎没开也照常渲染（只是下发不生效）。
    renderEqPanels();
    // 引擎没开就不去碰原生模块（26MB DLL，没必要为看一眼设置就加载）。
    if (!api) {
      renderAudioCapability({ available: false, reason: '浏览器预览没有原生模块' });
      renderAudioReport(['浏览器预览环境不支持原生音频引擎；桌面版可用。']);
      renderAudioDevices(null, { enabled: false });
      return;
    }
    if (!enabled || audioState.busy) {
      renderAudioCapability(audioState.overview);
      renderAudioDevices(audioState.overview, { enabled: false });
      return;
    }
    audioState.busy = true;
    try {
      const overview = await api.overview();
      audioState.overview = overview;
      audioState.loaded = Boolean(overview?.available);
      renderAudioCapability(overview);
      renderAudioBackends(overview);
      renderAudioDevices(overview);
      const dsdSelect = find('[data-audio-dsd]');
      if (dsdSelect) {
        const mode = Storage.read('hifiDsdMode', 'pcm');
        dsdSelect.value = ['pcm', 'dop', 'native'].includes(mode) ? mode : 'pcm';
        const caps = overview?.capabilities?.dsd || {};
        for (const option of dsdSelect.options) {
          if (option.value === 'dop') option.disabled = !caps.dop;
          if (option.value === 'native') option.disabled = !caps.native;
        }
      }
    } finally {
      audioState.busy = false;
    }
  }

  async function applyHifiEnabled(enabled) {
    Storage.write('hifiEnabled', Boolean(enabled));
    if (!enabled) {
      renderAudioReport(['已关闭高保真引擎：播放回到浏览器音频管线。']);
      audioState.overview = null;
      return;
    }
    await refreshAudio();
    if (!audioState.loaded) {
      toast('音频引擎加载失败，详情见设置里的说明。', 3600);
      return;
    }
    // 打开时把已保存的后端/设备/DSP 推给引擎，保持和界面一致。
    await callEngine('SetOutputBackend', String(Storage.read('hifiBackend', 'wasapi')));
    await callEngine('SetOutputDevice', String(Storage.read('hifiDevice', 'auto')));
    await applyDsp({ silent: true });
    toast('高保真音频引擎已就绪。', 2400);
  }

  async function selectAudioBackend(id) {
    Storage.write('hifiBackend', id);
    const host = find('[data-audio-backends]');
    if (host) {
      for (const button of host.querySelectorAll('[data-audio-backend]')) {
        button.classList.toggle('is-active', button.dataset.audioBackend === id);
      }
    }
    const result = await callEngine('SetOutputBackend', id);
    if (!result?.ok) toast(`切换后端失败：${result?.error || '未知原因'}`, 3600);
    else toast(`输出后端：${id}`, 2000);
    await refreshAudio();
  }

  async function selectAudioDevice(id) {
    Storage.write('hifiDevice', id);
    const result = await callEngine('SetOutputDevice', id);
    if (!result?.ok) toast(`切换设备失败：${result?.error || '未知原因'}`, 3600);
    else toast('输出设备已切换。', 2000);
  }

  async function selectAudioDsd(mode) {
    Storage.write('hifiDsdMode', mode);
    const result = await callEngine('SetOutputConfig', JSON.stringify({ dsdMode: mode }));
    if (!result?.ok) {
      toast(`设置 DSD 模式失败：${result?.error || '未知原因'}`, 3600);
      return;
    }
    // 引擎对 DoP / 原生 DSD 只会在设备真正支持时采用，这里读回真实状态而不是假装成功。
    const info = await callEngine('GetPlaybackInfo');
    const dsd = info?.data?.outputInfo || {};
    const effective = dsd.dsdMode || 'pcm';
    if (mode !== 'pcm' && effective === 'pcm') {
      toast(`引擎回落到了 PCM（${dsd.nativeDsdRuntimeReason || '当前设备或解码器不支持'}）。`, 4200);
    } else {
      toast(`DSD 输出：${effective}`, 2200);
    }
    await refreshAudio();
  }

  async function toggleDsp(name) {
    const key = `hifiDsp_${name}`;
    const next = !readBoolean(key, false);
    Storage.write(key, next);
    const button = find(`[data-dsp-toggle="${name}"]`);
    if (button) button.classList.toggle('is-active', next);
    // 走统一的完整配置：单独调 SetCrossfeedStrength / SetReplayGainMode 会把
    // 均衡器那部分设置冲掉（引擎每次 configure 都是整体替换）。
    await applyDsp();
  }

  /* ── 均衡器（图形 / 参量）与耳机补偿（OPRA） ────────────────────────
   * 引擎只有一套 EQ，通过 SetEqBands 一次写入：
   *   { eqMode, eqPreamp, eqEnabled, eqBands: [{ frequency, gain, q, filterType }] }
   * 图形模式里 filterType 会被引擎强制成 peak，只用来调增益；
   * 参量模式才真正吃 frequency / q / filterType。 */
  const GRAPHIC_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  const FILTER_TYPES = [
    ['peak', '峰值'],
    ['lowShelf', '低架'],
    ['highShelf', '高架'],
    ['bandPass', '带通'],
    ['lowPass', '低通'],
    ['highPass', '高通'],
    ['notch', '陷波'],
    ['allPass', '全通'],
  ];
  const EQ_MAX_BANDS = 16;
  const clampGain = (value) => Math.max(-24, Math.min(24, Number(value) || 0));
  const clampQ = (value) => Math.max(0.1, Math.min(20, Number(value) || 1));

  const readEqMode = () => (Storage.read('hifiEqMode', 'graphic') === 'parametric' ? 'parametric' : 'graphic');
  const readEqPreamp = () => clampGain(Storage.read('hifiEqPreamp', 0));
  const readEqEnabled = () => Storage.read('hifiEqEnabled', false) === true;

  function readGraphicGains() {
    const raw = Storage.read('hifiEqGraphic', null);
    const list = Array.isArray(raw) ? raw : [];
    return GRAPHIC_FREQS.map((_, index) => clampGain(list[index] ?? 0));
  }

  function readParametricBands() {
    const raw = Storage.read('hifiEqParametric', null);
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, EQ_MAX_BANDS).map((band) => ({
      frequency: Math.max(10, Math.min(24000, Number(band?.frequency) || 1000)),
      gain: clampGain(band?.gain),
      q: clampQ(band?.q),
      filterType: FILTER_TYPES.some(([id]) => id === band?.filterType) ? band.filterType : 'peak',
    }));
  }

  /** 当前模式对应的波段列表。 */
  function activeBands() {
    if (readEqMode() === 'graphic') {
      return readGraphicGains().map((gain, index) => ({
        frequency: GRAPHIC_FREQS[index], gain, q: 1, filterType: 'peak', enabled: true,
      }));
    }
    return readParametricBands().map((band) => ({ ...band, enabled: true }));
  }

  /**
   * 组装完整的 DSP 配置。
   *
   * 为什么不是只发 SetEqBands：引擎里 ParametricEqProcessor 的启动条件是
   * `config_.enabled && config_.eqEnabled`，而 SetEqBands 只写后者，主开关
   * 一直关着 → 均衡器等于没接。SetDspConfig 的扁平 JSON 才能一次把主开关、
   * EQ、交叉馈送、ReplayGain 一起写对。
   *
   * 注意 parseConfigJson 对没写到的字段一律取默认值，所以这里每次都发全量。
   */
  function buildDspConfig() {
    const crossfeed = readBoolean('hifiDsp_crossfeed', false);
    const replaygain = readBoolean('hifiDsp_replaygain', false);
    const bands = activeBands();
    const eqOn = readEqEnabled() && bands.length > 0;
    return {
      dspEnabled: eqOn || crossfeed || replaygain,
      eqEnabled: eqOn,
      eqMode: readEqMode(),
      eqPreamp: readEqPreamp(),
      eqBands: bands,
      crossfeedEnabled: crossfeed,
      crossfeedStrength: crossfeed ? 0.35 : 0,
      crossfeedAlgorithm: 'custom',
      crossfeedDelayMs: 0.35,
      crossfeedCutoffHz: 700,
      volumeNormalization: replaygain ? 'track' : 'off',
      replayGainPreamp: 0,
      replayGainFallback: 0,
      replayGainClip: true,
      headroomEnabled: false,
      headroomGainDb: -3,
      truePeakLimiterEnabled: false,
      clipGuard: true,
      gapless: true,
    };
  }

  /** 把当前 DSP 状态整体推给引擎。 */
  async function applyDsp({ silent = false } = {}) {
    const payload = buildDspConfig();
    const result = await callEngine('SetDspConfig', JSON.stringify(payload));
    if (!result?.ok) {
      if (!silent) toast(`DSP 下发失败：${result?.error || '未知原因'}`, 3600);
      return false;
    }
    const note = find('[data-audio-graphic-note]');
    if (note) {
      note.textContent = `${payload.eqBands.length} 段 · ${payload.eqEnabled ? '已启用' : '未启用'}`;
    }
    return true;
  }

  const applyEq = (options) => applyDsp(options);

  function renderEqGraphic() {
    const host = find('[data-audio-graphic-bands]');
    if (!host) return;
    const gains = readGraphicGains();
    host.innerHTML = gains.map((gain, index) => {
      const freq = GRAPHIC_FREQS[index];
      const label = freq >= 1000 ? `${freq / 1000}k` : String(freq);
      const pct = Math.round(((gain + 24) / 48) * 100);
      return `
        <div class="settings-audio-band">
          <span class="settings-audio-band__value" data-band-value="${index}">${gain > 0 ? '+' : ''}${gain.toFixed(1)}</span>
          <input type="range" min="-24" max="24" step="0.5" value="${gain}" data-eq-band="${index}" aria-label="${label} 赫兹增益">
          <span class="settings-audio-band__fill" style="--fill:${pct}%"></span>
          <span class="settings-audio-band__label">${label}</span>
        </div>`;
    }).join('');
  }

  function renderEqParametric() {
    const host = find('[data-audio-param-bands]');
    if (!host) return;
    const bands = readParametricBands();
    const note = find('[data-audio-param-note]');
    if (note) note.textContent = `${bands.length} 段`;
    if (!bands.length) {
      host.innerHTML = '<p class="settings-audio-empty">还没有频段。点「加一段」开始，或上面的耳机补偿会直接生成一整组。</p>';
      return;
    }
    host.innerHTML = bands.map((band, index) => `
      <div class="settings-audio-paramrow" data-param-row="${index}">
        <select data-param-field="filterType" data-param-index="${index}" aria-label="滤波类型">
          ${FILTER_TYPES.map(([id, label]) => `<option value="${id}"${id === band.filterType ? ' selected' : ''}>${label}</option>`).join('')}
        </select>
        <label>频率<input type="number" data-param-field="frequency" data-param-index="${index}" value="${band.frequency}" min="10" max="24000" step="1" aria-label="频率"></label>
        <label>增益<input type="number" data-param-field="gain" data-param-index="${index}" value="${band.gain}" min="-24" max="24" step="0.1" aria-label="增益 dB"></label>
        <label>Q<input type="number" data-param-field="q" data-param-index="${index}" value="${band.q}" min="0.1" max="20" step="0.01" aria-label="Q 值"></label>
        <button type="button" class="settings-audio-paramrow__del" data-param-remove="${index}" aria-label="删除这一段">×</button>
      </div>`).join('');
  }

  function renderEqPanels() {
    const mode = readEqMode();
    const graphic = find('[data-audio-graphic]');
    const parametric = find('[data-audio-parametric]');
    if (graphic) graphic.hidden = mode !== 'graphic';
    if (parametric) parametric.hidden = mode !== 'parametric';
    const switchHost = find('[data-audio-eqmode]');
    if (switchHost) {
      for (const button of switchHost.querySelectorAll('[data-eqmode]')) {
        button.classList.toggle('is-active', button.dataset.eqmode === mode);
      }
    }
    const enabled = find('[data-audio-eq-enabled]');
    if (enabled) enabled.checked = readEqEnabled();
    const preamp = find('[data-audio-eq-preamp]');
    if (preamp) preamp.value = String(readEqPreamp());
    if (mode === 'graphic') renderEqGraphic();
    else renderEqParametric();
  }

  function setGraphicGain(index, value) {
    const gains = readGraphicGains();
    gains[index] = clampGain(value);
    Storage.write('hifiEqGraphic', gains);
    const label = find(`[data-band-value="${index}"]`);
    if (label) label.textContent = `${gains[index] > 0 ? '+' : ''}${gains[index].toFixed(1)}`;
  }

  /** 自动前置增益：按最大提升量反补，避免削波（引擎自己也会 clamp）。 */
  function autoPreamp() {
    const bands = activeBands();
    const peak = bands.reduce((max, band) => Math.max(max, band.gain), 0);
    const value = clampGain(peak > 0 ? -peak : 0);
    Storage.write('hifiEqPreamp', value);
    const input = find('[data-audio-eq-preamp]');
    if (input) input.value = String(value);
    void applyEq();
    toast(`前置增益设为 ${value.toFixed(1)} dB。`, 2400);
  }

  /* ── OPRA 耳机补偿 ─────────────────────────────────────────────── */
  let opraResults = [];

  function renderOpraList() {
    const host = find('[data-audio-opra-list]');
    if (!host) return;
    if (!opraResults.length) { host.hidden = true; host.innerHTML = ''; return; }
    host.hidden = false;
    host.innerHTML = opraResults.map((item) => `
      <button type="button" class="settings-audio-opraitem${item.applicable ? '' : ' is-disabled'}" data-opra-id="${esc(item.id)}"${item.applicable ? '' : ' disabled'}>
        <strong>${esc(item.label || item.product)}</strong>
        <small>${esc([item.author, item.details, `${item.bandCount} 段`, item.preampDb ? `前置 ${item.preampDb} dB` : ''].filter(Boolean).join(' · '))}</small>
        ${item.applicable ? '' : '<em>含不支持的滤波类型，跳过</em>'}
      </button>`).join('');
  }

  async function searchOpra(query) {
    const api = window.anemone?.opra;
    const note = find('[data-audio-opra-note]');
    if (!api) { if (note) note.textContent = '桌面版可用'; return; }
    if (note) note.textContent = '正在读取 OPRA 目录…';
    const data = await api.search(query, 40);
    if (!data || data.ok === false) {
      if (note) note.textContent = `读取失败：${data?.error || '未知原因'}`;
      opraResults = [];
      renderOpraList();
      return;
    }
    opraResults = Array.isArray(data.results) ? data.results : [];
    if (note) {
      note.textContent = `共 ${data.total} 条 · 显示 ${opraResults.length} 条${query ? `（“${query}”）` : ''}`;
    }
    renderOpraList();
  }

  async function applyOpra(id) {
    const api = window.anemone?.opra;
    if (!api) return;
    const entry = await api.get(id);
    if (!entry || !Array.isArray(entry.bands) || !entry.applicable) {
      toast('这条补偿曲线不可用（含不支持的滤波类型）。', 3600);
      return;
    }
    // 补偿曲线就是一组参量段：直接写成参量模式并下发。
    Storage.write('hifiEqMode', 'parametric');
    Storage.write('hifiEqParametric', entry.bands);
    Storage.write('hifiEqPreamp', clampGain(entry.preampDb));
    Storage.write('hifiEqEnabled', true);
    renderEqPanels();
    const ok = await applyEq();
    toast(ok ? `已应用：${entry.label}` : '曲线已保存，但下发失败。', 3200);
    void searchOpra('');
  }

  /** 参量段的某个字段被改动：写回存储并下发。 */
  function commitParamField(node) {
    const index = Number(node.dataset.paramIndex);
    const field = node.dataset.paramField;
    if (!Number.isInteger(index) || !field) return;
    const bands = readParametricBands();
    if (!bands[index]) return;
    if (field === 'filterType') {
      bands[index].filterType = String(node.value);
    } else if (field === 'frequency') {
      bands[index].frequency = Math.max(10, Math.min(24000, Number(node.value) || 1000));
    } else if (field === 'gain') {
      bands[index].gain = clampGain(node.value);
    } else if (field === 'q') {
      bands[index].q = clampQ(node.value);
    }
    Storage.write('hifiEqParametric', bands);
    void applyEq();
  }

  /** 导入外部数据（测量站导出的 APO / 曲线 / JSON），落成参量均衡。 */
  async function importEq() {
    const box = find('[data-audio-import]');
    const hint = find('[data-audio-import-hint]');
    const text = box ? box.value : '';
    if (!String(text).trim()) {
      if (hint) hint.textContent = '先粘贴数据';
      return;
    }
    const result = importEqText(text);
    if (!result.ok) {
      if (hint) hint.textContent = result.error || '解析失败';
      toast(result.error || '解析失败', 3600);
      return;
    }
    const bands = result.bands.slice(0, EQ_MAX_BANDS).map((band) => ({
      frequency: Math.max(10, Math.min(24000, Number(band.frequency) || 1000)),
      gain: clampGain(band.gain),
      q: clampQ(band.q),
      filterType: FILTER_TYPES.some(([id]) => id === band.filterType) ? band.filterType : 'peak',
    }));
    Storage.write('hifiEqMode', 'parametric');
    Storage.write('hifiEqParametric', bands);
    Storage.write('hifiEqPreamp', clampGain(result.preamp ?? 0));
    Storage.write('hifiEqEnabled', true);
    renderEqPanels();
    const ok = await applyDsp();
    const kindLabel = result.kind === 'apo' ? 'APO 参数段' : (result.kind === 'curve' ? `曲线拟合（${result.points} 个采样点）` : 'JSON');
    if (hint) hint.textContent = ok ? `已导入 ${bands.length} 段（${kindLabel}）· 前置 ${clampGain(result.preamp ?? 0)} dB` : '已保存，但下发失败';
    toast(ok ? `导入成功：${bands.length} 段（${kindLabel}）` : '导入的数据已保存，但下发失败。', 3600);
  }

  async function runAudioAnalysis() {
    if (!audioApi()) { renderAudioReport(['浏览器预览没有原生引擎。']); return; }
    const [info, caps] = await Promise.all([callEngine('GetPlaybackInfo'), callEngine('GetEngineCapabilities')]);
    const playback = info?.data || {};
    const output = playback.outputInfo || {};
    const lines = [
      `状态 ${playback.state || '?'} · ${playback.codec || '?'} · ${playback.sourceSampleRate || 0} Hz / ${playback.sourceBitDepth || 0} bit / ${playback.sourceChannels || 0} ch`,
      `后端 ${output.actualBackend || output.backend || '?'} · ${output.exclusive ? '独占' : '共享'} · 设备 ${output.actualDeviceName || output.deviceName || '?'}`,
      `输出 ${output.actualSampleRate || 0} Hz / ${output.actualBitDepth || 0} bit · 重采样 ${output.resampled ? '是' : '否'} · 位完美 ${output.outputPerfect ? '是' : '否'}`,
      `DSD 模式 ${output.dsdMode || 'pcm'} · DoP ${output.driverDopCapable ? '设备支持' : '设备不支持'} · 原生 DSD ${output.driverNativeDsdCapable ? '设备支持' : '设备不支持'}`,
      `延迟 ${output.latencyMs || 0} ms（缓冲 ${output.bufferSizeFrames || 0} 帧）`,
      `引擎版本 ${caps?.data?.version || '?'} · 后端列表 ${(caps?.data?.backends || []).map((b) => b.id).join(', ')}`,
    ];
    const loud = await callEngine('AnalyzeLoudness', JSON.stringify({ source: playback.source || '', windowSeconds: 3 })).catch(() => null);
    // 引擎把失败原因也放在 data.error 里，别把错误当成响度显示。
    if (loud?.ok && loud.data && !loud.data.error) {
      lines.push(`响度 ${JSON.stringify(loud.data).slice(0, 200)}`);
    }
    renderAudioReport(lines);
  }

  function refresh() {
    const values = readValues();
    refreshGeneral(values);
    applyWallpaperState(wallpaperState);
    void refreshWallpaper();
    void refreshShortcuts();
    void refreshVersion();
    void refreshAudio();
    renderPickedPackage(updateState.pkg ? { report: updateState.pkg } : null);
    bindUpdateProgress();
  }

  panel.addEventListener('click', async (event) => {
    const tab = event.target.closest('[data-settings-tab]');
    if (tab) { setTab(tab.dataset.settingsTab); return; }

    // ── 更新页 ──────────────────────────────────────────────────────
    if (event.target.closest('[data-update-check]')) { await checkUpdates(); return; }
    if (event.target.closest('[data-update-install-online]')) { await installOnline(); return; }
    if (event.target.closest('[data-update-pick]')) { await pickPackage(); return; }
    if (event.target.closest('[data-update-apply]')) { await applyPackage(); return; }

    // ── 高保真音频页的按钮 ──────────────────────────────────────────
    const backend = event.target.closest('[data-audio-backend]');
    if (backend) { await selectAudioBackend(backend.dataset.audioBackend); return; }
    const eqModeBtn = event.target.closest('[data-eqmode]');
    if (eqModeBtn) {
      Storage.write('hifiEqMode', eqModeBtn.dataset.eqmode === 'parametric' ? 'parametric' : 'graphic');
      renderEqPanels();
      await applyEq();
      return;
    }
    if (event.target.closest('[data-audio-eq-autopreamp]')) { autoPreamp(); return; }
    if (event.target.closest('[data-audio-param-add]')) {
      const bands = readParametricBands();
      if (bands.length >= EQ_MAX_BANDS) { toast(`最多 ${EQ_MAX_BANDS} 段。`, 2400); return; }
      bands.push({ frequency: 1000, gain: 0, q: 1, filterType: 'peak' });
      Storage.write('hifiEqParametric', bands);
      renderEqParametric();
      await applyEq();
      return;
    }
    if (event.target.closest('[data-audio-param-clear]')) {
      Storage.write('hifiEqParametric', []);
      renderEqParametric();
      await applyEq();
      return;
    }
    const paramRemove = event.target.closest('[data-param-remove]');
    if (paramRemove) {
      const bands = readParametricBands();
      bands.splice(Number(paramRemove.dataset.paramRemove), 1);
      Storage.write('hifiEqParametric', bands);
      renderEqParametric();
      await applyEq();
      return;
    }
    if (event.target.closest('[data-audio-opra-search]')) {
      const input = find('[data-audio-opra-input]');
      await searchOpra(input ? input.value : '');
      return;
    }
    if (event.target.closest('[data-audio-opra-clear]')) {
      Storage.write('hifiEqParametric', []);
      renderEqParametric();
      await applyEq();
      const input = find('[data-audio-opra-input]');
      if (input) input.value = '';
      opraResults = [];
      renderOpraList();
      const note = find('[data-audio-opra-note]');
      if (note) note.textContent = '已清除补偿';
      return;
    }
    const opraItem = event.target.closest('[data-opra-id]');
    if (opraItem) { await applyOpra(opraItem.dataset.opraId); return; }
    if (event.target.closest('[data-audio-import-apply]')) { await importEq(); return; }
    if (event.target.closest('[data-audio-import-clear]')) {
      const box = find('[data-audio-import]');
      if (box) box.value = '';
      const hint = find('[data-audio-import-hint]');
      if (hint) hint.textContent = '支持 APO / AutoEQ / CSV 曲线 / JSON';
      return;
    }
    const dspToggle = event.target.closest('[data-dsp-toggle]');
    if (dspToggle) { await toggleDsp(dspToggle.dataset.dspToggle); return; }

    const segment = event.target.closest('[data-setting-segment] button[data-value]');
    if (segment && !segment.disabled) {
      const key = segment.closest('[data-setting-segment]').dataset.settingSegment;
      const value = key === 'wallpaperFps' ? Number(segment.dataset.value) : segment.dataset.value;
      if (key === 'wallpaperFps') {
        Storage.write(key, value);
        adapter.apply?.(key, value);
      } else if (key === 'uiScaleMode') {
        // 「跟随显示器 / 手动」：模式本身要落盘，实际倍率由主进程按屏幕算。
        Storage.write('uiScaleMode', normalizeUiScaleMode(value));
        adapter.apply?.(key, normalizeUiScaleMode(value));
      } else if (key === 'lyricDisplay') {
        const mode = value === 'cinema' ? 'cinema' : 'side';
        Storage.write('lyricDisplay', mode);
        adapter.apply?.(key, mode);
      } else {
        setSwitch(key, value);
      }
      refreshGeneral();
      return;
    }

    const action = event.target.closest('[data-settings-action]');
    if (!action || action.disabled) return;
    const name = action.dataset.settingsAction;
    if (name === 'open-songs' || name === 'open-style' || name === 'dialogue-settings') {
      adapter.action?.(name);
    } else if (name === 'audio-analyze') {
      await runAudioAnalysis();
    } else if (name === 'show-main') {
      window.anemone?.window?.showMain?.();
    } else if (name === 'exit-wallpaper') {
      void setWallpaper(false);
    } else if (name === 'reset-pet') {
      if (window.anemone?.pet?.resetPlacement) {
        window.anemone.pet.resetPlacement();
        toast('桌宠已放回主显示器右下角。', 2400);
      } else {
        toast('浏览器预览没有独立桌宠窗口；桌面版可用。', 3000);
      }
    } else if (name === 'retry-shortcuts') {
      const api = window.anemone?.shortcuts;
      if (api) {
        renderShortcuts(await api.retry());
        toast('已重新注册全局快捷键。', 2200);
      }
    } else if (name === 'open-data') {
      if (window.anemone?.library?.openData) {
        if (!await window.anemone.library.openData()) toast('暂时无法打开数据目录。', 3000);
      } else {
        toast('歌词修改位于项目 data 目录。', 3000);
      }
    }
  });

  panel.addEventListener('change', (event) => {
    // 下拉框先处理：它们没有 data-setting，走不到下面的开关分支。
    const select = event.target.closest('[data-setting-select]');
    if (select) {
      setSwitch(select.dataset.settingSelect, select.value);
      refreshGeneral();
      return;
    }
    // 数字输入框（轮播间隔的精确值）：和滑块写同一个键。
    const numberField = event.target.closest('[data-setting-number]');
    if (numberField) {
      const key = numberField.dataset.settingNumber;
      const min = Number(numberField.min) || 0;
      const max = Number(numberField.max) || 1e9;
      const value = Math.min(max, Math.max(min, Math.round(Number(numberField.value) || min)));
      numberField.value = String(value);
      setSwitch(key, value);
      refreshGeneral();
      return;
    }
    /**
     * 普通滑块在松手（change）时落盘。
     *
     * 之前只有 fontScale / scale / uiScale 在拖动时就写，其余（背景清晰度、
     * 轮播间隔）压根没有提交路径 —— 界面上的数字会动，值却没存下来。
     * 这里统一兜住，排除已经在别处提交过的那几个。
     */
    const range = event.target.closest('[data-setting-range]');
    if (range) {
      const key = range.dataset.settingRange;
      if (key && !['proactiveInterval', 'fontScale', 'scale', 'uiScale'].includes(key)) {
        setSwitch(key, range.value);
        refreshGeneral();
      }
      return;
    }
    const input = event.target.closest('[data-setting]');
    if (!input) {
      // 主动搭话间隔：拖动只是预览，松手才真正落盘。
      const interval = event.target.closest('[data-setting-range="proactiveInterval"]');
      if (interval) {
        applyProactiveInterval(interval.value, { refresh: true });
        return;
      }
      // 音频页的原生控件
      const dsd = event.target.closest('[data-audio-dsd]');
      if (dsd) { void selectAudioDsd(dsd.value); return; }
      const device = event.target.closest('[data-audio-devices]');
      if (device) { void selectAudioDevice(device.value); return; }
      const eqEnabled = event.target.closest('[data-audio-eq-enabled]');
      if (eqEnabled) {
        Storage.write('hifiEqEnabled', Boolean(eqEnabled.checked));
        // 刚打开开关时如果还没有任何波段，先给一条平直曲线。
        if (eqEnabled.checked && !activeBands().length) {
          Storage.write('hifiEqGraphic', GRAPHIC_FREQS.map(() => 0));
          renderEqPanels();
        }
        void applyEq();
        return;
      }
      const preamp = event.target.closest('[data-audio-eq-preamp]');
      if (preamp) {
        Storage.write('hifiEqPreamp', clampGain(preamp.value));
        void applyEq();
        return;
      }
      const bandRange = event.target.closest('[data-eq-band]');
      if (bandRange) { void applyEq(); return; }
      const paramField = event.target.closest('[data-param-field]');
      if (paramField) { commitParamField(paramField); return; }
      return;
    }
    const key = input.dataset.setting;
    if (key === 'wallpaper') { void setWallpaper(input.checked); return; }
    if (key === 'wallpaperMouse') { void setForwardMouse(input.checked); return; }
    if (key === 'wallpaperAutoStart') { void setAutoStart(input.checked); return; }
    if (key === 'fontScale') {
      const value = saveFontScale(input.value);
      adapter.apply?.('fontScale', value);
      refreshGeneral();
      return;
    }
    if (key === 'scale') {
      const value = Math.max(62, Math.min(180, Number(input.value) || 100));
      Storage.write('scale', value);
      adapter.apply?.('scale', value);
      refreshGeneral();
      return;
    }
    setSwitch(key, input.checked);
    if (key === 'hifiEnabled') {
      void applyHifiEnabled(input.checked);
      return;
    }
    refreshGeneral();
  });

  panel.addEventListener('input', (event) => {
    // 图形均衡器推子：拖动时立刻记下来，松手（change）再下发给引擎。
    const band = event.target.closest('[data-eq-band]');
    if (band) { setGraphicGain(Number(band.dataset.eqBand), band.value); return; }

    const input = event.target.closest('[data-setting-range]');
    if (!input) return;
    const key = input.dataset.settingRange;
    const output = panel.querySelector(`[data-setting-output="${key}"]`);
    if (output) output.textContent = formatRangeOutput(output, input.value);
    // 滑块旁边那个可填数字框跟着走，两边始终显示同一个值。
    const paired = panel.querySelector(`[data-setting-number="${key}"]`);
    if (paired) paired.value = String(input.value);
    if (key === 'proactiveInterval') {
      // 拖动时只更新数字，松手（change）才落盘并重排计时器，免得一直重设定时器。
      return;
    }
    if (key === 'fontScale') {
      const value = saveFontScale(input.value);
      adapter.apply?.('fontScale', value);
    } else if (key === 'scale') {
      const value = Math.max(62, Math.min(180, Number(input.value) || 100));
      Storage.write('scale', value);
      adapter.apply?.('scale', value);
    } else if (key === 'uiScale') {
      // 拖动即切手动：主进程按这个倍率重排所有窗口。停手才真正下发（防抖在主进程侧）。
      const value = normalizeUiScalePercent(input.value);
      Storage.write('uiScaleMode', normalizeUiScaleMode('manual'));
      Storage.write('uiScale', value);
      adapter.apply?.('uiScale', value);
    }
  });

  window.addEventListener('storage', (event) => {
    const key = event.key?.startsWith('anemone.') ? event.key.slice('anemone.'.length) : '';
    if (!key) return;
    if (key === 'voiceAvailableUs') {
      refreshGeneral();
      return;
    }
    if (key === 'voiceLang' || key === 'memoryLang' || key === 'wallpaperFps') {
      refreshGeneral();
      return;
    }
    // 主动搭话的开关和间隔在桌宠窗口里也能改，滑块要跟着走。
    if (key === 'petProactive') {
      refreshGeneral();
      return;
    }
    if (key in readValues()) refreshGeneral();
  });

  if (bridge) {
    bridge.onState?.((report) => applyWallpaperState(report || {}));
    void refreshWallpaper();
  }

  setTab(state.tab);
  refresh();

  return {
    refresh,
    setTab,
    get tab() { return state.tab; },
    destroy() { host.innerHTML = ''; },
  };
}

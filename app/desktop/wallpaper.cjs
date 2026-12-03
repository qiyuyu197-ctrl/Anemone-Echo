'use strict';

/**
 * 桌面壁纸模式（Windows）。
 *
 * 做法与 Wallpaper Engine / Folia 一致：把主窗口挂进桌面的壁纸层（WorkerW 或 Progman），
 * 由一个小 helper 进程（wallpaper-helper.cs，首次启用时用系统自带 csc 编译）完成
 * SetParent、铺满与鼠标转发；主进程只负责启停、看门狗与把鼠标事件注入渲染进程。
 *
 * helper 输出 JSONL（见 wallpaper-helper.cs 顶部注释）：
 *   attached / heartbeat / mousemove / mousedown / mouseup / mousewheel
 *   explorer-restarted / reasserted / detached / error
 *
 * 为什么鼠标要转发：窗口挂到壁纸层之后位于桌面图标下面，真实光标的位置由图标层接收，
 * Chromium 自己的 hover 状态会被不断重置，所以由 helper 用低级鼠标钩子读出物理像素坐标，
 * 主进程换算成 DIP 后用 webContents.sendInputEvent 注入——交互（点她说话、拖动画面）因此保留。
 */

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const HELPER_SOURCE = path.join(__dirname, 'wallpaper', 'wallpaper-helper.cs');
const CSC_CANDIDATES = [
  'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
  'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
];
const HEARTBEAT_TIMEOUT_MS = 15_000;
const ATTACH_RETRY_DELAY_MS = 2500;
const CRASH_LOOP_THRESHOLD = 3;
const DETACH_GRACE_MS = 4000;

function createWallpaperController({
  app,
  screen,
  getWindow,          // () => BrowserWindow | null
  getStore,           // () => { get(key, fallback), set(key, value) }
  helperDir,          // 编译产物与日志的目录（app.getPath('userData')/tools/wallpaper）
  log = console,
} = {}) {
  let helper = null;
  let attached = false;
  let mode = '';
  let lastError = '';
  let heartbeatTimer = null;
  let lastEventAt = 0;
  let failures = 0;
  let degraded = false;
  let reattachTimer = null;
  let helperPath = '';
  /** 等 helper 回 hit 的回调队列（FIFO，和 ssh 的 stdin 顺序一致）。 */
  const hitQueue = [];
  /** 等 helper 回 cover 的回调队列。 */
  const coverQueue = [];

  const store = () => (typeof getStore === 'function' ? getStore() : { get: () => undefined, set: () => {} });

  function enabled() {
    return store().get('wallpaper_mode', false) === true;
  }

  function forwardMouse() {
    return store().get('wallpaper_forward_mouse', true) !== false;
  }

  /** 用系统自带的 csc 编译 helper（只编译一次，产物留在数据目录）。 */
  function ensureHelper() {
    if (helperPath && fs.existsSync(helperPath)) return helperPath;
    if (!fs.existsSync(HELPER_SOURCE)) throw new Error(`缺少 helper 源码：${HELPER_SOURCE}`);
    fs.mkdirSync(helperDir, { recursive: true });
    const target = path.join(helperDir, 'AnemoneWallpaperHelper.exe');
    if (fs.existsSync(target) && fs.statSync(target).mtimeMs >= fs.statSync(HELPER_SOURCE).mtimeMs) {
      helperPath = target;
      return helperPath;
    }
    const csc = CSC_CANDIDATES.find((candidate) => fs.existsSync(candidate));
    if (!csc) throw new Error('这台机器上没有 .NET Framework 的 csc.exe，无法编译壁纸 helper');
    const result = spawnSync(csc, [
      '/nologo', '/target:exe', '/platform:anycpu', '/optimize+',
      '/out:' + target, HELPER_SOURCE,
    ], { windowsHide: true, encoding: 'utf8' });
    if (result.status !== 0 || !fs.existsSync(target)) {
      throw new Error(`编译壁纸 helper 失败：${(result.stderr || result.stdout || '').slice(-400)}`);
    }
    helperPath = target;
    return helperPath;
  }

  function report() {
    return {
      enabled: enabled(),
      attached,
      mode,
      forwardMouse: forwardMouse(),
      error: lastError,
      degraded,
      helper: Boolean(helper),
    };
  }

  /**
   * 问 helper「光标现在是不是在桌面上」（桌面上 = explorer 的图标层 / 壁纸窗口 / helper 自己）。
   * 右上角面板用它来决定要不要浮出来——盖在别的应用窗口上时不该弹。
   * helper 没在跑时返回 null（调用方按"不知道"处理）。
   */
  /** 问 helper「壁纸窗口现在还能看见吗」（取样点是否被别的窗口盖住）。 */
  function probeCover(timeout = 1200) {
    return new Promise((resolve) => {
      if (!helper || !attached) { resolve(null); return; }
      const done = (event) => resolve(event && typeof event.visible === 'boolean' ? event : null);
      coverQueue.push(done);
      try {
        helper.stdin.write('cover\n');
      } catch {
        const index = coverQueue.indexOf(done);
        if (index >= 0) coverQueue.splice(index, 1);
        resolve(null);
        return;
      }
      setTimeout(() => {
        const index = coverQueue.indexOf(done);
        if (index >= 0) {
          coverQueue.splice(index, 1);
          resolve(null);
        }
      }, timeout).unref?.();
    });
  }

  function probeCursor(timeout = 1200) {
    return new Promise((resolve) => {
      if (!helper) { resolve(null); return; }
      const done = (event) => resolve(event && typeof event.desktop === 'boolean' ? event : null);
      hitQueue.push(done);
      try {
        helper.stdin.write('hit\n');
      } catch {
        const index = hitQueue.indexOf(done);
        if (index >= 0) hitQueue.splice(index, 1);
        resolve(null);
        return;
      }
      setTimeout(() => {
        const index = hitQueue.indexOf(done);
        if (index >= 0) {
          hitQueue.splice(index, 1);
          resolve(null);
        }
      }, timeout).unref?.();
    });
  }

  function hwndOf(window) {
    if (!window || window.isDestroyed()) return 0;
    // Electron 的 getNativeWindowHandle() 返回小端序句柄缓冲。
    const buffer = window.getNativeWindowHandle();
    if (buffer.length === 8) return Number(buffer.readBigUInt64LE(0));
    return buffer.readUInt32LE(0);
  }

  function broadcast(channel, payload) {
    const window = getWindow();
    if (window && !window.isDestroyed()) {
      try { window.webContents.send(channel, payload); } catch { /* 窗口正在销毁 */ }
    }
    app.emit('wallpaper:state', report());
  }

  /**
   * 物理像素 → 页面坐标。
   *
   * 主进程用 `force-device-scale-factor=1` 启动 Chromium，所以页面 CSS 像素 = 屏幕物理像素；
   * 不能再用 `screen.screenToDipPoint`（它按系统 125% 再除一次，落点会缩到屏幕中部）。
   */
  function injectMouse(event) {
    const window = getWindow();
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return;
    // getContentBounds() 是 DIP（125% 缩放下 1920 会显示成 1536），页面 CSS 却是 1920，
    // 所以窗口原点与尺寸都要乘回 scaleFactor，否则右上角的坐标会被当成越界丢掉。
    let scale = 1;
    try {
      const display = screen.getDisplayMatching(window.getBounds());
      scale = display?.scaleFactor || 1;
    } catch { scale = 1; }
    const bounds = window.getContentBounds();
    const originX = Math.round(bounds.x * scale);
    const originY = Math.round(bounds.y * scale);
    const width = Math.round(bounds.width * scale);
    const height = Math.round(bounds.height * scale);
    const x = Math.round(event.x - originX);
    const y = Math.round(event.y - originY);
    if (x < 0 || y < 0 || x > width || y > height) return;
    const type = event.event === 'mousedown' ? 'mouseDown'
      : event.event === 'mouseup' ? 'mouseUp'
        : event.event === 'mousewheel' ? 'mouseWheel' : 'mouseMove';
    try {
      window.webContents.sendInputEvent({
        type,
        x,
        y,
        ...(event.button === 'right' ? { button: 'right' } : type === 'mouseMove' ? {} : { button: 'left' }),
        // Electron 的 mouseWheel deltaY 与 DOM 相反（正 = 向上滚），所以这里跟
        // Windows 的 WM_MOUSEWHEEL（向前为正）保持同一符号，页面上才是"向上滚就向上"。
        ...(type === 'mouseWheel' ? { deltaY: Math.sign(event.delta || 0) * 120 } : {}),
        ...(type === 'mouseDown' || type === 'mouseUp' ? { clickCount: 1 } : {}),
      });
    } catch { /* 注入失败不影响壁纸本身 */ }
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function startHeartbeat() {
    stopHeartbeat();
    heartbeatTimer = setInterval(() => {
      if (!helper) return;
      if (Date.now() - lastEventAt > HEARTBEAT_TIMEOUT_MS) {
        log.warn('[wallpaper] helper 心跳超时，重启');
        killHelper();
        scheduleReattach();
      }
    }, 5000);
    heartbeatTimer.unref?.();
  }

  function killHelper() {
    if (!helper) return;
    const child = helper;
    helper = null;
    attached = false;
    stopHeartbeat();
    try { child.kill(); } catch { /* 已经退出 */ }
  }

  function scheduleReattach() {
    if (degraded || reattachTimer || !enabled()) return;
    reattachTimer = setTimeout(() => {
      reattachTimer = null;
      attach();
    }, ATTACH_RETRY_DELAY_MS);
    reattachTimer.unref?.();
  }

  function noteFailure() {
    failures += 1;
    if (failures >= CRASH_LOOP_THRESHOLD) {
      degraded = true;
      lastError = '壁纸模式连续失败，已自动关闭';
      store().set('wallpaper_mode', false);
      broadcast('wallpaper:state', report());
      log.error('[wallpaper] 连续失败，关闭壁纸模式');
      return true;
    }
    return false;
  }

  function handleLine(line) {
    if (!line.trim()) return;
    lastEventAt = Date.now();
    let event;
    try { event = JSON.parse(line); } catch { return; }
    switch (event.event) {
      case 'attached':
        attached = true;
        mode = event.mode || 'classic';
        lastError = '';
        failures = 0;
        broadcast('wallpaper:state', report());
        break;
      case 'reasserted':
        attached = true;
        broadcast('wallpaper:state', report());
        break;
      case 'detached':
        attached = false;
        broadcast('wallpaper:state', report());
        break;
      case 'explorer-restarted':
        break;
      case 'hit': {
        const pending = hitQueue.shift();
        if (pending) pending(event);
        break;
      }
      case 'cover': {
        const pending = coverQueue.shift();
        if (pending) pending(event);
        break;
      }
      case 'mousemove':
      case 'mousedown':
      case 'mouseup':
      case 'mousewheel':
        if (attached) injectMouse(event);
        break;
      case 'error':
        lastError = event.message || 'helper 报错';
        if (event.message === 'window-destroyed') {
          killHelper();
          attached = false;
        } else if (!attached) {
          killHelper();
          if (!noteFailure()) scheduleReattach();
        }
        broadcast('wallpaper:state', report());
        break;
      default:
        break;
    }
  }

  function attach() {
    if (!enabled()) return { ok: false, error: '壁纸模式没有打开' };
    if (helper) return { ok: true, already: true, ...report() };
    const window = getWindow();
    if (!window || window.isDestroyed()) return { ok: false, error: '主窗口还没准备好' };
    let exe;
    try {
      exe = ensureHelper();
    } catch (error) {
      lastError = String(error.message || error);
      degraded = true;
      store().set('wallpaper_mode', false);
      broadcast('wallpaper:state', report());
      return { ok: false, error: lastError };
    }
    const hwnd = hwndOf(window);
    if (!hwnd) return { ok: false, error: '拿不到窗口句柄' };
    const args = ['attach', '--hwnd', String(hwnd), '--zguard'];
    if (forwardMouse()) args.push('--forward-mouse');
    lastEventAt = Date.now();
    try {
      helper = spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      lastError = String(error.message || error);
      return { ok: false, error: lastError };
    }
    let buffered = '';
    helper.stdout.on('data', (chunk) => {
      buffered += chunk.toString();
      let index = buffered.indexOf('\n');
      while (index !== -1) {
        const line = buffered.slice(0, index);
        buffered = buffered.slice(index + 1);
        handleLine(line);
        index = buffered.indexOf('\n');
      }
    });
    helper.stderr.on('data', (chunk) => log.warn('[wallpaper] helper stderr:', chunk.toString().trim()));
    helper.on('error', (error) => {
      lastError = String(error.message || error);
      helper = null;
      attached = false;
      broadcast('wallpaper:state', report());
    });
    helper.on('exit', (code) => {
      helper = null;
      attached = false;
      stopHeartbeat();
      broadcast('wallpaper:state', report());
      if (!enabled() || degraded) return;
      log.warn(`[wallpaper] helper 退出（code ${code}）`);
      if (!noteFailure()) scheduleReattach();
    });
    startHeartbeat();
    return { ok: true, starting: true, ...report() };
  }

  function detach() {
    const child = helper;
    helper = null;
    attached = false;
    stopHeartbeat();
    if (reattachTimer) {
      clearTimeout(reattachTimer);
      reattachTimer = null;
    }
    if (child) {
      try { child.stdin.write('detach\n'); } catch { /* 管道已关 */ }
      setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } }, DETACH_GRACE_MS).unref?.();
    }
    broadcast('wallpaper:state', report());
    return { ok: true, ...report() };
  }

  /** 用户开关：写偏好并立即生效（attach/detach 是运行时操作，不用重启）。 */
  function setEnabled(value, options = {}) {
    const next = Boolean(value);
    store().set('wallpaper_mode', next);
    if (next) {
      degraded = false;
      failures = 0;
      if (options.forwardMouse !== undefined) store().set('wallpaper_forward_mouse', Boolean(options.forwardMouse));
      const result = attach();
      broadcast('wallpaper:state', report());
      return result;
    }
    const result = detach();
    return result;
  }

  function setForwardMouse(value) {
    store().set('wallpaper_forward_mouse', Boolean(value));
    if (helper) {
      // helper 的参数只在启动时读，所以要重挂一次。
      detach();
      setTimeout(() => { if (enabled()) attach(); }, 600).unref?.();
    }
    broadcast('wallpaper:state', report());
    return report();
  }

  function dispose() {
    stopHeartbeat();
    if (reattachTimer) {
      clearTimeout(reattachTimer);
      reattachTimer = null;
    }
    killHelper();
  }

  return {
    report,
    attach,
    detach,
    setEnabled,
    setForwardMouse,
    dispose,
    probeCursor,
    probeCover,
    isAttached: () => attached,
    isEnabled: enabled,
  };
}

module.exports = { createWallpaperController };
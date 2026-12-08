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
 * 状态机：
 *   off → attaching → on → detaching → off（失败时 degraded）
 * `desired` 表示用户意图，`attached` 表示 helper 已经真正挂上。
 * 所有入口只调用 setEnabled()，由同一条队列串行执行；退出必须等 helper 的 detached，
 * 不能在 SetParent 还没恢复时就把窗口 show/maximize——那正是"主窗口和壁纸都不出现"的根因。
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
const ATTACH_TIMEOUT_MS = 6000;
const DETACH_TIMEOUT_MS = 1600;
const TRANSITION_TIMEOUT_MS = 9000;

function createWallpaperController({
  app,
  screen,
  getWindow,          // () => BrowserWindow | null
  getStore,           // () => { get(key, fallback), set(key, value) }
  helperDir,          // 编译产物与日志的目录（app.getPath('userData')/tools/wallpaper）
  getUiScale = () => 100, // () => 界面缩放百分比（页面缩放 = 倍率 / 100）
  // 壁纸只占一块屏幕：返回该屏幕的物理像素矩形（虚拟桌面坐标），没有就铺满桌面层。
  getTargetRect = () => null,
  log = console,
} = {}) {
  let helper = null;
  let helperToken = 0;
  let attached = false;
  let parented = false;
  let phase = 'off';
  let desired = false;
  let mode = '';
  let lastError = '';
  let heartbeatTimer = null;
  let lastEventAt = 0;
  let failures = 0;
  let degraded = false;
  let reattachTimer = null;
  let helperPath = '';
  let intent = null;
  let pumping = false;
  /** 等 helper 回 hit 的回调队列（FIFO，和 ssh 的 stdin 顺序一致）。 */
  const hitQueue = [];
  /** 等 helper 回 cover 的回调队列。 */
  const coverQueue = [];
  /** 等 helper 回 foreground 的回调队列。 */
  const foregroundQueue = [];
  const attachWaiters = new Set();
  const detachWaiters = new Set();
  const transitionWaiters = new Set();

  const store = () => (typeof getStore === 'function' ? getStore() : { get: () => undefined, set: () => {} });

  function enabled() {
    return store().get('wallpaper_mode', false) === true;
  }

  function forwardMouse() {
    return store().get('wallpaper_forward_mouse', true) !== false;
  }

  desired = enabled();

  /** 主进程给的"这次壁纸占哪块屏"，做一次规范化：没有/非法就返回 null。 */
  function readTargetRect() {
    let rect = null;
    try { rect = getTargetRect?.(); } catch { rect = null; }
    if (!rect) return null;
    const x = Math.round(Number(rect.x));
    const y = Math.round(Number(rect.y));
    const width = Math.round(Number(rect.width));
    const height = Math.round(Number(rect.height));
    if (![x, y, width, height].every((value) => Number.isFinite(value))) return null;
    if (width <= 0 || height <= 0) return null;
    return { x, y, width, height };
  }

  /**
   * 换屏幕 / 改分辨率后调用：把新的目标矩形交给 helper，就地重摆窗口。
   * 没有 helper（还没挂上）就只记下来，下次 attach 时带过去。
   */
  function setTargetRect() {
    const rect = readTargetRect();
    if (!rect || !helper || !attached) return rect;
    try {
      helper.stdin.write(`rect ${rect.x} ${rect.y} ${rect.width} ${rect.height}\n`);
    } catch { /* 管道已关，等下一次重挂 */ }
    return rect;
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
      desired,
      enabled: desired,
      phase,
      attached,
      mode,
      forwardMouse: forwardMouse(),
      error: lastError,
      degraded,
      helper: Boolean(helper),
      // 当前占的是哪块屏（物理像素）：多屏排查时一眼就能看出有没有占到别的屏幕上。
      rect: readTargetRect(),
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

  /**
   * Ask the helper what window is currently in the foreground. The presentation
   * guard uses `covering` to tell whether the wallpaper is actually being looked at.
   * Returns null when the helper is not attached (caller treats it as "unknown").
   */
  function probeForeground(timeout = 1200) {
    return new Promise((resolve) => {
      if (!helper || !attached) { resolve(null); return; }
      const done = (event) => resolve(event && typeof event.covering === 'boolean' ? event : null);
      foregroundQueue.push(done);
      try {
        helper.stdin.write('foreground\n');
      } catch {
        const index = foregroundQueue.indexOf(done);
        if (index >= 0) foregroundQueue.splice(index, 1);
        resolve(null);
        return;
      }
      setTimeout(() => {
        const index = foregroundQueue.indexOf(done);
        if (index >= 0) {
          foregroundQueue.splice(index, 1);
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

  function settleTransitionWaiters() {
    for (const waiter of [...transitionWaiters]) {
      const done = phase === 'degraded'
        || (waiter.target === true && phase === 'on')
        || (waiter.target === false && phase === 'off');
      if (!done) continue;
      transitionWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(report());
    }
  }

  function settleAttachWaiters(ok) {
    for (const waiter of [...attachWaiters]) {
      attachWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(ok);
    }
  }

  function settleDetachWaiters(ok) {
    for (const waiter of [...detachWaiters]) {
      detachWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(ok);
    }
  }

  function waitAttached(timeout) {
    return new Promise((resolve) => {
      const waiter = { resolve, timer: 0 };
      waiter.timer = setTimeout(() => {
        attachWaiters.delete(waiter);
        resolve(false);
      }, timeout);
      attachWaiters.add(waiter);
    });
  }

  function waitDetached(timeout) {
    return new Promise((resolve) => {
      const waiter = { resolve, timer: 0 };
      waiter.timer = setTimeout(() => {
        detachWaiters.delete(waiter);
        resolve(false);
      }, timeout);
      detachWaiters.add(waiter);
    });
  }

  /**
   * 物理像素 → 页面坐标。
   *
   * 主进程用 `force-device-scale-factor=1` 启动 Chromium，所以页面 CSS 像素 = 屏幕物理像素；
   * 不能再用 `screen.screenToDipPoint`（它按系统 125% 再除一次，落点会缩到屏幕中部）。
   *
   * 界面缩放（设置里的「界面缩放」）会改 Chromium 的页面缩放，此时页面的 CSS 视口
   * 比窗口小：sendInputEvent 的 x/y 是**页面坐标**，所以要再除一次倍率，
   * 否则放大后点击会落在偏右下、越界的地方（实测 150% 时 (200,150) 会变成 (133,100)）。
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
    let zoom = 1;
    try {
      const percent = Number(typeof getUiScale === 'function' ? getUiScale() : getUiScale);
      if (Number.isFinite(percent) && percent > 0) zoom = Math.min(2.5, Math.max(0.6, percent / 100));
    } catch { zoom = 1; }
    const bounds = window.getContentBounds();
    const originX = Math.round(bounds.x * scale);
    const originY = Math.round(bounds.y * scale);
    const width = Math.round((bounds.width * scale) / zoom);
    const height = Math.round((bounds.height * scale) / zoom);
    const x = Math.round((event.x - originX) / zoom);
    const y = Math.round((event.y - originY) / zoom);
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
        if (desired) {
          if (!noteFailure()) scheduleReattach();
        } else {
          phase = 'off';
          broadcast('wallpaper:state', report());
        }
      }
    }, 5000);
    heartbeatTimer.unref?.();
  }

  function killHelper() {
    helperToken += 1;
    const child = helper;
    helper = null;
    attached = false;
    stopHeartbeat();
    if (child) {
      try { child.kill(); } catch { /* 已经退出 */ }
    }
  }

  function scheduleReattach() {
    if (degraded || reattachTimer || !desired) return;
    reattachTimer = setTimeout(() => {
      reattachTimer = null;
      if (!desired || degraded || phase === 'detaching' || phase === 'off') return;
      intent = true;
      void pump();
    }, ATTACH_RETRY_DELAY_MS);
    reattachTimer.unref?.();
  }

  function noteFailure() {
    failures += 1;
    if (failures >= CRASH_LOOP_THRESHOLD) {
      degraded = true;
      lastError = '壁纸模式连续失败，已自动关闭';
      desired = false;
      store().set('wallpaper_mode', false);
      phase = 'degraded';
      broadcast('wallpaper:state', report());
      settleTransitionWaiters();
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
        parented = true;
        mode = event.mode || 'classic';
        lastError = '';
        failures = 0;
        settleAttachWaiters(true);
        broadcast('wallpaper:state', report());
        break;
      case 'reasserted':
        attached = true;
        parented = true;
        broadcast('wallpaper:state', report());
        break;
      case 'detached':
        attached = false;
        parented = false;
        settleDetachWaiters(true);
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
      case 'foreground': {
        const pending = foregroundQueue.shift();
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
          phase = 'off';
          settleAttachWaiters(false);
          settleDetachWaiters(false);
        } else if (!attached) {
          killHelper();
          settleAttachWaiters(false);
          if (desired && !noteFailure()) scheduleReattach();
        }
        broadcast('wallpaper:state', report());
        break;
      default:
        break;
    }
  }

  function spawnHelper(exe) {
    const window = getWindow();
    if (!window || window.isDestroyed()) {
      lastError = '主窗口还没准备好';
      return false;
    }
    const hwnd = hwndOf(window);
    if (!hwnd) {
      lastError = '拿不到窗口句柄';
      return false;
    }
    const args = ['attach', '--hwnd', String(hwnd), '--zguard'];
    // 多显示器：桌面层横跨所有屏幕，必须告诉 helper 只占哪一块，
    // 否则界面会被摊成"两块屏宽"的画布，人物正好卡在接缝上。
    const target = readTargetRect();
    if (target) args.push('--rect', String(target.x), String(target.y), String(target.width), String(target.height));
    if (forwardMouse()) args.push('--forward-mouse');
    let child;
    try {
      child = spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      lastError = String(error.message || error);
      return false;
    }
    helper = child;
    const token = ++helperToken;
    lastEventAt = Date.now();
    let buffered = '';
    child.stdout.on('data', (chunk) => {
      if (token !== helperToken) return;
      buffered += chunk.toString();
      let index = buffered.indexOf('\n');
      while (index !== -1) {
        const line = buffered.slice(0, index);
        buffered = buffered.slice(index + 1);
        handleLine(line);
        index = buffered.indexOf('\n');
      }
    });
    child.stderr.on('data', (chunk) => log.warn('[wallpaper] helper stderr:', chunk.toString().trim()));
    child.on('error', (error) => {
      if (token !== helperToken) return;
      lastError = String(error.message || error);
      helper = null;
      attached = false;
      settleAttachWaiters(false);
      settleDetachWaiters(false);
      broadcast('wallpaper:state', report());
      if (desired && phase !== 'detaching' && !noteFailure()) scheduleReattach();
    });
    child.on('exit', (code) => {
      if (token !== helperToken) return;
      helper = null;
      attached = false;
      stopHeartbeat();
      settleAttachWaiters(false);
      settleDetachWaiters(false);
      broadcast('wallpaper:state', report());
      if (!desired || degraded || phase === 'detaching' || phase === 'off') return;
      log.warn(`[wallpaper] helper 退出（code ${code}）`);
      if (!noteFailure()) scheduleReattach();
    });
    startHeartbeat();
    return true;
  }

  async function runDetachHelper(hwnd, timeout) {
    if (!hwnd) return false;
    let exe;
    try { exe = ensureHelper(); } catch { return false; }
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(exe, ['detach', '--hwnd', String(hwnd)], { stdio: 'ignore', windowsHide: true });
      } catch {
        resolve(false);
        return;
      }
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* 已经退出 */ }
        resolve(false);
      }, timeout);
      child.on('error', () => { clearTimeout(timer); resolve(false); });
      child.on('exit', (code) => { clearTimeout(timer); resolve(code === 0); });
    });
  }

  async function transitionOn() {
    if (helper && attached) {
      phase = 'on';
      broadcast('wallpaper:state', report());
      return;
    }
    if (helper) killHelper();
    phase = 'attaching';
    broadcast('wallpaper:state', report());
    let exe;
    try {
      exe = ensureHelper();
    } catch (error) {
      lastError = String(error.message || error);
      if (!noteFailure()) scheduleReattach();
      broadcast('wallpaper:state', report());
      return;
    }
    if (!spawnHelper(exe)) {
      if (!noteFailure()) scheduleReattach();
      broadcast('wallpaper:state', report());
      return;
    }
    const ok = await waitAttached(ATTACH_TIMEOUT_MS);
    if (!ok) {
      killHelper();
      lastError = lastError || '壁纸 helper 没有响应';
      if (!noteFailure()) scheduleReattach();
      broadcast('wallpaper:state', report());
      return;
    }
    failures = 0;
    lastError = '';
    phase = 'on';
    broadcast('wallpaper:state', report());
  }

  async function transitionOff() {
    if (!helper && !parented) {
      phase = 'off';
      broadcast('wallpaper:state', report());
      return;
    }
    phase = 'detaching';
    broadcast('wallpaper:state', report());
    const hwnd = hwndOf(getWindow());
    let ok = false;
    if (helper) {
      const pending = waitDetached(DETACH_TIMEOUT_MS);
      try { helper.stdin.write('detach\n'); } catch { /* 管道已关 */ }
      ok = await pending;
    }
    if (!ok) {
      killHelper();
      lastError = '壁纸 helper 没有确认退出，尝试直接恢复窗口';
      ok = await runDetachHelper(hwnd, 3000);
    }
    if (ok) {
      parented = false;
      lastError = '';
    } else if (!lastError) {
      lastError = '窗口没能从壁纸层退出';
    }
    attached = false;
    phase = 'off';
    broadcast('wallpaper:state', report());
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (intent !== null) {
        const target = intent;
        intent = null;
        if (target) await transitionOn();
        else await transitionOff();
        settleTransitionWaiters();
      }
    } finally {
      pumping = false;
      settleTransitionWaiters();
    }
  }

  /**
   * 用户开关：写偏好并串行执行状态过渡。
   * 返回的 Promise 在到达目标终态（或 degraded / 超时）后 resolve。
   */
  function setEnabled(value) {
    const next = Boolean(value);
    desired = next;
    store().set('wallpaper_mode', next);
    if (next) {
      degraded = false;
      failures = 0;
      lastError = '';
    }
    intent = next;
    broadcast('wallpaper:state', report());
    const promise = new Promise((resolve) => {
      const waiter = { target: next, resolve, timer: 0 };
      waiter.timer = setTimeout(() => {
        if (!transitionWaiters.has(waiter)) return;
        transitionWaiters.delete(waiter);
        resolve({ ...report(), error: lastError || '切换超时' });
      }, TRANSITION_TIMEOUT_MS);
      transitionWaiters.add(waiter);
    });
    void pump();
    return promise;
  }

  function setForwardMouse(value) {
    store().set('wallpaper_forward_mouse', Boolean(value));
    // helper 常驻钩子，切换时只改标志位，不必重挂窗口。
    if (helper) {
      try { helper.stdin.write(`forward ${value ? 1 : 0}\n`); } catch { /* 管道已关 */ }
    }
    broadcast('wallpaper:state', report());
    return report();
  }

  /**
   * 重新挂一次壁纸，但不碰用户意图（不改 desired、不写 wallpaper_mode）。
   * 换屏 / 改缩放 / 唤醒之后 WorkerW 可能已经是新的一层，旧父窗口还在但不出帧，
   * 表现就是整片白。这里重开 helper 重新 SetParent，状态机走 attaching → on。
   */
  async function reattach() {
    if (!desired) return report();
    if (phase === 'attaching' || phase === 'detaching') return report();
    if (!helper && !attached) return report();
    killHelper();
    attached = false;
    parented = false;
    phase = 'attaching';
    broadcast('wallpaper:state', report());
    try {
      await transitionOn();
    } catch (error) {
      lastError = String(error?.message || error);
    }
    return report();
  }

  function dispose() {
    stopHeartbeat();
    if (reattachTimer) {
      clearTimeout(reattachTimer);
      reattachTimer = null;
    }
    intent = null;
    killHelper();
    settleAttachWaiters(false);
    settleDetachWaiters(false);
  }

  return {
    report,
    attach: () => setEnabled(true),
    detach: () => setEnabled(false),
    setEnabled,
    setForwardMouse,
    setTargetRect,
    reattach,
    dispose,
    probeCursor,
    probeCover,
    probeForeground,
    isAttached: () => attached,
    isEnabled: enabled,
    phase: () => phase,
    desired: () => desired,
  };
}

module.exports = { createWallpaperController };


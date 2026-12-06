'use strict';

/**
 * 全局快捷键。
 *
 * Windows 的 RegisterHotKey 是系统级独占：同一个组合只有一个进程能拿到，
 * 注册失败（被别的软件占用）时 globalShortcut.register 返回 false。
 * 事件只会送到注册成功的那个进程，不存在"两个应用同时收到"。
 *
 * 默认：Ctrl+Alt+P 播放/暂停，Ctrl+Alt+↑/↓ 音量 ±5。
 * Ctrl+Alt+↑/↓ 可能被 Intel 显卡驱动的旋转快捷键占用，失败时设置窗会亮红。
 */

const { globalShortcut } = require('electron');

const DEFAULT_BINDINGS = Object.freeze({
  toggle: 'CommandOrControl+Alt+P',
  prev: 'CommandOrControl+Alt+Left',
  next: 'CommandOrControl+Alt+Right',
  volumeUp: 'CommandOrControl+Alt+Up',
  volumeDown: 'CommandOrControl+Alt+Down',
});

const ACTION_LABELS = Object.freeze({
  toggle: '播放 / 暂停',
  prev: '上一首',
  next: '下一首',
  volumeUp: '音量 +5%',
  volumeDown: '音量 -5%',
});

/** 内部 action 名 → 渲染进程命令名。 */
const COMMANDS = Object.freeze({
  toggle: 'toggle',
  prev: 'prev',
  next: 'next',
  volumeUp: 'volume-up',
  volumeDown: 'volume-down',
});

function createShortcutManager({ send, log = console } = {}) {
  let bindings = { ...DEFAULT_BINDINGS };
  let status = {};

  function registerAll() {
    globalShortcut.unregisterAll();
    status = {};
    for (const [action, accelerator] of Object.entries(bindings)) {
      let ok = false;
      let error = '';
      try {
        ok = globalShortcut.register(accelerator, () => {
          if (typeof send === 'function') send(COMMANDS[action] || action);
        });
      } catch (caught) {
        error = String(caught?.message || caught);
      }
      status[action] = { accelerator, ok };
      if (!ok) {
        if (error) status[action].error = error;
        log.warn(`[shortcuts] ${accelerator} 注册失败${error ? `：${error}` : '（可能被其它软件占用）'}`);
      }
    }
    return report();
  }

  function report() {
    return {
      bindings: { ...bindings },
      status: Object.fromEntries(Object.entries(status).map(([action, value]) => [
        action,
        { ...value, label: ACTION_LABELS[action] || action },
      ])),
      ready: Object.values(status).every((value) => value.ok),
    };
  }

  function dispose() {
    try { globalShortcut.unregisterAll(); } catch { /* 正在退出 */ }
  }

  return { registerAll, report, dispose };
}

module.exports = { createShortcutManager, DEFAULT_BINDINGS, ACTION_LABELS };

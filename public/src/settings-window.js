import { Storage } from './util.js';
import { mountSettingsPanel } from './settings-panel.js';

const $ = (selector) => document.querySelector(selector);
let statusTimer = 0;

function setStatus(text, error = false) {
  const node = $('#settingsStatus');
  if (!node) return;
  node.textContent = text;
  node.classList.toggle('is-error', error);
  clearTimeout(statusTimer);
  if (text) {
    statusTimer = setTimeout(() => {
      node.textContent = '';
      node.classList.remove('is-error');
    }, 3600);
  }
}

function bindShell() {
  $('#btnSettingsClose')?.addEventListener('click', () => {
    window.anemone?.settings?.close?.();
  });
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') window.anemone?.settings?.close?.();
  });
}

function init() {
  bindShell();
  const host = $('#settingsPanelHost');
  if (!host) return;
  mountSettingsPanel(host, {
    surface: 'standalone',
    toast: (text) => setStatus(text),
    voiceAvailableUs: () => Storage.read('voiceAvailableUs', false) === true,
    version: () => window.anemone?.app?.version?.() || '',
    action: (name) => {
      window.anemone?.settings?.action?.(name);
      window.anemone?.settings?.close?.();
    },
  });
}

void init();

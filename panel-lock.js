'use strict';
// Chrome may omit sender.documentId for its native side panel.
const panelSessionId = crypto.randomUUID();
(() => {
const captureButton = document.getElementById('capture-btn');
const captureStatus = document.getElementById('capture-status');
const settingsButton = document.getElementById('capture-settings-btn');
const settingsDialog = document.getElementById('capture-settings-dialog');
const settingsClose = document.getElementById('capture-settings-close');
const form = document.getElementById('capture-settings-form');
const passwordInput = document.getElementById('panel-password');
const unlockButton = document.getElementById('panel-unlock-submit');
const status = document.getElementById('panel-lock-status');
let checking = false, capturing = false, unlocked = false;
const unlockMessages = new Map([
  ['pin', 'No válido.'],
  ['context', 'No se pudo abrir la aplicación.'],
  ['verification', 'No se pudo abrir la aplicación.'],
  ['session', 'No se pudo abrir la aplicación.'],
]);
const connectionError = 'No se pudo abrir la aplicación.';

settingsButton.addEventListener('click', () => {
  passwordInput.value = '';
  status.textContent = '';
  settingsDialog.showModal();
  passwordInput.focus();
});
settingsClose.addEventListener('click', () => settingsDialog.close());
settingsDialog.addEventListener('click', event => {
  if (event.target === settingsDialog) settingsDialog.close();
});

captureButton.addEventListener('click', async () => {
  if (capturing) return;
  capturing = true;
  captureButton.disabled = true;
  captureStatus.textContent = 'Capturando…';
  try {
    const [tab] = await chrome.tabs.query({active:true, lastFocusedWindow:true});
    if (!tab?.windowId) throw new Error('No hay una pestaña activa.');
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {format:'png'});
    const filename = `captura-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
    await chrome.downloads.download({url:dataUrl, filename});
    captureStatus.textContent = 'Captura guardada.';
  } catch {
    captureStatus.textContent = 'No se pudo capturar esta pestaña.';
  } finally {
    capturing = false;
    captureButton.disabled = false;
  }
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (checking || !passwordInput.value) return;
  checking = true;
  unlockButton.disabled = true;
  status.textContent = '';
  const password = passwordInput.value;
  passwordInput.value = '';
  let result;
  try {
    result = await chrome.runtime.sendMessage({type:'UNLOCK_PANEL', panelSessionId, password});
  } catch {
    // An invalidated extension context cannot reach its worker.
  }
  if (result?.ok !== true) {
    status.textContent = unlockMessages.get(result?.unlockError) ?? connectionError;
    checking = false;
    unlockButton.disabled = false;
    passwordInput.focus();
    return;
  }
  unlocked = true;
  settingsDialog.close();
  const content = document.getElementById('panel-content').content;
  document.body.replaceChildren(content);
  document.title = 'Verosec';
  const script = document.createElement('script');
  script.src = chrome.runtime.getURL('sidepanel.js');
  script.onerror = () => location.reload();
  document.body.append(script);
});
window.addEventListener('pagehide', () => {
  if (unlocked) chrome.runtime.sendMessage({type:'LOCK_PANEL', panelSessionId}).catch(() => {});
});
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
})();

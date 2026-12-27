'use strict';
// Chrome may omit sender.documentId for its native side panel.
const panelSessionId = crypto.randomUUID();
const form = document.getElementById('panel-unlock');
const passwordInput = document.getElementById('panel-password');
const unlockButton = document.getElementById('panel-unlock-submit');
const status = document.getElementById('panel-lock-status');
let checking = false, unlocked = false;
const unlockMessages = new Map([
  ['pin', 'Contraseña incorrecta.'],
  ['context', 'Chrome no reconoció este panel. Ciérralo y vuelve a abrirlo (P1).'],
  ['verification', 'Chrome no pudo verificar la contraseña. Recarga la extensión (P2).'],
  ['session', 'No se pudo guardar el acceso. Cierra y vuelve a abrir Chrome (P3).'],
]);
const connectionError = 'No hay comunicación con la extensión. Cierra y vuelve a abrir el panel (P4).';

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

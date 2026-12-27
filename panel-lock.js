'use strict';
const form = document.getElementById('panel-unlock');
const passwordInput = document.getElementById('panel-password');
const unlockButton = document.getElementById('panel-unlock-submit');
const status = document.getElementById('panel-lock-status');
let checking = false, unlocked = false;

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (checking || !passwordInput.value) return;
  checking = true;
  unlockButton.disabled = true;
  status.textContent = '';
  const password = passwordInput.value;
  passwordInput.value = '';
  try {
    const result = await chrome.runtime.sendMessage({type:'UNLOCK_PANEL', password});
    if (result?.ok !== true) {
      status.textContent = result?.error === 'Contraseña incorrecta.' ? result.error : 'No se pudo desbloquear el panel.';
      checking = false;
      unlockButton.disabled = false;
      passwordInput.focus();
      return;
    }
    unlocked = true;
    const content = document.getElementById('panel-content').content.cloneNode(true);
    document.body.replaceChildren(content);
    document.title = 'Verosec';
    const script = document.createElement('script');
    script.src = chrome.runtime.getURL('sidepanel.js');
    script.onerror = () => location.reload();
    document.body.append(script);
  } catch {
    status.textContent = 'No se pudo desbloquear el panel.';
    checking = false;
    unlockButton.disabled = false;
    passwordInput.focus();
  }
});
window.addEventListener('pagehide', () => {
  if (unlocked) chrome.runtime.sendMessage({type:'LOCK_PANEL'}).catch(() => {});
});
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

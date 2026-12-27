'use strict';
const params = new URLSearchParams(location.search);
const tabId = Number(params.get('tabId')), requestId = params.get('request');
const form = document.getElementById('panel-unlock');
const pin = document.getElementById('panel-password');
const submit = document.getElementById('panel-unlock-submit');
const summary = document.getElementById('quick-summary');
const status = document.getElementById('panel-lock-status');
const request = (type, fields) => chrome.runtime.sendMessage({type, tabId, requestId, ...fields});
const connectionError = 'No se pudo contactar con Verosec. Vuelve a pulsar el botón en Verint.';

async function init() {
  const info = await request('QUICK_UPLOAD_INFO');
  if (!info || info.error) throw new Error(info?.error || connectionError);
  summary.textContent = info.mixed ?
    `Destino: ${info.environment}. Solo se grabará lo que suene desde ahora, sin las pistas originales.` :
    `Destino: ${info.environment}. Se encolará el audio de la llamada seleccionada.`;
  pin.required = info.pinRequired;
  pin.hidden = document.getElementById('quick-pin-label').hidden = !info.pinRequired;
  if (info.mixed) submit.textContent = 'Grabar y subir';
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    status.textContent = info.mixed ? 'Preparando grabación…' : 'Preparando el audio…';
    const password = pin.value;
    pin.value = '';
    try {
      const result = await request('QUICK_UPLOAD_CONFIRM', {password, allowMixedCapture:info.mixed});
      if (!result || result.error) throw new Error(result?.error || connectionError);
      status.textContent = result.message;
      window.close();
    } catch (error) {
      status.textContent = error.message;
      submit.disabled = false;
      if (!pin.hidden) pin.focus();
    }
  });
  form.hidden = false;
  (info.pinRequired ? pin : submit).focus();
}
init().catch(error => { summary.textContent = error.message; });

(() => {
  const installed = Symbol.for('verosec.bridge');
  if (globalThis[installed]) return;
  globalThis[installed] = true;

  const playerHeader = 'div[id^="RegularPlayerHeader-"][role="presentation"]';
  const quickControl = '[data-verosec-quick-control]';
  let quickButton, quickStatus;
  function showQuickStatus(text) {
    if (quickStatus) quickStatus.textContent = text;
    if (quickButton) quickButton.disabled = false;
  }

  function placeQuickUpload() {
    const dates = [];
    for (const header of document.querySelectorAll(playerHeader)) {
      if (!header.getClientRects().length) continue;
      for (const label of header.querySelectorAll('label.widget_header_bold')) {
        if (label.textContent.trim() === 'Fecha/hora:') { dates.push(label); break; }
      }
    }
    if (dates.length !== 1) {
      quickButton?.remove();
      quickStatus?.remove();
      return;
    }
    const [date] = dates;
    if (!quickButton) {
      quickButton = document.createElement('button');
      quickButton.type = 'button';
      quickButton.setAttribute('data-verosec-quick-control','button');
      quickButton.textContent = 'Subir a Verosec';
      quickButton.style.cssText = 'margin-inline-end:8px;padding:3px 8px;cursor:pointer;white-space:nowrap';
      quickStatus = document.createElement('span');
      quickStatus.setAttribute('data-verosec-quick-control','status');
      quickStatus.setAttribute('role','status');
      quickStatus.style.cssText = 'margin-inline-end:8px;white-space:normal';
      quickButton.addEventListener('click', async event => {
        if (!event.isTrusted) return;
        event.stopPropagation();
        quickButton.disabled = true;
        quickStatus.textContent = 'Preparando…';
        try {
          const dateLabel = quickStatus.nextElementSibling;
          const displayedStart = dateLabel?.nextElementSibling?.textContent.trim().replace(/\s+/g,' ');
          const result = await chrome.runtime.sendMessage({type:'verint-quick-upload', displayedStart});
          showQuickStatus(result?.error || result?.message || 'No se pudo iniciar la subida.');
        } catch { showQuickStatus('No se pudo conectar con la extensión.'); }
      });
    }
    if (quickStatus.nextSibling !== date || quickButton.nextSibling !== quickStatus) date.before(quickButton, quickStatus);
  }

  if (typeof MutationObserver === 'function') {
    const hasHeader = node => node.matches?.(playerHeader) || node.querySelector?.(playerHeader);
    const observer = new MutationObserver(records => {
      if (!chrome.runtime?.id) { observer.disconnect(); return; }
      if (records.some(({target, addedNodes, removedNodes}) => target.closest?.(playerHeader) ||
          target.parentElement?.closest?.(playerHeader) ||
          Array.prototype.some.call(addedNodes || [], hasHeader) ||
          Array.prototype.some.call(removedNodes || [], hasHeader))) {
        placeQuickUpload();
      }
    });
    const observe = () => {
      for (const old of document.querySelectorAll(quickControl)) old.remove?.();
      observer.observe(document.documentElement, {subtree:true, childList:true, characterData:true, attributes:true, attributeFilter:['class','style','hidden']});
      placeQuickUpload();
    };
    if (document.documentElement) observe();
    else document.addEventListener('DOMContentLoaded', observe, {once:true});
  }
  const allowedTypes = new Set([
    'verint-selection', 'verint-manifest', 'verint-manifest-error', 'verint-auth', 'verint-metadata',
    'verint-media', 'verint-media-ended', 'verint-media-chunk', 'verint-media-complete',
    'verint-media-error', 'verint-mse-chunk', 'verint-row-picked',
  ]);
  const orderTypes = new Set(['verint-fetch-media', 'verint-capture-media', 'verint-start-row-pick', 'verint-stop-row-pick']);
  const chunkSize = 384 * 1024;
  const pendingOrders = [];
  let port = null;

  function arrayBufferToBase64(value) {
    if (typeof value === 'string') return value;
    let bytes = null;
    if (ArrayBuffer.isView(value)) bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    else if (value && typeof value.byteLength === 'number') {
      try { bytes = new Uint8Array(value); } catch {}
    }
    if (!bytes) return '';
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  }

  function forward(data) {
    if (data?.type === 'verint-media-chunk' || data?.type === 'verint-mse-chunk') {
      const encoded = arrayBufferToBase64(data.buffer);
      const parts = Math.max(1, Math.ceil(encoded.length / chunkSize));
      for (let part = 0; part < parts; part++) {
        chrome.runtime.sendMessage({
          ...data, buffer: encoded.slice(part * chunkSize, (part + 1) * chunkSize), part, parts,
        }).catch(() => {});
      }
      return;
    }
    chrome.runtime.sendMessage(data).catch(() => {});
  }

  chrome.runtime.onMessage?.addListener((message, sender, sendResponse) => {
    if (!message || sender?.id !== chrome.runtime.id) return;
    if (message.type === 'verint-quick-status') {
      showQuickStatus(message.message);
      return;
    }
    if (!orderTypes.has(message.type)) return;
    if (message.type.endsWith('row-pick')) {
      if (!port) return;
      port.postMessage({type:message.type.slice(7), requestId:message.requestId, expires:message.expires});
      if (message.type === 'verint-start-row-pick') sendResponse({ok:true});
      return;
    }
    const order = message.type === 'verint-fetch-media'
      ? {source: 'verint-audio-bridge', type: 'fetch-media', requestId: message.requestId,
          urls: Array.isArray(message.urls) ? message.urls : [], headers: message.headers || {}}
      : {source: 'verint-audio-bridge', type: 'capture-media', requestId: message.requestId, captureId: message.captureId,
          trackIndex:message.trackIndex, trackCount:message.trackCount};
    if (port) port.postMessage(order);
    else pendingOrders.push(order);
  });

  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (!data || data.source !== 'verint-audio-exporter' || data.type !== 'ready') return;
    if (port) return;
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = ({ data }) => {
      if (!allowedTypes.has(data?.type)) return;
      forward(data);
    };
    for (const order of pendingOrders) port.postMessage(order);
    pendingOrders.length = 0;
    chrome.runtime.sendMessage({type: 'verint-ready'}).catch(() => {});
    window.postMessage({source: 'verint-audio-bridge', type: 'port'}, location.origin, [channel.port2]);
  });
  window.postMessage({source: 'verint-audio-bridge', type: 'probe'}, location.origin);
})();

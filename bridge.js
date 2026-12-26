(() => {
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
    if (!message || !orderTypes.has(message.type) || sender?.id !== chrome.runtime.id) return;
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

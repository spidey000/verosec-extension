(() => {
  const allowedTypes = new Set(['verint-selection', 'verint-manifest', 'verint-manifest-error', 'verint-auth', 'verint-metadata']);
  let port = null;
  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (!data || data.source !== 'verint-audio-exporter' || data.type !== 'ready') return;
    if (port) return;
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = ({ data }) => {
      if (!allowedTypes.has(data?.type)) return;
      chrome.runtime.sendMessage(data).catch(() => {});
    };
    chrome.runtime.sendMessage({type:'verint-ready'}).catch(() => {});
    window.postMessage({source:'verint-audio-bridge',type:'port'}, location.origin, [channel.port2]);
  });
  window.postMessage({source:'verint-audio-bridge',type:'probe'}, location.origin);
})();
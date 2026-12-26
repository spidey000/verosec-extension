(() => {
  'use strict';
  const xhrPrototype = XMLHttpRequest.prototype;
  const xhrOpen = xhrPrototype.open;
  const xhrSetHeader = xhrPrototype.setRequestHeader;
  const xhrSend = xhrPrototype.send;
  const originalFetch = window.fetch;
  const xhrRequests = new WeakMap();
  const maxPendingMetadata = 8;
  const pendingMessages = [];
  const pendingMetadata = new Map();
  let port, selection;
  let selectionSequence = 0, selectionGroup = 0, metadataSequence = 0;

  function parseUrl(input, base) {
    try {
      const url = new URL(input, base);
      if (url.protocol === 'https:' || url.protocol === 'http:') return url;
    } catch {}
    return null;
  }

  function identifyStream(url) {
    return url.pathname.match(/\/streamer\/([^/]+)\//i)?.[1] || '';
  }

  function isManifest(url) {
    return /\/manifest\.mpd$/i.test(url.pathname);
  }

  function manifestIdentity(url) {
    if (!url || !isManifest(url) || !identifyStream(url)) return '';
    // GetMedia advertises the same playback hostname and path on a different protocol/port.
    return url.hostname + url.pathname;
  }

  function requestTarget(input) {
    const url = parseUrl(input, location.href);
    if (!url) return null;
    const streamId = identifyStream(url);
    if (isManifest(url)) return {kind:'manifest', url:url.href, streamId, identity:manifestIdentity(url)};
    if (url.origin === location.origin && /\/p-impl\/packages\/playback\/GetMedia$/i.test(url.pathname)) {
      return {kind:'metadata', url:url.href};
    }
    return streamId ? {kind:'stream', url:url.href, streamId} : null;
  }

  function send(payload) {
    if (port) port.postMessage(payload);
    else pendingMessages.push(payload);
  }

  const gridRow = '.verint-results-grid table.x-grid-item[data-recordid]';
  const dateCell = 'td[data-columnid="audio_start_time"]';
  const madrid = new Intl.DateTimeFormat('sv-SE', {
    timeZone:'Europe/Madrid', year:'numeric', month:'2-digit', day:'2-digit',
    hour:'2-digit', minute:'2-digit', second:'2-digit',
  });

  function snapshotSelectedRow() {
    const rows = document.querySelectorAll(`${gridRow}.x-grid-item-selected, ${gridRow}[aria-selected="true"]`);
    if (rows.length !== 1) return null;
    const row = rows[0], candidate = {};
    for (const cell of row.querySelectorAll('td[data-columnid]')) {
      const key = cell.dataset.columnid;
      if (!Object.hasOwn(CALL_FIELDS,key)) continue;
      const label = CALL_FIELDS[key];
      const icon = cell.querySelector('[tooltip]:not(table,tbody,tr), img[alt]');
      const hint = icon?.getAttribute('tooltip') || icon?.getAttribute('alt') || '';
      const affordance = hint === label || (key === 'sri' && hint === 'Datos de interacción');
      candidate[key] = cell.textContent.trim() || (affordance ? '' : hint);
    }
    const fields = normalizeCallMetadata(candidate);
    const start = callStartKey(fields?.audio_start_time);
    if (!start) return null;
    const otherStarts = new Set();
    for (const other of row.closest('.verint-results-grid').querySelectorAll('table.x-grid-item[data-recordid]')) {
      if (other !== row) otherStarts.add(callStartKey(other.querySelector(dateCell)?.textContent.trim()));
    }
    return {start, fields, otherStarts};
  }

  function matchPlaybackRow(row, body) {
    if (!row || typeof body !== 'string' || body.length > 10_000) return null;
    let startTime;
    try { startTime = JSON.parse(body)?.startTime; } catch { return null; }
    if (typeof startTime !== 'string') return null;
    const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/.exec(startTime);
    if (!match) return null;
    const key = time => time.slice(0,19).replace(' ','T').replace(/[-:]/g,'').replace('T','-');
    // Verint sends an ISO timestamp without a zone; match the displayed time or its Madrid representation.
    const candidates = match[3] ? [] : [key(startTime)];
    const instant = new Date(startTime + (match[3] ? '' : 'Z'));
    if (!Number.isNaN(instant.getTime())) candidates.push(key(madrid.format(instant)));
    if (!candidates.includes(row.start) || candidates.some(time => row.otherStarts.has(time))) return null;
    return row.fields;
  }

  function startRequest(target, body, fetchRequest) {
    if (target.kind === 'manifest') {
      const sameStream = target.identity && target.identity === selection?.identity;
      const metadata = sameStream ? selection.metadata : pendingMetadata.get(target.identity);
      if (!sameStream) {
        selectionGroup++;
        pendingMetadata.clear();
      }
      selection = {...target, selectionSequence:++selectionSequence, metadata};
      send({type:'verint-selection', url:target.url, streamId:target.streamId, selectionSequence});
      if (metadata) sendMetadata(metadata);
      return selection;
    }
    if (target.kind === 'metadata') {
      const row = snapshotSelectedRow();
      let fields = matchPlaybackRow(row,body);
      if (row && fetchRequest && body === undefined) {
        try { fields = fetchRequest.clone().text().then(text => matchPlaybackRow(row,text), () => null); }
        catch { /* Do not change fetch behavior for a request with an unreadable body. */ }
      }
      return {
        ...target, fields, selectionGroup, selectedIdentity:selection?.identity, metadataSequence:++metadataSequence,
      };
    }
    return {...target, selectionSequence};
  }

  function metadataIdentity(text) {
    if (!text || text.length >= 3000000) return '';
    let document;
    try {
      document = JSON.parse(text);
      if (typeof document === 'string') document = JSON.parse(document);
    } catch {
      return '';
    }
    if (!Array.isArray(document?.mediaInfo)) return '';
    let identity = '';
    for (const item of document.mediaInfo) {
      if (typeof item?.HttpPath !== 'string') continue;
      const url = parseUrl(item.HttpPath);
      if (url?.username || url?.password) continue;
      const candidate = manifestIdentity(url);
      if (!candidate) continue;
      if (identity && identity !== candidate) return '';
      identity = candidate;
    }
    return identity;
  }

  function sendMetadata({fields}) {
    send({type:'verint-metadata', fields, streamId:selection.streamId, selectionSequence});
  }

  async function captureMetadata(request, text) {
    const fields = await request.fields;
    if (!fields || request.selectionGroup < selectionGroup - 1) return;
    const identity = metadataIdentity(text);
    if (!identity) return;
    const metadata = {fields, sequence:request.metadataSequence};
    if (identity === selection?.identity) {
      // A GetMedia that preceded selection may belong to its immediate successor, but not a replay.
      if (request.selectionGroup !== selectionGroup && request.selectedIdentity === identity) return;
      if (selection.metadata?.sequence >= metadata.sequence) return;
      selection.metadata = metadata;
      sendMetadata(metadata);
    } else if (request.selectionGroup === selectionGroup) {
      if (pendingMetadata.get(identity)?.sequence >= metadata.sequence) return;
      pendingMetadata.delete(identity);
      if (pendingMetadata.size === maxPendingMetadata) {
        pendingMetadata.delete(pendingMetadata.keys().next().value);
      }
      pendingMetadata.set(identity, metadata);
    }
  }

  function capture(request, authorization, status, readBody) {
    if (request.kind !== 'metadata') {
      if (!request.streamId || request.selectionSequence !== selectionSequence ||
          request.streamId !== selection?.streamId) return;
      if (request.kind !== 'manifest') {
        if (authorization) send({type:'verint-auth', url:request.url, authorization, streamId:request.streamId, selectionSequence});
        return;
      }
    } else if (request.selectionGroup < selectionGroup - 1) {
      return;
    }
    const unreadable = () => {
      if (request.kind === 'manifest' && request === selection) {
        send({type:'verint-manifest-error', streamId:request.streamId, selectionSequence, reason:'unreadable'});
      }
    };
    if (status < 200 || status >= 300) { unreadable(); return; }
    let body;
    try { body = readBody(); } catch { unreadable(); return; }
    Promise.resolve(body).then(text => {
      if (!text?.trim()) { unreadable(); return; }
      if (request.kind === 'metadata') {
        return captureMetadata(request, text);
      } else if (request === selection) {
        send({
          type:'verint-manifest', url:request.url, authorization, text,
          streamId:request.streamId, selectionSequence,
        });
      }
    }).catch(unreadable);
  }

  function xhrText(xhr, manifest) {
    const type = xhr.responseType;
    if (!type || type === 'text') {
      if (xhr.responseText) return xhr.responseText;
      return xhr.responseXML ? new XMLSerializer().serializeToString(xhr.responseXML) : '';
    }
    if (type === 'json') return JSON.stringify(xhr.response);
    if (type === 'document' && xhr.responseXML) return new XMLSerializer().serializeToString(xhr.responseXML);
    if (manifest && type === 'arraybuffer' && xhr.response) return new TextDecoder().decode(xhr.response);
    if (manifest && type === 'blob') return xhr.response?.text();
    return '';
  }

  xhrPrototype.open = function(method, url) {
    const previous = xhrRequests.get(this);
    const target = requestTarget(url);
    xhrRequests.set(this, target);
    try {
      const result = xhrOpen.apply(this, arguments);
      if (previous?.onLoadEnd) this.removeEventListener('loadend', previous.onLoadEnd);
      return result;
    } catch (error) {
      if (xhrRequests.get(this) === target) xhrRequests.set(this, previous);
      throw error;
    }
  };

  xhrPrototype.setRequestHeader = function(name, value) {
    const result = xhrSetHeader.apply(this, arguments);
    const target = xhrRequests.get(this);
    if (target?.streamId && String(name).toLowerCase() === 'authorization') {
      target.authorization = String(value);
    }
    return result;
  };

  xhrPrototype.send = function() {
    const target = xhrRequests.get(this);
    if (!target || target.onLoadEnd) return xhrSend.apply(this, arguments);
    const request = startRequest(target, arguments[0]);
    const authorization = target.authorization || '';
    target.onLoadEnd = () => {
      if (xhrRequests.get(this) !== target || this.readyState !== XMLHttpRequest.DONE) return;
      this.removeEventListener('loadend', target.onLoadEnd);
      capture(request, authorization, this.status, () => xhrText(this, request.kind === 'manifest'));
    };
    this.addEventListener('loadend', target.onLoadEnd);
    try {
      return xhrSend.apply(this, arguments);
    } catch (error) {
      this.removeEventListener('loadend', target.onLoadEnd);
      target.onLoadEnd = null;
      capture(request, authorization, 0);
      throw error;
    }
  };

  window.fetch = async function(input, init) {
    const isRequest = input instanceof Request;
    const target = requestTarget(isRequest ? input.url : input);
    let authorization = '';
    if (target?.streamId) {
      try {
        if (isRequest) authorization = input.headers.get('Authorization') || '';
        if (init?.headers) authorization = new Headers(init.headers).get('Authorization') ?? authorization;
      } catch {}
    }
    const request = target && startRequest(target, init?.body, isRequest ? input : null);
    try {
      const response = await originalFetch.apply(this, arguments);
      if (request) capture(request, authorization, response.status, () => response.clone().text());
      return response;
    } catch (error) {
      if (request) capture(request, authorization, 0);
      throw error;
    }
  };

  const ready = () => window.postMessage({source:'verint-audio-exporter', type:'ready'}, location.origin);
  window.addEventListener('message', event => {
    if (port || event.source !== window || event.origin !== location.origin ||
        event.data?.source !== 'verint-audio-bridge') return;
    if (event.data.type === 'probe') { ready(); return; }
    if (event.data.type !== 'port' || !event.ports[0]) return;
    port = event.ports[0];
    for (const item of pendingMessages) port.postMessage(item);
    pendingMessages.length = 0;
  });
  ready();
})();
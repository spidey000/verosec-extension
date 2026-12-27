(() => {
  'use strict';
  const installed = Symbol.for('verosec.player');
  if (globalThis[installed]) return;
  globalThis[installed] = true;
  const xhrPrototype = XMLHttpRequest.prototype;
  const xhrOpen = xhrPrototype.open;
  const xhrSetHeader = xhrPrototype.setRequestHeader;
  const xhrSend = xhrPrototype.send;
  const originalFetch = window.fetch;
  const xhrRequests = new WeakMap();
  const maxPendingMetadata = 8;
  const pendingMessages = [];
  const pendingMetadata = new Map();
  const AUDIO_CANDIDATE_EXTENSIONS = new Set(['mp3', 'wav', 'aac', 'm4a', 'ogg', 'oga', 'opus', 'webm', 'flac', 'mp4', 'm4v', 'mov', 'm3u8']);
  const AUDIO_CACHE_EXTENSIONS = new Set([...AUDIO_CANDIDATE_EXTENSIONS, 'm4s', 'm4f', 'ts', 'aac']);
  const MIME_BY_EXTENSION = {
    mp4: 'audio/mp4', m4v: 'audio/mp4', mov: 'audio/mp4', m4a: 'audio/mp4', m4s: 'audio/mp4',
    mp3: 'audio/mpeg', wav: 'audio/wav', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg',
    opus: 'audio/ogg', webm: 'audio/webm', flac: 'audio/flac', m3u8: 'application/vnd.apple.mpegurl',
    ts: 'video/mp2t',
  };
  const reportedMedia = new Map();
  const mediaAuthorization = new Map();
  const responseCache = new Map();
  const captures = new Map();
  const capturesByUrl = new Map();
  const sourceBufferEntries = new WeakMap();
  const mediaSourceEntries = new WeakMap();
  const mediaElementSources = new WeakMap();
  let port, selection, rowPick;
  let selectionSequence = 0, selectionGroup = 0, metadataSequence = 0, mediaSequence = 0;
  let mediaGeneration = 0, captureSequence = 0;

  function parseUrl(input, base) {
    try {
      const url = new URL(input, base);
      if (['https:', 'http:', 'blob:', 'data:'].includes(url.protocol)) return url;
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

  function normalizeMime(value) {
    return String(value || '').split(';')[0].trim().toLowerCase();
  }

  function isAudioMime(value) {
    const mime = normalizeMime(value);
    return mime.startsWith('audio/') || mime === 'video/mp4' || mime === 'video/webm' || mime === 'video/mp2t' ||
      mime === 'application/vnd.apple.mpegurl' || mime === 'application/x-mpegurl' || mime === 'application/ogg';
  }

  function audioExtension(url) {
    return url?.pathname?.match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase() || '';
  }

  function isHlsUrl(url) {
    return Boolean(url) && (/\.m3u8(?:[?#]|$)/i.test(url.href) || audioExtension(url) === 'm3u8');
  }

  function isAudioUrl(url) {
    if (!url || isManifest(url)) return false;
    if (url.protocol === 'blob:') return true;
    if (url.protocol === 'data:') return /^data:(audio\/|video\/(mp4|webm))/i.test(url.href);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (isHlsUrl(url)) return true;
    return AUDIO_CANDIDATE_EXTENSIONS.has(audioExtension(url));
  }

  function hashText(text) {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
  }

  function mediaStreamId(url) {
    let clean = String(url || '');
    try {
      const parsed = new URL(clean);
      parsed.username = '';
      parsed.password = '';
      clean = parsed.href;
    } catch {}
    return 'audio-' + hashText(clean);
  }

  function mediaInfoFrom(url, mime) {
    const clean = normalizeMime(mime);
    const parsed = typeof url === 'string' ? parseUrl(url) : url;
    if (clean && clean !== 'application/octet-stream') return {mimeType: clean};
    if (parsed?.protocol === 'data:') {
      const dataMime = /^data:([^;,]+)/i.exec(parsed.href)?.[1];
      if (dataMime) return {mimeType: normalizeMime(dataMime)};
    }
    return {mimeType: MIME_BY_EXTENSION[audioExtension(parsed)] || clean || 'application/octet-stream'};
  }

  function reportAudio({url = '', streamId: explicitStreamId = '', kind = 'progressive', mimeType = '', playlistText = '', source = '', captureId = '', authorization = '', duration = null, trackMimes, fields}) {
    const identity = captureId ? `capture:${captureId}` : (url || `stream:${explicitStreamId}`);
    if (!identity || identity === 'stream:') return;
    const effectiveAuthorization = authorization || mediaAuthorization.get(identity) || '';
    if (authorization) mediaAuthorization.set(identity, authorization);
    const signature = [url, kind, mimeType, source, captureId, effectiveAuthorization, playlistText, trackMimes?.join(',')].join('\u0000');
    if (reportedMedia.get(identity) === signature) return;
    reportedMedia.set(identity, signature);
    const parsed = url ? parseUrl(url) : null;
    const streamId = explicitStreamId || (parsed ? identifyStream(parsed) : '') || mediaStreamId(url || captureId || identity);
    send({
      type: 'verint-media', url, streamId, mediaSequence: ++mediaSequence, kind, mimeType, playlistText,
      source, captureId, authorization: effectiveAuthorization, trackMimes, fields,
      duration: Number.isFinite(duration) ? duration : null,
    });
  }

  function requestTarget(input) {
    const url = parseUrl(input, location.href);
    if (!url) return null;
    const streamId = identifyStream(url);
    if (isManifest(url)) return {kind: 'manifest', url: url.href, streamId, identity: manifestIdentity(url)};
    if (url.origin === location.origin && /\/p-impl\/packages\/playback\/GetMedia$/i.test(url.pathname)) {
      return {kind: 'metadata', url: url.href};
    }
    if (url.protocol === 'blob:' || url.protocol === 'data:') {
      return {kind: 'audio', url: url.href, streamId, captured: true, hls: false};
    }
    if (isHlsUrl(url)) return {kind: 'audio', url: url.href, streamId, hls: true};
    if (AUDIO_CANDIDATE_EXTENSIONS.has(audioExtension(url))) return {kind: 'audio', url: url.href, streamId, hls: false};
    if (streamId) return {kind: 'stream', url: url.href, streamId};
    if (AUDIO_CACHE_EXTENSIONS.has(audioExtension(url))) return {kind: 'stream', url: url.href, streamId};
    return {kind: 'probe', url: url.href, streamId};
  }

  function send(payload) {
    if (port) port.postMessage(payload);
    else pendingMessages.push(payload);
  }

  const gridRow = '.verint-results-grid table.x-grid-item[data-recordid]';
  const dateCell = 'td[data-columnid="audio_start_time"]';
  const madrid = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });

  function snapshotSelectedRow() {
    const rows = document.querySelectorAll(`${gridRow}.x-grid-item-selected, ${gridRow}[aria-selected="true"]`);
    if (rows.length !== 1) return null;
    const row = rows[0];
    const fields = readRowFields(row);
    const start = callStartKey(fields?.audio_start_time);
    if (!start) return null;
    const otherStarts = new Set();
    for (const other of row.closest('.verint-results-grid').querySelectorAll('table.x-grid-item[data-recordid]')) {
      if (other !== row) otherStarts.add(rowStart(other));
    }
    return {start, fields, otherStarts};
  }

  function rowStart(row) {
    return callStartKey(row.querySelector(dateCell)?.textContent.replace(/\s+/g, ' ').trim());
  }

  function readRowFields(row) {
    const candidate = {};
    for (const cell of row.querySelectorAll('td[data-columnid]')) {
      const key = cell.dataset.columnid;
      if (!Object.hasOwn(CALL_FIELDS, key)) continue;
      const label = CALL_FIELDS[key];
      const icon = cell.querySelector('[tooltip]:not(table,tbody,tr), img[alt]');
      const hint = icon?.getAttribute('tooltip') || icon?.getAttribute('alt') || '';
      const affordance = hint === label || (key === 'sri' && hint === 'Datos de interacción');
      candidate[key] = cell.textContent.trim() || (affordance ? '' : hint);
    }
    return normalizeCallMetadata(candidate);
  }

  function playerHeaderStart() {
    let start = '';
    for (const header of document.querySelectorAll('div[id^="RegularPlayerHeader-"][role="presentation"]')) {
      if (!header.getClientRects().length) continue;
      const info = header.querySelector('.verint-playbackinfo-image[aria-label]');
      const aria = info?.getAttribute('aria-label');
      const fromInfo = callStartKey(/\bstart time\s+(\d{2}\/\d{2}\/\d{4}\s+\d{2}:\d{2}:\d{2})(?:\.|$)/i
        .exec(aria)?.[1]?.replace(/\s+/g, ' '));
      let fromLabel = '';
      for (const label of header.querySelectorAll('label.widget_header_bold')) {
        const value = label.nextElementSibling;
        if (label.textContent.trim() !== 'Fecha/hora:' || !value?.matches('label.widget_header_normal')) continue;
        fromLabel = callStartKey(value.textContent.replace(/\s+/g, ' ').trim());
        break;
      }
      if (!fromInfo && !fromLabel) continue;
      if (start || (fromInfo && fromLabel && fromInfo !== fromLabel)) return '';
      start = fromInfo || fromLabel;
    }
    return start;
  }

  function matchHeaderRow() {
    if (!selection?.manifestReady || selection.metadata) return;
    const start = playerHeaderStart();
    if (!start || start === selection.previousHeaderStart ||
        (selection.headerStart && selection.headerStart !== start)) return;
    selection.headerStart = start;
    const fields = headerRowFields(start);
    if (!fields) return;
    selection.metadata = {fields};
    sendMetadata(selection.metadata);
  }

  function headerRowFields(start) {
    if (!start) return null;
    let matched;
    for (const row of document.querySelectorAll(gridRow)) {
      if (rowStart(row) !== start) continue;
      if (matched) return null;
      matched = row;
    }
    return matched ? readRowFields(matched) : null;
  }

  function pickRow(event) {
    if (!rowPick || !event.isTrusted) return;
    if (rowPick.expires <= Date.now()) { rowPick = null; return; }
    const cancelled = event.type === 'keydown' && event.key === 'Escape';
    const row = event.type === 'click' && event.target.closest?.(gridRow);
    const fields = row ? readRowFields(row) : null;
    if (!cancelled && !fields) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    send({type:'verint-row-picked', requestId:rowPick.requestId, fields, cancelled});
    rowPick = null;
  }

  function matchPlaybackRow(row, body) {
    if (!row || typeof body !== 'string' || body.length > 10_000) return null;
    let startTime;
    try { startTime = JSON.parse(body)?.startTime; } catch { return null; }
    if (typeof startTime !== 'string') return null;
    const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/.exec(startTime);
    if (!match) return null;
    const key = time => time.slice(0, 19).replace(' ', 'T').replace(/[-:]/g, '').replace('T', '-');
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
        responseCache.clear();
        reportedMedia.clear();
        mediaGeneration++;
      }
      const previousHeaderStart = sameStream ? selection.previousHeaderStart :
        callStartKey(selection?.metadata?.fields.audio_start_time) || selection?.headerStart || selection?.previousHeaderStart;
      const headerStart = sameStream ? selection.headerStart : '';
      selection = {...target, selectionSequence: ++selectionSequence, metadata, previousHeaderStart, headerStart};
      send({type: 'verint-selection', url: target.url, streamId: target.streamId, selectionSequence});
      if (metadata) sendMetadata(metadata);
      return selection;
    }
    if (target.kind === 'metadata') {
      const row = snapshotSelectedRow();
      let fields = matchPlaybackRow(row, body);
      if (row && fetchRequest && body === undefined) {
        try { fields = fetchRequest.clone().text().then(text => matchPlaybackRow(row, text), () => null); }
        catch { /* Do not change fetch behavior for a request with an unreadable body. */ }
      }
      return {
        ...target, fields, selectionGroup, selectedIdentity: selection?.identity, metadataSequence: ++metadataSequence,
      };
    }
    return {...target, selectionSequence, mediaGeneration};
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
      const candidate = manifestIdentity(url);
      if (!candidate) continue;
      if (identity && identity !== candidate) return '';
      identity = candidate;
    }
    return identity;
  }

  function sendMetadata({fields}) {
    send({type: 'verint-metadata', fields, streamId: selection.streamId, selectionSequence});
  }

  async function captureMetadata(request, text) {
    const fields = await request.fields;
    if (!fields || request.selectionGroup < selectionGroup - 1) return;
    const identity = metadataIdentity(text);
    if (!identity) return;
    const metadata = {fields, sequence: request.metadataSequence};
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

  function copyBuffer(buffer) {
    if (!buffer) return null;
    if (ArrayBuffer.isView(buffer)) return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    if (typeof buffer.byteLength === 'number' && typeof buffer.slice === 'function') {
      try { return buffer.slice(0); } catch {}
      try {
        const bytes = new Uint8Array(buffer.byteLength);
        bytes.set(new Uint8Array(buffer));
        return bytes.buffer;
      } catch {}
    }
    return null;
  }

  function cacheResponse(url, buffer, mime) {
    if (!url || !buffer) return;
    const copy = copyBuffer(buffer);
    if (!copy) return;
    const entry = {buffer: copy, mime: normalizeMime(mime)};
    responseCache.set(url, entry);
  }

  function newCapture(entry) {
    const record = {...entry, id: 'cap-' + (++captureSequence)};
    captures.set(record.id, record);
    return record;
  }

  function ensureMseEntry(mediaSource) {
    let entry = mediaSourceEntries.get(mediaSource);
    if (!entry) {
      entry = newCapture({kind: 'mse', buffers: [], url: '', mimeType: ''});
      mediaSourceEntries.set(mediaSource, entry);
    }
    return entry;
  }

  function mseMime(entry) {
    return entry?.mimeType || entry?.buffers[0]?.mime || 'audio/mp4';
  }

  function reportMse(entry, duration, authorization = '') {
    if (!entry) return;
    const mime = mseMime(entry);
    reportAudio({
      url: entry.url || `mse:${entry.id}`, authorization, kind: 'mse', mimeType: mime,
      source: 'mse', captureId: entry.id, duration, trackMimes:entry.buffers.map(buffer => buffer.mime),
    });
  }

  function ensureUrlCapture(url, mimeType = '') {
    let known = capturesByUrl.get(url);
    if (known) return known;
    const record = newCapture({kind: 'url', url, mimeType: normalizeMime(mimeType)});
    known = {kind: 'url', id: record.id, mimeType: record.mimeType};
    capturesByUrl.set(url, known);
    return known;
  }

  if (typeof URL.createObjectURL === 'function') {
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = function(object) {
      const url = originalCreateObjectURL.apply(URL, arguments);
      try {
        if (typeof MediaSource !== 'undefined' && object instanceof MediaSource) {
          const entry = ensureMseEntry(object);
          entry.url = url;
          capturesByUrl.set(url, {kind: 'mse', id: entry.id, mimeType: ''});
        } else if (typeof Blob !== 'undefined' && object instanceof Blob) {
          const mimeType = normalizeMime(object.type);
          if (!mimeType || isAudioMime(mimeType)) {
            const entry = newCapture({kind: 'blob', blob: object, mimeType, url});
            capturesByUrl.set(url, {kind: 'blob', id: entry.id, mimeType});
          }
        }
      } catch {}
      return url;
    };
    if (typeof originalRevokeObjectURL === 'function') {
      URL.revokeObjectURL = function(url) {
        const known = capturesByUrl.get(url);
        if (known) known.revoked = true;
        return originalRevokeObjectURL.apply(URL, arguments);
      };
    }
  }

  if (typeof MediaSource !== 'undefined' && MediaSource.prototype?.addSourceBuffer) {
    const originalAddSourceBuffer = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function(mime) {
      const sourceBuffer = originalAddSourceBuffer.apply(this, arguments);
      try {
        const entry = ensureMseEntry(this);
        const bufferEntry = {mime: normalizeMime(mime), chunks: []};
        entry.buffers.push(bufferEntry);
        if (!entry.mimeType && /^audio\//i.test(bufferEntry.mime)) entry.mimeType = bufferEntry.mime;
        sourceBufferEntries.set(sourceBuffer, {entry, bufferEntry});
        reportMse(entry);
      } catch {}
      return sourceBuffer;
    };
  }

  if (typeof SourceBuffer !== 'undefined' && SourceBuffer.prototype?.appendBuffer) {
    const originalAppendBuffer = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function(data) {
      const result = originalAppendBuffer.apply(this, arguments);
      const record = sourceBufferEntries.get(this);
      if (record && data) {
        try {
          const copy = copyBuffer(data);
          if (copy) {
            record.bufferEntry.chunks.push(copy);
            reportMse(record.entry);
          }
        } catch {}
      }
      return result;
    };
  }

  async function capturedBuffer(entry) {
    if (!entry) return {buffer: null, mimeType: ''};
    if (entry.kind === 'mse') {
      if (entry.buffers.length > 1) throw new Error('MediaSource contiene varias pistas; deben descargarse por separado.');
      const selected = entry.buffers[0];
      if (!selected?.chunks.length) return {buffer: null, mimeType: mseMime(entry)};
      return {buffer: await new Blob(selected.chunks).arrayBuffer(), mimeType: selected.mime || mseMime(entry)};
    }
    if (entry.kind === 'blob' && entry.blob) {
      return {buffer: await entry.blob.arrayBuffer(), mimeType: entry.mimeType || normalizeMime(entry.blob.type)};
    }
    if (entry.kind === 'url' && entry.url) return fetchBytes(entry.url, {});
    return {buffer: null, mimeType: ''};
  }

  function mediaElementSource(element) {
    try {
      const stream = element.srcObject;
      if (stream && typeof MediaStream !== 'undefined' && stream instanceof MediaStream) return {stream};
    } catch {}
    let source = '';
    try { source = element.currentSrc || element.src || ''; } catch {}
    if (!source) {
      try { source = element.querySelector?.('source')?.src || ''; } catch {}
    }
    return source ? {src: source} : null;
  }

  function elementStreamId(element) {
    const info = mediaElementSource(element);
    if (!info) return '';
    if (info.stream) return 'stream-' + hashText(String(info.stream.id || 'default'));
    const parsed = parseUrl(info.src);
    if (!parsed) return '';
    const known = capturesByUrl.get(parsed.href);
    if (known?.kind === 'mse') {
      const entry = captures.get(known.id);
      if (entry?.url) {
        const entryUrl = parseUrl(entry.url);
        return (entryUrl ? identifyStream(entryUrl) : '') || mediaStreamId(entry.url);
      }
    }
    return identifyStream(parsed) || mediaStreamId(parsed.href);
  }

  function reportMseDataUrl(url, mimeType) {
    const known = ensureUrlCapture(url, mimeType);
    reportAudio({url, authorization: '', kind: 'blob', mimeType: known.mimeType || mimeType, source: 'blob', captureId: known.id});
  }

  function inspectMediaElement(element, recovering = false) {
    if (!element) return;
    const info = mediaElementSource(element);
    if (!info) return;
    const duration = Number.isFinite(element.duration) ? element.duration : null;
    const fields = recovering ? headerRowFields(playerHeaderStart()) : undefined;
    if (info.stream) {
      const streamId = 'stream-' + hashText(String(info.stream.id || 'default'));
      const signature = `${mediaGeneration}|stream|${streamId}`;
      if (mediaElementSources.get(element) === signature) return;
      mediaElementSources.set(element, signature);
      reportAudio({streamId, kind:'stream', mimeType:'audio/webm', source:'srcObject', duration, fields});
      return;
    }
    const parsed = parseUrl(info.src);
    if (!parsed) return;
    const signature = `${mediaGeneration}|${parsed.href}`;
    if (mediaElementSources.get(element) === signature) return;
    mediaElementSources.set(element, signature);
    if (parsed.protocol === 'blob:' || parsed.protocol === 'data:') {
      const dataMime = parsed.protocol === 'data:' ? /^data:([^;,]+)/i.exec(parsed.href)?.[1] || '' : '';
      let known = capturesByUrl.get(parsed.href);
      if (recovering && !known && parsed.protocol === 'blob:') {
        recoverBlob(element, parsed, signature, duration);
        return;
      }
      known ||= ensureUrlCapture(parsed.href, dataMime);
      if (known.kind === 'mse') {
        const entry = captures.get(known.id);
        reportMse(entry, duration);
      } else {
        reportAudio({url:parsed.href, kind:'blob', mimeType:known.mimeType || dataMime, source:'blob', captureId:known.id, duration, fields});
      }
      return;
    }
    if (isHlsUrl(parsed)) {
      reportAudio({url:parsed.href, kind:'hls', mimeType:'application/vnd.apple.mpegurl', source:'element', duration, fields});
    } else {
      reportAudio({url:parsed.href, kind:'progressive', mimeType:mediaInfoFrom(parsed.href, '').mimeType, source:'element', duration, fields});
    }
  }

  async function recoverBlob(element, url, signature, duration) {
    const generation = mediaGeneration, sequence = mediaSequence;
    let mimeType = '', readable = false;
    try {
      const response = await originalFetch.call(window, url.href);
      readable = response.ok;
      mimeType = normalizeMime(response.headers.get('content-type'));
      response.body?.cancel().catch(() => {});
    } catch { /* An already-open MediaSource is not a downloadable Blob. */ }
    if (element.ended || element.isConnected === false || mediaGeneration !== generation || mediaSequence !== sequence ||
        mediaElementSources.get(element) !== signature || mediaElementSource(element)?.src !== url.href) return;
    const fields = headerRowFields(playerHeaderStart());
    if (readable) {
      const known = ensureUrlCapture(url.href, mimeType);
      reportAudio({url:url.href, kind:'blob', mimeType, source:'blob', captureId:known.id, duration, fields});
    } else {
      reportAudio({streamId:elementStreamId(element), kind:'stream', mimeType:'audio/webm', source:'element', duration, fields});
    }
  }

  function scanCurrentMedia() {
    const elements = document.querySelectorAll('audio, video');
    let playing, paused;
    for (const element of elements) {
      if (element.ended || !mediaElementSource(element)) continue;
      if (element.paused === false) {
        if (playing) return;
        playing = element;
      } else if (element.currentTime > 0) paused = paused === undefined ? element : null;
    }
    const current = playing || paused;
    if (current) inspectMediaElement(current, true);
  }

  function scanMedia(root) {
    try {
      if (!root?.querySelectorAll) return;
      for (const element of root.querySelectorAll('audio, video')) inspectMediaElement(element);
    } catch {}
  }

  function onMediaEvent(event) {
    const target = event?.target;
    const tag = target?.tagName;
    if (tag !== 'AUDIO' && tag !== 'VIDEO') return;
    inspectMediaElement(target);
    if (event.type === 'ended') {
      const streamId = elementStreamId(target);
      if (streamId) send({type: 'verint-media-ended', streamId});
    }
  }

  if (typeof document.addEventListener === 'function') {
    document.addEventListener('click', pickRow, true);
    document.addEventListener('keydown', pickRow, true);
    for (const type of ['play', 'playing', 'loadedmetadata', 'loadstart', 'canplay', 'ended']) {
      document.addEventListener(type, onMediaEvent, true);
    }
  }
  if (typeof MutationObserver === 'function') {
    try {
      const observer = new MutationObserver(records => {
        matchHeaderRow();
        for (const record of records) {
          for (const node of record.addedNodes || []) {
            if (!node) continue;
            if (node.tagName === 'AUDIO' || node.tagName === 'VIDEO') inspectMediaElement(node);
            else scanMedia(node);
          }
        }
      });
      const observe = () => {
        if (document.documentElement) observer.observe(document.documentElement, {
          childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['aria-label'],
        });
      };
      if (document.documentElement) observe();
      else document.addEventListener('DOMContentLoaded', () => { observe(); scanCurrentMedia(); }, {once:true});
    } catch {}
  }
  scanCurrentMedia();

  function captureMedia(request, authorization, status, readBody, contentType, readBuffer) {
    if (request.kind === 'stream' && request.streamId && request.selectionSequence === selectionSequence &&
        request.streamId === selection?.streamId && authorization) {
      send({type: 'verint-auth', url: request.url, authorization, streamId: request.streamId, selectionSequence});
    }
    if (status < 200 || status >= 300) return;
    const url = parseUrl(request.url);
    const mime = normalizeMime(contentType);
    const hls = request.hls || isHlsUrl(url) || /mpegurl/i.test(mime);
    if (hls) {
      Promise.resolve().then(() => readBody()).then(text => {
        if (!text?.trim()) return;
        reportAudio({url: request.url, authorization, kind: 'hls', mimeType: 'application/vnd.apple.mpegurl', playlistText: text, source: 'response'});
      }).catch(() => {});
      return;
    }
    const blobLike = url?.protocol === 'blob:' || url?.protocol === 'data:';
    if (blobLike) {
      let known = capturesByUrl.get(url?.href || request.url);
      if (!known && !isAudioMime(mime) && !/^data:(audio\/|video\/(mp4|webm))/i.test(request.url)) return;
      if (known && known.kind !== 'mse' && mime && !isAudioMime(mime)) return;
      if (!known) known = ensureUrlCapture(request.url, mime);
      const entry = captures.get(known.id);
      if (known.kind === 'mse') {
        reportMse(entry, null, authorization);
      } else {
        reportAudio({url: request.url, authorization, kind: 'blob', mimeType: mime || known.mimeType || entry?.mimeType || '', source: 'blob', captureId: known.id});
      }
    } else if (request.kind === 'audio' || isAudioMime(mime) || isAudioUrl(url)) {
      if (request.kind !== 'stream') {
        const info = mediaInfoFrom(request.url, mime);
        reportAudio({url: request.url, authorization, kind: 'progressive', mimeType: info.mimeType, source: 'response'});
      }
    } else if (request.kind === 'stream') {
      if (!isAudioMime(mime) && !isAudioUrl(url) && !AUDIO_CACHE_EXTENSIONS.has(audioExtension(url))) return;
    } else {
      return;
    }
    if (status === 200 && readBuffer && request.mediaGeneration === mediaGeneration) {
      Promise.resolve().then(() => readBuffer()).then(buffer => {
        if (buffer && request.mediaGeneration === mediaGeneration) cacheResponse(request.url, buffer, mime);
      }).catch(() => {});
    }
  }

  function capture(request, authorization, status, readBody, contentType = '', readBuffer = null) {
    if (!request) return;
    if (request.kind === 'audio' || request.kind === 'probe' || request.kind === 'stream') {
      captureMedia(request, authorization, status, readBody, contentType, readBuffer);
      return;
    }
    if (request.kind !== 'metadata') {
      if (!request.streamId || request.selectionSequence !== selectionSequence ||
          request.streamId !== selection?.streamId) return;
      if (request.kind !== 'manifest') {
        if (authorization) send({type: 'verint-auth', url: request.url, authorization, streamId: request.streamId, selectionSequence});
        return;
      }
    } else if (request.selectionGroup < selectionGroup - 1) {
      return;
    }
    const unreadable = () => {
      if (request.kind === 'manifest' && request === selection) {
        send({type: 'verint-manifest-error', streamId: request.streamId, selectionSequence, reason: 'unreadable'});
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
          type: 'verint-manifest', url: request.url, authorization, text,
          streamId: request.streamId, selectionSequence,
        });
        request.manifestReady = true;
        matchHeaderRow();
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

  function xhrBuffer(xhr) {
    const type = xhr.responseType;
    if (type === 'arraybuffer') return xhr.response ? xhr.response.slice(0) : null;
    if (type === 'blob') return xhr.response?.arrayBuffer?.() || null;
    if (!type || type === 'text') {
      return xhr.responseText && typeof TextEncoder !== 'undefined'
        ? new TextEncoder().encode(xhr.responseText).buffer : null;
    }
    if (type === 'json' && xhr.response != null && typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(JSON.stringify(xhr.response)).buffer;
    }
    return null;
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
    if (target && String(name).toLowerCase() === 'authorization') {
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
      const contentType = typeof this.getResponseHeader === 'function' ? (this.getResponseHeader('content-type') || '') : '';
      const textWanted = request.kind === 'manifest' || request.kind === 'metadata' ||
        ((request.kind === 'audio' || request.kind === 'probe') && (request.hls || /mpegurl/i.test(contentType)));
      capture(request, authorization, this.status, () => xhrText(this, textWanted), contentType, () => xhrBuffer(this));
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
    if (target) {
      try {
        if (isRequest) authorization = input.headers.get('Authorization') || '';
        if (init?.headers) authorization = new Headers(init.headers).get('Authorization') ?? authorization;
      } catch {}
    }
    const request = target && startRequest(target, init?.body, isRequest ? input : null);
    try {
      const response = await originalFetch.apply(this, arguments);
      if (request) {
        const contentType = response.headers?.get?.('content-type') || '';
        capture(request, authorization, response.status, () => response.clone().text(), contentType, () => response.clone().arrayBuffer());
      }
      return response;
    } catch (error) {
      if (request) capture(request, authorization, 0);
      throw error;
    }
  };

  async function fetchBytes(url, headers) {
    const target = parseUrl(url);
    if (target && (target.protocol === 'blob:' || target.protocol === 'data:')) {
      const known = capturesByUrl.get(target.href);
      if (known && known.kind !== 'url') {
        const captured = await capturedBuffer(captures.get(known.id));
        if (captured.buffer) return captured;
      }
      const cached = responseCache.get(target.href);
      if (cached) return {buffer: cached.buffer.slice(0), mimeType: cached.mime || '', cached: true};
    }
    const init = {credentials: 'include', cache: 'no-store', redirect: 'follow'};
    if (headers && Object.keys(headers).length) init.headers = headers;
    try {
      const response = await originalFetch.call(window, url, init);
      if (!response.ok) throw new Error(`HTTP ${response.status} al descargar audio.`);
      const mime = normalizeMime(response.headers?.get?.('content-type') || '');
      const buffer = await response.arrayBuffer();
      return {buffer, mimeType: mime, cached: false};
    } catch (error) {
      const cached = responseCache.get(target?.href);
      if (cached?.buffer) return {buffer: cached.buffer.slice(0), mimeType: cached.mime || '', cached: true};
      throw error;
    }
  }

  async function fetchBytesWithRetry(url, headers) {
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      try { return await fetchBytes(url, headers); }
      catch (error) {
        lastError = error;
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
      }
    }
    throw lastError;
  }

  function postChunk(type, requestId, index, total, mime, buffer, cached = false) {
    if (!port) return;
    const message = {type, requestId, index, total, mime: mime || '', buffer, cached: Boolean(cached)};
    try { port.postMessage(message, [buffer]); }
    catch { port.postMessage(message); }
  }

  function postOrderError(requestId, message, originalTracks = false) {
    send({type: 'verint-media-error', requestId, message: message || 'No se pudo obtener el audio.', originalTracks});
  }

  async function handleFetchMediaOrder(order) {
    const urls = Array.isArray(order.urls) ? order.urls : [];
    if (!urls.length) { postOrderError(order.requestId, 'La orden no incluye URLs.'); return; }
    const headers = order.headers && typeof order.headers === 'object' ? order.headers : {};
    const total = urls.length;
    let cursor = 0, failure = null;
    async function worker() {
      while (!failure && cursor < urls.length) {
        const index = cursor++;
        try {
          const result = await fetchBytesWithRetry(urls[index], headers);
          postChunk('verint-media-chunk', order.requestId, index, total, result.mimeType, result.buffer, result.cached);
        } catch (error) {
          failure = error;
        }
      }
    }
    await Promise.all(Array.from({length: Math.min(6, total)}, worker));
    if (failure) postOrderError(order.requestId, failure.message);
    else send({type: 'verint-media-complete', requestId: order.requestId, total});
  }

  async function handleCaptureMediaOrder(order) {
    const entry = captures.get(order.captureId);
    if (!entry) { postOrderError(order.requestId, 'La captura ya no está disponible.'); return; }
    try {
      if (entry.kind === 'mse') {
        if (entry.buffers.length > 1 && (order.trackCount !== entry.buffers.length || !Number.isInteger(order.trackIndex))) {
          postOrderError(order.requestId, 'Las pistas MediaSource cambiaron; vuelve a iniciar la descarga para conservarlas todas.', true);
          return;
        }
        const selected = entry.buffers[order.trackIndex ?? 0];
        if (!selected || !selected.chunks.length) {
          postOrderError(order.requestId, 'La captura MediaSource no contiene datos.');
          return;
        }
        const chunks = selected.chunks.map(chunk => chunk.slice(0));
        chunks.forEach((buffer, index) => postChunk('verint-mse-chunk', order.requestId, index, chunks.length, selected.mime || mseMime(entry), buffer));
        send({type: 'verint-media-complete', requestId: order.requestId, total:chunks.length});
      } else {
        const captured = await capturedBuffer(entry);
        if (!captured.buffer) { postOrderError(order.requestId, 'La captura no contiene datos.'); return; }
        postChunk('verint-mse-chunk', order.requestId, 0, 1, captured.mimeType || entry.mimeType || '', captured.buffer);
        send({type: 'verint-media-complete', requestId: order.requestId, total:1});
      }
    } catch (error) {
      postOrderError(order.requestId, error.message);
    }
  }

  function handlePortMessage(data) {
    if (!data || typeof data !== 'object') return;
    if (data.type === 'fetch-media') return handleFetchMediaOrder(data);
    if (data.type === 'capture-media') return handleCaptureMediaOrder(data);
    if (data.type === 'start-row-pick') rowPick = data;
    if (data.type === 'stop-row-pick' && rowPick?.requestId === data.requestId) rowPick = null;
  }

  const ready = () => window.postMessage({source: 'verint-audio-exporter', type: 'ready'}, location.origin);
  let acceptingPort = true;
  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin ||
        event.data?.source !== 'verint-audio-bridge') return;
    if (event.data.type === 'probe') { acceptingPort = true; ready(); return; }
    if (!acceptingPort || event.data.type !== 'port' || !event.ports[0]) return;
    acceptingPort = false;
    const reconnecting = Boolean(port);
    port?.close?.();
    port = event.ports[0];
    port.onmessage = event => {
      const data = event?.data;
      if (!data) return;
      Promise.resolve(handlePortMessage(data)).catch(error => {
        if (data.requestId) postOrderError(data.requestId, error.message);
      });
    };
    for (const item of pendingMessages) port.postMessage(item);
    pendingMessages.length = 0;
    if (reconnecting) {
      mediaGeneration++;
      reportedMedia.clear();
      scanCurrentMedia();
    }
  });
  ready();
})();

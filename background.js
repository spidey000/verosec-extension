importScripts('environments.js', 'call-metadata.js', 'panel-access.js');
const DB_NAME='verosec-extension',STORE='operations',DOWNLOADS='temporary-downloads',MAX_UPLOAD=50*1024*1024;
const ACTIVE=new Set(['uploaded','transcribing','transcribed','evaluating','queued','pending']);
const busyTabs=new Set(), panels=new Set(), playerEvents=new Map(), pageOrders=new Map(), pendingCaptures=new Map();
let dbPromise=null,pollTimer=null,pollInFlight=false,uploadRunning=false,offscreenCreating=null;
chrome.sidePanel.setPanelBehavior({openPanelOnActionClick:false}).catch(() => {});
chrome.action.onClicked.addListener(tab => {
  chrome.sidePanel.open({windowId:tab.windowId}).catch(error => console.warn('No se pudo abrir el panel:', error.message));
});
chrome.alarms.create('verosec-poll',{periodInMinutes:0.5});
function openDb() {
  if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      const store = db.objectStoreNames.contains(STORE) ? request.transaction.objectStore(STORE) :
        db.createObjectStore(STORE, {keyPath:'uploadKey'});
      store.createIndex('streamId', 'streamId');
      db.createObjectStore(DOWNLOADS);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { dbPromise = null; reject(request.error); };
  });
  return dbPromise;
}
async function transact(store, mode, run) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error || new Error('No se pudo guardar la operación.'));
    run(tx.objectStore(store), value => { result = value; });
  });
}
function readOp(method, key) {
  return transact(STORE, 'readonly', (store, done) => {
    const request = key === undefined ? store[method]() : store[method](key);
    request.onsuccess = () => done(request.result);
  });
}
function getOps() { return readOp('getAll'); }
function getOp(key) { return readOp('get', key); }
function updateOp(key, patch, expected) {
  return transact(STORE, 'readwrite', (store, done) => {
    const request = store.get(key);
    request.onsuccess = () => {
      if (!request.result || (expected && Object.keys(expected).some(key => request.result[key] !== expected[key]))) return;
      const op = Object.assign(request.result, patch);
      store.put(op);
      done(op);
    };
  });
}
function insertOperation(op) {
  return transact(STORE, 'readwrite', (store, done) => {
    const request = store.index('streamId').openCursor(op.streamId);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) { store.add(op); done(null); }
      else if (operationEnvironment(cursor.value) === op.environment) done(cursor.value);
      else cursor.continue();
    };
  });
}
function stripOp(op) {
  const {audioBlob, callMetadata, ...rest} = op;
  return {...rest, canDownload:Boolean(audioBlob || (op.evaluationId && op.state !== 'withdrawn')),
    canRetry:op.state === 'error' && !op.evaluationId && !op.uncertain && Boolean(audioBlob)};
}
function streamIdFromUrl(url) {
  try { return new URL(url).pathname.match(/\/streamer\/([^/]+)\//i)?.[1] || ''; }
  catch { return ''; }
}
function attr(source, name) {
  return source?.match(new RegExp(`\\s${name}\\s*=\\s*(["'])(.*?)\\1`, 'i'))?.[2] || '';
}
function isoSeconds(value) {
  const match = value.match(/^PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
  return match ? Number(match[1] || 0)*3600 + Number(match[2] || 0)*60 + Number(match[3] || 0) : null;
}
function fillTemplate(template, id, number, time, bandwidth) {
  return template.replace(/\$\$|\$(RepresentationID|Number|Time|Bandwidth)(?:%0([1-9]\d?)d)?\$/g, (token, key, width) => {
    if (token === '$$') return '$';
    const value = {RepresentationID:id, Number:number, Time:time, Bandwidth:bandwidth}[key];
    return width ? String(value).padStart(Number(width), '0') : String(value);
  });
}
function parseDash(xml, manifestUrl, authorization) {
  const unsupported = () => new Error('Manifiesto DASH no compatible.');
  const mpd = xml.match(/<MPD\b[^>]*>/i)?.[0];
  const periods = [...xml.matchAll(/<Period\b[^>]*>/gi)];
  if (!mpd || attr(mpd,'type') === 'dynamic' || periods.length > 1) throw unsupported();
  const adaptations = [...xml.matchAll(/(<AdaptationSet\b[^>]*>)([\s\S]*?)<\/AdaptationSet>/gi)];
  const audio = adaptations.filter(([, tag, body]) =>
    attr(tag, 'contentType') === 'audio' || attr(tag, 'mimeType').startsWith('audio/') ||
    /<Representation\b[^>]*\smimeType\s*=\s*['"]audio\//i.test(body));
  if (!audio.length && adaptations.length > 1) throw unsupported();
  const scopes = audio.length ? audio.map(([scope]) => scope) : [adaptations[0]?.[0] ?? xml];
  const totalSeconds = isoSeconds(attr(periods[0]?.[0],'duration')) ?? isoSeconds(attr(mpd,'mediaPresentationDuration'));
  const streamId = streamIdFromUrl(manifestUrl);
  if (!streamId) throw unsupported();
  let tracks;
  try {
    tracks = scopes.map(scope => parseDashTrack(scope, manifestUrl, totalSeconds, unsupported));
  } catch (error) {
    if (scopes.length > 1) throw new OriginalTracksError('DASH contiene varias pistas y no se pudieron localizar todas.');
    throw error;
  }
  return {manifestUrl, authorization, streamId, totalSeconds, ...tracks[0], ...(tracks.length > 1 && {tracks})};
}

class OriginalTracksError extends Error {}

function parseDashTrack(scope, manifestUrl, totalSeconds, unsupported) {
  const representations = [...scope.matchAll(/(<Representation\b[^>]*?)(?:\/>|>([\s\S]*?)<\/Representation>)/gi)];
  function channels(representation) {
    const tag = representation[2]?.match(/<AudioChannelConfiguration\b[^>]*>/i)?.[0];
    return attr(tag, 'schemeIdUri') === 'urn:mpeg:dash:23003:3:audio_channel_configuration:2011' ?
      Number(attr(tag, 'value')) || 0 : 0;
  }
  let representation = representations[0];
  for (const candidate of representations.slice(1)) {
    if (channels(candidate) > channels(representation)) representation = candidate;
  }
  if (!representation) throw unsupported();
  const templatePattern = /(<SegmentTemplate\b[^>]*?)(?:\/>|>([\s\S]*?)<\/SegmentTemplate>)/i;
  const own = representation[2]?.match(templatePattern);
  const inherited = scope.replace(/<Representation\b[^>]*?(?:\/>|>[\s\S]*?<\/Representation>)/gi, '').match(templatePattern);
  const option = name => attr(own?.[1],name) || attr(inherited?.[1],name);
  const media = option('media'), initialization = option('initialization'), timescale = Number(option('timescale') || 1);
  let number = Number(option('startNumber') || 1);
  const offset = Number(option('presentationTimeOffset') || 0), id = attr(representation[1], 'id');
  const bandwidth = attr(representation[1], 'bandwidth');
  const end = totalSeconds == null ? null : offset + totalSeconds * timescale;
  if (!media || !initialization || !Number.isSafeInteger(timescale) || timescale <= 0 ||
      !Number.isSafeInteger(number) || number < 0 || !Number.isSafeInteger(offset) || offset < 0) throw unsupported();

  const resolve = (template, n, t) =>
    new URL(fillTemplate(template, id, n, t, bandwidth).replaceAll('&amp;', '&'), manifestUrl).href;
  const initUrl = resolve(initialization, number, 0), fragmentUrls = [];
  const timeline = [...(own?.[2] || inherited?.[2] || '').matchAll(/<S\b[^>]*>/gi)];
  function append(count, time, duration) {
    if (!Number.isSafeInteger(count) || count < 1 || fragmentUrls.length + count > 100_000) throw unsupported();
    for (let i = 0; i < count; i++) fragmentUrls.push(resolve(media, number++, time + i*duration));
    return time + count*duration;
  }
  if (timeline.length) {
    let time = 0;
    for (let i = 0; i < timeline.length; i++) {
      const tag = timeline[i][0], explicit = attr(tag,'t'), duration = Number(attr(tag,'d'));
      const repeats = Number(attr(tag,'r') || 0);
      if (explicit) time = Number(explicit);
      if (!Number.isSafeInteger(time) || time < 0 || !Number.isSafeInteger(duration) ||
          duration <= 0 || !Number.isSafeInteger(repeats) || repeats < -1) throw unsupported();
      const next = attr(timeline[i+1]?.[0], 't');
      const limit = next ? Number(next) : end;
      if (repeats === -1 && (limit == null || (!next && i+1 < timeline.length))) throw unsupported();
      time = append(repeats === -1 ? Math.ceil((limit-time)/duration) : repeats+1, time, duration);
    }
  } else {
    const duration = Number(option('duration'));
    if (!Number.isSafeInteger(duration) || duration <= 0 || end == null) throw unsupported();
    append(Math.ceil((end-offset)/duration), offset, duration);
  }
  return {initUrl, fragmentUrls};
}
async function requestName(tabId) {
  const [result] = await chrome.scripting.executeScript({target:{tabId}, func:() => prompt('Nombre del archivo MP4', 'llamada-verint')});
  return sanitizeName(result?.result);
}
async function tabKey(id){return'tab:'+id;}async function getTabState(id){const k=await tabKey(id);return(await chrome.storage.session.get(k))[k]||null;}async function setTabState(id,s){await chrome.storage.session.set({[await tabKey(id)]:s});}
function broadcast(message) { chrome.runtime.sendMessage(message).catch(() => {}); }
function sendProgress({tabId,streamId,environment}, progress) {
  broadcast({type:'UPLOAD_PROGRESS', tabId, streamId, environment, ...progress});
}
function isAllowedMediaUrl(url) {
  try {
    const target = new URL(url);
    return target.protocol === 'http:' || target.protocol === 'https:';
  } catch { return false; }
}
function isVerintHost(url) {
  try {
    const target = new URL(url);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return false;
    const host = target.hostname.toLowerCase();
    return host === 'securitasdirect.local' || host.endsWith('.securitasdirect.local') ||
      host === 'securitasdirect.2.local' || host.endsWith('.securitasdirect.2.local') ||
      host === 'vsdpro.local' || host.endsWith('.vsdpro.local');
  } catch { return false; }
}
function decodeBase64Buffer(text) {
  const binary = atob(text || '');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}
function basicAuthorization(username, password) {
  let raw;
  try { raw = `${decodeURIComponent(username)}:${decodeURIComponent(password)}`; }
  catch { raw = `${username}:${password}`; }
  if (typeof TextEncoder !== 'undefined' && typeof btoa === 'function') {
    const bytes = new TextEncoder().encode(raw);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return 'Basic ' + btoa(binary);
  }
  return 'Basic ' + btoa(unescape(encodeURIComponent(raw)));
}
function prepareMediaRequest(url, authorization) {
  const target = new URL(url);
  let header = authorization || '';
  if (!header && (target.username || target.password)) header = basicAuthorization(target.username, target.password);
  if (target.username || target.password) { target.username = ''; target.password = ''; }
  return {url: target.href, authorization: header};
}
async function fetchBuffer(url, authorization) {
  if (!isAllowedMediaUrl(url)) throw new Error('URL de audio no soportada por fetch directo.');
  const request = prepareMediaRequest(url, authorization);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(request.url, {
        headers: request.authorization ? {Authorization: request.authorization} : {},
        credentials: 'include',
        cache: 'no-store',
        redirect: 'follow',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status} al descargar audio.`);
      return await response.arrayBuffer();
    } catch (error) {
      if (attempt === 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
    }
  }
}
const ORDER_RESPONSE_TYPES = new Set(['verint-media-chunk','verint-mse-chunk','verint-media-complete','verint-media-error']);
function pageOrder(tabId, frameId, payload, timeoutMs = 300000) {
  return new Promise((resolve, reject) => {
    if (tabId == null || typeof chrome.tabs?.sendMessage !== 'function') {
      reject(new Error('No hay una página disponible para descargar el audio.'));
      return;
    }
    const requestId = crypto.randomUUID();
    const entry = {tabId, mode: payload.mode, total: payload.total ?? null, items: new Map(),
      timer: null, settled: false, complete: false, mimeType: '', cached: false};
    const finish = (error, value) => {
      if (entry.settled) return;
      entry.settled = true;
      clearTimeout(entry.timer);
      pageOrders.delete(requestId);
      if (error) reject(error); else resolve(value);
    };
    entry.settle = finish;
    entry.touch = () => {
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => finish(new Error('La página no respondió a tiempo.')), timeoutMs);
    };
    entry.tryFinish = () => {
      if (!entry.complete || entry.total == null || entry.items.size < entry.total) return;
      if (entry.items.size > entry.total) { finish(new Error('La página devolvió más elementos de los esperados.')); return; }
      const buffers = [];
      for (let index = 0; index < entry.total; index++) {
        const item = entry.items.get(index);
        if (!item || item.received !== item.count) return;
        try { buffers.push(decodeBase64Buffer(item.parts.join(''))); }
        catch { finish(new Error('La página devolvió un audio no válido.')); return; }
      }
      if (entry.mode === 'capture') {
        if (buffers.length <= 1) { finish(null, {buffer: buffers[0] || new ArrayBuffer(0), cached: entry.cached}); return; }
        const totalBytes = buffers.reduce((sum, buffer) => sum + buffer.byteLength, 0);
        const merged = new Uint8Array(totalBytes);
        let offset = 0;
        for (const buffer of buffers) { merged.set(new Uint8Array(buffer), offset); offset += buffer.byteLength; }
        finish(null, {buffer: merged.buffer, cached: entry.cached});
      } else {
        finish(null, {buffers, cached: entry.cached});
      }
    };
    entry.touch();
    pageOrders.set(requestId, entry);
    const message = {...payload.message, requestId};
    const sending = frameId == null ? chrome.tabs.sendMessage(tabId, message) : chrome.tabs.sendMessage(tabId, message, {frameId});
    Promise.resolve(sending).catch(() => {
      if (!entry.settled) finish(new Error('El reproductor de la página no está disponible.'));
    });
  });
}
function handlePageOrderMessage(message, sender) {
  const entry = pageOrders.get(message.requestId);
  if (!entry || sender.tab?.id !== entry.tabId) return;
  entry.touch();
  if (message.type === 'verint-media-error') {
    const ErrorType = message.originalTracks ? OriginalTracksError : Error;
    entry.settle(new ErrorType(message.message || 'No se pudo descargar el audio desde la página.'));
    return;
  }
  if (message.type === 'verint-media-complete') {
    if (Number.isSafeInteger(message.total)) entry.total = message.total;
    entry.complete = true;
    if (entry.total == null) entry.total = entry.items.size;
    entry.tryFinish();
    return;
  }
  if (message.type !== 'verint-media-chunk' && message.type !== 'verint-mse-chunk') return;
  if (entry.mode === 'fetch' && message.type !== 'verint-media-chunk') return;
  if (entry.mode === 'capture' && message.type !== 'verint-mse-chunk') return;
  const index = message.index;
  if (!Number.isSafeInteger(index) || index < 0) return;
  if (Number.isSafeInteger(message.total)) {
    if (entry.total == null) entry.total = message.total;
    else if (entry.total !== message.total) { entry.settle(new Error('Respuesta de la página incoherente.')); return; }
  }
  if (entry.total != null && index >= entry.total) { entry.settle(new Error('Índice de audio fuera de rango.')); return; }
  const count = Number.isSafeInteger(message.parts) && message.parts > 0 ? message.parts : 1;
  const part = Number.isSafeInteger(message.part) && message.part >= 0 ? message.part : 0;
  if (part >= count) { entry.settle(new Error('Fragmento de audio no válido.')); return; }
  let item = entry.items.get(index);
  if (!item) { item = {parts: new Array(count), received: 0, count}; entry.items.set(index, item); }
  if (item.count !== count) { entry.settle(new Error('Fragmento de audio no válido.')); return; }
  if (item.parts[part] === undefined) item.received++;
  item.parts[part] = typeof message.buffer === 'string' ? message.buffer : '';
  if (message.mime) entry.mimeType = message.mime;
  if (message.cached) entry.cached = true;
  entry.tryFinish();
}
function pageFetchBuffers(selection, urls, headers) {
  return pageOrder(selection.tabId, selection.frameId, {mode:'fetch', total:urls.length,
    message:{type:'verint-fetch-media', urls, headers}}, 300000);
}
async function pageCaptureMedia(selection, captureId, trackIndex, trackCount) {
  const result = await pageOrder(selection.tabId, selection.frameId, {mode:'capture', total:null,
    message:{type:'verint-capture-media', captureId, trackIndex, trackCount}}, 300000);
  return result?.buffer ?? result;
}
function urlExtension(url) {
  try { return new URL(url).pathname.match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase() || ''; }
  catch { return ''; }
}
const LABEL_BY_EXTENSION = {mp4:'MP4',m4v:'MP4',mov:'MP4',m4a:'M4A',mp3:'MP3',wav:'WAV',aac:'AAC',ogg:'OGG',oga:'OGG',opus:'Opus',webm:'WebM',flac:'FLAC',m3u8:'HLS',ts:'TS',m4s:'DASH'};
const MIME_BY_EXTENSION = {mp4:'audio/mp4',m4v:'audio/mp4',mov:'audio/mp4',m4a:'audio/mp4',m4s:'audio/mp4',mp3:'audio/mpeg',wav:'audio/wav',aac:'audio/aac',ogg:'audio/ogg',oga:'audio/ogg',opus:'audio/ogg',webm:'audio/webm',flac:'audio/flac',m3u8:'application/vnd.apple.mpegurl',ts:'video/mp2t'};
const LABEL_BY_MIME = {'audio/mpeg':'MP3','audio/mp3':'MP3','audio/wav':'WAV','audio/x-wav':'WAV','audio/aac':'AAC','audio/mp4':'MP4','video/mp4':'MP4','audio/ogg':'OGG','application/ogg':'OGG','audio/webm':'WebM','video/webm':'WebM','audio/flac':'FLAC','audio/opus':'Opus','video/mp2t':'TS','application/vnd.apple.mpegurl':'HLS','application/x-mpegurl':'HLS'};
function mediaInfo(url, mime) {
  const clean = String(mime || '').split(';')[0].trim().toLowerCase();
  const ext = urlExtension(url);
  const mimeType = clean && clean !== 'application/octet-stream' ? clean : (MIME_BY_EXTENSION[ext] || clean || 'application/octet-stream');
  const label = LABEL_BY_EXTENSION[ext] || LABEL_BY_MIME[clean] || (clean.startsWith('audio/') ? clean.slice(6).toUpperCase() : 'Audio');
  return {mimeType, label};
}
function extensionForMime(mime) {
  const clean = String(mime || '').split(';')[0].trim().toLowerCase();
  if (clean === 'audio/webm' || clean === 'video/webm') return '.webm';
  if (clean === 'audio/mpeg' || clean === 'audio/mp3') return '.mp3';
  if (['audio/wav', 'audio/x-wav', 'audio/wave'].includes(clean)) return '.wav';
  if (['audio/aac', 'audio/aacp'].includes(clean)) return '.aac';
  if (['audio/ogg', 'application/ogg', 'audio/opus'].includes(clean)) return '.ogg';
  if (clean === 'audio/flac') return '.flac';
  if (['video/mp2t', 'audio/mp2t'].includes(clean)) return '.ts';
  return '.mp4';
}
function mediaName(name, extension = '.mp4') {
  return `${sanitizeName(name) || 'llamada-verint'}${extension || '.mp4'}`;
}
function hlsAttribute(line, name) {
  const pattern = new RegExp(`(?:^|[:,])${name}=("?)([^",]*)\\1`, 'i');
  return pattern.exec(line)?.[2] || '';
}
function hlsSequenceIv(sequence) {
  const iv = new Uint8Array(16);
  let value = BigInt(Math.max(0, Number(sequence) || 0));
  for (let i = 15; i >= 0 && value > 0n; i--) { iv[i] = Number(value & 0xffn); value >>= 8n; }
  return Array.from(iv, byte => byte.toString(16).padStart(2, '0')).join('');
}
function parseHls(text, playlistUrl) {
  if (typeof text !== 'string' || !text.includes('#EXTM3U')) throw new Error('Lista HLS no compatible.');
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.some(line => line.startsWith('#EXT-X-STREAM-INF'))) {
    const renditions = lines.filter(line => line.startsWith('#EXT-X-MEDIA:') && hlsAttribute(line, 'TYPE') === 'AUDIO');
    const variants = new Set();
    const inBandGroups = new Set();
    for (const rendition of renditions) {
      const uri = hlsAttribute(rendition, 'URI');
      if (uri) variants.add(new URL(uri, playlistUrl).href);
      else inBandGroups.add(hlsAttribute(rendition, 'GROUP-ID'));
    }
    let best = '', bestScore = -1;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
      let uri = '';
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].startsWith('#')) continue;
        uri = lines[j];
        break;
      }
      if (!uri) continue;
      const group = hlsAttribute(lines[i], 'AUDIO');
      if (inBandGroups.delete(group)) variants.add(new URL(uri, playlistUrl).href);
      const score = (/CODECS=.*(?:mp4a|aac|opus|mp3)/i.test(lines[i]) ? 2 : 0) + (/AUDIO=/i.test(lines[i]) ? 1 : 0);
      if (score > bestScore) { bestScore = score; best = new URL(uri, playlistUrl).href; }
    }
    if (inBandGroups.size) throw new OriginalTracksError('HLS anuncia pistas de audio sin una variante que las contenga.');
    if (!variants.size && best) variants.add(best);
    if (!variants.size) throw new Error('Lista HLS maestra sin variantes.');
    return {kind:'master', variantUrls:[...variants]};
  }
  const initMaps = lines.filter(line => line.startsWith('#EXT-X-MAP:'));
  if (lines.some(line => line.startsWith('#EXT-X-BYTERANGE:')) || initMaps.length > 1 ||
      (initMaps[0] && hlsAttribute(initMaps[0], 'BYTERANGE'))) {
    throw new OriginalTracksError('No se puede conservar el audio original de esta lista HLS con rangos o varias inicializaciones.');
  }
  const initLine = initMaps[0];
  const initUrl = initLine ? new URL(hlsAttribute(initLine, 'URI'), playlistUrl).href : '';
  const mediaSequenceLine = lines.find(line => line.startsWith('#EXT-X-MEDIA-SEQUENCE:'));
  const mediaSequence = Number(mediaSequenceLine?.split(':')[1] || 0) || 0;
  const fragmentUrls = [], keys = [];
  let totalSeconds = 0, duration = 0, expectSegment = false, currentKey = null;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-KEY:')) {
      const method = hlsAttribute(line, 'METHOD').toUpperCase();
      if (!method || method === 'NONE') currentKey = null;
      else if (method === 'AES-128') {
        const uri = hlsAttribute(line, 'URI');
        if (!uri) throw new Error('Clave HLS sin URI.');
        currentKey = {uri:new URL(uri, playlistUrl).href, iv:hlsAttribute(line, 'IV') || ''};
      } else throw new Error(`Cifrado HLS no compatible: ${method}.`);
    } else if (line.startsWith('#EXTINF:')) {
      const match = /^#EXTINF:([\d.]+)/i.exec(line);
      duration = match ? Number(match[1]) : 0;
      expectSegment = true;
    } else if (!line.startsWith('#') && expectSegment) {
      const index = fragmentUrls.length;
      fragmentUrls.push(new URL(line, playlistUrl).href);
      keys.push(currentKey ? {uri:currentKey.uri, iv:currentKey.iv || hlsSequenceIv(mediaSequence + index)} : null);
      totalSeconds += duration;
      expectSegment = false;
    }
  }
  if (!fragmentUrls.length) throw new Error('Lista HLS sin segmentos.');
  return {kind:'media', initUrl, fragmentUrls, totalSeconds, keys};
}
function hlsMimeType(playlist) {
  if (playlist?.initUrl) return 'audio/mp4';
  const ext = urlExtension(playlist?.fragmentUrls?.[0] || '');
  if (ext === 'ts') return 'video/mp2t';
  if (ext === 'aac') return 'audio/aac';
  if (ext === 'mp3') return 'audio/mpeg';
  if (ext === 'webm') return 'audio/webm';
  if (['mp4', 'm4s', 'm4a'].includes(ext)) return 'audio/mp4';
  return 'video/mp2t';
}
function hexToBytes(value) {
  const clean = String(value || '').replace(/^0x/i, '');
  if (!/^[0-9a-f]+$/i.test(clean) || clean.length % 2) throw new Error('IV HLS no válido.');
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}
async function decryptAes128Cbc(buffer, keyBytes, ivBytes) {
  if (!crypto?.subtle) throw new Error('Chrome no permite descifrar HLS AES-128.');
  if (ivBytes.length !== 16) throw new Error('IV HLS no válido.');
  const key = await crypto.subtle.importKey('raw', keyBytes, {name:'AES-CBC'}, false, ['decrypt']);
  return crypto.subtle.decrypt({name:'AES-CBC', iv:ivBytes}, key, buffer);
}
async function pageFetchOne(selection, url, authorization, info) {
  if (selection?.tabId == null) throw new Error('Este audio requiere descargarlo desde la página.');
  let request = {url, authorization: authorization || ''};
  if (isAllowedMediaUrl(url)) request = prepareMediaRequest(url, authorization);
  const headers = request.authorization ? {Authorization: request.authorization} : {};
  const result = await pageFetchBuffers(selection, [request.url], headers);
  const buffer = result?.buffers?.[0];
  if (!buffer) throw new Error('La página devolvió un audio vacío.');
  info.usedPage = true;
  info.fallback = true;
  info.transport = result?.cached ? 'cache' : 'page';
  return buffer;
}
async function loadPlanBuffer(selection, plan, url, info) {
  if (typeof url === 'string' && url.startsWith('capture:')) {
    info.usedPage = true;
    info.transport = 'capture';
    info.capture = true;
    sendProgress(selection, {stage:'capturing', percent:0, method:info.method, fallback:false,
      message:`Capturando ${info.method}…`});
    return pageCaptureMedia(selection, url.slice(8), plan.trackIndex, plan.trackCount);
  }
  const authorization = isAllowedMediaUrl(url) && isAllowedMediaUrl(plan.manifestUrl) &&
    new URL(url).origin !== new URL(plan.manifestUrl).origin ? '' : plan.authorization;
  if (isAllowedMediaUrl(url) || !/^(blob:|data:|capture:)/i.test(String(url || ''))) {
    try { return await fetchBuffer(url, authorization); }
    catch (error) {
      if (selection?.tabId == null) throw error;
      try { return await pageFetchOne(selection, url, authorization, info); }
      catch (fallbackError) {
        throw new Error(`No se pudo descargar el audio (${error.message}). Respaldo desde la página: ${fallbackError.message}`);
      }
    }
  }
  return pageFetchOne(selection, url, authorization, info);
}
async function readHlsPlaylist(selection, plan, url, info) {
  const buffer = await loadPlanBuffer(selection, plan, url, info);
  return parseHls(new TextDecoder().decode(buffer), url);
}
async function expandTrackPlans(selection, plan, info, localOnly) {
  const split = tracks => {
    if (tracks.length > 1) {
      info.multipleTracks = true;
      if (!localOnly) throw new OriginalTracksError('Hay varias pistas originales. Usa la descarga local para guardar todas por separado.');
    }
    return tracks;
  };
  if (plan.tracks) return split(plan.tracks).map(track => ({...plan, ...track}));
  if (plan.kind !== 'hls' || !plan.needsPlaylist) return [plan];
  const root = plan.variantUrls ? {kind:'master', variantUrls:plan.variantUrls} :
    await readHlsPlaylist(selection, plan, plan.manifestUrl, info);
  const mediaPlan = playlist => ({...plan, ...playlist, needsPlaylist:false, mimeType:hlsMimeType(playlist)});
  if (root.kind !== 'master') return [mediaPlan(root)];
  const tracks = [];
  for (const url of split(root.variantUrls)) {
    const playlist = await readHlsPlaylist(selection, plan, url, info);
    if (playlist.kind === 'master') throw new OriginalTracksError('No se pudieron identificar todas las pistas HLS.');
    tracks.push(mediaPlan(playlist));
  }
  return tracks;
}
async function assembleAudio(selection, plan, maxBytes = Infinity, info = {}) {
  info.method ??= plan.method || (plan.kind === 'dash' ? 'DASH' : plan.kind || 'audio');
  info.transport ??= 'service-worker';
  info.usedPage ??= false;
  info.fallback ??= false;
  const hasInit = Boolean(plan.initUrl);
  const fragmentUrls = Array.isArray(plan.fragmentUrls) ? plan.fragmentUrls : [];
  const total = fragmentUrls.length + (hasInit ? 1 : 0);
  if (!total) throw new Error('El audio no contiene elementos descargables.');
  const parts = new Array(total);
  let completed = 0, lastPercent = -1, bytes = 0, cursor = 0, failure;
  const keyCache = new Map();
  const report = () => {
    const percent = Math.floor(completed / total * 100);
    if (percent === lastPercent && completed !== total) return;
    lastPercent = percent;
    const label = info.transport === 'capture' ? `Capturando ${info.method}` :
      info.transport === 'cache' ? `Capturando respuestas del reproductor (${info.method})` :
      `Descargando audio (${info.method}${info.usedPage ? ', desde la página' : ', directo'})`;
    sendProgress(selection, {stage:'downloading', percent, completed, total, method:info.method,
      fallback:Boolean(info.fallback), message:`${label}: ${completed}/${total} elementos`});
  };
  async function loadItem(index, url, keySpec) {
    let buffer = await loadPlanBuffer(selection, plan, url, info);
    if (keySpec) {
      let keyBytes = keyCache.get(keySpec.uri);
      if (!keyBytes) {
        keyBytes = await loadPlanBuffer(selection, plan, keySpec.uri, info);
        keyCache.set(keySpec.uri, keyBytes);
      }
      buffer = await decryptAes128Cbc(buffer, new Uint8Array(keyBytes), hexToBytes(keySpec.iv));
    }
    bytes += buffer.byteLength;
    if (bytes > maxBytes) throw new Error('El audio supera el límite de 50 MiB de Verosec.');
    parts[index] = buffer;
    completed++;
    report();
  }
  if (hasInit) await loadItem(0, plan.initUrl, null);
  async function worker() {
    while (!failure && cursor < fragmentUrls.length) {
      const index = cursor++;
      try { await loadItem(index + (hasInit ? 1 : 0), fragmentUrls[index], plan.keys?.[index] || null); }
      catch (error) { failure ??= error; }
    }
  }
  if (fragmentUrls.length) await Promise.all(Array.from({length:Math.min(6, fragmentUrls.length)}, worker));
  if (failure) throw failure;
  const mimeType = plan.mimeType || (hasInit ? 'audio/mp4' : 'application/octet-stream');
  info.mimeType = mimeType;
  return new Blob(parts, {type:mimeType});
}
async function captureTabAudio(selection, info) {
  if (selection?.tabId == null) throw new Error('No hay pestaña para capturar el audio.');
  if (!chrome.tabCapture?.getMediaStreamId) throw new Error('Chrome no permite capturar el audio de la pestaña.');
  const streamId = await chrome.tabCapture.getMediaStreamId({targetTabId:selection.tabId});
  info.method = info.method || 'Captura en tiempo real';
  info.transport = 'tabCapture';
  info.usedPage = true;
  info.fallback = true;
  info.capture = true;
  const key = crypto.randomUUID();
  const capture = {key, streamId:selection.streamId, tabId:selection.tabId};
  const stopped = new Promise((resolve, reject) => { capture.resolve = resolve; capture.reject = reject; });
  pendingCaptures.set(selection.tabId, capture);
  sendProgress(selection, {stage:'capturing', percent:0, method:info.method, fallback:true,
    message:'Capturando el audio de la pestaña en tiempo real. Pulsa «Detener captura» o espera a que termine la reproducción.'});
  try {
    await offscreenMessage('START_CAPTURE', {streamId, key});
    await stopped;
  } catch (error) {
    pendingCaptures.delete(selection.tabId);
    await offscreenMessage('STOP_CAPTURE', {key, discard:true}).catch(() => {});
    throw error;
  }
  pendingCaptures.delete(selection.tabId);
  await offscreenMessage('STOP_CAPTURE', {key});
  const blob = await transact(DOWNLOADS, 'readonly', (store, done) => {
    const request = store.get(key);
    request.onsuccess = () => done(request.result);
  });
  await transact(DOWNLOADS, 'readwrite', store => store.delete(key));
  if (!blob) throw new Error('La captura no produjo audio.');
  info.mimeType = blob.type || 'audio/webm';
  return blob;
}
function extractPlan(selection, plan, maxBytes, info) {
  return plan.kind === 'stream' ? captureTabAudio(selection, info) : assembleAudio(selection, plan, maxBytes, info);
}
async function fetchJson(environment,path,options={}){const r=await fetch(ENVIRONMENTS[environment].origin+path,{cache:'no-store',...options}),text=await r.text();let data={};try{data=JSON.parse(text);}catch{}return{ok:r.ok,status:r.status,data};}
async function confirmUpload(op,data){const patch={evaluationId:data.id,status:data.status||'uploaded',queueState:data.queue_state??null,position:data.position??null,runGeneration:data.run_generation??null,score:data.score??null,errorMessage:data.error_message??null,state:'uploaded',audioBlob:null,callMetadata:null,updatedAt:Date.now(),lastSyncAt:Date.now()};await updateOp(op.uploadKey,patch);broadcast({type:'STATE_UPDATED'});resumePolling();}
async function retryLater(op,message){const attempts=(op.attempts||0)+1,delay=Math.min(60000,2000*Math.pow(2,Math.min(attempts,5)));await updateOp(op.uploadKey,{state:'uploading',attempts,nextRetryAt:Date.now()+delay,errorMessage:message,updatedAt:Date.now()});broadcast({type:'STATE_UPDATED'});}
async function failUpload(op, message, uncertain = false) {
  await updateOp(op.uploadKey, {state:'error', errorMessage:message, uncertain, updatedAt:Date.now()});
  broadcast({type:'STATE_UPDATED'});
}

async function uploadOperation(op) {
  const environment = operationEnvironment(op);
  const keyed = ENVIRONMENTS[environment].queue;
  const uncertain = () => failUpload(op, 'No se pudo confirmar la subida. Comprueba el histórico antes de volver a enviar.', true);
  const headers = keyed ? {'Idempotency-Key':op.uploadKey} : undefined;
  if (op.state === 'uploading') {
    if (!keyed) return uncertain();
    let found;
    try {
      found = await fetchJson(environment, '/api/evaluations/by-upload-key', {headers});
    } catch (error) {
      return retryLater(op, error.message);
    }
    if (found.ok && found.data.id) return confirmUpload(op, found.data);
    if (found.status === 410) return failUpload(op, 'La subida fue retirada.', true);
    if (found.status === 409) return failUpload(op, 'La clave de subida está en conflicto.', true);
    if (found.status !== 404) return retryLater(op, found.data.detail || `HTTP ${found.status} al comprobar la subida.`);
  }
  if (!op.audioBlob) return failUpload(op, 'No se conserva el audio temporal para reintentar.');
  if (op.audioBlob.size > MAX_UPLOAD) return failUpload(op, 'El audio supera el límite de 50 MiB de Verosec.');
  let {callMetadata} = op;
  const needsTimingDecision = callMetadata?.extraction_finished_at && !callMetadata.upload_started_at;
  let supportsTiming = false;
  if (needsTimingDecision) {
    const health = await fetchJson(environment, '/api/health', {signal:AbortSignal.timeout(5000)}).catch(() => null);
    supportsTiming = health?.ok && health.data.call_metadata_timestamps === true;
  }
  const startedAt = Date.now();
  const patch = {state:'uploading', attempts:(op.attempts||0)+1, nextRetryAt:0, updatedAt:startedAt};
  if (needsTimingDecision) {
    // Persist the exact payload before the first POST, including the legacy decision.
    if (supportsTiming) callMetadata = {...callMetadata, upload_started_at:new Date(startedAt).toISOString()};
    else {
      const {extract_button_pressed_at, extraction_finished_at, ...legacyMetadata} = callMetadata;
      callMetadata = Object.keys(legacyMetadata).length ? legacyMetadata : null;
    }
    patch.callMetadata = callMetadata;
  }
  await updateOp(op.uploadKey, patch);
  const body = new FormData();
  body.append('file', op.audioBlob, `${op.userFilename}${op.fileExtension || extensionForMime(op.audioBlob.type)}`);
  body.append('user_filename', op.userFilename);
  body.append('previous_call', op.previousCall ? 'true' : 'false');
  if (callMetadata) body.append('call_metadata', JSON.stringify(callMetadata));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  let response;
  try {
    response = await fetchJson(environment, '/api/upload', {method:'POST', body, headers, signal:controller.signal});
  } catch (error) {
    return keyed ? retryLater(op, error.name === 'AbortError' ? 'Tiempo de espera agotado.' : error.message) : uncertain();
  } finally {
    clearTimeout(timer);
  }
  if (response.ok && response.data.id) return confirmUpload(op, response.data);
  const message = response.data.detail || `HTTP ${response.status}`;
  if ([400,409,410,413,422].includes(response.status)) return failUpload(op, message);
  return keyed ? retryLater(op, message) : uncertain();
}
async function processUploads(){if(uploadRunning)return;uploadRunning=true;try{while(true){const ops=(await getOps()).filter(o=>['prepared','uploading'].includes(o.state)).sort((a,b)=>a.createdAt-b.createdAt);if(!ops.length)break;const now=Date.now(),op=ops.find(o=>!o.nextRetryAt||o.nextRetryAt<=now);if(!op){const next=Math.min(...ops.map(o=>o.nextRetryAt||now));setTimeout(processUploads,Math.max(1000,next-now));break;}await uploadOperation(op);}}finally{uploadRunning=false;}}
function isVerintPage(url) { return isVerintHost(url); }

async function activeVerintTab() {
  const [tab] = await chrome.tabs.query({active:true, lastFocusedWindow:true});
  return tab?.id != null && isVerintPage(tab.url) ? tab : null;
}

const playerConnections = new Map();
function connectOpenPlayer(tabId) {
  const existing = playerConnections.get(tabId);
  if (existing) return existing;
  const connection = (async () => {
    const target = {tabId, allFrames:true};
    const probe = {target, world:'MAIN', func:() => ({
      url:location.href,
      hasMetadata:typeof callStartKey === 'function' && typeof normalizeCallMetadata === 'function',
    })};
    const frames = await chrome.scripting.executeScript(probe).catch(() =>
      chrome.scripting.executeScript({...probe, target:{tabId}}));
    if (!frames.some(frame => frame.frameId === 0 && isVerintHost(frame.result?.url))) return;
    const allowed = frames.filter(frame => frame.documentId && isVerintHost(frame.result?.url));
    const documentIds = allowed.map(frame => frame.documentId);
    if (!documentIds.length) return;
    const needsMetadata = allowed.filter(frame => !frame.result.hasMetadata).map(frame => frame.documentId);
    if (needsMetadata.length) await chrome.scripting.executeScript({
      target:{tabId, documentIds:needsMetadata}, world:'MAIN', files:['call-metadata.js'],
    });
    const documents = {tabId, documentIds};
    await Promise.all([
      chrome.scripting.executeScript({target:documents, files:['bridge.js']}),
      chrome.scripting.executeScript({target:documents, world:'MAIN', files:['page-hook.js']}),
    ]);
  })().catch(error => {
    if (playerConnections.get(tabId) === connection) playerConnections.delete(tabId);
    console.warn('No se pudo conectar al reproductor abierto:', error.message);
  });
  playerConnections.set(tabId, connection);
  return connection;
}

async function connectOpenVerintTabs() {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.filter(tab => tab.id != null && isVerintPage(tab.url)).map(tab => connectOpenPlayer(tab.id)));
}

async function confirmedCall(tabId, streamId) {
  const active = await activeVerintTab();
  const state = active?.id === tabId ? await getTabState(tabId) : null;
  if (!state?.plan || state.plan.streamId !== streamId) {
    throw new Error('La llamada activa cambió. Confirma la llamada que muestra el panel.');
  }
  return state;
}

function activeRowPick(state) {
  return state?.plan && !state.metadata && state.rowPick?.expires > Date.now() ? state.rowPick : null;
}

function stopRowPick(tabId, state) {
  const requestId = state.rowPick?.id;
  if (!requestId) return;
  delete state.rowPick;
  chrome.tabs.sendMessage(tabId, {type:'verint-stop-row-pick', requestId}).catch(() => {});
}

async function changeRowPick(message) {
  const {tabId, streamId} = message;
  const state = await confirmedCall(tabId, streamId);
  if (message.type === 'CANCEL_ROW_PICK') {
    if (state.rowPick?.id !== message.requestId) return;
    stopRowPick(tabId, state);
  } else {
    if (state.metadata || busyTabs.has(tabId)) throw new Error('La selección manual no está disponible para esta llamada.');
    if (activeRowPick(state)) return;
    const rowPick = {id:crypto.randomUUID(), expires:Date.now() + 60_000};
    const response = await chrome.tabs.sendMessage(tabId, {type:'verint-start-row-pick', requestId:rowPick.id, expires:rowPick.expires}).catch(() => null);
    if (!response?.ok) throw new Error('No se pudo activar la selección. Vuelve a abrir el panel de la extensión.');
    state.rowPick = rowPick;
  }
  await setTabState(tabId, state);
  broadcast({type:'ACTIVE_UPDATED'});
}

async function handleTab(selection, localOnly = false, quick = null) {
  const {tabId, streamId, environment, previousCall, extractButtonPressedAt} = selection;
  if (busyTabs.has(tabId)) throw new Error('Ya se está preparando esta pestaña.');
  busyTabs.add(tabId);
  try {
    if (environment !== await selectedEnvironment()) throw new Error('El entorno cambió. Confirma de nuevo.');
    const readCall = quick ? () => readQuickCall(quick) : () => confirmedCall(tabId, streamId);
    const initial = await readCall();
    if (activeRowPick(initial)) throw new Error('Selecciona una fila o cancela la selección antes de extraer.');
    const {plan, metadata, frameId} = initial;
    if (plan.kind === 'stream' && selection.allowMixedCapture !== true) {
      throw new OriginalTracksError('La captura en tiempo real no puede garantizar las pistas originales.');
    }
    const targetSelection = {...selection, frameId};
    const revalidate = async () => {
      if (environment !== await selectedEnvironment()) throw new Error('El entorno cambió. Confirma de nuevo.');
      const current = await readCall();
      if (current.selectionSequence !== initial.selectionSequence || current.documentId !== initial.documentId ||
          current.plan.kind !== plan.kind || (plan.kind !== 'dash' && current.mediaSequence !== initial.mediaSequence)) {
        throw new Error('La selección del reproductor cambió. Confirma de nuevo.');
      }
      return current;
    };
    if (!localOnly) {
      const existing = (await getOps()).find(op => op.streamId === streamId && operationEnvironment(op) === environment);
      if (existing) return reportExisting(selection, existing);
    }
    const baseName = suggestCallFilename(metadata, await selectedFilenameFields()) ||
      (quick ? sanitizeName(`llamada-verint-${extractButtonPressedAt}`) : await requestName(tabId));
    if (!baseName) throw new Error('Indica un nombre para el archivo.');
    await revalidate();
    sendProgress(selection, {stage:'downloading', percent:0, method:plan.method || plan.kind || 'audio',
      message:'Preparando la extracción del audio.'});
    const info = {method:plan.method || plan.kind || 'audio'};
    const maxBytes = localOnly ? Infinity : MAX_UPLOAD;
    const extractTracks = async candidate => {
      const tracks = await expandTrackPlans(targetSelection, candidate, info, localOnly);
      const files = [];
      for (const track of tracks) {
        const blob = await extractPlan(targetSelection, track, maxBytes, info);
        files.push({blob, extension:extensionForMime(info.mimeType || blob.type)});
      }
      return files;
    };
    let files;
    try {
      files = await extractTracks(plan);
    } catch (primaryError) {
      const {fallbackPlan:fallback} = await revalidate();
      if (!fallback || fallback.kind === 'stream' || fallback === plan || plan.kind === 'stream' ||
          info.multipleTracks || primaryError instanceof OriginalTracksError) throw primaryError;
      info.usedFallbackPlan = true;
      info.fallback = true;
      info.method = fallback.method || fallback.kind || 'respaldo';
      info.transport = fallback.kind === 'mse' || fallback.kind === 'blob' ? 'capture' : 'page';
      sendProgress(selection, {stage:'downloading', percent:0, fallback:true, method:info.method,
        message:`La descarga directa falló (${primaryError.message}). Usando respaldo: ${info.method}.`});
      files = await extractTracks(fallback);
    }
    const extractionFinishedAt = localOnly ? null : new Date().toISOString();
    await revalidate();
    const fallbackNote = info.fallback ?
      ` Respaldo: ${info.transport === 'tabCapture' ? 'captura en tiempo real' :
        info.transport === 'page' ? 'descarga desde la página' :
        info.transport === 'cache' ? 'respuestas del reproductor' : 'captura de la página'}.` : '';
    if (localOnly) {
      for (const [index, {blob, extension}] of files.entries()) {
        const name = files.length > 1 ? `${baseName.slice(0, 40)}-pista-${index + 1}` : baseName;
        await downloadLocal(blob, name, extension);
      }
      sendProgress(selection, {stage:'done', percent:100, method:info.method,
        message:`${files.length > 1 ? `${files.length} pistas originales: descargas iniciadas` : 'Descarga iniciada'} (${info.method}).${fallbackNote}`});
      return {ok:true, downloads:files.length};
    }
    const [{blob:audioBlob, extension}] = files;
    const callMetadata = {...metadata, extraction_finished_at:extractionFinishedAt};
    if (extractButtonPressedAt) callMetadata.extract_button_pressed_at = extractButtonPressedAt;
    const now = Date.now();
    const duplicate = await insertOperation({uploadKey:crypto.randomUUID(), environment, streamId, userFilename:baseName,
      fileExtension:extension, mimeType:info.mimeType || audioBlob.type || '', extractionMethod:info.method,
      previousCall:Boolean(previousCall), callMetadata, createdAt:now, updatedAt:now,
      state:'prepared', attempts:0, nextRetryAt:0, audioBlob});
    if (duplicate) return reportExisting(selection, duplicate);
    sendProgress(selection, {stage:'done', percent:100, method:info.method,
      message:`Llamada preparada y añadida a la cola de subida. Método: ${info.method}.${fallbackNote}`});
    broadcast({type:'STATE_UPDATED'});
    processUploads();
  } finally { busyTabs.delete(tabId); }
}
function reportExisting(selection, op) {
  if (op.state === 'error' || op.state === 'withdrawn') {
    throw new Error(op.errorMessage || 'Revisa la operación en Mis llamadas.');
  }
  sendProgress(selection, {stage:'done', percent:100, message:op.evaluationId ?
    `Esta llamada ya está en Verosec (#${op.evaluationId}).` : 'Esta llamada ya está en la cola de subida.'});
}
async function getActiveMedia() {
  const tab = await activeVerintTab();
  if (!tab) return {active:null, mediaStatus:'outside'};
  let state = await getTabState(tab.id);
  if (!state) {
    await connectOpenPlayer(tab.id);
    state = await getTabState(tab.id);
  }
  const callMetadata = state?.metadata ?? null;
  if (!state?.plan) return {active:null, mediaStatus:state?.mediaStatus ?? 'not-connected', callMetadata};
  const {plan} = state;
  const fragmentCount = Array.isArray(plan.fragmentUrls) ? plan.fragmentUrls.length : 0;
  const fragments = plan.kind === 'stream' ? 1 : fragmentCount || (plan.initUrl || plan.kind === 'hls' ? 1 : 0);
  return {mediaStatus:'ready', callMetadata, rowPick:activeRowPick(state)?.id, active:{
    tabId:tab.id, streamId:plan.streamId, fragments, totalSeconds:plan.totalSeconds ?? null,
    method:plan.method || plan.kind || 'audio',
    originalTrackFiles:plan.tracks?.length || plan.variantUrls?.length || null,
    mixedCapture:plan.kind === 'stream',
    extension:extensionForMime(plan.mimeType || ''),
    suggestedName:suggestCallFilename(callMetadata, await selectedFilenameFields()),
  }};
}
async function getState(environment) {
  const ops = (await getOps()).filter(op => operationEnvironment(op) === environment);
  return {...await getActiveMedia(), operations:ops.map(stripOp).sort((a,b) => b.createdAt-a.createdAt)};
}

function needsPolling(op) {
  return op.evaluationId && (ACTIVE.has(op.status) || (op.status === 'done' && op.state !== 'done'));
}

function evaluationPath(op) {
  return `/api/evaluations/${encodeURIComponent(op.evaluationId)}`;
}

function readyAt(item) {
  if (!item || !ACTIVE.has(item.status) || !['queued','running'].includes(item.queue_state)) return null;
  const deadline = Date.parse(item.estimate?.ready_at);
  return Number.isFinite(deadline) ? deadline : null;
}

async function applyEvaluation(op, data, queueItem, total) {
  const status = data.status;
  const generation = data.run_generation ?? op.runGeneration ?? null;
  const estimatedReadyAt = readyAt(queueItem);
  const patch = {
    status, runGeneration:generation, queueState:queueItem?.queue_state ?? null,
    position:queueItem?.position ?? null, total:queueItem ? total : null,
    errorMessage:data.error_message ?? null, deepseekAttempt:data.deepseek_attempt ?? null,
    deepseekMaxAttempts:data.deepseek_max_attempts ?? null,
    state:status === 'done' || status === 'error' ? status : 'uploaded',
    score:data.evaluation?.score ?? data.score ?? null,
    estimatedReadyAt, estimateSamples:estimatedReadyAt === null ? null : queueItem.estimate.sample_count ?? null,
    estimateUnavailable:false,
  };
  if (status === 'done' && operationEnvironment(op) === 'dev') {
    let result;
    try { result = await fetchJson('dev', `${evaluationPath(op)}/result`); }
    catch { /* Leave the result pending; the next poll will confirm it. */ }
    if (!result?.ok || result.data.status !== 'done' || generation == null ||
        String(result.data.run_generation) !== String(generation)) {
      patch.state = 'uploaded';
      patch.score = null;
    } else {
      patch.score = result.data.evaluation?.score ?? result.data.score ?? patch.score;
    }
  }
  const notify = patch.state === 'done' && (generation == null ? op.state !== 'done' :
    String(op.notifiedGeneration ?? (op.state === 'done' ? op.runGeneration : null)) !== String(generation));
  if (notify) patch.notifiedGeneration = generation;
  const changed = Object.entries(patch).some(([key, value]) => (op[key] ?? null) !== value);
  const saved = await updateOp(op.uploadKey, {...patch, ...(changed && {updatedAt:Date.now()}), lastSyncAt:Date.now()},
    {updatedAt:op.updatedAt, runGeneration:op.runGeneration, status:op.status});
  if (saved && notify) await playDoneSound();
  return Boolean(saved && changed);
}

async function pollById(op, environment) {
  const path = evaluationPath(op) + (ENVIRONMENTS[environment].queue ? '/status' : '');
  const response = await fetchJson(environment, path);
  if (response.status === 404) {
    await updateOp(op.uploadKey, {status:'withdrawn', state:'withdrawn', queueState:null, position:null, total:null,
      estimatedReadyAt:null, estimateSamples:null, estimateUnavailable:false, errorMessage:'La evaluación ya no existe o fue retirada.',
      updatedAt:Date.now(), lastSyncAt:Date.now()});
    return true;
  }
  if (response.ok && response.data.status) return applyEvaluation(op, response.data);
  return false;
}

async function pollLoop() {
  pollTimer = null;
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const ops = (await getOps()).filter(needsPolling);
    const dev = ops.filter(op => operationEnvironment(op) === 'dev');
    for (let start = 0; start < dev.length; start += 100) {
      const batch = dev.slice(start, start + 100);
      const params = new URLSearchParams();
      for (const op of batch) params.append('ids', op.evaluationId);
      let response;
      try { response = await fetchJson('dev', `/api/evaluations/queue?${params}`); }
      catch { /* Treat transport failures like an unavailable queue response. */ }
      if (!response?.ok || !Array.isArray(response.data.items)) {
        let changed = false;
        for (const op of batch) {
          if (op.estimateUnavailable && op.estimatedReadyAt == null) continue;
          await updateOp(op.uploadKey, {estimateUnavailable:true, estimatedReadyAt:null, estimateSamples:null});
          changed = true;
        }
        if (changed) broadcast({type:'STATE_UPDATED'});
        continue;
      }
      const items = new Map((response.data.items || []).map(item => [String(item.id), item]));
      const missing = new Set((response.data.missing_ids || []).map(String));
      let changed = false;
      for (const op of batch) {
        const id = String(op.evaluationId), item = items.get(id);
        try {
          if (item) changed = await applyEvaluation(op, item, item, response.data.total) || changed;
          else if (missing.has(id)) changed = await pollById(op, 'dev') || changed;
        } catch (error) { console.warn('Error consultando evaluación:', error.message); }
      }
      if (changed) broadcast({type:'STATE_UPDATED'});
    }
    let changed = false;
    for (const op of ops) {
      if (operationEnvironment(op) !== 'production') continue;
      try { changed = await pollById(op, 'production') || changed; }
      catch (error) { console.warn('Error consultando evaluación:', error.message); }
    }
    if (changed) broadcast({type:'STATE_UPDATED'});
  } catch (error) {
    console.warn('Error consultando evaluaciones:', error);
  } finally {
    pollInFlight = false;
    if (panels.size && (await getOps()).some(needsPolling) && !pollTimer) pollTimer = setTimeout(pollLoop, 2000);
  }
}
function resumePolling(){if(pollTimer||pollInFlight)return;pollTimer=setTimeout(pollLoop,100);}
async function offscreenMessage(type, fields) {
  const contexts = await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']});
  if (!contexts.length) {
    offscreenCreating ??= chrome.offscreen.createDocument({url:'offscreen.html', reasons:['BLOBS','AUDIO_PLAYBACK','USER_MEDIA'],
      justification:'Preparar descargas locales, reproducir avisos y capturar audio de la pestaña.'})
      .finally(() => { offscreenCreating = null; });
    await offscreenCreating;
  }
  const response = await chrome.runtime.sendMessage({target:'offscreen', type, ...fields});
  if (response?.error) throw new Error(response.error);
  return response;
}
async function playDoneSound() {
  try { await offscreenMessage('PLAY_DONE'); }
  catch (error) { console.warn('No se pudo reproducir el aviso sonoro:', error.message); }
}
async function downloadBlob(key, filename, temporary = false) {
  const {url} = await offscreenMessage('CREATE_DOWNLOAD_URL', {key, temporary});
  if (!url) return false;
  try { await chrome.downloads.download({url, filename, conflictAction:'uniquify'}); }
  catch (error) {
    await offscreenMessage('REVOKE_DOWNLOAD_URL', {url});
    throw error;
  }
  return true;
}
async function downloadLocal(blob, name, extension = '.mp4') {
  const key = crypto.randomUUID();
  await transact(DOWNLOADS, 'readwrite', store => store.add(blob, key));
  try {
    if (!await downloadBlob(key, mediaName(name, extension), true)) throw new Error('El audio temporal no está disponible.');
  }
  finally { await transact(DOWNLOADS, 'readwrite', store => store.delete(key)); }
}
async function downloadRecording(environment, id) {
  const response = await fetchJson(environment, `/api/evaluations/${encodeURIComponent(id)}`);
  if (!response.ok || !response.data.stored_name) throw new Error('Verosec no proporcionó un archivo para esta evaluación.');
  const {stored_name:name, user_filename:title} = response.data;
  if (name === '.' || name === '..') throw new Error('Verosec devolvió un nombre de archivo no válido.');
  const url = `${ENVIRONMENTS[environment].origin}/api/recordings/${encodeURIComponent(name)}`;
  const extension = name.match(/\.[a-z0-9]{1,6}$/i)?.[0] || '.mp4';
  const filename = `${sanitizeName((title || name).replace(/\.[a-z0-9]{1,6}$/i, '')) || 'llamada-verint'}${extension}`;
  await chrome.downloads.download({url, filename, conflictAction:'uniquify'});
}
async function panelAction(message) {
  const environment = await selectedEnvironment();
  if (message.environment !== environment) throw new Error('El entorno cambió. Abre de nuevo el panel.');
  if (message.type === 'GET_STATE') return getState(environment);
  if (message.type === 'EXTRACT_ACTIVE' || message.type === 'DOWNLOAD_ACTIVE') {
    return await handleTab(message, message.type === 'DOWNLOAD_ACTIVE') || {ok:true};
  } else if (message.type === 'START_ROW_PICK' || message.type === 'CANCEL_ROW_PICK') {
    await serializePlayerEvent(message.tabId, () => changeRowPick(message));
  } else if (message.type === 'DOWNLOAD_OPERATION') {
    const op = await getOp(message.uploadKey);
    if (!op || operationEnvironment(op) !== environment) throw new Error('No se encontró la operación.');
    if (op.audioBlob && await downloadBlob(op.uploadKey, mediaName(op.userFilename, op.fileExtension || extensionForMime(op.audioBlob.type)))) return {ok:true};
    const current = op.audioBlob ? await getOp(op.uploadKey) : op;
    if (current?.evaluationId && current.state !== 'withdrawn') await downloadRecording(environment, current.evaluationId);
    else throw new Error('El audio no está disponible.');
  } else if (message.type === 'DOWNLOAD_RECORDING') {
    await downloadRecording(environment, message.id);
  } else if (message.type === 'STOP_CAPTURE') {
    const capture = pendingCaptures.get(message.tabId);
    if (!capture || capture.streamId !== message.streamId) throw new Error('No hay una captura en curso para esta llamada.');
    capture.resolve();
  } else if (message.type === 'RETRY_OPERATION') {
    const op = await getOp(message.uploadKey);
    if (!op || operationEnvironment(op) !== environment || op.state !== 'error' || op.evaluationId || op.uncertain || !op.audioBlob) {
      throw new Error('La subida no se puede reintentar.');
    }
    await updateOp(op.uploadKey, {state:'prepared', nextRetryAt:0, errorMessage:null, updatedAt:Date.now()});
    broadcast({type:'STATE_UPDATED'});
    processUploads();
  } else if (message.type === 'RETRY_EVALUATION') {
    if (!['evaluate','transcribe'].includes(message.action)) throw new Error('Acción no válida.');
    const id = String(message.id);
    const response = await fetchJson(environment, `/api/evaluations/${encodeURIComponent(id)}/${message.action}`, {method:'POST'});
    if (!response.ok) throw new Error(response.data.detail || `HTTP ${response.status}`);
    const op = (await getOps()).find(op => operationEnvironment(op) === environment && String(op.evaluationId) === id);
    if (op) await updateOp(op.uploadKey, {
      state:'uploaded', status:response.data.status || (message.action === 'transcribe' ? 'transcribing' : 'evaluating'),
      queueState:null, position:null, total:null, errorMessage:null, estimatedReadyAt:null, estimateSamples:null,
      estimateUnavailable:false, updatedAt:Date.now(),
    });
    broadcast({type:'STATE_UPDATED'});
    resumePolling();
  }
  return {ok:true};
}

function promoteFallback(state) {
  if (!state?.fallbackPlan) return false;
  state.plan = state.fallbackPlan;
  if (state.plan.streamId) state.streamId = state.plan.streamId;
  state.mediaStatus = 'ready';
  delete state.fallbackPlan;
  return true;
}
function isHlsMediaUrl(url) {
  try { return /\.m3u8(?:[?#]|$)/i.test(new URL(url).href); } catch { return false; }
}
function buildMediaPlan(message, authorization, streamId) {
  const {url = '', kind = '', mimeType = '', playlistText = '', source = '', captureId = '', trackMimes} = message;
  const normalizedKind = kind || (isHlsMediaUrl(url) ? 'hls' : '');
  if (normalizedKind === 'stream' || source === 'srcObject') {
    return {kind:'stream', method:'Captura en tiempo real', manifestUrl:'', initUrl:'', fragmentUrls:[],
      totalSeconds:null, mimeType:'audio/webm', authorization, streamId, captureId:''};
  }
  if (normalizedKind === 'hls' || isHlsMediaUrl(url)) {
    const base = {kind:'hls', method:'HLS', manifestUrl:url, authorization, streamId, initUrl:'',
      fragmentUrls:[], totalSeconds:null, mimeType:'', needsPlaylist:true, keys:[]};
    if (playlistText) {
      try {
        const playlist = parseHls(playlistText, url);
        if (playlist.kind === 'master') return {...base, variantUrls:playlist.variantUrls};
        return {...base, ...playlist, needsPlaylist:false, mimeType:hlsMimeType(playlist)};
      } catch (error) {
        if (error instanceof OriginalTracksError) return base;
        return null;
      }
    }
    return base;
  }
  if (normalizedKind === 'mse' || source === 'mse' || url.startsWith('mse:')) {
    if (!captureId) return null;
    const trackCount = Array.isArray(trackMimes) && trackMimes.length ? trackMimes.length : 1;
    const tracks = trackCount > 1 ? trackMimes.map((mime, trackIndex) => ({trackIndex, mimeType:mime || 'audio/mp4'})) : null;
    return {kind:'mse', method:'MediaSource', manifestUrl:url, authorization, streamId,
      initUrl:`capture:${captureId}`, fragmentUrls:[], totalSeconds:null, mimeType:mimeType || 'audio/mp4',
      captureId, trackCount, ...(tracks && {tracks})};
  }
  if (normalizedKind === 'blob' || url.startsWith('blob:') || url.startsWith('data:') || source === 'blob') {
    if (!captureId && !url) return null;
    const info = mediaInfo(url, mimeType);
    const mime = info.mimeType === 'application/octet-stream' ? (mimeType || '') : info.mimeType;
    return {kind:'blob', method:url.startsWith('data:') ? 'data:' : 'blob:', manifestUrl:url, authorization, streamId,
      initUrl:captureId ? `capture:${captureId}` : url, fragmentUrls:[], totalSeconds:null, mimeType:mime, captureId};
  }
  if (normalizedKind === 'progressive' || normalizedKind === 'file') {
    if (!isAllowedMediaUrl(url)) return null;
    const info = mediaInfo(url, mimeType);
    return {kind:'file', method:info.label, manifestUrl:url, authorization, streamId, initUrl:url,
      fragmentUrls:[], totalSeconds:Number.isFinite(message.duration) ? message.duration : null, mimeType:info.mimeType};
  }
  return null;
}
async function recordMediaEvent(message, {tabId, documentId, frameId}, state) {
  const {streamId, mediaSequence, authorization, url} = message;
  if (typeof streamId !== 'string' || !streamId || !Number.isSafeInteger(mediaSequence) || mediaSequence < 1) return;
  if (state?.documentId && state.documentId !== documentId) {
    stopRowPick(tabId, state);
    state = null;
  }
  if (state?.documentId === documentId && state.mediaSequence >= mediaSequence) return;
  const existingAuthorization = (state?.plan?.manifestUrl === url && state.plan.authorization) || state?.authorization || '';
  const plan = buildMediaPlan(message, authorization || existingAuthorization, streamId);
  const dashFlow = Boolean(state && state.documentId === documentId &&
    Number.isSafeInteger(state.selectionSequence) && state.selectionSequence >= 1);
  const captureLike = kind => kind === 'mse' || kind === 'blob' || kind === 'stream';
  const primaryKind = state?.plan?.kind;
  if (dashFlow && state.mediaStatus === 'original-tracks-unavailable') return;
  if (primaryKind === 'hls' && state.plan.variantUrls?.includes(url)) return;
  const protectPrimary = dashFlow && state.mediaStatus === 'ready' && (primaryKind === 'dash' || primaryKind === 'hls');
  if (dashFlow && state.mediaStatus === 'loading') {
    if (!plan) return;
    await setTabState(tabId, {...state, documentId, frameId, mediaSequence, fallbackPlan:plan});
    return;
  }
  if (protectPrimary) {
    if (!plan) return;
    if (primaryKind === 'hls' && plan.kind === 'hls' && plan.manifestUrl !== state.plan.manifestUrl) {
      // A new HLS playlist replaces the previous one in a single-page player.
    } else {
      const previous = state.fallbackPlan;
      if (!previous || captureLike(plan.kind) || !captureLike(previous.kind)) {
        await setTabState(tabId, {...state, documentId, frameId, mediaSequence, fallbackPlan:plan});
      } else {
        await setTabState(tabId, {...state, documentId, frameId, mediaSequence});
      }
      return;
    }
  }
  if (state) stopRowPick(tabId, state);
  if (!plan) {
    if (dashFlow && state.plan) return;
    const next = {...(state?.documentId === documentId ? state : {}), documentId, frameId, mediaSequence, mediaStatus:'unsupported'};
    delete next.plan;
    delete next.fallbackPlan;
    await setTabState(tabId, next);
    broadcast({type:'ACTIVE_UPDATED'});
    return;
  }
  const sameStream = state?.streamId === streamId && Boolean(state?.plan);
  const metadata = (sameStream && state.metadata) || normalizeCallMetadata(message.fields);
  const next = {...(state?.documentId === documentId ? state : {}),
    documentId, frameId, mediaSequence,
    selectionSequence: state?.documentId === documentId && Number.isSafeInteger(state.selectionSequence) ? state.selectionSequence : 0,
    streamId, mediaStatus:'ready', plan};
  if (metadata) next.metadata = metadata;
  else {
    delete next.metadata;
    delete next.manualMetadata;
  }
  delete next.authorization;
  delete next.fallbackPlan;
  await setTabState(tabId, next);
  broadcast({type:'ACTIVE_UPDATED'});
}
async function recordPlayerEvent(message, {tab:{id:tabId}, documentId, frameId}) {
  const state = await getTabState(tabId);
  const {type, streamId, selectionSequence, url, text, authorization} = message;
  if (type === 'verint-ready') {
    if (!state) {
      await setTabState(tabId, {mediaStatus:'waiting'});
      broadcast({type:'ACTIVE_UPDATED'});
    }
    return;
  }
  if (type === 'verint-row-picked') {
    if (!message.requestId || activeRowPick(state)?.id !== message.requestId ||
        (await activeVerintTab())?.id !== tabId) return;
    const fields = normalizeCallMetadata(message.fields);
    if (!fields && !message.cancelled) return;
    stopRowPick(tabId, state);
    if (fields) {
      state.metadata = fields;
      state.manualMetadata = true;
    }
    await setTabState(tabId, state);
    broadcast({type:'ACTIVE_UPDATED'});
    return;
  }
  if (type === 'verint-media-ended') {
    const capture = pendingCaptures.get(tabId);
    if (capture && (!message.streamId || capture.streamId === message.streamId)) capture.resolve();
    return;
  }
  if (type === 'verint-media') {
    await recordMediaEvent(message, {tabId, documentId, frameId}, state);
    return;
  }
  if (typeof streamId !== 'string' || !Number.isSafeInteger(selectionSequence) || selectionSequence < 1) return;
  if (type === 'verint-selection') {
    if (streamIdFromUrl(url) !== streamId ||
        (state?.documentId === documentId && state.selectionSequence >= selectionSequence)) return;
    const previousPlan = state?.documentId === documentId ?
      (state.plan && !['dash','hls'].includes(state.plan.kind) ? state.plan : state?.fallbackPlan) : null;
    const sameCall = state?.documentId === documentId && (state.streamId === streamId || !state.selectionSequence);
    const carry = sameCall ? previousPlan : null;
    const next = {documentId, frameId, selectionSequence, streamId, mediaStatus:streamId ? 'loading' : 'unsupported'};
    if (carry) next.fallbackPlan = carry;
    if (state) stopRowPick(tabId, state);
    await setTabState(tabId, next);
    broadcast({type:'ACTIVE_UPDATED'});
    return;
  }
  if (!streamId || state?.documentId !== documentId || state.selectionSequence !== selectionSequence || state.streamId !== streamId) return;
  if (type === 'verint-manifest-error' && message.reason === 'unreadable') {
    stopRowPick(tabId, state);
    delete state.plan;
    delete state.authorization;
    if (!promoteFallback(state)) state.mediaStatus = 'unreadable';
  } else if (type === 'verint-manifest' && streamIdFromUrl(url) === streamId && typeof text === 'string') {
    delete state.plan;
    try {
      const plan = parseDash(text, url, authorization || state.authorization);
      plan.kind = 'dash';
      plan.method = 'DASH';
      plan.mimeType = 'audio/mp4';
      if ((plan.tracks || [plan]).every(track =>
        isAllowedMediaUrl(track.initUrl) && track.fragmentUrls.every(isAllowedMediaUrl))) {
        state.plan = plan;
        state.mediaStatus = 'ready';
      } else if (plan.tracks || !promoteFallback(state)) {
        state.mediaStatus = plan.tracks ? 'original-tracks-unavailable' : 'unsupported';
        if (plan.tracks) delete state.fallbackPlan;
      }
    } catch (error) {
      if (error instanceof OriginalTracksError) {
        delete state.fallbackPlan;
        state.mediaStatus = 'original-tracks-unavailable';
      } else if (!promoteFallback(state)) state.mediaStatus = 'unsupported';
    }
    delete state.authorization;
  } else if (type === 'verint-auth' && streamIdFromUrl(url) === streamId && typeof authorization === 'string') {
    if (state.plan) state.plan.authorization = authorization;
    else state.authorization = authorization;
  } else if (type === 'verint-metadata') {
    if (state.manualMetadata) return;
    const fields = normalizeCallMetadata(message.fields);
    if (!fields) return;
    stopRowPick(tabId, state);
    state.metadata = fields;
  } else return;
  await setTabState(tabId, state);
  if (type !== 'verint-auth') broadcast({type:'ACTIVE_UPDATED'});
}
function serializePlayerEvent(tabId, callback) {
  const operation = (playerEvents.get(tabId) || Promise.resolve()).then(callback);
  const next = operation.catch(error => console.warn('No se pudo leer el reproductor:', error.message));
  playerEvents.set(tabId, next);
  next.then(() => { if (playerEvents.get(tabId) === next) playerEvents.delete(tabId); });
  return operation;
}
const PLAYER_MESSAGES = new Set(['verint-ready','verint-selection','verint-manifest','verint-manifest-error','verint-auth','verint-metadata','verint-media','verint-media-ended','verint-row-picked']);

async function verifyPanelPassword(password) {
  if (typeof password !== 'string' || password.length !== 4 || !/^[0-9]{4}$/.test(password)) return false;
  const config = globalThis.VEROSEC_PANEL_ACCESS;
  if (!config || config.salt?.length !== 16 || config.hash?.length !== 32) throw new Error('Verificador de PIN no configurado.');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const result = new Uint8Array(await crypto.subtle.deriveBits({name:'PBKDF2', hash:'SHA-256', salt:config.salt, iterations:600000}, key, 256));
  let difference = 0;
  for (let i = 0; i < result.length; i++) difference |= result[i] ^ config.hash[i];
  return difference === 0;
}
const PANEL_PORT_PREFIX = 'verosec-panel:';
const panelSessionKey = sessionId => `panel-unlocked:${sessionId}`;
const isPanelSessionId = value => typeof value === 'string' && value.length === 36 &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
async function authorizePanel(message, sender) {
  const {panelSessionId} = message;
  if (sender.id !== chrome.runtime.id || !isPanelSessionId(panelSessionId)) {
    if (message.type === 'UNLOCK_PANEL') return {unlockError:'context'};
    throw new Error('Panel bloqueado.');
  }
  const key = panelSessionKey(panelSessionId);
  if (message.type === 'UNLOCK_PANEL') {
    try {
      if (!await verifyPanelPassword(message.password)) return {unlockError:'pin'};
    } catch (error) {
      console.warn('Error al verificar el PIN del panel:', error.message);
      return {unlockError:'verification'};
    }
    try {
      await chrome.storage.session.set({[key]:true});
    } catch (error) {
      console.warn('Error al guardar la autorización del panel:', error.message);
      return {unlockError:'session'};
    }
    return {ok:true};
  }
  if (message.type === 'LOCK_PANEL') {
    await chrome.storage.session.remove(key);
    for (const port of panels) {
      if (port.name !== PANEL_PORT_PREFIX + panelSessionId) continue;
      removePanelPort(port);
      port.disconnect();
    }
    return {ok:true};
  }
  if ((await chrome.storage.session.get(key))[key] !== true) throw new Error('Panel bloqueado.');
  return panelAction(message);
}

const quickRequestKey = tabId => `quick-request:${tabId}`;
const quickAccessKey = tabId => `quick-access:${tabId}`;
const quickUrl = (tabId, requestId) => chrome.runtime.getURL(`quick-upload.html?tabId=${tabId}&request=${requestId}`);

async function readQuickCall(quick) {
  const tab = await chrome.tabs.get(quick.tabId);
  const state = tab.active && isVerintPage(tab.url) ? await getTabState(tab.id) : null;
  if (!state?.plan || state.plan.streamId !== quick.streamId || state.plan.kind !== quick.kind ||
      state.documentId !== quick.playerDocumentId || state.selectionSequence !== quick.selectionSequence ||
      (quick.kind !== 'dash' && state.mediaSequence !== quick.mediaSequence)) {
    throw new Error('Cambió la llamada del reproductor. Pulsa «Subir a Verosec» en la llamada correcta.');
  }
  return state;
}

async function queueQuickUpload(quick) {
  await handleTab({...quick, allowMixedCapture:quick.mixed}, false, quick);
  return {message:'Llamada preparada para Verosec.'};
}

async function startQuickUpload(sender, displayedStart) {
  const tabId = sender.tab.id;
  const capture = pendingCaptures.get(tabId);
  if (!sender.tab.active) throw new Error('Abre la pestaña de la llamada.');
  if (capture) {
    capture.resolve();
    return {message:'Finalizando captura…'};
  }
  if (busyTabs.has(tabId)) throw new Error('Ya se está preparando esta pestaña.');
  const state = await getTabState(tabId);
  if (!state?.plan) throw new Error('Todavía no se ha identificado el audio. Reanuda la reproducción y vuelve a pulsar el botón.');
  const recordedStart = callStartKey(state.metadata?.audio_start_time), visibleStart = callStartKey(displayedStart);
  if (recordedStart && visibleStart && recordedStart !== visibleStart) {
    throw new Error('La fecha del reproductor no coincide con el audio detectado. Espera a que se identifique la llamada.');
  }
  const quick = {
    tabId, sourceDocumentId:sender.documentId, playerDocumentId:state.documentId,
    selectionSequence:state.selectionSequence, mediaSequence:state.mediaSequence, streamId:state.plan.streamId, kind:state.plan.kind,
    environment:await selectedEnvironment(), mixed:state.plan.kind === 'stream',
    extractButtonPressedAt:new Date().toISOString(),
  };
  const accessKey = quickAccessKey(tabId);
  const pinRequired = (await chrome.storage.session.get(accessKey))[accessKey] !== sender.documentId;
  if (!pinRequired && !quick.mixed) return queueQuickUpload(quick);
  const requestId = crypto.randomUUID();
  await chrome.storage.session.set({[quickRequestKey(tabId)]:{...quick, requestId, pinRequired, expires:Date.now()+300_000}});
  await chrome.windows.create({url:quickUrl(tabId, requestId), type:'popup', width:420, height:430});
  return {message:pinRequired ? 'Introduce el PIN en la ventana de Verosec.' : 'Confirma la captura en la ventana de Verosec.'};
}

async function quickUploadPrompt(message, sender) {
  const {tabId, requestId} = message;
  if (sender.id !== chrome.runtime.id || !Number.isSafeInteger(tabId) || !isPanelSessionId(requestId) ||
      sender.url !== quickUrl(tabId, requestId)) throw new Error('Solicitud de subida no válida.');
  const key = quickRequestKey(tabId);
  const quick = (await chrome.storage.session.get(key))[key];
  if (!quick || quick.requestId !== requestId || quick.expires <= Date.now()) {
    throw new Error('La solicitud caducó. Pulsa otra vez «Subir a Verosec» en Verint.');
  }
  if (message.type === 'QUICK_UPLOAD_INFO') {
    return {pinRequired:quick.pinRequired, mixed:quick.mixed, environment:ENVIRONMENTS[quick.environment].label};
  }
  if (quick.pinRequired && !await verifyPanelPassword(message.password)) return {error:'Contraseña incorrecta.'};
  if (quick.mixed && message.allowMixedCapture !== true) throw new Error('Confirma que quieres grabar el audio que queda por reproducir.');
  await readQuickCall(quick);
  const latest = (await chrome.storage.session.get(key))[key];
  if (latest?.requestId !== requestId) throw new Error('Esta solicitud ya no está activa.');
  if (quick.pinRequired) await chrome.storage.session.set({[quickAccessKey(tabId)]:quick.sourceDocumentId});
  await chrome.storage.session.remove(key);
  const notify = message => chrome.tabs.sendMessage(tabId, {type:'verint-quick-status', message},
    {documentId:quick.sourceDocumentId}).catch(() => {});
  try {
    await notify(quick.mixed ? 'Grabando audio… Pulsa «Subir a Verosec» para detener la grabación.' : 'Preparando el audio…');
    const result = await queueQuickUpload(quick);
    await notify(result.message);
    return result;
  } catch (error) {
    await notify(error.message);
    throw error;
  }
}

chrome.runtime.onMessage.addListener((message,sender,sendResponse) => {
  if (!message || message.target === 'offscreen') return;
  if (sender.url === chrome.runtime.getURL('sidepanel.html')) {
    authorizePanel(message, sender).then(sendResponse, error => sendResponse({error:error.message}));
    return true;
  }
  if (message.type === 'QUICK_UPLOAD_INFO' || message.type === 'QUICK_UPLOAD_CONFIRM') {
    quickUploadPrompt(message, sender).then(sendResponse, error => sendResponse({error:error.message}));
    return true;
  }
  if (sender.tab?.id != null && isVerintPage(sender.tab.url)) {
    if (message.type === 'verint-quick-upload' && sender.id === chrome.runtime.id &&
        sender.documentId && isVerintHost(sender.url)) {
      startQuickUpload(sender, message.displayedStart).then(sendResponse, error => sendResponse({error:error.message}));
      return true;
    }
    if (ORDER_RESPONSE_TYPES.has(message.type)) {
      handlePageOrderMessage(message, sender);
      return;
    }
    if (sender.documentId && isVerintHost(sender.origin || sender.url) && PLAYER_MESSAGES.has(message.type)) {
      serializePlayerEvent(sender.tab.id, () => recordPlayerEvent(message, sender));
    }
  }
});
function removePanelPort(port) {
  if (panels.delete(port) && !panels.size) { clearTimeout(pollTimer); pollTimer = null; }
}
chrome.runtime.onConnect.addListener(port => {
  if (!port.name.startsWith(PANEL_PORT_PREFIX) || port.sender?.url !== chrome.runtime.getURL('sidepanel.html')) return;
  const sessionId = port.name.slice(PANEL_PORT_PREFIX.length);
  if (port.sender.id !== chrome.runtime.id || !isPanelSessionId(sessionId)) { port.disconnect(); return; }
  let disconnected = false;
  port.onDisconnect.addListener(() => {
    disconnected = true;
    removePanelPort(port);
  });
  const key = panelSessionKey(sessionId);
  chrome.storage.session.get(key).then(result => {
    if (disconnected) return;
    if (result[key] !== true) { port.disconnect(); return; }
    panels.add(port);
    resumePolling();
  }, () => { if (!disconnected) port.disconnect(); });
});
chrome.downloads.onChanged.addListener(async change => {
  if (!['complete','interrupted'].includes(change.state?.current)) return;
  try {
    const [item] = await chrome.downloads.search({id:change.id});
    if (item?.url.startsWith(`blob:${chrome.runtime.getURL('')}`)) {
      await chrome.runtime.sendMessage({target:'offscreen', type:'REVOKE_DOWNLOAD_URL', url:item.url});
    }
  } catch { /* The offscreen document may already have released its URLs. */ }
});
function clearPlayer(id) {
  playerConnections.delete(id);
  const capture = pendingCaptures.get(id);
  if (capture) {
    pendingCaptures.delete(id);
    capture.reject(new Error('La pestaña se cerró durante la captura.'));
    offscreenMessage('STOP_CAPTURE', {key:capture.key, discard:true}).catch(() => {});
  }
  serializePlayerEvent(id, async () => {
    await chrome.storage.session.remove([await tabKey(id), quickRequestKey(id), quickAccessKey(id)]);
    broadcast({type:'ACTIVE_UPDATED'});
  });
}
chrome.tabs.onRemoved.addListener(clearPlayer);
chrome.tabs.onActivated.addListener(({tabId}) => {
  broadcast({type:'ACTIVE_UPDATED'});
  (async () => {
    const tab = await chrome.tabs.get(tabId);
    if (isVerintPage(tab.url) && !await getTabState(tabId)) await connectOpenPlayer(tabId);
  })().catch(() => { /* The activated tab may already have closed. */ });
});
chrome.tabs.onUpdated.addListener((id, change) => { if (change.status === 'loading') clearPlayer(id); });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'verosec-poll') { resumePolling(); processUploads(); } });
function startExtension() {
  processUploads();
  resumePolling();
  connectOpenVerintTabs().catch(error => console.warn('No se pudieron consultar las pestañas de Verint:', error.message));
}
chrome.runtime.onInstalled.addListener(startExtension);
chrome.runtime.onStartup.addListener(startExtension);
processUploads();
resumePolling();
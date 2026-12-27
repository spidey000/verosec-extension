'use strict';
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {setImmediate: flush} = require('node:timers/promises');
const {runInNewContext} = require('node:vm');

const source = ['call-metadata.js', 'page-hook.js'].map(file => readFileSync(join(__dirname, '..', file), 'utf8')).join('\n');
const bridge = readFileSync(join(__dirname, '../bridge.js'), 'utf8');
const location = new URL('https://player.test/');
const metadataUrl = '/p-impl/packages/playback/GetMedia';
const manifestUrl = id => `https://media.test/streamer/${id}/manifest.mpd`;
const playbackBody = JSON.stringify({startTime:'2030-01-02T03:04:05.123'});
const tableFields = {audio_start_time:'02/01/2030 03:04:05', personal_name:'Operadora Uno', call_id:'90001'};
const metadataBody = id => JSON.stringify({mediaInfo:[
  {HttpPath:`http://media.test:8080/streamer/${id}/manifest.mpd`},
  {HttpPath:'https://player.test/ordinary-playback-link'},
]});

function deferred() {
  let resolve, reject;
  const promise = new Promise((settle, fail) => { resolve = settle; reject = fail; });
  return {promise, resolve, reject};
}

function player(scripts = [source]) {
  const messages = [];
  const requests = new Map();
  const fetchInits = new Map();
  const listeners = [];
  const runtimeListeners = [];
  const docListeners = new Map();
  const posted = [];
  let channels = 0;
  let transfers = 0;
  let selected = [];
  let allRows = [];
  let objectUrlSequence = 0;
  let headers = [], elements = [];
  const mutationCallbacks = [];
  const document = {
    documentElement: {},
    createElement() {
      return {style:{}, addEventListener() {}, setAttribute() {}, remove() {}};
    },
    querySelectorAll(selector) {
      if (selector === 'audio, video') return elements;
      if (selector === 'div[id^="RegularPlayerHeader-"][role="presentation"]') return headers;
      if (selector === '.verint-results-grid table.x-grid-item[data-recordid]') return allRows;
      return selected;
    },
    addEventListener(type, handler) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(handler);
    },
  };
  function showRows(...fields) {
    allRows = fields.map(values => {
      const cells = Object.entries(values).map(([columnid,value]) => ({
        dataset:{columnid}, textContent:typeof value === 'string' ? value : '',
        querySelector:() => typeof value === 'object' ? {getAttribute: key => value[key]} : null,
      }));
      return {
        closest:() => ({querySelectorAll:() => allRows}),
        querySelectorAll:() => cells,
        querySelector:() => cells.find(cell => cell.dataset.columnid === 'audio_start_time'),
      };
    });
    selected = allRows.slice(0,1);
  }
  showRows(tableFields);
  function responseFor(text, options = {}) {
    const status = options.status ?? 200;
    const readText = () => Promise.resolve(text);
    const readBuffer = async () => {
      const value = await Promise.resolve(text);
      if (value instanceof ArrayBuffer) return value.slice(0);
      if (ArrayBuffer.isView(value)) return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
      return new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value ?? '')).buffer;
    };
    return {
      status, ok: status >= 200 && status < 300, headers: new Headers(options.headers || {}),
      text: readText, arrayBuffer: readBuffer, clone: () => ({text: readText, arrayBuffer: readBuffer}),
    };
  }
  const window = {
    fetch(url, init) {
      const key = url instanceof Request ? url.url : String(url);
      const response = deferred();
      requests.set(key, response);
      if (init) fetchInits.set(key, init);
      return response.promise;
    },
    addEventListener(type, handler) {
      assert.equal(type, 'message');
      listeners.push(handler);
    },
    postMessage(data, origin, ports = []) {
      assert.equal(origin, location.origin);
      posted.push(data?.type);
      transfers += ports.length;
      queueMicrotask(() => {
        for (const listener of listeners) listener({source:window, origin, data, ports});
      });
    },
  };
  class MockXHR extends EventTarget {
    static DONE = 4;
    open() { this.readyState = 1; }
    send() {}
    setRequestHeader() {}
    finish(text, status = 200) {
      this.readyState = MockXHR.DONE;
      this.status = status;
      const type = this.responseType;
      this.responseText = !type || type === 'text' ? text : '';
      this.responseXML = type === 'document' ? {text} : null;
      this.response = type === 'arraybuffer' ? new TextEncoder().encode(text).buffer :
        type === 'blob' ? new Blob([text]) : type === 'document' ? this.responseXML : text;
      this.dispatchEvent(new Event('loadend'));
    }
  }
  class MessageChannel {
    constructor() {
      channels++;
      const port1 = {onmessage: null, postMessage: data => queueMicrotask(() => {
        if (port2.onmessage) port2.onmessage({data});
      })};
      const port2 = {onmessage: null, postMessage: (data, transfer) => queueMicrotask(() => {
        if (port1.onmessage) port1.onmessage({data});
      })};
      this.port1 = port1;
      this.port2 = port2;
    }
  }
  class XMLSerializer {
    serializeToString(document) { return document.text; }
  }
  class ContextURL extends URL {}
  ContextURL.createObjectURL = object => {
    const url = `blob:${location.origin}/object-${++objectUrlSequence}`;
    return url;
  };
  ContextURL.revokeObjectURL = () => {};
  class FakeMediaSource {
    constructor() { this.buffers = []; }
    addSourceBuffer(mime) {
      const buffer = new FakeSourceBuffer(mime);
      this.buffers.push(buffer);
      return buffer;
    }
  }
  class FakeSourceBuffer {
    constructor(mime) { this.mime = mime; this.appended = []; }
    appendBuffer(data) { this.appended.push(data); }
  }
  class FakeMediaStream {
    constructor(id = 'stream-1') { this.id = id; }
  }
  const context = {
    MutationObserver: class {
      constructor(callback) { mutationCallbacks.push(callback); }
      observe() {}
    },
    window, document, location, XMLHttpRequest:MockXHR, URL:ContextURL, Request, Headers, TextDecoder, TextEncoder,
    Blob, XMLSerializer, MessageChannel, MediaSource:FakeMediaSource, SourceBuffer:FakeSourceBuffer,
    MediaStream:FakeMediaStream, queueMicrotask, btoa, atob,
    setTimeout: callback => { queueMicrotask(callback); return 0; }, clearTimeout() {},
    chrome:{runtime:{id:'test-extension', sendMessage:async message => { messages.push(message); },
      onMessage:{addListener: fn => runtimeListeners.push(fn)}}},
  };
  if (scripts.length === 1) {
    runInNewContext(source, context);
    listeners[0]({
      source:window, origin:location.origin, data:{source:'verint-audio-bridge', type:'port'},
      ports:[{postMessage: message => messages.push(message)}],
    });
  }
  return {
    messages,
    XHR:MockXHR,
    fetchInits,
    posted,
    async install() {
      for (const script of scripts) {
        runInNewContext(script, context);
        // Deliver the first script's greeting before the second has a listener.
        await flush();
      }
    },
    repeatHandshake() {
      window.postMessage({source:'verint-audio-bridge', type:'probe'}, location.origin);
      window.postMessage({source:'verint-audio-exporter', type:'ready'}, location.origin);
    },
    connection() { return {channels, transfers}; },
    showRows,
    showMedia(...media) { elements = media; },
    select(...indexes) { selected = indexes.map(index => allRows[index]); },
    showHeaders(...values) {
      headers = values.map(({label, aria, visible = true, id}) => ({
        id: `RegularPlayerHeader-${id}`,
        getClientRects: () => visible ? [{}] : [],
        querySelector: () => aria ? {getAttribute: () => `Datos de interacción. start time ${aria}.`} : null,
        querySelectorAll: () => label ? [{
          textContent:'Fecha/hora:',
          before() {},
          nextElementSibling:{textContent:label, matches: selector => selector === 'label.widget_header_normal'},
        }] : [],
      }));
      for (const callback of mutationCallbacks) callback(headers.map(target => ({target, addedNodes:[target]})));
    },
    request(url, init) {
      const key = url instanceof Request ? url.url : String(url);
      const result = window.fetch(url, init ?? (url === metadataUrl ? {body:playbackBody} : undefined));
      const entry = requests.get(key);
      return {
        result,
        finish(text, options) { entry.resolve(responseFor(text, options)); },
        fail(message) { entry.reject(new Error(message)); },
      };
    },
    finishFetch(url, text, options) {
      const entry = requests.get(url);
      assert.ok(entry, `No fetch registered for ${url}`);
      entry.resolve(responseFor(text, options));
    },
    failFetch(url, message) {
      const entry = requests.get(url);
      assert.ok(entry, `No fetch registered for ${url}`);
      entry.reject(new Error(message));
    },
    order(message) {
      for (const listener of runtimeListeners) listener(message, {id:'test-extension'}, () => {});
    },
    clickRow(index, isTrusted = true) {
      let stopped = false;
      const event = {type:'click', isTrusted, target:{closest: () => allRows[index]},
        preventDefault() {}, stopImmediatePropagation() { stopped = true; }};
      for (const handler of docListeners.get('click') || []) handler(event);
      return stopped;
    },
    fireMediaEvent(element, type = 'play') {
      for (const handler of docListeners.get(type) || []) handler({target: element, type});
    },
    run(code) { return runInNewContext(code, context); },
    events() {
      return messages.map(({type, streamId, selectionSequence}) => [type, streamId, selectionSequence]);
    },
  };
}

const xml = '<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period/></MPD>';

for (const responseType of ['', 'text', 'document', 'blob', 'arraybuffer']) {
  test(`XHR ${responseType || 'default'} preserves the original MPD`, async () => {
    const hook = player();
    const xhr = new hook.XHR();
    xhr.open('GET', manifestUrl('call'));
    xhr.responseType = responseType;
    xhr.send();
    xhr.finish(xml);
    await flush();
    assert.deepEqual(hook.events(), [
      ['verint-selection', 'call', 1], ['verint-manifest', 'call', 1],
    ]);
    assert.equal(hook.messages.at(-1).text, xml);
  });
}

for (const [label, body, status] of [['empty', '', 200], ['forbidden', xml, 403]]) {
  test(`XHR ${label} manifest reports an unreadable selection without body or authorization`, async () => {
    const hook = player();
    const xhr = new hook.XHR();
    xhr.open('GET', manifestUrl('call'));
    xhr.responseType = 'blob';
    xhr.setRequestHeader('Authorization', 'synthetic');
    xhr.send();
    xhr.finish(body, status);
    await flush();
    assert.deepEqual(hook.events(), [
      ['verint-selection', 'call', 1], ['verint-manifest-error', 'call', 1],
    ]);
    for (const event of hook.messages) {
      assert.equal('authorization' in event || 'text' in event, false);
    }
    assert.equal(hook.messages.at(-1).reason, 'unreadable');
  });
}

for (const [first, scripts] of [['hook', [source, bridge]], ['bridge', [bridge, source]]]) {
  test(`the ${first} may install first without duplicate connections or selections`, async () => {
    const hook = player(scripts);
    await hook.install();
    hook.repeatHandshake();
    hook.request(manifestUrl('call'));
    await flush();
    assert.deepEqual(hook.connection(), {channels:1, transfers:1});
    assert.deepEqual(hook.events(), [
      ['verint-ready', undefined, undefined], ['verint-selection', 'call', 1],
    ]);
  });
}

test('a delayed manifest body cannot restore a previous selection', async () => {
  const hook = player();
  const older = hook.request(manifestUrl('old'));
  const body = deferred();
  older.finish(body.promise);
  await older.result;

  const newer = hook.request(manifestUrl('new'));
  newer.finish('current manifest');
  await newer.result;
  body.resolve('stale manifest');
  await flush();

  assert.deepEqual(hook.events(), [
    ['verint-selection', 'old', 1],
    ['verint-selection', 'new', 2],
    ['verint-manifest', 'new', 2],
  ]);
  assert.equal(hook.messages.at(-1).text, 'current manifest');
});

const firstHeaderRow = {audio_start_time:'26/12/2026 19:12:32', call_id:'first'};
const secondHeaderRow = {audio_start_time:'26/12/2026 19:42:58', call_id:'second'};
const headerMetadata = hook => hook.messages.filter(message => message.type === 'verint-metadata');

test('al engancharse tarde identifica el audio que ya suena y no la fila seleccionada', async () => {
  const hook = player([source, bridge]);
  hook.showRows(firstHeaderRow, secondHeaderRow);
  hook.showHeaders({id:1, label:secondHeaderRow.audio_start_time});
  const url = 'https://player.test/current.mp3';
  const playing = {tagName:'AUDIO', currentSrc:url, paused:false, duration:60};
  hook.showMedia(playing, {tagName:'AUDIO', currentSrc:'https://player.test/other.mp3', paused:true});
  await hook.install();
  await flush();
  const events = hook.messages.filter(message => message.type === 'verint-media');
  assert.equal(events.length, 1);
  assert.equal(events[0].url, url);
  assert.equal(events[0].fields.call_id, 'second');
  assert.equal(events[0].duration, 60);
});

test('la recuperación no elige al azar entre dos audios en reproducción', async () => {
  const hook = player([source, bridge]);
  hook.showMedia(...['first', 'second'].map(id => ({
    tagName:'AUDIO', currentSrc:`https://player.test/${id}.wav`, paused:false,
  })));
  await hook.install();
  await flush();
  assert.equal(hook.messages.some(message => message.type === 'verint-media'), false);
});

for (const readable of [true, false]) {
  test(`el blob anterior al enganche ${readable ? 'conserva la descarga' : 'ofrece la grabación en directo'}`, async () => {
    const hook = player([source, bridge]);
    const url = 'blob:https://player.test/old-player';
    const element = {tagName:'AUDIO', currentSrc:url, paused:false, duration:42};
    hook.showMedia(element);
    await hook.install();
    if (readable) hook.finishFetch(url, 'audio', {headers:{'Content-Type':'audio/mpeg'}});
    else hook.failFetch(url, 'MediaSource no descargable');
    await flush();
    const media = hook.messages.find(message => message.type === 'verint-media');
    assert.equal(media.kind, readable ? 'blob' : 'stream');
    assert.equal(media.url, readable ? url : '');
    if (readable) assert.match(media.captureId, /^cap-/);
    hook.fireMediaEvent(element, 'ended');
    await flush();
    assert.ok(hook.messages.some(message => message.type === 'verint-media-ended' && message.streamId === media.streamId));
  });
}

async function loadHeaderManifest(hook, id) {
  const request = hook.request(manifestUrl(id));
  request.finish('<MPD/>');
  await request.result;
  await flush();
}

test('la fecha del encabezado identifica la fila reproducida aunque esté seleccionada otra', async () => {
  const hook = player([source, bridge]);
  await hook.install();
  hook.showRows(firstHeaderRow, secondHeaderRow);
  hook.showHeaders({id:1928, label:secondHeaderRow.audio_start_time});
  await loadHeaderManifest(hook, 'second');

  hook.select(1);
  hook.select(0);
  hook.showHeaders({id:1928, label:secondHeaderRow.audio_start_time});
  await flush();
  assert.deepEqual(headerMetadata(hook).map(({streamId, fields}) => [streamId, fields.call_id]), [['second', 'second']]);
});

test('una nueva llamada espera que el encabezado cambie y admite la fecha accesible', async () => {
  const hook = player();
  hook.showRows(firstHeaderRow, secondHeaderRow);
  hook.showHeaders({id:1219, label:firstHeaderRow.audio_start_time});
  await loadHeaderManifest(hook, 'first');
  await loadHeaderManifest(hook, 'second');
  assert.deepEqual(headerMetadata(hook).map(message => message.fields.call_id), ['first']);

  hook.showHeaders({id:1219, label:firstHeaderRow.audio_start_time, visible:false},
    {id:1928, aria:secondHeaderRow.audio_start_time});
  assert.deepEqual(headerMetadata(hook).map(({streamId, fields}) => [streamId, fields.call_id]),
    [['first', 'first'], ['second', 'second']]);
});

for (const scenario of ['sin fecha', 'sin fila', 'fecha duplicada', 'encabezados visibles', 'fechas contradictorias']) {
  test(`el encabezado no adjunta metadatos: ${scenario}`, async () => {
    const hook = player();
    const date = firstHeaderRow.audio_start_time;
    hook.showRows(...(scenario === 'sin fila' ? [secondHeaderRow] :
      scenario === 'fecha duplicada' ? [firstHeaderRow, {...firstHeaderRow, call_id:'duplicate'}] :
        [firstHeaderRow, secondHeaderRow]));
    const header = {id:1928, label:date};
    if (scenario === 'sin fecha') hook.showHeaders({id:1928});
    else if (scenario === 'encabezados visibles') hook.showHeaders(header, {id:1219, label:secondHeaderRow.audio_start_time});
    else if (scenario === 'fechas contradictorias') hook.showHeaders({...header, aria:secondHeaderRow.audio_start_time});
    else hook.showHeaders(header);
    await loadHeaderManifest(hook, 'call');
    assert.deepEqual(hook.events(), [['verint-selection', 'call', 1], ['verint-manifest', 'call', 1]]);
  });
}

test('la selección manual captura todos los campos de la fila pulsada una sola vez', async () => {
  const hook = player([source, bridge]);
  await hook.install();
  const chosen = {...secondHeaderRow, ani:'600000002', personal_name:'Operadora Dos'};
  hook.showRows(firstHeaderRow, chosen);
  hook.order({type:'verint-start-row-pick', requestId:'pick', expires:Date.now() + 10_000});
  await flush();
  assert.equal(hook.clickRow(0, false), false);
  assert.equal(hook.clickRow(1), true);
  assert.equal(hook.clickRow(0), false);
  await flush();
  const replies = hook.messages.filter(message => message.type === 'verint-row-picked');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].requestId, 'pick');
  assert.deepEqual({...replies[0].fields}, chosen);
});

test('GetMedia identifies the current XHR manifest across consecutive requests', async () => {
  const hook = player();
  const xhr = new hook.XHR();
  hook.showRows({...tableFields, media_type:{tooltip:'Audio'}, contact_actions:{tooltip:'Marcas de contactos'},
    sri:{tooltip:'Datos de interacción'}, authorization:'ignored'},
    {audio_start_time:'02/01/2030 03:05:00', personal_name:'Operadora Dos'});
  xhr.open('POST', metadataUrl);
  xhr.send(playbackBody);
  hook.select(1);
  xhr.finish(metadataBody('call'));
  await flush();

  xhr.open('GET', manifestUrl('call'));
  xhr.send();
  const latest = new hook.XHR();
  latest.open('GET', manifestUrl('call'));
  latest.send();
  latest.finish('current manifest');
  xhr.finish('stale duplicate');
  await flush();

  assert.deepEqual(hook.events(), [
    ['verint-selection', 'call', 1],
    ['verint-metadata', 'call', 1],
    ['verint-selection', 'call', 2],
    ['verint-metadata', 'call', 2],
    ['verint-manifest', 'call', 2],
  ]);
  assert.deepEqual({...hook.messages[3].fields}, {...tableFields, media_type:'Audio'});
  assert.equal('text' in hook.messages[3], false);
});

test('matching a Request body accepts an explicit UTC timestamp displayed in Madrid', async () => {
  const hook = player();
  const request = hook.request(new Request(new URL(metadataUrl,location), {
    method:'POST', body:JSON.stringify({startTime:'2030-01-02T02:04:05.123Z'}),
  }));
  request.finish(metadataBody('call'));
  await request.result;
  await flush();
  hook.request(manifestUrl('call'));
  assert.deepEqual({...hook.messages.at(-1).fields},tableFields);
});

for (const scenario of ['no selection','multiple selections','duplicate time','wrong time']) {
  test(`GetMedia does not attach a table row with ${scenario}`, async () => {
    const hook = player();
    const wrongRow = {audio_start_time:'02/01/2030 03:05:05', personal_name:'Operadora Dos'};
    hook.showRows(tableFields, scenario === 'duplicate time' ? {...tableFields, call_id:'90002'} : wrongRow);
    if (scenario === 'no selection') hook.select();
    if (scenario === 'multiple selections') hook.select(0,1);
    if (scenario === 'wrong time') hook.select(1);
    const request = hook.request(metadataUrl);
    request.finish(metadataBody('call'));
    await request.result;
    await flush();
    hook.request(manifestUrl('call'));
    assert.deepEqual(hook.events(), [['verint-selection','call',1]]);
  });
}

test('late GetMedia cannot label a newer call or a later replay', async () => {
  const hook = player();
  const first = hook.request(manifestUrl('old'));
  first.finish('first manifest');
  await first.result;

  const older = hook.request(metadataUrl);
  const newer = hook.request(metadataUrl);
  const second = hook.request(manifestUrl('new'));
  second.finish('second manifest');
  await second.result;
  newer.finish(metadataBody('new'));
  await newer.result;
  await flush();

  const replay = hook.request(manifestUrl('old'));
  replay.finish('replayed manifest');
  await replay.result;
  older.finish(metadataBody('old'));
  await older.result;
  await flush();

  assert.deepEqual(hook.events().filter(([type]) => type === 'verint-metadata'), [
    ['verint-metadata', 'new', 2],
  ]);
});

test('absent, ambiguous, or mismatching playback identities do not label a manifest', async () => {
  const hook = player();
  const playback = hook.request(manifestUrl('call'));
  playback.finish('manifest');
  await playback.result;
  for (const body of [
    JSON.stringify({streamId:'call', CustomerId:'synthetic'}),
    JSON.stringify({mediaInfo:[{HttpPath:manifestUrl('call')}, {HttpPath:manifestUrl('other')}]}),
    metadataBody('other'),
  ]) {
    const request = hook.request(metadataUrl);
    request.finish(body);
    await request.result;
  }
  const unidentified = hook.request('https://media.test/manifest.mpd');
  unidentified.finish('unidentified manifest');
  await unidentified.result;
  await flush();

  assert.deepEqual(hook.events(), [
    ['verint-selection', 'call', 1],
    ['verint-manifest', 'call', 1],
    ['verint-selection', '', 2],
  ]);
});

test('detecta una respuesta MP3 progresiva y la reporta con su autorización', async () => {
  const hook = player([source, bridge]);
  await hook.install();
  const url = 'https://cdn.unknown.example/audio.mp3';
  const request = hook.request(url, {headers:{Authorization:'Bearer token'}});
  request.finish('mp3-bytes', {headers:{'content-type':'audio/mpeg'}});
  await request.result;
  await flush();
  const media = hook.messages.filter(message => message.type === 'verint-media').at(-1);
  assert.ok(media);
  assert.equal(media.url, url);
  assert.equal(media.kind, 'progressive');
  assert.equal(media.mimeType, 'audio/mpeg');
  assert.equal(media.authorization, 'Bearer token');
  assert.equal(media.source, 'response');
  assert.match(media.streamId, /^audio-/);
  assert.equal(media.mediaSequence, 1);
});

test('detecta por Content-Type un audio sin extensión en la URL', async () => {
  const hook = player([source, bridge]);
  await hook.install();
  const url = 'https://cdn.unknown.example/playback?id=42';
  const request = hook.request(url);
  request.finish('wav-bytes', {headers:{'content-type':'audio/wav'}});
  await request.result;
  await flush();
  const media = hook.messages.filter(message => message.type === 'verint-media').at(-1);
  assert.ok(media);
  assert.equal(media.url, url);
  assert.equal(media.kind, 'progressive');
  assert.equal(media.mimeType, 'audio/wav');
});

test('detecta una lista HLS m3u8 y envía su contenido', async () => {
  const hook = player([source, bridge]);
  await hook.install();
  const url = 'https://cdn.other/hls/list.m3u8';
  const playlist = '#EXTM3U\n#EXTINF:2,\nseg0.ts\n#EXTINF:1,\nseg1.ts\n#EXT-X-ENDLIST';
  const request = hook.request(url);
  request.finish(playlist, {headers:{'content-type':'application/vnd.apple.mpegurl'}});
  await request.result;
  await flush();
  const media = hook.messages.filter(message => message.type === 'verint-media').at(-1);
  assert.ok(media);
  assert.equal(media.kind, 'hls');
  assert.equal(media.playlistText, playlist);
  assert.equal(media.mimeType, 'application/vnd.apple.mpegurl');
});

test('el bridge reenvía órdenes de descarga y devuelve los fragmentos sin usar window.postMessage', async () => {
  const hook = player([source, bridge]);
  await hook.install();
  const url = 'https://cdn.other/audio.mp3';
  hook.order({type:'verint-fetch-media', requestId:'r1', urls:[url], headers:{Authorization:'Bearer secret'}});
  await flush();
  assert.ok(hook.fetchInits.has(url));
  assert.equal(hook.fetchInits.get(url).credentials, 'include');
  assert.equal(hook.fetchInits.get(url).headers.Authorization, 'Bearer secret');
  hook.finishFetch(url, 'page-bytes', {headers:{'content-type':'audio/mpeg'}});
  await flush();
  const chunks = hook.messages.filter(message => message.type === 'verint-media-chunk' && message.requestId === 'r1');
  assert.ok(chunks.length >= 1);
  assert.equal(Buffer.from(chunks.map(chunk => chunk.buffer).join(''), 'base64').toString(), 'page-bytes');
  assert.equal(chunks[0].index, 0);
  assert.equal(chunks[0].total, 1);
  assert.equal(chunks[0].mime, 'audio/mpeg');
  const complete = hook.messages.find(message => message.type === 'verint-media-complete' && message.requestId === 'r1');
  assert.ok(complete);
  assert.equal(complete.total, 1);
  assert.equal(hook.posted.includes('fetch-media'), false);
  assert.ok(hook.posted.every(type => ['ready', 'probe', 'port'].includes(type)));
});

test('si el fetch en la página falla por CORS usa la respuesta ya capturada', async () => {
  const hook = player([source, bridge]);
  await hook.install();
  const url = 'https://cdn.other/cached.mp3';
  const request = hook.request(url);
  request.finish('cached-bytes', {headers:{'content-type':'audio/mpeg'}});
  await request.result;
  await flush();
  await flush();
  hook.order({type:'verint-fetch-media', requestId:'r2', urls:[url], headers:{}});
  await flush();
  hook.failFetch(url, 'CORS bloqueado');
  await flush();
  await flush();
  const chunks = hook.messages.filter(message => message.type === 'verint-media-chunk' && message.requestId === 'r2');
  assert.ok(chunks.length >= 1);
  assert.equal(Buffer.from(chunks.map(chunk => chunk.buffer).join(''), 'base64').toString(), 'cached-bytes');
  assert.ok(hook.messages.some(message => message.type === 'verint-media-complete' && message.requestId === 'r2'));
  const failed = hook.messages.find(message => message.type === 'verint-media-error' && message.requestId === 'r2');
  assert.equal(failed, undefined);
});

for (const [label, capturedUrl, requestedUrl, status] of [
  ['query', 'https://cdn.other/audio.mp3?call=1', 'https://cdn.other/audio.mp3?call=2', 200],
  ['puerto', 'https://cdn.other/audio.mp3', 'https://cdn.other:8443/audio.mp3', 200],
  ['esquema', 'https://cdn.other/audio.mp3', 'http://cdn.other/audio.mp3', 200],
  ['respuesta parcial', 'https://cdn.other/audio.mp3', 'https://cdn.other/audio.mp3', 206],
  ['respuesta tardía', 'https://cdn.other/audio.mp3', 'https://cdn.other/audio.mp3', 200],
]) {
  test(`el respaldo no reutiliza audio de caché: ${label}`, async () => {
    const hook = player([source, bridge]);
    await hook.install();
    const captured = hook.request(capturedUrl);
    if (label === 'respuesta tardía') {
      const manifest = hook.request(new URL('/streamer/new/manifest.mpd', location).href);
      manifest.finish('<MPD/>');
      await manifest.result;
    }
    captured.finish('other-call', {status, headers:{'content-type':'audio/mpeg'}});
    await captured.result;
    await flush();
    hook.order({type:'verint-fetch-media', requestId:'cache-miss', urls:[requestedUrl]});
    for (let attempt = 0; attempt < 3; attempt++) {
      await flush();
      hook.failFetch(requestedUrl, 'sin red');
    }
    await flush();
    const replies = hook.messages.filter(message => message.requestId === 'cache-miss');
    assert.deepEqual(replies.map(message => message.type), ['verint-media-error']);
  });
}

test('captura MediaSource con appendBuffer y entrega los fragmentos al background', async () => {
  const hook = player([source, bridge]);
  await hook.install();
  const url = hook.run(`(() => {
    const mediaSource = new MediaSource();
    const url = URL.createObjectURL(mediaSource);
    const sourceBuffer = mediaSource.addSourceBuffer('audio/webm; codecs=opus');
    sourceBuffer.appendBuffer(new TextEncoder().encode('part-one').buffer);
    sourceBuffer.appendBuffer(new TextEncoder().encode('part-two').buffer);
    return url;
  })()`);
  await flush();
  const media = hook.messages.filter(message => message.type === 'verint-media').at(-1);
  assert.ok(media);
  assert.equal(media.kind, 'mse');
  assert.equal(media.mimeType, 'audio/webm');
  assert.equal(media.source, 'mse');
  assert.equal(media.url, url);
  assert.ok(media.captureId);
  hook.order({type:'verint-capture-media', requestId:'cap-req', captureId:media.captureId});
  await flush();
  await flush();
  const chunks = hook.messages.filter(message => message.type === 'verint-mse-chunk' && message.requestId === 'cap-req');
  chunks.sort((a, b) => a.index - b.index);
  assert.equal(chunks.length, 2);
  assert.equal(Buffer.from(chunks[0].buffer, 'base64').toString(), 'part-one');
  assert.equal(Buffer.from(chunks[1].buffer, 'base64').toString(), 'part-two');
  assert.equal(chunks[0].total, 2);
  assert.ok(hook.messages.some(message => message.type === 'verint-media-complete' && message.requestId === 'cap-req' && message.total === 2));
});

test('MediaSource devuelve ambos buffers sin mezclarlos y rechaza una orden incompleta', async () => {
  const hook = player([source, bridge]);
  await hook.install();
  hook.run(`(() => {
    const source = new MediaSource();
    URL.createObjectURL(source);
    for (const text of ['primera','segunda']) {
      const buffer = source.addSourceBuffer('audio/webm; codecs=opus');
      buffer.appendBuffer(new TextEncoder().encode(text).buffer);
    }
  })()`);
  await flush();
  const media = hook.messages.filter(message => message.type === 'verint-media').at(-1);
  assert.deepEqual(Array.from(media.trackMimes), ['audio/webm', 'audio/webm']);
  const order = {type:'verint-capture-media', captureId:media.captureId};
  hook.order({...order, requestId:'incomplete', trackCount:1});
  for (const trackIndex of [0,1]) hook.order({...order, requestId:String(trackIndex), trackCount:2, trackIndex});
  await flush();
  const error = hook.messages.find(message => message.requestId === 'incomplete');
  assert.equal(error.type, 'verint-media-error');
  assert.equal(error.originalTracks, true);
  const chunks = hook.messages.filter(message => message.type === 'verint-mse-chunk');
  assert.deepEqual(chunks.map(chunk => [chunk.requestId, Buffer.from(chunk.buffer,'base64').toString()]),
    [['0','primera'], ['1','segunda']]);
});

test('captura un Blob de audio y lo devuelve a petición del background', async () => {
  const hook = player([source, bridge]);
  await hook.install();
  const url = hook.run(`(() => URL.createObjectURL(new Blob(['blob-mp3'], {type:'audio/mpeg'})))()`);
  const request = hook.request(url);
  request.finish('respuesta', {headers:{'content-type':'audio/mpeg'}});
  await request.result;
  await flush();
  const media = hook.messages.filter(message => message.type === 'verint-media').at(-1);
  assert.ok(media);
  assert.equal(media.kind, 'blob');
  assert.equal(media.url, url);
  assert.match(media.captureId, /^cap-/);
  hook.order({type:'verint-capture-media', requestId:'blob-req', captureId:media.captureId});
  await flush();
  await flush();
  const chunk = hook.messages.find(message => message.type === 'verint-mse-chunk' && message.requestId === 'blob-req');
  assert.ok(chunk);
  assert.equal(Buffer.from(chunk.buffer, 'base64').toString(), 'blob-mp3');
  assert.ok(hook.messages.some(message => message.type === 'verint-media-complete' && message.requestId === 'blob-req'));
});

test('detecta srcObject MediaStream en un elemento de audio y avisa del final', async () => {
  const hook = player([source, bridge]);
  await hook.install();
  const stream = hook.run(`new MediaStream('live-1')`);
  const element = {tagName:'AUDIO', srcObject:stream, duration:42};
  hook.fireMediaEvent(element, 'play');
  await flush();
  const media = hook.messages.filter(message => message.type === 'verint-media').at(-1);
  assert.ok(media);
  assert.equal(media.kind, 'stream');
  assert.equal(media.source, 'srcObject');
  assert.match(media.streamId, /^stream-/);
  assert.equal(media.duration, 42);
  hook.fireMediaEvent(element, 'ended');
  await flush();
  assert.ok(hook.messages.some(message => message.type === 'verint-media-ended' && message.streamId === media.streamId));
});

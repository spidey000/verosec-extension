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
  let resolve;
  const promise = new Promise(settle => { resolve = settle; });
  return {promise, resolve};
}

function player(scripts = [source]) {
  const messages = [];
  const requests = new Map();
  const listeners = [];
  let channels = 0;
  let transfers = 0;
  let selected = [];
  let allRows = [];
  const document = {querySelectorAll:() => selected};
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
  const window = {
    fetch(url) {
      const response = deferred();
      requests.set(url, response.resolve);
      return response.promise;
    },
    addEventListener(type, handler) {
      assert.equal(type, 'message');
      listeners.push(handler);
    },
    postMessage(data, origin, ports = []) {
      assert.equal(origin, location.origin);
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
      this.port1 = {};
      this.port2 = {postMessage: data => queueMicrotask(() => this.port1.onmessage({data}))};
    }
  }
  class XMLSerializer {
    serializeToString(document) { return document.text; }
  }
  const context = {
    window, document, location, XMLHttpRequest:MockXHR, URL, Request, Headers, TextDecoder, Blob, XMLSerializer, MessageChannel,
    chrome:{runtime:{sendMessage:async message => { messages.push(message); }}},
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
    select(...indexes) { selected = indexes.map(index => allRows[index]); },
    request(url, init) {
      const result = window.fetch(url, init ?? (url === metadataUrl ? {body:playbackBody} : undefined));
      const resolve = requests.get(url);
      return {
        result,
        finish(text) { resolve({status:200, clone:() => ({text:() => Promise.resolve(text)})}); },
      };
    },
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

'use strict';
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {setImmediate: flush} = require('node:timers/promises');
const {runInNewContext} = require('node:vm');

const source = readFileSync(join(__dirname, '../page-hook.js'), 'utf8');
const bridge = readFileSync(join(__dirname, '../bridge.js'), 'utf8');
const location = new URL('https://player.test/');
const metadataUrl = '/p-impl/packages/playback/GetMedia';
const manifestUrl = id => `https://media.test/streamer/${id}/manifest.mpd`;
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
    window, location, XMLHttpRequest:MockXHR, URL, Request, Headers, TextDecoder, Blob, XMLSerializer, MessageChannel,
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
    request(url) {
      const result = window.fetch(url);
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
  xhr.open('POST', metadataUrl);
  xhr.send();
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
    ['verint-selection', 'call', 2],
    ['verint-manifest', 'call', 2],
    ['verint-metadata', 'call', 2],
  ]);
  assert.equal(hook.messages.at(-1).text, metadataBody('call'));
});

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

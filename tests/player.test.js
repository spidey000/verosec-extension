'use strict';
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {setImmediate: flush} = require('node:timers/promises');
const {runInNewContext} = require('node:vm');

const source = readFileSync(join(__dirname, '../page-hook.js'), 'utf8');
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

function player() {
  const messages = [];
  const requests = new Map();
  let receiveMessage;
  const window = {
    fetch(url) {
      const response = deferred();
      requests.set(url, response.resolve);
      return response.promise;
    },
    addEventListener(type, handler) { receiveMessage = handler; },
    postMessage() {},
  };
  class MockXHR extends EventTarget {
    static DONE = 4;
    open() { this.readyState = 1; }
    send() {}
    setRequestHeader() {}
    finish(text) {
      this.readyState = MockXHR.DONE;
      this.status = 200;
      this.responseText = text;
      this.dispatchEvent(new Event('loadend'));
    }
  }
  runInNewContext(source, {window, location, XMLHttpRequest:MockXHR, URL, Request, Headers});
  receiveMessage({
    source:window, origin:location.origin,
    data:{source:'verint-audio-bridge', type:'port'},
    ports:[{postMessage: message => messages.push(message)}],
  });
  return {
    messages,
    XHR:MockXHR,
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

'use strict';
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');

const source = readFileSync(join(__dirname, '..', 'offscreen.js'), 'utf8');

function offscreen() {
  let listener, stoppedTracks = 0, constraints = null;
  const temp = new Map();
  class FakeMediaRecorder {
    static isTypeSupported = type => type.startsWith('audio/webm');
    constructor(stream, options = {}) {
      this.stream = stream;
      this.mimeType = options.mimeType || '';
      this.state = 'inactive';
    }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.ondataavailable?.({data: new Blob(['captured-webm'], {type: this.mimeType || 'audio/webm'})});
      this.onstop?.();
    }
  }
  const fakeDb = {
    close() {},
    transaction() {
      const tx = {
        oncomplete: null, onabort: null, onerror: null,
        objectStore() {
          return {
            put(value, key) {
              temp.set(key, value);
              queueMicrotask(() => tx.oncomplete?.());
            },
          };
        },
      };
      return tx;
    },
  };
  const indexedDB = {
    open() {
      const request = {};
      queueMicrotask(() => {
        request.result = fakeDb;
        request.onsuccess?.();
      });
      return request;
    },
  };
  const stream = {getTracks: () => [{stop() { stoppedTracks++; }}]};
  const navigator = {
    mediaDevices: {
      getUserMedia: async request => {
        constraints = request;
        return stream;
      },
    },
  };
  const context = {
    Blob, URL, console, navigator, MediaRecorder: FakeMediaRecorder, indexedDB,
    chrome: {
      runtime: {
        getURL: file => 'chrome-extension://test/' + file,
        onMessage: {addListener(fn) { listener = fn; }},
      },
    },
  };
  runInNewContext(source, context);
  return {
    send: message => new Promise(resolve => {
      listener({target: 'offscreen', ...message}, {url: 'chrome-extension://test/background.js'}, resolve);
    }),
    temp,
    get constraints() { return constraints; },
    get stoppedTracks() { return stoppedTracks; },
  };
}

test('offscreen captura por clave, guarda el WebM y permite descartar', async () => {
  const hook = offscreen();
  const missingKey = await hook.send({type: 'START_CAPTURE', streamId: 's1'});
  assert.match(missingKey.error, /clave/);

  const started = await hook.send({type: 'START_CAPTURE', streamId: 's1', key: 'k1'});
  assert.deepEqual({...started}, {ok: true});
  assert.equal(hook.constraints.audio.mandatory.chromeMediaSource, 'tab');
  assert.equal(hook.constraints.audio.mandatory.chromeMediaSourceId, 's1');

  const stopped = await hook.send({type: 'STOP_CAPTURE', key: 'k1'});
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  assert.equal(stopped.mimeType, 'audio/webm;codecs=opus');
  assert.equal(await hook.temp.get('k1').text(), 'captured-webm');
  assert.equal(hook.stoppedTracks, 1);

  const again = await hook.send({type: 'STOP_CAPTURE', key: 'k1'});
  assert.match(again.error, /No hay una captura/);
  const discarded = await hook.send({type: 'STOP_CAPTURE', key: 'missing', discard: true});
  assert.deepEqual({...discarded}, {ok: true, discarded: true});
});

test('offscreen mantiene capturas independientes por pestaña', async () => {
  const hook = offscreen();
  const first = await hook.send({type: 'START_CAPTURE', streamId: 'sa', key: 'a'});
  const second = await hook.send({type: 'START_CAPTURE', streamId: 'sb', key: 'b'});
  assert.deepEqual([first.ok, second.ok], [true, true]);
  const duplicate = await hook.send({type: 'START_CAPTURE', streamId: 'sa', key: 'a'});
  assert.match(duplicate.error, /Ya hay una captura/);
  const discarded = await hook.send({type: 'STOP_CAPTURE', key: 'a', discard: true});
  assert.deepEqual({...discarded}, {ok: true, discarded: true});
  const stored = await hook.send({type: 'STOP_CAPTURE', key: 'b'});
  assert.equal(stored.ok, true, JSON.stringify(stored));
  assert.equal(hook.temp.has('a'), false);
  assert.equal(await hook.temp.get('b').text(), 'captured-webm');
  assert.equal(hook.stoppedTracks, 2);
});

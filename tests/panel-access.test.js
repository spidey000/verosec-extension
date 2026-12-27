const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const source = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const password = '4234';
const one = '11111111-1111-4111-8111-111111111111';
const two = '22222222-2222-4222-8222-222222222222';
const key = id => `panel-unlocked:${id}`;
function setup() {
  const store = {}, callbacks = {};
  const listener = {addListener() {}};
  const session = {get:async key => ({[key]:store[key]}), set:async values => Object.assign(store, values), remove:async key => { delete store[key]; }};
  const context = vm.createContext({crypto, TextEncoder, TextDecoder, URL, URLSearchParams, Blob, FormData, AbortController, AbortSignal, btoa, atob, console, queueMicrotask, setTimeout() {}, clearTimeout() {}, importScripts(...files) {
    for (const file of files) vm.runInContext(source(file), context);
  }, chrome:{
    runtime:{id:'extension', getURL:p => `chrome-extension://extension/${p}`, onMessage:{addListener:fn => callbacks.message = fn}, onConnect:{addListener:fn => callbacks.connect = fn}, onInstalled:listener, onStartup:listener},
    storage:{session,local:{get:async () => ({})}}, sidePanel:{setPanelBehavior:async () => {}}, action:{onClicked:listener}, alarms:{create() {},onAlarm:listener}, downloads:{onChanged:listener}, tabs:{onRemoved:listener,onUpdated:listener,onActivated:listener}
  }});
  vm.runInContext(source('background.js').replace(/\nprocessUploads\(\);\nresumePolling\(\);\s*$/, ''), context);
  vm.runInContext('let calls = []; panelAction = async message => { calls.push(message.type); return {ok:true}; }; resumePolling = () => { calls.push("poll"); };', context);
  const sender = {id:'extension',url:'chrome-extension://extension/sidepanel.html'};
  const send = (message, who=sender) => new Promise(resolve => callbacks.message({panelSessionId:one, ...message}, who, resolve));
  const calls = () => Array.from(vm.runInContext('calls',context));
  const port = id => {
    let disconnect;
    return {
      name:`verosec-panel:${id}`,sender,closed:false,
      onDisconnect:{addListener:fn => disconnect=fn},
      disconnect(){this.closed=true;},
      closePeer(){this.closed=true;disconnect();},
    };
  };
  return {context,callbacks,store,session,sender,send,calls,port};
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('el panel nativo sin documentId puede reintentar y solo autoriza su propia sesión', async () => {
  const t = setup();
  assert.match((await t.send({type:'GET_STATE'})).error,/bloqueado/);
  assert.equal((await t.send({type:'UNLOCK_PANEL'})).unlockError,'pin');
  for (const candidate of ['4235', '423', '4234\n', '４２３４', 4234]) {
    assert.equal((await t.send({type:'UNLOCK_PANEL',password:candidate})).unlockError,'pin');
  }
  assert.equal((await t.send({type:'UNLOCK_PANEL',password,panelSessionId:undefined})).unlockError,'context');
  assert.match((await t.send({type:'GET_STATE'}, {...t.sender,id:'otro'})).error,/bloqueado/);
  assert.equal((await t.send({type:'UNLOCK_PANEL',password})).ok,true);
  assert.equal((await t.send({type:'GET_STATE'})).ok,true);
  assert.equal((await t.send({type:'EXTRACT_ACTIVE'})).ok,true);
  assert.match((await t.send({type:'GET_STATE',panelSessionId:two})).error,/bloqueado/);
  assert.deepEqual(t.calls(),['GET_STATE','EXTRACT_ACTIVE']);
  t.store[key(two)] = true;
  assert.equal((await t.send({type:'LOCK_PANEL'})).ok,true);
  assert.equal(t.store[key(one)],undefined);
  assert.equal(t.store[key(two)],true);
  assert.match((await t.send({type:'GET_STATE'})).error,/bloqueado/);
});

test('los puertos solo se aceptan si el documento está autorizado y conectado', async () => {
  const t=setup(), denied=t.port(one);
  t.callbacks.connect(denied); await tick();
  assert.equal(denied.closed,true); assert.deepEqual(t.calls(),[]);
  t.store[key(one)]=true;
  const accepted=t.port(one); t.callbacks.connect(accepted); await tick();
  assert.equal(accepted.closed,false); assert.deepEqual(t.calls(),['poll']);
  assert.equal((await t.send({type:'LOCK_PANEL'})).ok,true); assert.equal(accepted.closed,true);
  let release; t.session.get = () => new Promise(resolve => { release=resolve; });
  const gone=t.port(one); t.callbacks.connect(gone); gone.closePeer(); release({[key(one)]:true}); await tick();
  assert.deepEqual(t.calls(),['poll']);
});

test('un verificador incompleto no se confunde con un PIN incorrecto', async () => {
  const t = setup();
  vm.runInContext('delete globalThis.VEROSEC_PANEL_ACCESS', t.context);
  assert.equal((await t.send({type:'UNLOCK_PANEL',password})).unlockError,'verification');
  assert.match((await t.send({type:'GET_STATE'})).error,/bloqueado/);
});

test('un error del almacenamiento impide autorizar y conectar', async () => {
  const t=setup(), {get, set} = t.session;
  t.session.get=async () => { throw new Error('almacenamiento'); };
  assert.match((await t.send({type:'GET_STATE'})).error,/almacenamiento/);
  const p=t.port(one); t.callbacks.connect(p); await tick();
  assert.equal(p.closed,true); assert.deepEqual(t.calls(),[]);
  t.session.set=async () => { throw new Error('almacenamiento'); };
  assert.equal((await t.send({type:'UNLOCK_PANEL',password})).unlockError,'session');
  assert.equal(t.store[key(one)],undefined);
  t.session.set = set;
  t.session.get = get;
  assert.equal((await t.send({type:'UNLOCK_PANEL',password})).ok,true);
});

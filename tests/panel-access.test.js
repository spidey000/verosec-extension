const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const source = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const password = '4234';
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
  const sender = id => ({id:'extension',documentId:id,url:'chrome-extension://extension/sidepanel.html'});
  const send = (message, who=sender('one')) => new Promise(resolve => callbacks.message(message, who, resolve));
  const calls = () => Array.from(vm.runInContext('calls',context));
  const port = id => { let disconnect; const p = {name:'verosec-panel',sender:sender(id),closed:false,onDisconnect:{addListener:fn => disconnect=fn},disconnect(){this.closed=true;disconnect();}}; return p; };
  return {context,callbacks,store,session,sender,send,calls,port};
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('la contraseña habilita acciones únicamente para su documento', async () => {
  const t = setup();
  assert.match((await t.send({type:'GET_STATE'})).error,/bloqueado/);
  assert.equal((await t.send({type:'UNLOCK_PANEL'})).error,'Contraseña incorrecta.');
  for (const candidate of ['4235', '423', '4234\n', '４２３４', 4234]) {
    assert.equal((await t.send({type:'UNLOCK_PANEL',password:candidate})).error,'Contraseña incorrecta.');
  }
  assert.match((await t.send({type:'GET_STATE'}, {...t.sender('one'),id:'otro'})).error,/bloqueado/);
  assert.match((await t.send({type:'GET_STATE'}, {...t.sender('one'),documentId:undefined})).error,/bloqueado/);
  assert.equal((await t.send({type:'UNLOCK_PANEL',password})).ok,true);
  assert.equal((await t.send({type:'GET_STATE'})).ok,true);
  assert.equal((await t.send({type:'EXTRACT_ACTIVE'})).ok,true);
  assert.match((await t.send({type:'GET_STATE'},t.sender('two'))).error,/bloqueado/);
  assert.deepEqual(t.calls(),['GET_STATE','EXTRACT_ACTIVE']);
  t.store['panel-unlocked:two'] = true;
  assert.equal((await t.send({type:'LOCK_PANEL'})).ok,true);
  assert.equal(t.store['panel-unlocked:one'],undefined);
  assert.equal(t.store['panel-unlocked:two'],true);
  assert.match((await t.send({type:'GET_STATE'})).error,/bloqueado/);
});

test('los puertos solo se aceptan si el documento está autorizado y conectado', async () => {
  const t=setup(), denied=t.port('one');
  t.callbacks.connect(denied); await tick();
  assert.equal(denied.closed,true); assert.deepEqual(t.calls(),[]);
  t.store['panel-unlocked:one']=true;
  const accepted=t.port('one'); t.callbacks.connect(accepted); await tick();
  assert.equal(accepted.closed,false); assert.deepEqual(t.calls(),['poll']);
  assert.equal((await t.send({type:'LOCK_PANEL'})).ok,true); assert.equal(accepted.closed,true);
  let release; t.session.get = () => new Promise(resolve => { release=resolve; });
  const gone=t.port('one'); t.callbacks.connect(gone); gone.disconnect(); release({'panel-unlocked:one':true}); await tick();
  assert.deepEqual(t.calls(),['poll']);
});

test('un error del almacenamiento impide autorizar y conectar', async () => {
  const t=setup(); t.session.get=async () => { throw new Error('almacenamiento'); };
  assert.match((await t.send({type:'GET_STATE'})).error,/almacenamiento/);
  const p=t.port('one'); t.callbacks.connect(p); await tick();
  assert.equal(p.closed,true); assert.deepEqual(t.calls(),[]);
  t.session.set=async () => { throw new Error('almacenamiento'); };
  assert.match((await t.send({type:'UNLOCK_PANEL',password})).error,/almacenamiento/);
});

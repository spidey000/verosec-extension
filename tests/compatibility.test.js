const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const listener = {addListener() {}};
const verintUrl = 'https://verint15sd.sp.securitasdirect.local/';
function worker() {
  const context = vm.createContext({crypto, Blob, TextDecoder, FormData, AbortController, URL, URLSearchParams, console, verintUrl,
    setTimeout() {}, clearTimeout() {}, importScripts() {}, chrome:{
      sidePanel:{setPanelBehavior:async () => {}}, action:{onClicked:listener}, alarms:{create() {},onAlarm:listener},
      runtime:{onMessage:{addListener(fn) { context.onMessage = fn; }},onConnect:listener,onInstalled:listener,onStartup:listener},
      downloads:{onChanged:listener}, tabs:{onRemoved:listener,onUpdated:listener,onActivated:listener},
      storage:{local:{get:async () => ({})}},
    }});
  vm.runInContext(`${read('environments.js')}\n${read('call-metadata.js')}\n${read('background.js').replace(/\nprocessUploads\(\);\nresumePolling\(\);\s*$/, '')}\n`, context);
  return context;
}
const run = (context, code) => vm.runInContext(code, context);

function extraction(context) {
  run(context, `
    let target='dev', activeTab=1, activeStream='call', saved=[], uploads=0, downloads=0, release, preparing;
    const started = new Promise(resolve => { preparing = resolve; });
    const audio = new Promise(resolve => { release = resolve; });
    selectedEnvironment = async () => target;
    chrome.tabs.query = async () => [{id:activeTab,url:verintUrl}];
    getTabState = async () => ({plan:{streamId:activeStream}, metadata:{audio_start_time:'20/03/2026 01:02:03',ani:'600001000'}});
    getOps = async () => saved;
    insertOperation = async op => { saved.push(op); return null; };
    sendProgress = broadcast = () => {};
    assembleAudio = async () => { preparing(); return audio; };
    processUploads = async () => { uploads++; };
    downloadLocal = async () => { downloads++; };
    const selection = {tabId:1,streamId:'call',environment:'dev',previousCall:true};
  `);
}
for (const [label, change] of [['pestaña','activeTab=2'],['llamada',"activeStream='other'"],['entorno',"target='production'"]]) {
  test(`cambiar de ${label} durante la descarga no guarda ni envía`, async () => {
    const context = worker(); extraction(context);
    const operation = run(context, 'handleTab(selection)');
    await run(context, 'started');
    run(context, `${change}; release(new Blob(['synthetic']))`);
    await assert.rejects(operation, /cambió/);
    assert.equal(run(context, 'saved.length + uploads'), 0);
  });
}

test('la descarga local no guarda una operación ni sube audio', async () => {
  const context = worker(); extraction(context);
  assert.equal(run(context, 'uploads'), 0);
  const operation = run(context, 'handleTab(selection, true)');
  await run(context, 'started');
  run(context, "release(new Blob(['synthetic']))");
  await operation;
  assert.equal(run(context, 'saved.length + uploads'), 0);
  assert.equal(run(context, 'downloads'), 1);
});

test('la cola Dev envía previous_call y recupera una respuesta perdida sin otro POST', async () => {
  const context = worker();
  const result = await run(context, `
    let op={uploadKey:'k',environment:'dev',previousCall:true,userFilename:'synthetic',audioBlob:new Blob(['audio']),state:'prepared',
      callMetadata:{personal_name:'Operadora',duration:'00:05'}};
    let posts=0, checks=0, body, key;
    updateOp = async (_, patch) => Object.assign(op,patch);
    broadcast = resumePolling = () => {};
    fetchJson = async (_, path, options) => {
      key=options.headers['Idempotency-Key'];
      if (path === '/api/upload') { posts++; body=options.body; throw new Error('red'); }
      checks++; return {ok:true,data:{id:42}};
    };
    (async () => {
      await uploadOperation({...op}); await uploadOperation({...op});
      return [posts, checks, key, op.evaluationId, body.get('previous_call'), body.get('file').name, body.get('call_metadata'), op.callMetadata];
    })();
  `);
  assert.deepEqual(Array.from(result).slice(0,6), [1,1,'k',42,'true','synthetic.mp4']);
  assert.deepEqual(JSON.parse(result[6]), {personal_name:'Operadora',duration:'00:05'});
  assert.equal(result[7],null);
});

test('la cola guarda los metadatos completos y usa solo los campos configurados para el nombre', async () => {
  const context = worker(); extraction(context);
  const fields = await run(context, `
    let currentFields = {audio_start_time:'20/03/2026 01:02:03', ani:'600001000', call_id:'90002', personal_name:'Ana / Uno'};
    const sourceFields = currentFields;
    chrome.storage.local.get = async () => ({filenameFields:['personal_name','call_id']});
    getTabState = async () => ({plan:{streamId:activeStream}, metadata:currentFields});
    (async () => {
      const operation = handleTab(selection);
      await started;
      currentFields = {...sourceFields,call_id:'99999'};
      chrome.storage.local.get = async () => ({filenameFields:['ani']});
      release(new Blob(['synthetic']));
      await operation;
      return saved[0];
    })();
  `);
  assert.equal(fields.userFilename,'Ana___Uno_90002');
  assert.deepEqual({...fields.callMetadata},
    {audio_start_time:'20/03/2026 01:02:03', ani:'600001000', call_id:'90002', personal_name:'Ana / Uno'});
});

test('fuera de la tabla confirmada no se reutilizan datos, y un campo ausente mantiene el nombre manual', async () => {
  const context = worker(); playback(context);
  const get = () => run(context,'getActiveMedia()');
  await run(context, `event('selection')`);
  await run(context, `event('manifest')`);
  await run(context, `event('metadata',{fields:{audio_start_time:'02/01/2030 03:04:05',ani:'600001001',personal_name:'Ana',authorization:'ignored'}})`);
  assert.equal((await get()).active.suggestedName,'20300102-030405_600001001');
  assert.deepEqual({...((await get()).callMetadata)}, {audio_start_time:'02/01/2030 03:04:05',ani:'600001001',personal_name:'Ana'});
  await run(context, `chrome.storage.local.get = async () => ({filenameFields:['personal_name','personal_name','authorization']})`);
  assert.equal((await get()).active.suggestedName,'Ana');
  await run(context, `chrome.storage.local.get = async () => ({filenameFields:['recorder']})`);
  assert.equal((await get()).active.suggestedName,'');
  await run(context, `chrome.storage.local.get = async () => ({filenameFields:[]})`);
  assert.equal((await get()).active.suggestedName,'');
  await run(context, `event('selection',{selectionSequence:2})`);
  await run(context, `event('metadata',{fields:{personal_name:'Ana'}})`);
  assert.equal((await get()).callMetadata,null);
});

test('cola Dev 100+1, 503 recuperable y Producción por detalle', async () => {
  const context = worker();
  const result = await run(context, `
    const ops = Array.from({length:102},(_, i) => ({uploadKey:String(i+1),evaluationId:i+1,status:'evaluating',environment:i===101?'production':'dev'}));
    let failed=true, batches=[], production=0, updates=0;
    getOps=async () => ops;
    updateOp=async (key,patch) => Object.assign(ops[Number(key)-1],patch);
    broadcast=() => updates++;
    fetchJson=async (env,path) => {
      if (env==='production') { production++; return {ok:true,data:{status:'evaluating'}}; }
      const ids=new URLSearchParams(path.split('?')[1]).getAll('ids'); batches.push(ids.length);
      if (failed) return {ok:false,status:503};
      return {ok:true,data:{total:101,items:ids.map(id => ({id,status:'evaluating',queue_state:'running',estimate:{ready_at:'2030-01-02T03:04:05Z'}}))}};
    };
    (async () => {
      await pollLoop();
      const unavailable=ops[0].estimateUnavailable, id=ops[0].evaluationId;
      failed=false; await pollLoop();
      return [batches.join(','), production, unavailable, id, ops[0].estimateUnavailable, ops[0].estimatedReadyAt];
    })();
  `);
  assert.deepEqual(Array.from(result), ['100,1,100,1',2,true,1,false,Date.parse('2030-01-02T03:04:05Z')]);
});

test('solo avisa una vez tras un resultado de la generación correcta', async () => {
  const context = worker();
  const result = await run(context, `
    const op={uploadKey:'4',evaluationId:4,state:'uploaded',status:'evaluating',runGeneration:1};
    const item={status:'done',run_generation:2}; let resultGeneration=1, sounds=0;
    fetchJson=async () => ({ok:true,data:{status:'done',run_generation:resultGeneration,score:87}});
    updateOp=async (_, patch) => Object.assign(op,patch);
    playDoneSound=async () => { sounds++; };
    (async () => {
      await applyEvaluation({...op},item);
      const pending=[op.state,op.score,sounds,op.estimateUnavailable];
      resultGeneration=2;
      await applyEvaluation({...op},item); await applyEvaluation({...op},item);
      return [...pending,op.state,op.score,sounds,op.notifiedGeneration];
    })();
  `);
  assert.deepEqual(Array.from(result), ['uploaded',null,0,false,'done',87,1,2]);
});

test('une la inicialización y los segmentos en orden aunque terminen desordenados', async () => {
  const context = worker();
  const text = await run(context, `
    let first, loadedLast;
    const lastReady=new Promise(resolve => { loadedLast=resolve; });
    sendProgress=() => {};
    fetchBuffer=async url => {
      if (url === 'first') return new Promise(resolve => { first=resolve; });
      const bytes=await new Blob([url]).arrayBuffer();
      if (url === 'last') loadedLast();
      return bytes;
    };
    (async () => {
      const download=assembleAudio({}, {initUrl:'init',fragmentUrls:['first','last']});
      await lastReady;
      first(await new Blob(['first']).arrayBuffer());
      return (await download).text();
    })();
  `);
  assert.equal(text, 'initfirstlast');
});

test('DASH toma la pista de audio y resuelve el fin de una repetición con el siguiente inicio', () => {
  const context = worker();
  context.sample = `<MPD mediaPresentationDuration="PT6S"><Period>
    <AdaptationSet contentType="video"><Representation id="video"/></AdaptationSet>
    <AdaptationSet contentType="audio"><Representation id="audio">
      <SegmentTemplate initialization="$RepresentationID$-init.m4s" media="$Number%05d$-$Time$.m4s" startNumber="3">
        <SegmentTimeline><S t="0" d="2" r="-1"/><S t="4" d="2"/></SegmentTimeline>
      </SegmentTemplate>
    </Representation></AdaptationSet></Period></MPD>`;
  const plan = run(context, `parseDash(sample,'https://test.vsdpro.local/streamer/test/manifest.mpd')`);
  assert.equal(new URL(plan.initUrl).pathname, '/streamer/test/audio-init.m4s');
  assert.deepEqual(Array.from(plan.fragmentUrls, url => new URL(url).pathname.split('/').pop()),
    ['00003-0.m4s','00004-2.m4s','00005-4.m4s']);
});

function playback(context) {
  run(context, `
    let current, tabUrl=verintUrl, mediaFetches=0, uploads=0, manualNames=0, downloads=0;
    const url = verintUrl + 'streamer/demo/manifest.mpd';
    const mpd = '<MPD mediaPresentationDuration="PT1S"><Period><AdaptationSet contentType="audio">' +
      '<Representation id="audio"><SegmentTemplate duration="1" initialization="init.m4s" media="$Number$.m4s"/>' +
      '</Representation></AdaptationSet></Period></MPD>';
    chrome.tabs.query = async () => [{id:1,url:tabUrl}];
    chrome.runtime.getURL = file => 'chrome-extension://test/' + file;
    chrome.scripting = {executeScript:async () => { manualNames++; return [{result:'nombre manual'}]; }};
    getTabState = async () => current;
    setTabState = async (_, value) => { current = value; };
    broadcast = sendProgress = () => {};
    getOps = async () => [{uploadKey:'queued',environment:'dev',state:'prepared',createdAt:1}];
    selectedEnvironment = async () => 'dev';
    processUploads = async () => { uploads++; };
    downloadLocal = async () => { downloads++; };
    globalThis.fetch = async () => { mediaFetches++; return {ok:true,arrayBuffer:async () => new ArrayBuffer(1)}; };
    const sender = () => ({tab:{id:1,url:tabUrl},origin:new URL(verintUrl).origin,documentId:'player'});
    const event = async (type, options) => {
      onMessage({type:'verint-'+type, streamId:'demo', selectionSequence:1, url, text:mpd,...options}, sender());
      await playerEvents.get(1);
    };
    const action = type => panelAction({type,environment:'dev',tabId:1,streamId:'demo'});
  `);
}

test('la extensión solo captura en Verint, incluso si un iframe válido está en otra web', async () => {
  const manifest = JSON.parse(read('manifest.json'));
  for (const script of manifest.content_scripts) {
    assert.deepEqual(script.matches, [verintUrl + '*', verintUrl.replace('.local', '.2.local') + '*']);
    assert.equal(script.run_at, 'document_start');
    assert.equal(script.all_frames, true);
  }
  assert.deepEqual(manifest.content_scripts.map(script => script.world), ['MAIN', 'ISOLATED']);

  const context = worker(); playback(context);
  await run(context, `
    (async () => {
      tabUrl='https://other.example/';
      await event('ready');
      await event('selection');
      await event('manifest');
    })();
  `);
  assert.equal(run(context, 'current'), undefined);
  await run(context, `
    (async () => {
      tabUrl=verintUrl;
      await event('selection');
      await event('manifest');
      tabUrl='https://other.example/';
      await event('selection',{selectionSequence:2});
    })();
  `);
  assert.equal(run(context, 'current.selectionSequence'), 1);
  const state = await run(context, `getState('dev')`);
  assert.equal(state.mediaStatus, 'outside');
  assert.equal(state.active, null);
  assert.equal(state.operations[0].uploadKey, 'queued');
  await assert.rejects(run(context, `action('EXTRACT_ACTIVE')`), /cambió/);
  await assert.rejects(run(context, `action('DOWNLOAD_ACTIVE')`), /cambió/);
  assert.equal(run(context, 'mediaFetches + uploads + downloads'), 0);
});

test('el diagnóstico distingue conexión, DASH ilegible, formato y transporte', async () => {
  const context = worker(); playback(context);
  const status = async expected => assert.equal((await run(context, 'getActiveMedia()')).mediaStatus, expected);
  await status('not-connected');
  await run(context, `event('ready')`);
  await status('waiting');
  await run(context, `event('selection')`);
  await status('loading');
  await run(context, `event('ready')`);
  await status('loading');
  await run(context, `event('manifest-error',{reason:'unreadable'})`);
  await status('unreadable');
  await run(context, `event('manifest',{text:'<MPD/>'})`);
  await status('unsupported');
  await run(context, `event('manifest',{text:mpd.replace('media="','media="http://test.vsdpro.local/')})`);
  await status('blocked-source');
  await assert.rejects(run(context, `action('EXTRACT_ACTIVE')`), /cambió/);
  await assert.rejects(run(context, `action('DOWNLOAD_ACTIVE')`), /cambió/);
  assert.equal(run(context, 'mediaFetches + uploads + downloads'), 0);
  await run(context, `event('manifest',{url:url.replace('https:', 'http:')})`);
  await status('blocked-source');

  await run(context, `event('manifest')`);
  const summary = await run(context, 'getActiveMedia()');
  assert.equal(summary.active.suggestedName, '');
  assert.equal(summary.active.fragments, 1);
  await run(context, `action('DOWNLOAD_ACTIVE')`);
  assert.equal(run(context, 'manualNames'), 1);
  assert.equal(run(context, 'mediaFetches'), 2);
  assert.equal(run(context, 'downloads'), 1);
  assert.equal(run(context, 'uploads'), 0);

  await run(context, `event('selection',{selectionSequence:2,streamId:'',url:verintUrl+'manifest.mpd'})`);
  await status('unsupported');
  await run(context, `event('manifest')`);
  await status('unsupported');
});

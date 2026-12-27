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
  const context = vm.createContext({crypto, Blob, TextDecoder, TextEncoder, btoa, atob, queueMicrotask,
    FormData, AbortController, AbortSignal, URL, URLSearchParams, console, verintUrl,
    setTimeout() {}, clearTimeout() {}, importScripts() {}, chrome:{
      sidePanel:{setPanelBehavior:async () => {}}, action:{onClicked:listener}, alarms:{create() {},onAlarm:listener},
      runtime:{onMessage:{addListener(fn) { context.onMessage = fn; }},onConnect:listener,onInstalled:listener,onStartup:listener},
      downloads:{onChanged:listener}, tabs:{onRemoved:listener,onUpdated:listener,onActivated:listener},
      scripting:{executeScript:async () => []},
      storage:{local:{get:async () => ({})}},
    }});
  vm.runInContext(`${read('environments.js')}\n${read('call-metadata.js')}\n${read('panel-access.js')}\n${read('background.js').replace(/\nprocessUploads\(\);\nresumePolling\(\);\s*$/, '')}\n`, context);
  return context;
}
const run = (context, code) => vm.runInContext(code, context);

test('abrir el panel conecta con documentos de Verint existentes, no con iframes externos', async () => {
  const context = worker();
  const result = await run(context, `
    let current, scripts = [];
    getTabState = async () => current;
    setTabState = async (_, value) => { current = value; };
    broadcast = () => {};
    chrome.tabs.query = async () => [{id:1,url:verintUrl}];
    chrome.scripting.executeScript = async ({target,files}) => {
      if (!files) return [
        {frameId:0,documentId:'parent',result:{url:verintUrl,hasMetadata:true}},
        {frameId:1,documentId:'player',result:{url:'https://example.vsdpro.local/'}},
        {frameId:2,documentId:'unrelated',result:{url:'https://unrelated.example/'}},
      ];
      scripts.push([files[0], ...target.documentIds]);
      if (files.includes('page-hook.js')) await recordPlayerEvent({
        type:'verint-media', mediaSequence:1, streamId:'playing', kind:'progressive',
        url:verintUrl+'current.mp3', fields:{call_id:'current'}, duration:16,
      }, {tab:{id:1},documentId:'player',frameId:1});
    };
    (async () => ({views:await Promise.all([getActiveMedia(),getActiveMedia()]),scripts}))();
  `);
  assert.deepEqual(JSON.parse(JSON.stringify(result.scripts)), [
    ['call-metadata.js','player'], ['bridge.js','parent','player'], ['page-hook.js','parent','player'],
  ]);
  assert.equal(result.views[0].active.streamId, 'playing');
  assert.equal(result.views[1].active.totalSeconds, 16);
  assert.equal(result.views[1].callMetadata.call_id, 'current');
});


function extraction(context) {
  run(context, `
    let target='dev', activeTab=1, activeStream='call', saved=[], uploads=0, downloads=0, release, preparing;
    const started = new Promise(resolve => { preparing = resolve; });
    const audio = new Promise(resolve => { release = resolve; });
    selectedEnvironment = async () => target;
    chrome.tabs.query = async () => [{id:activeTab,url:verintUrl}];
    getTabState = async () => ({plan:{streamId:activeStream}, metadata:{audio_start_time:'20/03/2026 01:02:03',duration:'00:42',personal_name:'Ana'}});
    getOps = async () => saved;
    insertOperation = async op => { saved.push(op); return null; };
    sendProgress = broadcast = () => {};
    assembleAudio = async () => { preparing(); return audio; };
    processUploads = async () => { uploads++; };
    downloadLocal = async () => { downloads++; };
    const selection = {tabId:1,streamId:'call',environment:'dev',previousCall:true};
  `);
}
test('el botón en Verint no encola sin PIN ni si cambia la llamada antes de confirmar', async () => {
  const context = worker(); extraction(context);
  const result = await run(context, `
    const session = {}, windows = [], notices = [];
    const tab = {id:1,url:verintUrl,active:true};
    getTabState = async () => ({
      plan:{streamId:activeStream,kind:'file'},
      documentId:'player', mediaSequence:1, selectionSequence:0,
      metadata:{audio_start_time:'20/03/2026 01:02:03',duration:'00:42',personal_name:'Ana',ani:'600001000'},
    });
    chrome.storage.session = {
      get:async k => ({[k]:session[k]}), set:async v => Object.assign(session,v), remove:async k => { delete session[k]; },
    };
    chrome.tabs.get = async () => tab;
    chrome.tabs.sendMessage = async (_, m) => notices.push(m.message);
    chrome.windows = {create:async ({url}) => windows.push(url)};
    Object.assign(chrome.runtime, {id:'test', getURL:p=>'chrome-extension://test/'+p, sendMessage:async () => {}});
    const origin = {id:'test',tab,url:verintUrl,documentId:'header'};
    const send = (m,s) => new Promise(resolve => onMessage(m,s,resolve));
    const click = () => send({type:'verint-quick-upload'}, origin);
    const confirm = password => {
      const url = windows.at(-1), requestId = new URL(url).searchParams.get('request');
      return send({type:'QUICK_UPLOAD_CONFIRM',tabId:1,requestId,password}, {id:'test',url});
    };
    (async () => {
      const mismatch = await send({type:'verint-quick-upload',displayedStart:'20/03/2026 01:04:03'}, origin);
      const prompt = await click();
      const wrong = await confirm('4235');
      const jobsAfterWrong = saved.length;
      activeStream = 'changed';
      const changed = await confirm('4234');
      const jobsAfterChange = saved.length;
      await click();
      const pending = confirm('4234');
      await started;
      release(new Blob(['synthetic']));
      const accepted = await pending;
      const duplicate = await click();
      return {mismatch,prompt,wrong,changed,jobsAfterWrong,jobsAfterChange,accepted,duplicate,uploads,windows:windows.length,filename:saved[0].userFilename};
    })();
  `);
  assert.match(result.mismatch.error, /fecha del reproductor/);
  assert.match(result.prompt.message, /PIN/);
  assert.equal(result.wrong.error, 'Contraseña incorrecta.');
  assert.match(result.changed.error, /Cambió la llamada/);
  assert.equal(result.jobsAfterWrong + result.jobsAfterChange, 0);
  assert.match(result.accepted.message, /preparada/);
  assert.match(result.duplicate.message, /preparada/);
  assert.equal(result.uploads, 1);
  assert.equal(result.windows, 2);
  assert.equal(result.filename, '20260320-010203_00_42_Ana');
});

test('la subida desde Verint mantiene el mismo DASH al avanzar el audio de respaldo, no al sustituir el plan', async () => {
  const context = worker();
  run(context, `
    const plan = {kind:'dash',streamId:'current'};
    const state = {plan,documentId:'player',selectionSequence:1,mediaSequence:4};
    const quick = {tabId:1,kind:'dash',streamId:'current',playerDocumentId:'player',selectionSequence:1,mediaSequence:3};
    chrome.tabs.get = async () => ({id:1,url:verintUrl,active:true});
    getTabState = async () => state;
  `);
  assert.equal((await run(context, 'readQuickCall(quick)')).plan.kind, 'dash');
  await assert.rejects(run(context, "plan.kind='stream'; readQuickCall(quick)"), /Cambió la llamada/);
});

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

test('la primera subida y el reintento envían las mismas tres marcas, incluso sin fila de Verint', async () => {
  const context = worker(); extraction(context);
  const result = await run(context, `
    let now = Date.parse('2031-02-03T04:05:02Z');
    Date.now = () => now;
    const RealDate = Date;
    Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [now])); } };
    getTabState = async () => ({plan:{streamId:activeStream}});
    requestName = async () => 'synthetic';
    (async () => {
      const prepared = handleTab({...selection, extractButtonPressedAt:'2031-02-03T04:05:00.123Z'});
      await started;
      now += 321;
      release(new Blob(['synthetic']));
      await prepared;
      const posts = [];
      const op = saved[0];
      updateOp = async (_, patch) => Object.assign(op, patch);
      fetchJson = async (_, path, options) => {
        if (path === '/api/health') return {ok:true, data:{call_metadata_timestamps:true}};
        if (path === '/api/evaluations/by-upload-key') return {status:404};
        const metadata = options.body.get('call_metadata');
        posts.push(metadata);
        if (metadata !== JSON.stringify(op.callMetadata)) throw new Error('Metadata not persisted before POST');
        return posts.length === 1 ? {status:503, data:{}} : {ok:true, data:{id:99}};
      };
      resumePolling = () => {};
      now += 7679;
      await uploadOperation({...op});
      now += 20_000;
      await uploadOperation({...op});
      return {first:posts[0], second:posts[1], id:op.evaluationId};
    })();
  `);
  assert.equal(result.id, 99);
  assert.equal(result.first, result.second);
  assert.deepEqual(JSON.parse(result.first), {
    extract_button_pressed_at:'2031-02-03T04:05:00.123Z',
    extraction_finished_at:'2031-02-03T04:05:02.321Z',
    upload_started_at:'2031-02-03T04:05:10.000Z',
  });
});

test('un servidor antiguo recibe sus metadatos habituales aunque se actualice antes del reintento', async () => {
  const context = worker();
  const result = await run(context, `
    (async () => {
      const op = {uploadKey:'legacy', environment:'dev', state:'prepared', userFilename:'fixture', audioBlob:new Blob(['audio']),
        callMetadata:{ani:'600000000', extract_button_pressed_at:'2031-02-03T04:05:00Z',extraction_finished_at:'2031-02-03T04:05:02Z'}};
      const sent = [];
      let upgraded = false;
      updateOp = async (_, patch) => Object.assign(op,patch);
      broadcast = resumePolling = () => {};
      fetchJson = async (_, path, options) => {
        if (path === '/api/health') return {ok:true,data:upgraded ? {call_metadata_timestamps:true} : {}};
        if (path === '/api/evaluations/by-upload-key') return {status:404};
        sent.push(options.body.get('call_metadata'));
        return upgraded ? {ok:true,data:{id:123}} : {status:503,data:{}};
      };
      await uploadOperation({...op});
      upgraded = true;
      await uploadOperation({...op});
      return sent;
    })()
  `);
  assert.deepEqual(Array.from(result, value => JSON.parse(value)), [{ani:'600000000'}, {ani:'600000000'}]);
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
  const {extraction_finished_at:finished, ...row} = fields.callMetadata;
  assert.ok(Number.isFinite(Date.parse(finished)));
  assert.deepEqual(row,
    {audio_start_time:'20/03/2026 01:02:03', ani:'600001000', call_id:'90002', personal_name:'Ana / Uno'});
});

test('fuera de la tabla confirmada no se reutilizan datos, y un campo ausente mantiene el nombre manual', async () => {
  const context = worker(); playback(context);
  const get = () => run(context,'getActiveMedia()');
  await run(context, `event('selection')`);
  await run(context, `event('manifest')`);
  await run(context, `event('metadata',{fields:{audio_start_time:'02/01/2030 03:04:05',duration:'02:17',ani:'600001001',personal_name:'Ana María',authorization:'ignored'}})`);
  assert.equal((await get()).active.suggestedName,'20300102-030405_02_17_Ana_María');
  assert.deepEqual({...((await get()).callMetadata)}, {audio_start_time:'02/01/2030 03:04:05',duration:'02:17',ani:'600001001',personal_name:'Ana María'});
  await run(context, `chrome.storage.local.get = async () => ({filenameFields:['audio_start_time','ani']})`);
  assert.equal((await get()).active.suggestedName,'20300102-030405_600001001');
  await run(context, `chrome.storage.local.get = async () => ({filenameFields:['personal_name','personal_name','authorization']})`);
  assert.equal((await get()).active.suggestedName,'Ana_María');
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
    const ops = Array.from({length:102},(_, i) => ({uploadKey:String(i+1),evaluationId:i+1,status:'evaluating',
      estimatedReadyAt:Date.parse('2030-01-02T03:04:00Z'),estimateSamples:4,environment:i===101?'production':'dev'}));
    let failed=true, batches=[], production=0, updates=0;
    getOps=async () => ops;
    updateOp=async (key,patch) => Object.assign(ops[Number(key)-1],patch);
    broadcast=() => updates++;
    fetchJson=async (env,path) => {
      if (env==='production') { production++; return {ok:true,data:{status:'evaluating'}}; }
      const ids=new URLSearchParams(path.split('?')[1]).getAll('ids'); batches.push(ids.length);
      if (failed) return {ok:false,status:503};
      return {ok:true,data:{total:101,items:ids.map(id => ({id,status:'evaluating',queue_state:'running',
        estimate:{ready_at:'2030-01-02T03:04:05Z', remaining_seconds:0, sample_count:7}}))}};
    };
    (async () => {
      await pollLoop();
      const unavailable=ops[0].estimateUnavailable, id=ops[0].evaluationId;
      const cleared = [ops[0].estimatedReadyAt, ops[0].estimateSamples];
      failed=false; await pollLoop();
      return [batches.join(','), production, unavailable, id, ...cleared,
        ops[0].estimateUnavailable, ops[0].estimatedReadyAt, ops[0].estimateSamples];
    })();
  `);
  assert.deepEqual(Array.from(result), ['100,1,100,1',2,true,1,null,null,false,Date.parse('2030-01-02T03:04:05Z'),7]);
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
    let current, tabUrl=verintUrl, mediaFetches=0, uploads=0, manualNames=0, downloads=0, downloadArgs=null;
    const progress=[], sentOrders=[];
    const url = verintUrl + 'streamer/demo/manifest.mpd';
    const mpd = '<MPD mediaPresentationDuration="PT1S"><Period><AdaptationSet contentType="audio">' +
      '<Representation id="audio"><SegmentTemplate duration="1" initialization="init.m4s" media="$Number$.m4s"/>' +
      '</Representation></AdaptationSet></Period></MPD>';
    chrome.tabs.query = async () => [{id:1,url:tabUrl}];
    chrome.runtime.getURL = file => 'chrome-extension://test/' + file;
    chrome.scripting = {executeScript:async ({world}) => {
      if (world === 'MAIN') return [];
      manualNames++;
      return [{result:'nombre manual'}];
    }};
    getTabState = async () => current;
    setTabState = async (_, value) => { current = value; };
    broadcast = sendProgress = () => {};
    getOps = async () => [{uploadKey:'queued',environment:'dev',state:'prepared',createdAt:1}];
    selectedEnvironment = async () => 'dev';
    processUploads = async () => { uploads++; };
    downloadLocal = async (blob, name, extension = '.mp4') => { downloads++; downloadArgs = {blob, name, extension}; };
    sendProgress = (selection, fields) => { progress.push(fields); };
    globalThis.fetch = async () => { mediaFetches++; return {ok:true,arrayBuffer:async () => new ArrayBuffer(1)}; };
    const sender = () => ({tab:{id:1,url:tabUrl},origin:new URL(tabUrl).origin,documentId:'player',frameId:0});
    const event = async (type, options) => {
      onMessage({type:'verint-'+type, streamId:'demo', selectionSequence:1, url, text:mpd,...options}, sender());
      await playerEvents.get(1);
    };
    const media = async options => {
      onMessage({type:'verint-media', ...options}, sender());
      await playerEvents.get(1);
    };
    const deliver = message => onMessage(message, sender());
    const action = (type, streamId = 'demo', fields = {}) => panelAction({type,environment:'dev',tabId:1,streamId,...fields});
  `);
}

for (const scenario of ['guardar', 'cancelar', 'cambiar llamada', 'Escape']) {
  test(`selección manual: ${scenario}`, async () => {
    const context = worker(); playback(context);
    const result = await run(context, `
      (async () => {
        chrome.tabs.sendMessage = async (_, message) => { sentOrders.push(message); return {ok:true}; };
        await event('selection');
        await event('manifest');
        await action('START_ROW_PICK');
        const requestId = (await getActiveMedia()).rowPick;
        if ('${scenario}' === 'cancelar') {
          await panelAction({type:'CANCEL_ROW_PICK',environment:'dev',tabId:1,streamId:'demo',requestId});
        }
        if ('${scenario}' === 'cambiar llamada') {
          const other = {streamId:'other', selectionSequence:2, url:url.replace('/demo/', '/other/')};
          await event('selection', other);
          await event('manifest', other);
        }
        deliver({type:'verint-row-picked', requestId, ...('${scenario}' === 'Escape' ?
          {cancelled:true} : {fields:{call_id:'123', ani:'600000002', audio_start_time:'26/12/2026 19:42:58', duration:'01:04', personal_name:'Ana'}})});
        await playerEvents.get(1);
        if ('${scenario}' === 'guardar') await event('metadata', {fields:{call_id:'auto'}});
        const state = await getActiveMedia();
        return {metadata:state.callMetadata, picking:state.rowPick, stream:state.active.streamId,
          filename:state.active.suggestedName, lastOrder:sentOrders.at(-1).type};
      })();
    `);
    assert.equal(result.picking, undefined);
    assert.equal(result.stream, scenario === 'cambiar llamada' ? 'other' : 'demo');
    assert.equal(result.lastOrder, 'verint-stop-row-pick');
    if (scenario === 'guardar') {
      assert.equal(result.metadata.call_id, '123');
      assert.equal(result.filename, '20261226-194258_01_04_Ana');
    } else assert.equal(result.metadata, null);
  });
}

test('la extensión solo captura en Verint, incluso si un iframe válido está en otra web', async () => {
  const manifest = JSON.parse(read('manifest.json'));
  const expectedMatches = [
    'https://*.securitasdirect.local/*', 'http://*.securitasdirect.local/*',
    'https://*.securitasdirect.2.local/*', 'http://*.securitasdirect.2.local/*',
    'https://*.vsdpro.local/*', 'http://*.vsdpro.local/*',
  ];
  assert.deepEqual(manifest.host_permissions, ['<all_urls>']);
  assert.ok(manifest.permissions.includes('tabCapture'));
  for (const script of manifest.content_scripts) {
    assert.deepEqual(script.matches, expectedMatches);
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
  await status('ready');
  await run(context, `event('manifest',{url:url.replace('https:', 'http:')})`);
  await status('ready');
  await run(context, `event('manifest',{text:mpd.replace('media="','media="blob:https://test.vsdpro.local/')})`);
  await status('unsupported');
  assert.equal(run(context, 'mediaFetches + uploads + downloads'), 0);

  await run(context, `event('manifest')`);
  const summary = await run(context, 'getActiveMedia()');
  assert.equal(summary.active.suggestedName, '');
  assert.equal(summary.active.fragments, 1);
  assert.equal(summary.active.method, 'DASH');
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

test('acepta cualquier URL HTTP o HTTPS y convierte usuario y contraseña en Basic', async () => {
  const context = worker();
  const result = await run(context, `
    (async () => {
      const allowed = ['http://unknown.test:8080/a.mp3', 'https://10.0.0.5:8443/b.mp4',
        'http://user:pass@host.test/c.mp3'].map(isAllowedMediaUrl);
      const rejected = ['blob:https://host.test/x', 'data:audio/mp3;base64,AA==', 'ftp://host.test/a.mp3', 'not a url']
        .map(isAllowedMediaUrl);
      let seen;
      globalThis.fetch = async (url, options) => {
        seen = {url, options};
        return {ok:true, arrayBuffer:async () => new ArrayBuffer(2)};
      };
      await fetchBuffer('http://user:p%40ss@intranet.test:8081/audio.mp3?x=1');
      return {allowed, rejected, seenUrl:seen.url, credentials:seen.options.credentials,
        redirect:seen.options.redirect, auth:seen.options.headers.Authorization};
    })();
  `);
  assert.deepEqual(Array.from(result.allowed), [true, true, true]);
  assert.deepEqual(Array.from(result.rejected), [false, false, false, false]);
  assert.equal(result.seenUrl, 'http://intranet.test:8081/audio.mp3?x=1');
  assert.equal(result.credentials, 'include');
  assert.equal(result.redirect, 'follow');
  assert.equal(result.auth, 'Basic ' + Buffer.from('user:p@ss').toString('base64'));
});

test('acepta páginas http, *.securitasdirect.local, *.2.local y *.vsdpro.local', async () => {
  const context = worker();
  const flags = await run(context, `[
    isVerintPage('http://verint15sd.sp.securitasdirect.local/x'),
    isVerintPage('https://verint15sd.sp.securitasdirect.2.local/x'),
    isVerintPage('https://other.vsdpro.local/x'),
    isVerintPage('https://other.example/x'),
    isVerintPage('https://securitasdirect.local.evil.test/x'),
  ]`);
  assert.deepEqual(Array.from(flags), [true, true, true, false, false]);
});

test('si falla el service worker descarga desde la página y avisa del respaldo', async () => {
  const context = worker(); playback(context);
  const result = await run(context, `
    (async () => {
      getOps = async () => [];
      fetchBuffer = async () => { throw new Error('CORS'); };
      chrome.tabs.sendMessage = async (tabId, message, options) => {
        sentOrders.push({tabId, message, options});
        queueMicrotask(() => {
          deliver({type:'verint-media-chunk', requestId:message.requestId, index:0, total:1,
            mime:'audio/mp4', buffer:btoa('page-audio'), part:0, parts:1});
          deliver({type:'verint-media-complete', requestId:message.requestId, total:1});
        });
        return {ok:true};
      };
      await event('selection');
      await event('manifest');
      await action('DOWNLOAD_ACTIVE');
      return {text:await downloadArgs.blob.text(), ext:downloadArgs.extension,
        orders:sentOrders.map(entry => [entry.message.type, entry.message.urls.join('|'), entry.options?.frameId]),
        fallback:progress.some(item => item.fallback),
        warning:progress.some(item => /página/.test(item.message || ''))};
    })();
  `);
  assert.equal(result.text, 'page-audiopage-audio');
  assert.equal(result.ext, '.mp4');
  assert.deepEqual(Array.from(result.orders, entry => entry.join('|')), [
    `verint-fetch-media|${verintUrl}streamer/demo/init.m4s|0`,
    `verint-fetch-media|${verintUrl}streamer/demo/1.m4s|0`,
  ]);
  assert.equal(result.fallback, true);
  assert.equal(result.warning, true);
});

test('detecta y descarga MP3 progresivo sin DASH', async () => {
  const context = worker(); playback(context);
  const result = await run(context, `
    (async () => {
      getOps = async () => [];
      await media({streamId:'audio-mp3', mediaSequence:1, url:'https://cdn.unknown.example/audio.mp3',
        kind:'progressive', mimeType:'audio/mpeg', source:'response'});
      const summary = await getActiveMedia();
      await action('DOWNLOAD_ACTIVE', 'audio-mp3');
      return {status:summary.mediaStatus, method:summary.active.method, streamId:summary.active.streamId,
        ext:downloadArgs.extension, fetches:mediaFetches, fallback:progress.some(item => item.fallback)};
    })();
  `);
  assert.equal(result.status, 'ready');
  assert.equal(result.method, 'MP3');
  assert.equal(result.streamId, 'audio-mp3');
  assert.equal(result.ext, '.mp3');
  assert.equal(result.fetches, 1);
  assert.equal(result.fallback, false);
});

test('detecta HLS, elige la variante de audio y concatena segmentos TS', async () => {
  const context = worker();
  const parsed = await run(context, `
    (() => {
      const master = ['#EXTM3U', '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="es",URI="audio/list.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=1000,CODECS="avc1.4d401e"', 'video/list.m3u8'].join('\\n');
      const media = ['#EXTM3U', '#EXT-X-TARGETDURATION:2', '#EXT-X-MAP:URI="init.mp4"',
        '#EXTINF:2.0,', 'seg0.m4s', '#EXTINF:1.5,', 'seg1.m4s', '#EXT-X-ENDLIST'].join('\\n');
      return {
        master: parseHls(master, 'https://cdn.other/hls/master.m3u8').variantUrls[0],
        fmp4: (() => { const value = parseHls(media, 'https://cdn.other/hls/list.m3u8'); return [value.initUrl, value.fragmentUrls.length, value.totalSeconds, hlsMimeType(value)]; })(),
      };
    })();
  `);
  assert.equal(parsed.master, 'https://cdn.other/hls/audio/list.m3u8');
  assert.deepEqual(Array.from(parsed.fmp4), ['https://cdn.other/hls/init.mp4', 2, 3.5, 'audio/mp4']);

  const context2 = worker(); playback(context2);
  const result = await run(context2, `
    (async () => {
      getOps = async () => [];
      const playlist = ['#EXTM3U', '#EXT-X-TARGETDURATION:2', '#EXTINF:2.0,', 'seg0.ts',
        '#EXTINF:1.5,', 'seg1.ts', '#EXT-X-ENDLIST'].join('\\n');
      fetchBuffer = async url => new Blob([String(url).split('/').pop()]).arrayBuffer();
      await media({streamId:'hls-1', mediaSequence:1, url:'https://cdn.other/hls/list.m3u8', kind:'hls',
        mimeType:'application/vnd.apple.mpegurl', playlistText:playlist, source:'response'});
      const summary = await getActiveMedia();
      await action('DOWNLOAD_ACTIVE', 'hls-1');
      return {status:summary.mediaStatus, method:summary.active.method, fragments:summary.active.fragments,
        seconds:summary.active.totalSeconds, ext:downloadArgs.extension, text:await downloadArgs.blob.text()};
    })();
  `);
  assert.deepEqual({...result}, {status:'ready', method:'HLS', fragments:2, seconds:3.5, ext:'.ts', text:'seg0.tsseg1.ts'});
});

for (const kind of ['DASH','HLS','MediaSource']) {
  test(`${kind} guarda dos pistas por separado y no encola solo una`, async () => {
    const context = worker(); playback(context);
    const result = await run(context, `
      (async () => {
        const saved = [];
        downloadLocal = async (blob, name) => saved.push([name, await blob.text()]);
        getOps = async () => [];
        fetchBuffer = async url => new Blob([url.endsWith('list.m3u8') ?
          '#EXTM3U\\n#EXTINF:1,\\naudio.ts\\n#EXT-X-ENDLIST' : new URL(url).pathname]).arrayBuffer();
        let id = 'demo';
        if ('${kind}' === 'DASH') {
          await event('selection');
          await event('manifest', {text:mpd.replace('</Period>',
            mpd.match(/<AdaptationSet.*?<\\/AdaptationSet>/)[0].replace('init.m4s','other-init.m4s').replace('$Number$', 'other-$Number$') + '</Period>')});
        } else if ('${kind}' === 'HLS') {
          id = 'hls';
          const master = 'https://cdn.other/master.m3u8';
          await media({streamId:id, mediaSequence:1, url:master, kind:'hls',
            playlistText:'#EXTM3U\\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Uno",URI="one/list.m3u8"\\n' +
              '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Dos",URI="two/list.m3u8"\\n' +
              '#EXT-X-STREAM-INF:BANDWIDTH=200,AUDIO="a"\\nvideo.m3u8'});
          await media({streamId:'child', mediaSequence:2, url:'https://cdn.other/two/list.m3u8', kind:'hls'});
        } else {
          id = 'mse';
          await media({streamId:id, mediaSequence:1, url:'blob:'+verintUrl+'two',
            kind:'mse', mimeType:'audio/webm', captureId:'cap', trackMimes:['audio/webm','audio/webm']});
          chrome.tabs.sendMessage = async (_, message) => {
            deliver({type:'verint-mse-chunk', requestId:message.requestId, index:0, total:1,
              buffer:btoa('track-' + message.trackIndex)});
            deliver({type:'verint-media-complete', requestId:message.requestId, total:1});
          };
        }
        let uploadError;
        try { await action('EXTRACT_ACTIVE',id); } catch (error) { uploadError = error.message; }
        const {downloads} = await action('DOWNLOAD_ACTIVE',id);
        return {saved, downloads, uploadError};
      })();
    `);
    assert.match(result.uploadError, /guardar todas por separado/);
    assert.equal(result.downloads, 2);
    const expected = {
      DASH:['/streamer/demo/init.m4s/streamer/demo/1.m4s','/streamer/demo/other-init.m4s/streamer/demo/other-1.m4s'],
      HLS:['/one/audio.ts','/two/audio.ts'], MediaSource:['track-0','track-1'],
    }[kind];
    assert.deepEqual(Array.from(result.saved, row => row[1]), expected);
    assert.deepEqual(Array.from(result.saved, row => row[0]), ['nombre_manual-pista-1','nombre_manual-pista-2']);
  });
}

test('si falta una pista DASH no descarga la primera ni usa un respaldo que pierda la segunda', async () => {
  const context = worker(); playback(context);
  const result = await run(context, `
    (async () => {
      await event('selection');
      const extra = '<AdaptationSet contentType="audio"><Representation id="second"><SegmentTemplate duration="1" ' +
        'initialization="second-init.m4s" media="second-$Number$.m4s"/></Representation></AdaptationSet>';
      await event('manifest', {text:mpd.replace('</Period>', extra + '</Period>')});
      await media({streamId:'backup', mediaSequence:1, url:verintUrl + 'fallback.mp3', kind:'progressive'});
      fetchBuffer = async url => {
        if (url.includes('second-')) throw new Error('Pista no disponible');
        return new ArrayBuffer(4);
      };
      chrome.tabs.sendMessage = async (_, message) => {
        deliver({type:'verint-media-error', requestId:message.requestId, message:'Pista no disponible'});
      };
      let failure;
      try { await action('DOWNLOAD_ACTIVE'); } catch (error) { failure = error.message; }
      return {downloads, failure};
    })();
  `);
  assert.match(result.failure, /Pista no disponible/);
  assert.equal(result.downloads, 0);
});

test('captura MediaSource y reconstruye el audio con su extensión', async () => {
  const context = worker(); playback(context);
  const result = await run(context, `
    (async () => {
      getOps = async () => [];
      await media({streamId:'mse-1', mediaSequence:1, url:'blob:https://verint15sd.sp.securitasdirect.local/ms',
        kind:'mse', mimeType:'audio/webm', source:'mse', captureId:'cap-1'});
      const summary = await getActiveMedia();
      chrome.tabs.sendMessage = async (tabId, message, options) => {
        sentOrders.push({tabId, message, options});
        queueMicrotask(() => {
          deliver({type:'verint-mse-chunk', requestId:message.requestId, index:0, total:2,
            mime:'audio/webm', buffer:btoa('captured-'), part:0, parts:1});
          deliver({type:'verint-mse-chunk', requestId:message.requestId, index:1, total:2,
            mime:'audio/webm', buffer:btoa('webm'), part:0, parts:1});
          deliver({type:'verint-media-complete', requestId:message.requestId, total:2});
        });
        return {ok:true};
      };
      await action('DOWNLOAD_ACTIVE', 'mse-1');
      return {status:summary.mediaStatus, method:summary.active.method, ext:downloadArgs.extension,
        text:await downloadArgs.blob.text(), order:sentOrders[0].message.type,
        captureId:sentOrders[0].message.captureId};
    })();
  `);
  assert.deepEqual({...result}, {status:'ready', method:'MediaSource', ext:'.webm',
    text:'captured-webm', order:'verint-capture-media', captureId:'cap-1'});
});

for (const change of ['respaldo', 'selección DASH']) {
  test(`descarga DASH con un cambio de ${change} durante la extracción`, async () => {
    const context = worker(); playback(context);
    const operation = run(context, `
      let startFetch, resumeFetch;
      const fetchStarted = new Promise(resolve => { startFetch = resolve; });
      const fetchPaused = new Promise(resolve => { resumeFetch = resolve; });
      fetchBuffer = async url => {
        if (url.endsWith('init.m4s')) { startFetch(); await fetchPaused; }
        return new Blob([url.split('/').pop()]).arrayBuffer();
      };
      (async () => {
        await event('selection');
        await event('manifest');
        await action('DOWNLOAD_ACTIVE');
      })()
    `);
    await run(context, 'fetchStarted');
    if (change === 'respaldo') {
      await run(context, `media({streamId:'mse-fallback', mediaSequence:1, kind:'mse', captureId:'cap-new', mimeType:'audio/webm'})`);
    } else {
      await run(context, `event('selection', {selectionSequence:2}).then(() => event('manifest', {selectionSequence:2}))`);
    }
    run(context, 'resumeFetch()');
    if (change === 'respaldo') {
      await operation;
      assert.equal(await run(context, 'downloadArgs.blob.text()'), 'init.m4s1.m4s');
    } else {
      await assert.rejects(operation, /selección del reproductor cambió/);
      assert.equal(run(context, 'downloads'), 0);
    }
  });
}

test('si falla DASH usa la captura MediaSource como respaldo', async () => {
  const context = worker(); playback(context);
  const result = await run(context, `
    (async () => {
      getOps = async () => [];
      await event('selection');
      await event('manifest');
      const summary = await getActiveMedia();
      fetchBuffer = async () => {
        await media({streamId:'mse-fallback', mediaSequence:1, url:'blob:https://verint15sd.sp.securitasdirect.local/ms2',
          kind:'mse', mimeType:'audio/webm', source:'mse', captureId:'cap-fb'});
        throw new Error('sin red');
      };
      chrome.tabs.sendMessage = async (tabId, message, options) => {
        sentOrders.push({tabId, message, options});
        queueMicrotask(() => {
          if (message.type === 'verint-fetch-media') {
            deliver({type:'verint-media-error', requestId:message.requestId, message:'CORS'});
            return;
          }
          deliver({type:'verint-mse-chunk', requestId:message.requestId, index:0, total:1,
            mime:'audio/webm', buffer:btoa('fallback-data'), part:0, parts:1});
          deliver({type:'verint-media-complete', requestId:message.requestId, total:1});
        });
        return {ok:true};
      };
      await action('DOWNLOAD_ACTIVE');
      return {method:summary.active.method, ext:downloadArgs.extension, text:await downloadArgs.blob.text(),
        orders:sentOrders.map(entry => entry.message.type),
        fallbackWarning:progress.some(item => item.fallback && /respaldo/i.test(item.message || ''))};
    })();
  `);
  assert.equal(result.method, 'DASH');
  assert.equal(result.ext, '.webm');
  assert.equal(result.text, 'fallback-data');
  assert.ok(Array.from(result.orders).includes('verint-fetch-media'));
  assert.ok(Array.from(result.orders).includes('verint-capture-media'));
  assert.equal(result.fallbackWarning, true);
});

test('un MediaStream sin URL se captura en tiempo real y se guarda como WebM', async () => {
  const context = worker(); playback(context);
  const result = await run(context, `
    (async () => {
      getOps = async () => [];
      let streamIdUsed = null, started = false, stoppedKey = '';
      chrome.tabCapture = {getMediaStreamId: async ({targetTabId}) => {
        streamIdUsed = 'media-stream-' + targetTabId;
        return streamIdUsed;
      }};
      offscreenMessage = async (type, fields) => {
        if (type === 'START_CAPTURE') {
          started = true;
          queueMicrotask(() => deliver({type:'verint-media-ended', streamId:'stream-live'}));
          return {ok:true};
        }
        if (type === 'STOP_CAPTURE') { stoppedKey = fields.key; return {ok:true, key:fields.key}; }
      };
      transact = async (store, mode) => {
        if (store === 'temporary-downloads' && mode === 'readonly') return new Blob(['live-audio'], {type:'audio/webm'});
      };
      await media({streamId:'stream-live', mediaSequence:1, url:'', kind:'stream', mimeType:'audio/webm', source:'srcObject'});
      const summary = await getActiveMedia();
      let rejected = false;
      try { await action('DOWNLOAD_ACTIVE', 'stream-live'); }
      catch (error) { rejected = /pistas originales/.test(error.message); }
      if (!rejected || started) throw new Error('La captura mezclada se inició sin confirmación.');
      await action('DOWNLOAD_ACTIVE', 'stream-live', {allowMixedCapture:true});
      return {status:summary.mediaStatus, method:summary.active.method, streamIdUsed, started,
        stoppedKey:Boolean(stoppedKey), ext:downloadArgs.extension, text:await downloadArgs.blob.text()};
    })();
  `);
  assert.equal(result.status, 'ready');
  assert.equal(result.method, 'Captura en tiempo real');
  assert.equal(result.streamIdUsed, 'media-stream-1');
  assert.equal(result.started, true);
  assert.equal(result.stoppedKey, true);
  assert.equal(result.ext, '.webm');
  assert.equal(result.text, 'live-audio');
});

test('el respaldo con respuestas ya capturadas muestra su método en el progreso', async () => {
  const context = worker(); playback(context);
  const result = await run(context, `
    (async () => {
      getOps = async () => [];
      fetchBuffer = async () => { throw new Error('CORS'); };
      chrome.tabs.sendMessage = async (tabId, message) => {
        queueMicrotask(() => {
          deliver({type:'verint-media-chunk', requestId:message.requestId, index:0, total:1, mime:'audio/mp4',
            buffer:btoa('cached'), cached:true, part:0, parts:1});
          deliver({type:'verint-media-complete', requestId:message.requestId, total:1});
        });
        return {ok:true};
      };
      await event('selection');
      await event('manifest');
      await action('DOWNLOAD_ACTIVE');
      return {text:await downloadArgs.blob.text(),
        cache:progress.some(item => /respuestas del reproductor/.test(item.message || '')),
        fallback:progress.some(item => item.fallback)};
    })();
  `);
  assert.equal(result.text, 'cachedcached');
  assert.equal(result.cache, true);
  assert.equal(result.fallback, true);
});

test('descifra segmentos HLS AES-128 con la clave e IV indicados', async () => {
  const context = worker();
  const plain = await run(context, `
    (async () => {
      const key = crypto.getRandomValues(new Uint8Array(16));
      const iv = crypto.getRandomValues(new Uint8Array(16));
      const cryptoKey = await crypto.subtle.importKey('raw', key, {name:'AES-CBC'}, false, ['encrypt']);
      const plain = new TextEncoder().encode('segment-plain');
      const encrypted = await crypto.subtle.encrypt({name:'AES-CBC', iv}, cryptoKey, plain);
      const decrypted = await decryptAes128Cbc(encrypted, key, iv);
      return new TextDecoder().decode(decrypted);
    })();
  `);
  assert.equal(plain, 'segment-plain');
});

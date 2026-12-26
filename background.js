importScripts('environments.js');
const DB_NAME='verosec-extension',STORE='operations',DOWNLOADS='temporary-downloads',MAX_UPLOAD=50*1024*1024;
const ACTIVE=new Set(['uploaded','transcribing','transcribed','evaluating','queued','pending']);
const busyTabs=new Set(), panels=new Set(), playerEvents=new Map();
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
  const {audioBlob, ...rest} = op;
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
  const audio = adaptations.find(([, tag, body]) =>
    attr(tag, 'contentType') === 'audio' || attr(tag, 'mimeType').startsWith('audio/') ||
    /<Representation\b[^>]*\smimeType\s*=\s*['"]audio\//i.test(body));
  if (!audio && adaptations.length > 1) throw unsupported();
  const scope = audio?.[0] ?? adaptations[0]?.[0] ?? xml;
  const representation = scope.match(/(<Representation\b[^>]*?)(?:\/>|>([\s\S]*?)<\/Representation>)/i);
  if (!representation) throw unsupported();
  const templatePattern = /(<SegmentTemplate\b[^>]*?)(?:\/>|>([\s\S]*?)<\/SegmentTemplate>)/i;
  const own = representation[2]?.match(templatePattern);
  const inherited = scope.replace(/<Representation\b[^>]*?(?:\/>|>[\s\S]*?<\/Representation>)/gi, '').match(templatePattern);
  const option = name => attr(own?.[1],name) || attr(inherited?.[1],name);
  const media = option('media'), initialization = option('initialization'), timescale = Number(option('timescale') || 1);
  let number = Number(option('startNumber') || 1);
  const offset = Number(option('presentationTimeOffset') || 0), id = attr(representation[1], 'id');
  const bandwidth = attr(representation[1], 'bandwidth');
  const totalSeconds = isoSeconds(attr(periods[0]?.[0],'duration')) ?? isoSeconds(attr(mpd,'mediaPresentationDuration'));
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
  const streamId = streamIdFromUrl(manifestUrl);
  if (!streamId) throw unsupported();
  return {manifestUrl, authorization, streamId, initUrl, fragmentUrls, totalSeconds};
}
function normalizePhone(v){const t=String(v??'').replace(/^(?:tel|sip):/i,''),d=t.replace(/\D/g,'');return d.length>=9&&d.length<=15?d:'';}function formatCallDate(v){let date;if(typeof v==='number'||/^\d{10,13}$/.test(String(v))){const n=Number(v);date=new Date(String(n).length===10?n*1000:n);}else{date=new Date(v);}if(!Number.isFinite(date.getTime()))return'';try{const p=Object.fromEntries(new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(date).filter(x=>x.type!=='literal').map(x=>[x.type,x.value]));return`${p.year}${p.month}${p.day}-${p.hour}${p.minute}${p.second}`;}catch{return'';}}
function extractMetadata(text){let root;try{root=JSON.parse(text);}catch{return{};}if(typeof root==='string'){try{root=JSON.parse(root);}catch{}}const phones=[],dates=[];function visit(v,key){if(v==null)return;if(Array.isArray(v)){v.forEach(x=>visit(x,key));return;}if(typeof v==='object'){Object.entries(v).forEach(([k,c])=>visit(c,k));return;}const lower=key.toLowerCase(),phone=normalizePhone(v);if(phone&&/(customer|remote|phone|telefono|mobile|msisdn|ani|cli|caller|address|from|source|origin|calling|dnis|destination|\bto\b)/i.test(lower)){let score=50;if(/customer|remote/.test(lower))score=100;else if(/phone|telefono|mobile|msisdn/.test(lower))score=90;else if(/ani|cli|caller|from|source|origin|calling/.test(lower))score=75;phones.push({value:phone,score});}if(/(start|begin|timestamp|datetime|date|call.*time|interaction.*time)/i.test(lower)&&!/duration|end/.test(lower)){const f=formatCallDate(v);if(f)dates.push({value:f,score:/start|begin/.test(lower)?100:60});}}visit(root,'');phones.sort((a,b)=>b.score-a.score);dates.sort((a,b)=>b.score-a.score);return{phone:phones[0]?.value||'',callDate:dates[0]?.value||''};}
function sanitizeName(v){return String(v||'').replace(/\.mp4$/i,'').normalize('NFKC').replace(/[<>:"/\\|?*\x00-\x1F]/g,'_').replace(/\s+/g,'_').replace(/^_+|_+$/g,'').slice(0,50);}function automaticName(m){return m?.callDate&&m?.phone?`${m.callDate}_${m.phone}`:'';}
async function requestName(tabId,plan,m){const suggestion=automaticName(m)||m?.phone||`verint-${plan.streamId.slice(0,20)}`,r=await chrome.scripting.executeScript({target:{tabId},args:[suggestion],func:s=>{const a=prompt('Nombre para Verosec: YYYYMMDD-HHmmss_telefono',s);return a==null?'':a;}});return sanitizeName(r[0]?.result);}
async function tabKey(id){return'tab:'+id;}async function getTabState(id){const k=await tabKey(id);return(await chrome.storage.session.get(k))[k]||null;}async function setTabState(id,s){await chrome.storage.session.set({[await tabKey(id)]:s});}
function broadcast(message) { chrome.runtime.sendMessage(message).catch(() => {}); }
function sendProgress({tabId,streamId,environment}, progress) {
  broadcast({type:'UPLOAD_PROGRESS', tabId, streamId, environment, ...progress});
}
function isAllowedMediaUrl(url) {
  try {
    const target = new URL(url);
    const host = target.hostname;
    return target.protocol === 'https:' && !target.port && !target.username && !target.password &&
      (PLAYER_ORIGINS.has(target.origin) || host === 'vsdpro.local' || host.endsWith('.vsdpro.local'));
  } catch { return false; }
}

async function fetchBuffer(url, authorization) {
  if (!isAllowedMediaUrl(url)) throw new Error('Origen de audio no permitido.');
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, {
        headers: authorization ? {Authorization: authorization} : {},
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status} al descargar audio.`);
      return await response.arrayBuffer();
    } catch (error) {
      if (attempt === 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
    }
  }
}
async function assembleAudio(selection, plan, maxBytes = Infinity) {
  const total = plan.fragmentUrls.length + 1, parts = new Array(total);
  let completed = 0, lastPercent = -1, bytes = 0, cursor = 0, failure;
  async function load(index, url) {
    const buffer = await fetchBuffer(url, plan.authorization);
    bytes += buffer.byteLength;
    if (bytes > maxBytes) throw new Error('El audio supera el límite de 50 MiB de Verosec.');
    parts[index] = buffer;
    const percent = Math.floor(++completed / total * 100);
    if (percent !== lastPercent) {
      lastPercent = percent;
      sendProgress(selection, {stage:'downloading', percent, completed, total,
        message:`Descargando audio: ${completed}/${total} elementos`});
    }
  }
  await load(0, plan.initUrl);
  async function worker() {
    while (!failure && cursor < plan.fragmentUrls.length) {
      const index = cursor++;
      try { await load(index + 1, plan.fragmentUrls[index]); }
      catch (error) { failure ??= error; }
    }
  }
  await Promise.all(Array.from({length:Math.min(6, total - 1)}, worker));
  if (failure) throw failure;
  return new Blob(parts, {type:'audio/mp4'});
}
async function fetchJson(environment,path,options={}){const r=await fetch(ENVIRONMENTS[environment].origin+path,{cache:'no-store',...options}),text=await r.text();let data={};try{data=JSON.parse(text);}catch{}return{ok:r.ok,status:r.status,data};}
async function confirmUpload(op,data){const patch={evaluationId:data.id,status:data.status||'uploaded',queueState:data.queue_state??null,position:data.position??null,runGeneration:data.run_generation??null,score:data.score??null,errorMessage:data.error_message??null,state:'uploaded',audioBlob:null,updatedAt:Date.now(),lastSyncAt:Date.now()};await updateOp(op.uploadKey,patch);broadcast({type:'STATE_UPDATED'});resumePolling();}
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
  await updateOp(op.uploadKey, {state:'uploading', attempts:(op.attempts||0)+1, nextRetryAt:0, updatedAt:Date.now()});
  const body = new FormData();
  body.append('file', op.audioBlob, `${op.userFilename}.mp4`);
  body.append('user_filename', op.userFilename);
  body.append('previous_call', op.previousCall ? 'true' : 'false');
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
function isVerintPage(url) {
  try { return PLAYER_ORIGINS.has(new URL(url).origin); }
  catch { return false; }
}

async function activeVerintTab() {
  const [tab] = await chrome.tabs.query({active:true, lastFocusedWindow:true});
  return tab?.id != null && isVerintPage(tab.url) ? tab : null;
}

async function confirmedCall(tabId, streamId) {
  const active = await activeVerintTab();
  const state = active?.id === tabId ? await getTabState(tabId) : null;
  if (!state?.plan || state.plan.streamId !== streamId) {
    throw new Error('La llamada activa cambió. Confirma la llamada que muestra el panel.');
  }
  return state;
}

async function handleTab(selection, localOnly = false) {
  const {tabId, streamId, environment, previousCall} = selection;
  if (busyTabs.has(tabId)) throw new Error('Ya se está preparando esta pestaña.');
  busyTabs.add(tabId);
  try {
    if (environment !== await selectedEnvironment()) throw new Error('El entorno cambió. Confirma de nuevo.');
    const initial = await confirmedCall(tabId, streamId);
    const {plan, metadata} = initial;
    const revalidate = async () => {
      if (environment !== await selectedEnvironment()) throw new Error('El entorno cambió. Confirma de nuevo.');
      const current = await confirmedCall(tabId, streamId);
      if (current.selectionSequence !== initial.selectionSequence || current.documentId !== initial.documentId) {
        throw new Error('La selección del reproductor cambió. Confirma de nuevo.');
      }
    };
    if (!localOnly) {
      const existing = (await getOps()).find(op => op.streamId === streamId && operationEnvironment(op) === environment);
      if (existing) return reportExisting(selection, existing);
    }
    const baseName = automaticName(metadata) || await requestName(tabId, plan, metadata || {});
    if (!baseName) throw new Error('Debes indicar la fecha y hora de la llamada y el teléfono del cliente.');
    await revalidate();
    sendProgress(selection, {stage:'downloading', percent:0, message:'Preparando la descarga del audio.'});
    const audioBlob = await assembleAudio(selection, plan, localOnly ? Infinity : MAX_UPLOAD);
    await revalidate();
    if (localOnly) {
      await downloadLocal(audioBlob, baseName);
      sendProgress(selection, {stage:'done', percent:100, message:'Descarga MP4 iniciada.'});
      return;
    }
    const now = Date.now();
    const duplicate = await insertOperation({uploadKey:crypto.randomUUID(), environment, streamId, userFilename:baseName,
      previousCall:Boolean(previousCall), createdAt:now, updatedAt:now, state:'prepared', attempts:0, nextRetryAt:0, audioBlob});
    if (duplicate) return reportExisting(selection, duplicate);
    sendProgress(selection, {stage:'done', percent:100, message:'Llamada preparada y añadida a la cola de subida.'});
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
  const state = await getTabState(tab.id);
  if (!state?.plan) return {active:null, mediaStatus:state?.mediaStatus ?? 'not-connected'};
  const {plan, metadata} = state;
  return {mediaStatus:'ready', active:{
    tabId:tab.id, streamId:plan.streamId, fragments:plan.fragmentUrls.length, totalSeconds:plan.totalSeconds,
    suggestedName:automaticName(metadata), phone:metadata?.phone || '', callDate:metadata?.callDate || '',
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
  const patch = {
    status, runGeneration:generation, queueState:queueItem?.queue_state ?? null,
    position:queueItem?.position ?? null, total:queueItem ? total : null,
    errorMessage:data.error_message ?? null, deepseekAttempt:data.deepseek_attempt ?? null,
    deepseekMaxAttempts:data.deepseek_max_attempts ?? null,
    state:status === 'done' || status === 'error' ? status : 'uploaded',
    score:data.evaluation?.score ?? data.score ?? null,
    estimatedReadyAt:readyAt(queueItem), estimateUnavailable:false,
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
      estimatedReadyAt:null, estimateUnavailable:false, errorMessage:'La evaluación ya no existe o fue retirada.',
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
          await updateOp(op.uploadKey, {estimateUnavailable:true, estimatedReadyAt:null});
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
    offscreenCreating ??= chrome.offscreen.createDocument({url:'offscreen.html', reasons:['BLOBS','AUDIO_PLAYBACK'],
      justification:'Preparar archivos de descarga local y reproducir avisos de evaluación.'})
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
function mp4Name(name) {
  return `${sanitizeName(name) || 'llamada-verint'}.mp4`;
}
async function downloadLocal(blob, name) {
  const key = crypto.randomUUID();
  await transact(DOWNLOADS, 'readwrite', store => store.add(blob, key));
  try {
    if (!await downloadBlob(key, mp4Name(name), true)) throw new Error('El audio temporal no está disponible.');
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
    await handleTab(message, message.type === 'DOWNLOAD_ACTIVE');
  } else if (message.type === 'DOWNLOAD_OPERATION') {
    const op = await getOp(message.uploadKey);
    if (!op || operationEnvironment(op) !== environment) throw new Error('No se encontró la operación.');
    if (op.audioBlob && await downloadBlob(op.uploadKey, mp4Name(op.userFilename))) return {ok:true};
    const current = op.audioBlob ? await getOp(op.uploadKey) : op;
    if (current?.evaluationId && current.state !== 'withdrawn') await downloadRecording(environment, current.evaluationId);
    else throw new Error('El audio no está disponible.');
  } else if (message.type === 'DOWNLOAD_RECORDING') {
    await downloadRecording(environment, message.id);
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
      queueState:null, position:null, total:null, errorMessage:null, estimatedReadyAt:null,
      estimateUnavailable:false, updatedAt:Date.now(),
    });
    broadcast({type:'STATE_UPDATED'});
    resumePolling();
  }
  return {ok:true};
}

async function recordPlayerEvent(message, {tab:{id:tabId}, documentId}) {
  const state = await getTabState(tabId);
  const {type, streamId, selectionSequence, url, text, authorization} = message;
  if (type === 'verint-ready') {
    if (!state) {
      await setTabState(tabId, {mediaStatus:'waiting'});
      broadcast({type:'ACTIVE_UPDATED'});
    }
    return;
  }
  if (typeof streamId !== 'string' || !Number.isSafeInteger(selectionSequence) || selectionSequence < 1) return;
  if (type === 'verint-selection') {
    if (streamIdFromUrl(url) !== streamId ||
        (state?.documentId === documentId && state.selectionSequence >= selectionSequence)) return;
    await setTabState(tabId, {documentId, selectionSequence, streamId, mediaStatus:streamId ? 'loading' : 'unsupported'});
    broadcast({type:'ACTIVE_UPDATED'});
    return;
  }
  if (!streamId || state?.documentId !== documentId || state.selectionSequence !== selectionSequence || state.streamId !== streamId) return;
  if (type === 'verint-manifest-error' && message.reason === 'unreadable') {
    delete state.plan;
    delete state.authorization;
    state.mediaStatus = 'unreadable';
  } else if (type === 'verint-manifest' && streamIdFromUrl(url) === streamId && typeof text === 'string') {
    delete state.plan;
    try {
      const plan = parseDash(text, url, authorization || state.authorization);
      if (isAllowedMediaUrl(plan.initUrl) && plan.fragmentUrls.every(isAllowedMediaUrl)) {
        state.plan = plan;
        state.mediaStatus = 'ready';
      } else {
        state.mediaStatus = 'blocked-source';
      }
    } catch { state.mediaStatus = 'unsupported'; }
    delete state.authorization;
  } else if (type === 'verint-auth' && streamIdFromUrl(url) === streamId && typeof authorization === 'string') {
    if (state.plan) state.plan.authorization = authorization;
    else state.authorization = authorization;
  } else if (type === 'verint-metadata' && typeof text === 'string') {
    state.metadata = extractMetadata(text);
  } else return;
  await setTabState(tabId, state);
  if (type !== 'verint-auth') broadcast({type:'ACTIVE_UPDATED'});
}
function serializePlayerEvent(tabId, callback) {
  const next = (playerEvents.get(tabId) || Promise.resolve()).then(callback).catch(error =>
    console.warn('No se pudo leer el reproductor:', error.message));
  playerEvents.set(tabId, next);
  next.then(() => { if (playerEvents.get(tabId) === next) playerEvents.delete(tabId); });
}
const PLAYER_ORIGINS = new Set([
  'https://verint15sd.sp.securitasdirect.local', 'https://verint15sd.sp.securitasdirect.2.local',
]);
const PLAYER_MESSAGES = new Set(['verint-ready','verint-selection','verint-manifest','verint-manifest-error','verint-auth','verint-metadata']);

chrome.runtime.onMessage.addListener((message,sender,sendResponse) => {
  if (!message || message.target === 'offscreen') return;
  if (sender.url === chrome.runtime.getURL('sidepanel.html')) {
    panelAction(message).then(sendResponse, error => sendResponse({error:error.message}));
    return true;
  }
  if (sender.tab?.id != null && isVerintPage(sender.tab.url) && sender.documentId &&
      PLAYER_ORIGINS.has(sender.origin) && PLAYER_MESSAGES.has(message.type)) {
    serializePlayerEvent(sender.tab.id, () => recordPlayerEvent(message, sender));
  }
});
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'verosec-panel' || port.sender?.url !== chrome.runtime.getURL('sidepanel.html')) return;
  panels.add(port);
  resumePolling();
  port.onDisconnect.addListener(() => {
    panels.delete(port);
    if (!panels.size) { clearTimeout(pollTimer); pollTimer = null; }
  });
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
  serializePlayerEvent(id, async () => {
    await chrome.storage.session.remove(await tabKey(id));
    broadcast({type:'ACTIVE_UPDATED'});
  });
}
chrome.tabs.onRemoved.addListener(clearPlayer);
chrome.tabs.onActivated.addListener(() => broadcast({type:'ACTIVE_UPDATED'}));
chrome.tabs.onUpdated.addListener((id, change) => { if (change.status === 'loading') clearPlayer(id); });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'verosec-poll') { resumePolling(); processUploads(); } });
chrome.runtime.onInstalled.addListener(() => { processUploads(); resumePolling(); });
chrome.runtime.onStartup.addListener(() => { processUploads(); resumePolling(); });
processUploads();
resumePolling();
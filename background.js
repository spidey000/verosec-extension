importScripts('environments.js');
const DB_NAME='verosec-extension',STORE='operations',ACTIVE=new Set(['uploaded','transcribing','transcribed','evaluating','queued','pending']),busyTabs=new Set();let dbPromise=null,pollTimer=null,pollInFlight=false,uploadRunning=false,panelOpen=false,offscreenCreating=null;
chrome.sidePanel.setPanelBehavior({openPanelOnActionClick:true}).catch(()=>{});chrome.alarms.create('verosec-poll',{periodInMinutes:0.5});
function openDb(){if(dbPromise)return dbPromise;dbPromise=new Promise((resolve,reject)=>{const r=indexedDB.open(DB_NAME,1);r.onupgradeneeded=()=>{if(!r.result.objectStoreNames.contains(STORE))r.result.createObjectStore(STORE,{keyPath:'uploadKey'});};r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});return dbPromise;}
function tx(mode,fn){return openDb().then(db=>new Promise((resolve,reject)=>{const t=db.transaction(STORE,mode),s=t.objectStore(STORE);let result;try{result=fn(s);}catch(e){t.abort();reject(e);return;}t.oncomplete=()=>resolve(result?.result!==undefined?result.result:result);t.onerror=()=>reject(t.error);t.onabort=()=>reject(t.error);}));}
async function putOp(op){await tx('readwrite',s=>s.put(op));}async function getOps(){return(await tx('readonly',s=>s.getAll()))||[];}async function getOp(key){return await tx('readonly',s=>s.get(key));}async function updateOp(key,patch){const op=await getOp(key);if(!op)return null;Object.assign(op,patch);await putOp(op);return op;}
function stripOp(op){const{audioBlob,...rest}=op;return {...rest, canRetry:op.state==='error'&&!op.evaluationId&&!op.uncertain&&Boolean(audioBlob)};}
function streamIdFromUrl(url){const m=String(url).match(/\/streamer\/([^/]+)/i);return m?m[1]:'';}function attr(source,name){const m=String(source||'').match(new RegExp(name+'="([^"]*)"','i'));return m?m[1]:'';}function isoSeconds(v){const m=String(v||'').match(/^PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/i);return m?Number(m[1]||0)*3600+Number(m[2]||0)*60+Number(m[3]||0):null;}function fillTemplate(t,r,n,time){return t.replaceAll('$RepresentationID$',r).replaceAll('$Number$',String(n)).replaceAll('$Time$',String(time));}
function parseDash(xml,manifestUrl,authorization){const mpdTag=xml.match(/<MPD\b[^>]*>/i),representationTag=xml.match(/<Representation\b[^>]*>/i),templates=[...xml.matchAll(/<SegmentTemplate\b[^>]*>/gi)].map(m=>m[0]),templateTag=templates.find(t=>attr(t,'media')&&attr(t,'initialization'));if(!mpdTag||!representationTag||!templateTag)throw new Error('Manifiesto DASH no compatible.');const representation=attr(representationTag[0],'id'),media=attr(templateTag,'media'),initialization=attr(templateTag,'initialization'),timescale=Number(attr(templateTag,'timescale')||1),startNumber=Number(attr(templateTag,'startNumber')||1),totalSeconds=isoSeconds(attr(mpdTag[0],'mediaPresentationDuration')),totalTicks=totalSeconds==null?null:totalSeconds*timescale,initUrl=new URL(fillTemplate(initialization,representation,startNumber,0),manifestUrl).href,fragmentUrls=[],sTags=[...xml.matchAll(/<S\b([^>]*)>/gi)].map(m=>m[1]);let nextNumber=startNumber,currentTime=0;if(sTags.length){for(const tag of sTags){const duration=Number(attr(tag,'d')),explicitTime=attr(tag,'t');if(explicitTime)currentTime=Number(explicitTime);let repeats=attr(tag,'r')===''?0:Number(attr(tag,'r'));if(!Number.isFinite(duration)||duration<=0)throw new Error('Segmento DASH sin duración.');if(repeats<0){if(totalTicks==null)throw new Error('No se puede calcular el último fragmento.');repeats=Math.max(0,Math.ceil((totalTicks-currentTime)/duration)-1);}for(let i=0;i<=repeats;i++){fragmentUrls.push(new URL(fillTemplate(media,representation,nextNumber++,currentTime),manifestUrl).href);currentTime+=duration;}}}else{const duration=Number(attr(templateTag,'duration'));if(!duration||totalTicks==null)throw new Error('No se puede calcular el número de fragmentos.');const count=Math.ceil(totalTicks/duration);for(let i=0;i<count;i++)fragmentUrls.push(new URL(fillTemplate(media,representation,nextNumber++,i*duration),manifestUrl).href);}const streamId=streamIdFromUrl(manifestUrl);if(!streamId||!fragmentUrls.length)throw new Error('Manifiesto sin fragmentos recuperables.');return{manifestUrl,authorization,streamId,initUrl,fragmentUrls,totalSeconds};}
function normalizePhone(v){const t=String(v??'').replace(/^(?:tel|sip):/i,''),d=t.replace(/\D/g,'');return d.length>=9&&d.length<=15?d:'';}function formatCallDate(v){let date;if(typeof v==='number'||/^\d{10,13}$/.test(String(v))){const n=Number(v);date=new Date(String(n).length===10?n*1000:n);}else{date=new Date(v);}if(!Number.isFinite(date.getTime()))return'';try{const p=Object.fromEntries(new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(date).filter(x=>x.type!=='literal').map(x=>[x.type,x.value]));return`${p.year}${p.month}${p.day}-${p.hour}${p.minute}${p.second}`;}catch{return'';}}
function extractMetadata(text){let root;try{root=JSON.parse(text);}catch{return{};}if(typeof root==='string'){try{root=JSON.parse(root);}catch{}}const phones=[],dates=[];function visit(v,key){if(v==null)return;if(Array.isArray(v)){v.forEach(x=>visit(x,key));return;}if(typeof v==='object'){Object.entries(v).forEach(([k,c])=>visit(c,k));return;}const lower=key.toLowerCase(),phone=normalizePhone(v);if(phone&&/(customer|remote|phone|telefono|mobile|msisdn|ani|cli|caller|address|from|source|origin|calling|dnis|destination|\bto\b)/i.test(lower)){let score=50;if(/customer|remote/.test(lower))score=100;else if(/phone|telefono|mobile|msisdn/.test(lower))score=90;else if(/ani|cli|caller|from|source|origin|calling/.test(lower))score=75;phones.push({value:phone,score});}if(/(start|begin|timestamp|datetime|date|call.*time|interaction.*time)/i.test(lower)&&!/duration|end/.test(lower)){const f=formatCallDate(v);if(f)dates.push({value:f,score:/start|begin/.test(lower)?100:60});}}visit(root,'');phones.sort((a,b)=>b.score-a.score);dates.sort((a,b)=>b.score-a.score);return{phone:phones[0]?.value||'',callDate:dates[0]?.value||''};}
function sanitizeName(v){return String(v||'').replace(/\.mp4$/i,'').normalize('NFKC').replace(/[<>:"/\\|?*\x00-\x1F]/g,'_').replace(/\s+/g,'_').replace(/^_+|_+$/g,'').slice(0,50);}function automaticName(m){return m?.callDate&&m?.phone?`${m.callDate}_${m.phone}`:'';}
async function requestName(tabId,plan,m){const suggestion=automaticName(m)||m?.phone||`verint-${plan.streamId.slice(0,20)}`,r=await chrome.scripting.executeScript({target:{tabId},args:[suggestion],func:s=>{const a=prompt('Nombre para Verosec: YYYYMMDD-HHmmss_telefono',s);return a==null?'':a;}});return sanitizeName(r[0]?.result);}
async function tabKey(id){return'tab:'+id;}async function getTabState(id){const k=await tabKey(id);return(await chrome.storage.session.get(k))[k]||null;}async function setTabState(id,s){await chrome.storage.session.set({[await tabKey(id)]:s});}
function broadcast(m){chrome.runtime.sendMessage(m).catch(()=>{});}function sendProgress(tabId,p){broadcast({type:'UPLOAD_PROGRESS',tabId,...p});}function badge(tabId,text,title){chrome.action.setBadgeBackgroundColor({tabId,color:'#C00000'}).catch(()=>{});chrome.action.setBadgeText({tabId,text}).catch(()=>{});if(title)chrome.action.setTitle({tabId,title}).catch(()=>{});}
async function fetchBuffer(url, authorization) {
  const target = new URL(url);
  const host = target.hostname;
  if (target.protocol !== 'https:' || target.port || target.username || target.password ||
      !(host === 'verint15sd.sp.securitasdirect.local' ||
        host === 'verint15sd.sp.securitasdirect.2.local' ||
        host === 'vsdpro.local' || host.endsWith('.vsdpro.local'))) {
    throw new Error('Origen de audio no permitido.');
  }
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(target, {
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
async function assembleAudio(tabId,plan){const total=plan.fragmentUrls.length+1;let completed=0,lastPercent=-1;const parts=new Array(total),progress=()=>{const percent=Math.floor(completed/total*100);if(percent===lastPercent)return;lastPercent=percent;badge(tabId,percent+'%',`Descargando audio: ${completed}/${total}`);sendProgress(tabId,{stage:'downloading',percent,completed,total,message:`Descargando audio: ${completed}/${total} elementos`});};parts[0]=await fetchBuffer(plan.initUrl,plan.authorization);completed++;progress();let cursor=0;async function worker(){while(cursor<plan.fragmentUrls.length){const index=cursor++;parts[index+1]=await fetchBuffer(plan.fragmentUrls[index],plan.authorization);completed++;progress();}}await Promise.all(Array.from({length:Math.min(6,plan.fragmentUrls.length)},worker));const blob=new Blob(parts,{type:'audio/mp4'});if(blob.size>50*1024*1024)throw new Error('El audio supera el límite de 50 MiB de Verosec.');return blob;}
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
    if (found.status === 410) return failUpload(op, 'La subida fue retirada.');
    if (found.status !== 404) return retryLater(op, found.data.detail || `HTTP ${found.status} al comprobar la subida.`);
  }
  if (!op.audioBlob) return failUpload(op, 'No se conserva el audio temporal para reintentar.');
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
async function confirmedCall(tabId, streamId) {
  const [active] = await chrome.tabs.query({active:true, lastFocusedWindow:true});
  const state = active?.id === tabId ? await getTabState(tabId) : null;
  if (!state?.plan || state.plan.streamId !== streamId) {
    throw new Error('La llamada activa cambió. Confirma la llamada que muestra el panel.');
  }
  return state;
}

async function handleTab({tabId, streamId, environment, previousCall}) {
  if (busyTabs.has(tabId)) throw new Error('Ya se está preparando esta pestaña.');
  busyTabs.add(tabId);
  try {
    if (environment !== await selectedEnvironment()) throw new Error('El entorno cambió. Confirma de nuevo.');
    const {plan, metadata} = await confirmedCall(tabId, streamId);
    const existing = (await getOps()).find(op => op.streamId === streamId && operationEnvironment(op) === environment);
    if (existing) {
      if (existing.state === 'error') throw new Error(existing.errorMessage || 'Revisa la operación en Mis llamadas.');
      sendProgress(tabId, {stage:'done', percent:100, message:existing.evaluationId ? `Esta llamada ya está en Verosec (#${existing.evaluationId}).` : 'Esta llamada ya está en la cola de subida.'});
      return;
    }
    const baseName = automaticName(metadata) || await requestName(tabId, plan, metadata || {});
    if (!baseName) throw new Error('Debes indicar la fecha y hora de la llamada y el teléfono del cliente.');
    await confirmedCall(tabId, streamId);
    sendProgress(tabId, {stage:'downloading', percent:0, message:'Preparando la descarga del audio.'});
    const audioBlob = await assembleAudio(tabId, plan);
    const now = Date.now();
    await putOp({uploadKey:crypto.randomUUID(), environment, streamId, userFilename:baseName, previousCall:Boolean(previousCall),
      createdAt:now, updatedAt:now, state:'prepared', attempts:0, nextRetryAt:0, audioBlob});
    sendProgress(tabId, {stage:'done', percent:100, message:'Llamada preparada y añadida a la cola de subida.'});
    broadcast({type:'STATE_UPDATED'});
    processUploads();
  } finally { busyTabs.delete(tabId); }
}
async function getActiveSummary(){const[tab]=await chrome.tabs.query({active:true,lastFocusedWindow:true});if(!tab?.id)return null;const s=await getTabState(tab.id);if(!s?.plan)return null;const m=s.metadata||{};return{tabId:tab.id,streamId:s.plan.streamId,fragments:s.plan.fragmentUrls.length,totalSeconds:s.plan.totalSeconds,suggestedName:automaticName(m),phone:m.phone||'',callDate:m.callDate||''};}
async function getState(environment) {
  const ops = (await getOps()).filter(op => operationEnvironment(op) === environment);
  return {active:await getActiveSummary(), operations:ops.map(stripOp).sort((a,b) => b.createdAt-a.createdAt)};
}

function needsPolling(op) {
  return op.evaluationId && (ACTIVE.has(op.status) || (op.status === 'done' && op.state !== 'done'));
}

function evaluationPath(op) {
  return `/api/evaluations/${encodeURIComponent(op.evaluationId)}`;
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
  };
  if (status === 'done' && operationEnvironment(op) === 'dev') {
    const result = await fetchJson('dev', `${evaluationPath(op)}/result`);
    if (!result.ok || result.data.status !== 'done' || (generation != null && result.data.run_generation !== generation)) {
      patch.state = 'uploaded';
    } else {
      patch.score = result.data.evaluation?.score ?? patch.score;
    }
  }
  if (Object.entries(patch).every(([key, value]) => (op[key] ?? null) === value)) return false;
  await updateOp(op.uploadKey, {...patch, updatedAt:Date.now(), lastSyncAt:Date.now()});
  broadcast({type:'STATE_UPDATED'});
  if (patch.state === 'done' && (op.state !== 'done' || op.runGeneration !== generation)) await playDoneSound();
  return true;
}

async function pollById(op, environment) {
  const path = evaluationPath(op) + (ENVIRONMENTS[environment].queue ? '/status' : '');
  const response = await fetchJson(environment, path);
  if (response.status === 404) {
    await applyEvaluation(op, {status:'error', error_message:'La evaluación ya no existe o fue retirada.'});
  } else if (response.ok && response.data.status) {
    await applyEvaluation(op, response.data);
  }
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
      const response = await fetchJson('dev', `/api/evaluations/queue?${params}`);
      if (!response.ok) continue;
      const items = new Map((response.data.items || []).map(item => [String(item.id), item]));
      const missing = new Set((response.data.missing_ids || []).map(String));
      for (const op of batch) {
        const id = String(op.evaluationId), item = items.get(id);
        if (item) await applyEvaluation(op, item, item, response.data.total);
        else if (missing.has(id)) await pollById(op, 'dev');
      }
    }
    for (const op of ops) if (operationEnvironment(op) === 'production') await pollById(op, 'production');
  } catch (error) {
    console.warn('Error consultando evaluaciones:', error);
  } finally {
    pollInFlight = false;
    if ((await getOps()).some(needsPolling) && !pollTimer) pollTimer = setTimeout(pollLoop, panelOpen ? 2000 : 30000);
  }
}
function resumePolling(){if(pollTimer||pollInFlight)return;pollTimer=setTimeout(pollLoop,100);}
async function playDoneSound(){try{const contexts=await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']});if(!contexts.length){if(!offscreenCreating){offscreenCreating=chrome.offscreen.createDocument({url:'offscreen.html',reasons:['AUDIO_PLAYBACK'],justification:'Reproducir un aviso sonoro cuando termina una evaluación.'}).finally(()=>{offscreenCreating=null;});}await offscreenCreating;}await chrome.runtime.sendMessage({target:'offscreen',type:'PLAY_DONE'});}catch(e){console.warn('No se pudo reproducir el aviso sonoro:',e);}}
async function panelAction(message) {
  const environment = await selectedEnvironment();
  if (message.environment !== environment) throw new Error('El entorno cambió. Abre de nuevo el panel.');
  if (message.type === 'GET_STATE') return getState(environment);
  if (message.type === 'PANEL_OPEN') {
    panelOpen = true;
    resumePolling();
  } else if (message.type === 'PANEL_CLOSED') {
    panelOpen = false;
  } else if (message.type === 'EXTRACT_ACTIVE') {
    await handleTab(message);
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
      queueState:null, position:null, total:null, errorMessage:null, updatedAt:Date.now(),
    });
    broadcast({type:'STATE_UPDATED'});
    resumePolling();
  }
  return {ok:true};
}

async function recordPlayerEvent(message, tabId) {
  const state = await getTabState(tabId);
  if (message.type === 'verint-manifest') {
    const plan = parseDash(message.text, message.url, message.authorization);
    const metadata = state?.plan?.streamId === plan.streamId ? state.metadata : {};
    await setTabState(tabId, {plan, metadata});
    broadcast({type:'ACTIVE_UPDATED'});
  } else if (message.type === 'verint-auth' && state?.plan && state.plan.streamId === streamIdFromUrl(message.url) && message.authorization) {
    state.plan.authorization = message.authorization;
    await setTabState(tabId, state);
  } else if (message.type === 'verint-metadata' && state?.plan && message.streamId === state.plan.streamId) {
    state.metadata = {...state.metadata, ...extractMetadata(message.text)};
    await setTabState(tabId, state);
    broadcast({type:'ACTIVE_UPDATED'});
  }
}

chrome.runtime.onMessage.addListener((message,sender,sendResponse) => {
  if (!message || message.target === 'offscreen') return;
  if (sender.url === chrome.runtime.getURL('sidepanel.html')) {
    panelAction(message).then(sendResponse, error => sendResponse({error:error.message}));
    return true;
  }
  if (sender.tab?.id != null && ['verint-manifest','verint-auth','verint-metadata'].includes(message.type)) {
    recordPlayerEvent(message, sender.tab.id).catch(error => console.warn('No se pudo leer el reproductor:', error.message));
  }
});
chrome.tabs.onRemoved.addListener(id=>{tabKey(id).then(k=>chrome.storage.session.remove(k));});chrome.tabs.onUpdated.addListener((id,c)=>{if(c.status==='loading')tabKey(id).then(k=>chrome.storage.session.remove(k));});chrome.alarms.onAlarm.addListener(a=>{if(a.name==='verosec-poll'){resumePolling();processUploads();}});chrome.runtime.onInstalled.addListener(()=>{processUploads();resumePolling();});chrome.runtime.onStartup.addListener(()=>{processUploads();resumePolling();});processUploads();resumePolling();
const FIELD_LABELS={'0':'Llamada previa','1':'Cliente SD','2':'Habla con titular','3':'Ha recibido visita del experto','4':'Acuerdo comercial','5':'Por qué no instaló en visita','6':'Agente sondea precio anterior','7':'Agente sondea equipo visita','8':'Genera necesidad al cliente','9':'Explica beneficios del producto','10':'Justifica el precio','10.1':'SMS app gratis sin contratar','11':'Compara coste TC vs Técnico','12':'Speech de la venta','13':'Personaliza el presupuesto','14':'Rebate con argumentos','15':'Tipo de cierre','16':'Se da precio nuevo en la llamada','17':'Out result correcto?','18':'Out Result correcto','18.1':'Explicación argumentada de la respuesta en 18'},FIELD_ORDER=Object.keys(FIELD_LABELS).sort((a,b)=>Number(a)-Number(b)),STATUS_LABELS={uploaded:'Subido',transcribing:'Transcribiendo…',transcribed:'Transcrito',evaluating:'Evaluando…',done:'Completado',error:'Error'},ACTIVE=new Set(['uploaded','transcribing','transcribed','evaluating','queued','pending']);
let environment, API, extraction = null;
let state={active:null,operations:[]},tab='active',view='list',detailId=null,detailStatus=null,detailTimer=null,historyItems=null,historyLoading=false;const $=id=>document.getElementById(id);

async function panelMessage(type, fields = {}) {
  const result = await chrome.runtime.sendMessage({type, environment, ...fields});
  if (result?.error) throw new Error(result.error);
  return result;
}
function esc(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}function formatDate(v){if(!v)return'';const d=new Date(String(v).replace(' ','T')+(/[zZ]|[+-]\d\d:?\d\d$/.test(String(v))?'':'Z'));if(Number.isNaN(d.getTime()))return String(v);return new Intl.DateTimeFormat('es-ES',{timeZone:'Europe/Madrid',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}).format(d);}function statusBadge(s){const l=STATUS_LABELS[s]||s||'Desconocido',c=s==='done'?'badge-done':s==='error'?'badge-error':s==='uploaded'?'badge-uploaded':'badge-processing';return`<span class="badge ${c}">${ACTIVE.has(s)?'<span class="spinner"></span>':''}${esc(l)}</span>`;}
function timestamped(text){const source=String(text??''),p=/\[(\d{2}):([0-5]\d)\]/g;let html='',last=0,m;while((m=p.exec(source))!==null){html+=esc(source.slice(last,m.index));const sec=Number(m[1])*60+Number(m[2]);html+=`<button type="button" class="timestamp" data-seek="${sec}">[${m[1]}:${m[2]}]</button>`;last=p.lastIndex;}return html+esc(source.slice(last));}async function api(path,options={}){const r=await fetch(API+path,{cache:'no-store',...options}),t=await r.text();let d={};try{d=JSON.parse(t);}catch{}if(!r.ok)throw new Error(d.detail||`HTTP ${r.status}`);return d;}
function opLabel(op){if(op.state==='prepared')return'En espera de subida';if(op.state==='uploading')return'Subiendo';if(op.queueState==='queued')return`En espera${op.position?` · posición ${op.position}${op.total?` de ${op.total}`:''}`:''}`;if(op.status)return STATUS_LABELS[op.status]||op.status;return op.state||'Preparada';}function opBadge(op){const s=op.status||op.state;const c=op.state==='error'||op.status==='error'?'badge-error':op.status==='done'?'badge-done':op.queueState==='queued'||op.state==='prepared'?'badge-uploaded':'badge-processing';return`<span class="badge ${c}">${['uploaded','transcribing','transcribed','evaluating','queued','pending','prepared','uploading'].includes(s)?'<span class="spinner"></span>':''}${esc(opLabel(op))}</span>`;}
function opCard(op) {
  const title = op.userFilename || op.originalFilename || `Llamada ${op.evaluationId || ''}`;
  const content = `<p class="eval-title" title="${esc(title)}">${esc(title)}</p><div class="eval-meta">${opBadge(op)}${op.score!=null?`<strong>${esc(op.score)}/100</strong>`:''}${op.evaluationId?`<span>#${esc(op.evaluationId)}</span>`:''}<span>${esc(formatDate(op.createdAt))}</span>${op.deepseekAttempt?`<span>Intento ${esc(op.deepseekAttempt)} de ${esc(op.deepseekMaxAttempts||3)}</span>`:''}</div>${op.errorMessage?`<p class="error-text">${esc(op.errorMessage)}</p>`:''}`;
  if (op.evaluationId) return `<button type="button" class="eval-card" data-eval-id="${esc(op.evaluationId)}">${content}</button>`;
  return `<div class="eval-card">${content}${op.canRetry ? `<button type="button" class="secondary retry-op" data-retry-key="${esc(op.uploadKey)}">Reintentar subida</button>` : ''}</div>`;
}

function renderList() {
  const list = $('eval-list');
  if (tab === 'active') {
    const ops = state.operations.filter(op => ['prepared','uploading'].includes(op.state) || (op.state === 'uploaded' && (ACTIVE.has(op.status) || op.status === 'done')));
    list.innerHTML = ops.length ? ops.map(opCard).join('') : '<div class="empty">No hay llamadas en curso ni en espera.</div>';
  } else if (tab === 'mine') {
    list.innerHTML = state.operations.length ? state.operations.map(opCard).join('') : '<div class="empty">Todavía no has enviado llamadas desde esta extensión.</div>';
  } else if (historyLoading || !historyItems) {
    list.textContent = historyLoading ? 'Cargando histórico…' : 'No se pudo cargar el histórico. Vuelve a abrir la pestaña para reintentar.';
  } else {
    list.innerHTML = historyItems.length ? historyItems.map(item => opCard({
      evaluationId:item.id, userFilename:item.user_filename, originalFilename:item.original_filename,
      status:item.status, score:item.score, createdAt:item.created_at,
    })).join('') : '<div class="empty">No hay evaluaciones recientes.</div>';
  }
}

$('eval-list').addEventListener('click', async event => {
  const retry = event.target.closest('.retry-op');
  if (!retry) {
    const card = event.target.closest('[data-eval-id]');
    if (card) openDetail(card.dataset.evalId);
    return;
  }
  retry.disabled = true;
  try { await panelMessage('RETRY_OPERATION', {uploadKey:retry.dataset.retryKey}); }
  catch (error) { alert(error.message); }
  finally { retry.disabled = false; refreshState(); }
});

async function refreshState() {
  try {
    const fresh = await panelMessage('GET_STATE');
    const before = state.active, after = fresh.active;
    if (before?.tabId !== after?.tabId || before?.streamId !== after?.streamId) $('previous-call').checked = false;
    state = fresh;
    renderActive();
    if (view === 'list') renderList();
    else if (detailId) {
      const op = state.operations.find(item => String(item.evaluationId) === String(detailId));
      if (op && (op.status === 'done' || op.status === 'error') && detailStatus !== op.status) loadDetail(detailId, true);
    }
  } catch {}
}

function renderActive() {
  const active = state.active, text = $('active-text');
  $('extract-btn').disabled = !active || Boolean(extraction);
  $('previous-call').disabled = !active || Boolean(extraction);
  if (!active) {
    text.textContent = 'Abre una llamada en Verint y espera a que cargue el reproductor.';
    return;
  }
  const seconds = Math.round(active.totalSeconds || 0);
  const duration = seconds ? ` · ${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}` : '';
  text.textContent = `${active.fragments} fragmentos${duration} · ${active.callDate || 'fecha pendiente'} · ${active.phone || 'teléfono pendiente'} · ${active.suggestedName || 'nombre manual'}`;
}

async function loadHistory() {
  if (!API || historyLoading) return;
  historyLoading = true;
  renderList();
  try { historyItems = await api('/api/evaluations?limit=50'); }
  catch { historyItems = null; }
  finally {
    historyLoading = false;
    if (tab === 'history' && view === 'list') renderList();
  }
}
function parseEvaluation(d){let v=d.evaluation??d.evaluation_json??null;if(typeof v==='string'){try{v=JSON.parse(v);}catch{v=null;}}return v&&typeof v==='object'?v:null;}function parseSegments(d){let v=d.transcript_segments??null;if(typeof v==='string'){try{v=JSON.parse(v);}catch{v=null;}}return Array.isArray(v)?v:[];}function audioUrl(d){if(d.audio_url){try{return new URL(d.audio_url,API).href;}catch{}}if(d.stored_name)return API+'/api/recordings/'+encodeURIComponent(d.stored_name);return'';}
function renderFields(ev){const f=ev.campos||{};return FIELD_ORDER.filter(k=>Object.prototype.hasOwnProperty.call(f,k)).map(k=>{const x=f[k],a=x&&typeof x==='object'?(x.respuesta??'—'):(x??'—'),j=x&&typeof x==='object'?(x.justificacion||''):'',ok=a==='Sí'||a==='Cierre imperativo'||a==='Cierre suave',ko=a==='No'||a==='No lanza cierre',c=ok?'ok':ko?'ko':'neutral';return`<details class="field"><summary><span class="field-name">${esc(FIELD_LABELS[k]||k)}</span><span class="field-value ${c}">${esc(a)}</span></summary><div class="justification">${j?timestamped(j):'Sin explicación disponible.'}</div></details>`;}).join('');}
function renderSegments(segs){if(!segs.length)return'';return`<details class="section"><summary><strong>Transcripción</strong></summary><div style="margin-top:8px">${segs.map(s=>{const st=Number(s.start)||0,op=s.speaker==='SPEAKER_OPERADOR',sp=op?'Operador':s.speaker==='SPEAKER_CLIENTE'?'Cliente':'Sin identificar',tm=`${String(Math.floor(st/60)).padStart(2,'0')}:${String(Math.floor(st%60)).padStart(2,'0')}`;return`<button type="button" class="segment" data-seek="${st}"><span class="segment-meta"><span class="${op?'speaker-op':'speaker-cl'}">${sp}</span> · ${s.timestamp_estimated?'≈ ':''}${tm}</span>${esc(s.text||'')}</button>`;}).join('')}</div></details>`;}
function renderDetail(d){const ev=parseEvaluation(d),score=d.score??ev?.score,processing=ACTIVE.has(d.status),url=audioUrl(d),segs=parseSegments(d),exec=d.execution||d.configured_execution||null;let h=`<h2 class="detail-title">${esc(d.user_filename||d.original_filename||'Evaluación '+d.id)}</h2><div class="eval-meta"><span id="detail-status-badge">${statusBadge(d.status)}</span><span>#${esc(d.id)}</span><span>${esc(formatDate(d.created_at))}</span></div>`;if(processing)h+=`<p id="detail-progress" class="muted small" style="margin-top:14px">La evaluación está en curso. El panel se actualizará automáticamente.</p>`;if(d.status==='error')h+=`<p class="status-line error">${esc(d.error_message||'La evaluación terminó con error.')}</p>`;if(score!=null)h+=`<div class="score">${esc(score)}<span>/100</span></div>`;if(exec)h+=`<p class="meta-box">Modelo: ${esc(exec.model||'—')} · Proveedor: ${esc(exec.provider||'—')}${exec.total_seconds!=null?` · Tiempo total: ${esc(exec.total_seconds)} s`:''}</p>`;if(url)h+=`<audio id="detail-audio" controls preload="metadata" src="${esc(url)}"></audio>`;if(ev?.campos)h+=`<section class="section"><h3>Evaluación</h3><div>${renderFields(ev)}</div></section>`;if(ev?.comentario)h+=`<section class="section"><h3>Comentario</h3><div class="comment">${timestamped(ev.comentario)}</div></section>`;if(segs.length)h+=renderSegments(segs);else if(d.transcript_labeled)h+=`<details class="section"><summary><strong>Transcripción</strong></summary><div class="justification" style="margin-top:8px">${esc(d.transcript_labeled)}</div></details>`;h+=`<div class="actions"><a class="secondary" href="${API}/#eval/${encodeURIComponent(d.id)}" target="_blank" rel="noopener">Abrir en Verosec</a><a class="secondary" href="${API}/api/evaluations/${encodeURIComponent(d.id)}/markdown.zip" target="_blank" rel="noopener">Descargar ZIP</a><button type="button" class="secondary" id="rename-btn">Renombrar</button><button type="button" class="secondary" id="protect-btn">${d.protected?'Quitar protección':'Proteger'}</button><button type="button" class="secondary" id="retry-evaluate-btn">Reevaluar</button><button type="button" class="secondary" id="retry-transcribe-btn">Retranscribir</button><button type="button" class="secondary" id="detail-refresh">Actualizar</button></div>`;$('detail-content').innerHTML=h;const audio=$('detail-audio');$('detail-content').querySelectorAll('[data-seek]').forEach(b=>b.addEventListener('click',()=>{const s=Number(b.dataset.seek)||0;if(audio){audio.currentTime=s;audio.play().catch(()=>{});}}));$('detail-refresh').addEventListener('click',()=>loadDetail(detailId,true));$('rename-btn').addEventListener('click',async()=>{const name=prompt('Nuevo nombre',d.user_filename||'');if(!name)return;try{await api(`/api/evaluations/${encodeURIComponent(d.id)}/rename`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({user_filename:name.trim().slice(0,50)})});loadDetail(detailId,true);refreshState();}catch(e){alert(e.message);}});$('protect-btn').addEventListener('click',async()=>{try{await api(`/api/evaluations/${encodeURIComponent(d.id)}/protect`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({protected:!d.protected})});loadDetail(detailId,true);}catch(e){alert(e.message);}});$('retry-evaluate-btn').addEventListener('click',()=>retryEval(d.id,'evaluate'));$('retry-transcribe-btn').addEventListener('click',()=>retryEval(d.id,'transcribe'));}
async function retryEval(id,action){try{await panelMessage('RETRY_EVALUATION',{id,action});loadDetail(id,true);}catch(error){alert(error.message);}}
async function loadDetail(id,force=false){clearTimeout(detailTimer);if(view!=='detail'||String(id)!==String(detailId))return;try{const d=await api(`/api/evaluations/${encodeURIComponent(id)}`);if(view!=='detail'||String(id)!==String(detailId))return;const active=ACTIVE.has(d.status);if(!force&&active&&detailStatus===d.status&&document.getElementById('detail-audio')){const badge=$('detail-status-badge');if(badge)badge.innerHTML=statusBadge(d.status);const p=$('detail-progress');if(p)p.textContent=d.deepseek_retry_state==='attributing'?'Separando turnos…':'La evaluación está en curso. El panel se actualizará automáticamente.';detailTimer=setTimeout(()=>loadDetail(id),2000);return;}detailStatus=d.status;renderDetail(d);if(active)detailTimer=setTimeout(()=>loadDetail(id),2000);}catch(e){$('detail-content').innerHTML=`<div class="empty">No se pudo cargar la evaluación: ${esc(e.message)}</div>`;}}
function openDetail(id){view='detail';detailId=id;detailStatus=null;clearTimeout(detailTimer);$('list-view').hidden=true;$('detail-view').hidden=false;$('detail-content').innerHTML='<div class="empty">Cargando evaluación…</div>';loadDetail(id,true);}function backToList(){view='list';detailId=null;clearTimeout(detailTimer);$('detail-view').hidden=true;$('list-view').hidden=false;renderList();}
document.querySelectorAll('.tab').forEach(button => button.addEventListener('click', () => {
  tab = button.dataset.tab;
  document.querySelectorAll('.tab').forEach(entry => entry.classList.toggle('active', entry === button));
  if (tab === 'history' && !historyItems) loadHistory();
  else renderList();
}));
$('back-btn').addEventListener('click', backToList);
$('extract-btn').addEventListener('click', async () => {
  const active = state.active;
  if (!active || extraction) return;
  const previousCall = $('previous-call').checked;
  extraction = active;
  renderActive();
  const status = $('upload-status'), progress = $('progress-wrap');
  status.className = 'status-line';
  status.textContent = 'Iniciando extracción…';
  progress.hidden = false;
  $('progress-bar').style.width = '0%';
  try {
    await panelMessage('EXTRACT_ACTIVE', {tabId:active.tabId, streamId:active.streamId, previousCall});
  } catch (error) {
    status.className = 'status-line error';
    status.textContent = error.message;
  } finally {
    extraction = null;
    progress.hidden = true;
    renderActive();
    refreshState();
  }
});

chrome.runtime.onMessage.addListener(message => {
  if (!message || !environment) return;
  if (message.type === 'ACTIVE_UPDATED' || message.type === 'STATE_UPDATED') refreshState();
  else if (message.type === 'UPLOAD_PROGRESS' && extraction?.tabId === message.tabId) {
    $('upload-status').textContent = message.message;
    $('progress-bar').style.width = `${message.percent || 0}%`;
  }
});

async function checkHealth() {
  const label = ENVIRONMENTS[environment].label;
  try {
    const data = await api('/api/health');
    $('health').style.background = '#00c853';
    $('version').textContent = `v${data.version || '?'} · ${label}`;
  } catch {
    $('health').style.background = '#ff5a5a';
    $('version').textContent = `${label} · sin conexión`;
  }
}

async function initPanel() {
  environment = await selectedEnvironment();
  API = ENVIRONMENTS[environment].origin;
  const picker = $('environment'), form = $('environment-form');
  const save = form.querySelector('button');
  picker.value = environment;
  picker.disabled = false;
  $('environment-origin').textContent = API;
  picker.addEventListener('change', () => {
    save.disabled = picker.value === environment;
    $('environment-origin').textContent = ENVIRONMENTS[picker.value].origin;
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    save.disabled = true;
    try {
      await chrome.storage.local.set({environment:picker.value});
    } catch (error) {
      $('settings-status').textContent = error.message;
      save.disabled = false;
    }
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.environment) location.reload();
  });
  panelMessage('PANEL_OPEN').catch(() => {});
  window.addEventListener('pagehide', () => panelMessage('PANEL_CLOSED').catch(() => {}));
  checkHealth();
  setInterval(checkHealth, 30000);
  if (tab === 'history') loadHistory();
  refreshState();
  setInterval(refreshState, 3000);
}
initPanel().catch(error => { $('settings-status').textContent = error.message; });
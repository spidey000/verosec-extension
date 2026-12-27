const FIELD_LABELS={'0':'Llamada previa','1':'Cliente SD','2':'Habla con titular','3':'Ha recibido visita del experto','4':'Acuerdo comercial','5':'Por qué no instaló en visita','6':'Agente sondea precio anterior','7':'Agente sondea equipo visita','8':'Genera necesidad al cliente','9':'Explica beneficios del producto','10':'Justifica el precio','10.1':'SMS app gratis sin contratar','11':'Compara coste TC vs Técnico','12':'Speech de la venta','13':'Personaliza el presupuesto','14':'Rebate con argumentos','15':'Tipo de cierre','16':'Se da precio nuevo en la llamada','17':'Out result correcto?','18':'Out Result correcto','18.1':'Explicación argumentada de la respuesta en 18'},FIELD_ORDER=Object.keys(FIELD_LABELS).sort((a,b)=>Number(a)-Number(b)),STATUS_LABELS={uploaded:'Subido',transcribing:'Transcribiendo…',transcribed:'Transcrito',evaluating:'Evaluando…',done:'Completado',error:'Error'},ACTIVE=new Set(['uploaded','transcribing','transcribed','evaluating','queued','pending']);
const $ = id => document.getElementById(id);
const madridDate = new Intl.DateTimeFormat('es-ES', {timeZone:'Europe/Madrid', day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit'});
const callJobs = new Map(), pendingOperations = new Set(), pendingRecordings = new Set();
let environment, API, state = {active:null, operations:[]}, stateRequest = 0, selection = 0;
let changingRowPick = false;
let tab = 'active', view = 'list', historyItems = null, historyLoading = false, listMarkup;
let detailId = null, detailData = null, detailQueue = null, detailRequest = null, detailTimer = null, detailStateMarkup, estimateTimer = null;
let dailyCallGoal = DEFAULT_SHIFT_GOAL, dailyCallScaleMax = DEFAULT_SHIFT_VISUAL_MAX;
let localShiftReady = false, shiftHistory, shiftHistoryRequest, shiftHistoryAttempt, latestShiftAnalytics;
let shiftSegments = [], filledSegments = 0, hourlyChartKey;
let shiftPopoverPinned = false, shiftPopoverTimer, listScrollTop = 0;

async function panelMessage(type, fields = {}) {
  const result = await chrome.runtime.sendMessage({type, environment, ...fields, panelSessionId});
  if (result?.error) throw new Error(result.error);
  return result;
}
function esc(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function formatDate(value) {
  if (value == null || value === '') return '';
  const date = new Date(typeof value === 'number' ? value : String(value).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(value)) ? '' : 'Z'));
  return Number.isNaN(date.getTime()) ? String(value) : madridDate.format(date);
}
function statusBadge(status) {
  const labels = {prepared:'En espera de subida', uploading:'Subiendo', queued:'En cola', pending:'Pendiente', withdrawn:'Retirada'};
  const color = {done:'done', error:'error', withdrawn:'withdrawn', uploaded:'uploaded', prepared:'uploaded'}[status] || 'processing';
  const spinner = ACTIVE.has(status) || status === 'prepared' || status === 'uploading';
  return `<span class="badge badge-${color}">${spinner ? '<span class="spinner"></span>' : ''}${esc(STATUS_LABELS[status] || labels[status] || status || 'Desconocido')}</span>`;
}
function timestamped(text){const source=String(text??''),p=/\[(\d{2}):([0-5]\d)\]/g;let html='',last=0,m;while((m=p.exec(source))!==null){html+=esc(source.slice(last,m.index));const sec=Number(m[1])*60+Number(m[2]);html+=`<button type="button" class="timestamp" data-seek="${sec}">[${m[1]}:${m[2]}]</button>`;last=p.lastIndex;}return html+esc(source.slice(last));}
const commentLabels = {sumario:'Sumario', resumen:'Resumen', razones:'Razones'};
function renderComment(comment) {
  const section = (key, body) => {
    const text = body.trim();
    return text ? `<div class="comment-part comment-${key}"><strong>${commentLabels[key]}:</strong> ${timestamped(text)}</div>` : '';
  };
  const tags = /\[(SUMARIO|RESUMEN|RAZONES)\]([\s\S]*?)\[\/\1\]/gi;
  const tagged = Object.fromEntries(Array.from(comment.matchAll(tags), ([, key, body]) => [key.toLowerCase(), body]));
  if (Object.keys(tagged).length) {
    return Object.keys(commentLabels).map(key => section(key, tagged[key] ?? '')).join('');
  }
  const headings = [...comment.matchAll(/\b(Sumario|Resumen|Razones):/gi)];
  if (!headings.length) return timestamped(comment);
  const intro = timestamped(comment.slice(0, headings[0].index).trim());
  return intro + headings.map(([label, key], index) => section(key.toLowerCase(),
    comment.slice(headings[index].index + label.length, headings[index+1]?.index))).join('');
}
async function api(path, options = {}) {
  const response = await fetch(API + path, {cache:'no-store', ...options});
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.detail || `HTTP ${response.status}`), {status:response.status});
  return data;
}

function timeMetric(label, value, attrs = '') {
  return `<div class="time-metric"><span class="time-label">${label}</span><strong${attrs}>${value}</strong></div>`;
}
function durationClock(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = String(Math.floor(seconds / 60) % 60).padStart(2, '0');
  return `${hours ? `${hours}:` : ''}${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}
function queueTiming(op, detail = false) {
  if (!op || (op.uploadKey && !op.evaluationId) || !ENVIRONMENTS[environment].queue || !ACTIVE.has(op.status) || op.state === 'withdrawn') return '';
  const {estimatedReadyAt, estimateSamples, estimateUnavailable, position, total, queueState} = op;
  const stage = {queued:'En cola', running:'En ejecución'}[queueState];
  const known = !estimateUnavailable && Number.isFinite(estimatedReadyAt);
  const label = 'Hasta el resultado';
  const positionMetric = !estimateUnavailable && position != null ?
    timeMetric('Posición en cola', `${esc(position)}${total != null ? ` / ${esc(total)}` : ''}`) : '';
  const eta = known ? timeMetric(label, '', ` role="timer" data-deadline="${estimatedReadyAt}"`) :
    timeMetric(label, estimateUnavailable ? 'Cola no disponible' : 'Sin estimación');
  const note = detail && known ? `<p class="timing-note">Incluye cola y procesamiento${Number.isInteger(estimateSamples) && estimateSamples > 0 ?
    ` · ${estimateSamples} ${estimateSamples === 1 ? 'llamada de referencia' : 'llamadas de referencia'}` : ''}</p>` : '';
  return `<div class="queue-timing">${stage && !estimateUnavailable ? `<span class="queue-stage ${queueState}">${stage}</span>` : ''}${positionMetric}${eta}</div>${note}`;
}
function executionTiming(execution, status) {
  if (!execution) return '';
  const {total_seconds:total, elapsed_seconds:elapsed, expected_seconds:expected} = execution;
  const started = Date.parse(execution.started_at);
  const running = status === 'evaluating' && ['running', 'active'].includes(execution.status);
  const actual = running ? elapsed : total;
  const label = running ? 'Evaluación transcurrida' : 'Tiempo de evaluación';
  const measured = running && Number.isFinite(started) ? timeMetric(label, '', ` role="timer" data-started="${started}"`) :
    Number.isFinite(actual) && actual >= 0 ? timeMetric(label, durationClock(Math.floor(actual))) : '';
  if (!measured) return '';
  const reference = Number.isFinite(expected) && expected > 0 ?
    timeMetric('Evaluación esperada', `≈ ${durationClock(Math.ceil(expected))}`) : '';
  return `<div class="queue-timing">${measured}${reference}</div>`;
}
function stopEstimates() {
  clearInterval(estimateTimer);
  estimateTimer = null;
}
function updateEstimates() {
  if (document.hidden) {
    stopEstimates();
    return;
  }
  const visible = view === 'detail' ? $('detail-state') : $('eval-list'), now = Date.now();
  const timers = visible.querySelectorAll('[data-deadline], [data-started]');
  for (const timer of timers) {
    let text;
    if (timer.dataset.started !== undefined) {
      text = durationClock(Math.max(0, Math.floor((now - Number(timer.dataset.started)) / 1000)));
    } else {
      const remaining = Math.ceil((Number(timer.dataset.deadline) - now) / 1000);
      timer.classList.toggle('overdue', remaining <= 0);
      if (remaining > 0) text = `≈ ${durationClock(remaining)}`;
      else {
        const late = Math.abs(remaining);
        text = `Estimación superada ${late ? '-' : ''}${late < 60 ? `${late}s` : durationClock(late)}`;
      }
    }
    if (timer.textContent !== text) timer.textContent = text;
  }
  if (timers.length && estimateTimer === null) estimateTimer = setInterval(updateEstimates, 1000);
  else if (!timers.length) stopEstimates();
}

function operationButton(op, action, label) {
  const key = esc(op.uploadKey);
  return `<button type="button" class="secondary" data-operation="${action}" data-upload-key="${key}"${pendingOperations.has(`${action}:${op.uploadKey}`) ? ' disabled' : ''}>${label}</button>`;
}

function opCard(op) {
  const title = op.userFilename || op.originalFilename || `Llamada ${op.evaluationId || ''}`;
  const status = ['withdrawn', 'error', 'prepared', 'uploading'].includes(op.state) ? op.state : op.status || op.state;
  const heading = `<span class="eval-title" title="${esc(title)}">${esc(title)}</span>`;
  const actions = (op.canRetry ? operationButton(op, 'retry', 'Reintentar subida') : '') + (op.canDownload ? operationButton(op, 'download', 'Descargar MP4') : '');
  return `<article class="eval-card">
    ${op.evaluationId ? `<button type="button" class="eval-open" data-eval-id="${esc(op.evaluationId)}">${heading}</button>` : heading}
    <div class="eval-meta">${statusBadge(status)}${op.score != null ? `<strong>${esc(op.score)}/100</strong>` : ''}${op.evaluationId ? `<span>#${esc(op.evaluationId)}</span>` : ''}<span>${esc(formatDate(op.createdAt))}</span>${op.deepseekAttempt ? `<span>Intento ${esc(op.deepseekAttempt)} de ${esc(op.deepseekMaxAttempts || 3)}</span>` : ''}</div>
    ${op.uploadKey ? queueTiming(op) : ''}${op.errorMessage ? `<p class="error-text">${esc(op.errorMessage)}</p>` : ''}
    ${actions ? `<div class="eval-card-actions">${actions}</div>` : ''}
  </article>`;
}

function renderList() {
  let markup;
  if (tab === 'active') {
    const ops = state.operations.filter(op => ['prepared','uploading'].includes(op.state) || (op.state === 'uploaded' && (ACTIVE.has(op.status) || op.status === 'done')));
    markup = ops.length ? ops.map(opCard).join('') : '<div class="empty">No hay llamadas en curso ni en espera.</div>';
  } else if (tab === 'mine') {
    markup = state.operations.length ? state.operations.map(opCard).join('') : '<div class="empty">Todavía no has enviado llamadas desde esta extensión.</div>';
  } else if (historyLoading || !historyItems) {
    markup = `<div class="empty">${historyLoading ? 'Cargando histórico…' : 'No se pudo cargar el histórico. Vuelve a abrir la pestaña para reintentar.'}</div>`;
  } else {
    markup = historyItems.length ? historyItems.map(item => opCard({
      evaluationId:item.id, userFilename:item.user_filename, originalFilename:item.original_filename,
      status:item.status, score:item.score, createdAt:item.created_at,
    })).join('') : '<div class="empty">No hay evaluaciones recientes.</div>';
  }
  if (markup !== listMarkup) {
    $('eval-list').innerHTML = markup;
    listMarkup = markup;
  }
  updateEstimates();
}

function showStatus(id, text = '', error = false) {
  const node = $(id);
  node.textContent = text;
  node.classList.toggle('error', error);
}

async function startDownload(type, fields) {
  const result = await panelMessage(type, fields);
  if (!result?.ok) throw new Error('Chrome no aceptó la descarga.');
  return result;
}

$('eval-list').addEventListener('click', async event => {
  const action = event.target.closest('[data-operation]');
  if (!action) {
    const card = event.target.closest('[data-eval-id]');
    if (card) openDetail(card.dataset.evalId);
    return;
  }
  const {operation, uploadKey} = action.dataset, key = `${operation}:${uploadKey}`, actionTab = tab;
  if (pendingOperations.has(key)) return;
  pendingOperations.add(key);
  action.disabled = true;
  showStatus('operation-status');
  const feedback = (text, error) => {
    if (view === 'list' && tab === actionTab) showStatus('operation-status', text, error);
  };
  try {
    if (operation === 'retry') await panelMessage('RETRY_OPERATION', {uploadKey});
    else {
      await startDownload('DOWNLOAD_OPERATION', {uploadKey});
      feedback('Descarga iniciada en Chrome.');
    }
  } catch (error) { feedback(error.message, true); }
  finally {
    pendingOperations.delete(key);
    action.disabled = false;
    if (view === 'list') renderList();
    if (operation === 'retry') refreshState();
  }
});

function sameCall(a, b) {
  return a?.tabId === b?.tabId && a?.streamId === b?.streamId;
}

function setShiftText(id, value) {
  const node = $(id);
  if (node.textContent !== value) node.textContent = value;
}

function initShiftSegments() {
  const max = dailyCallScaleMax;
  if (shiftSegments.length === max) return;
  setShiftText('shift-scale-max', String(max));
  const track = $('shift-segments');
  track.style.setProperty('--segment-count', max);
  track.style.setProperty('--segment-gap', `${Math.min(.6, 60 / max)}px`);
  const fragment = document.createDocumentFragment();
  shiftSegments = Array.from({length:max}, () => {
    const cell = document.createElement('span');
    cell.className = 'shift-segment';
    fragment.append(cell);
    return cell;
  });
  track.replaceChildren(fragment);
  filledSegments = 0;
}

function paintShiftSegments(real, expected) {
  const fill = Math.min(dailyCallScaleMax, real ?? 0);
  for (let i = Math.min(fill, filledSegments); i < Math.max(fill, filledSegments); i++) {
    shiftSegments[i].classList.toggle('is-filled', i < fill);
  }
  filledSegments = fill;
  const marker = $('shift-expected-marker');
  marker.style.setProperty('--expected-position', `${Math.min(100, expected / dailyCallScaleMax * 100)}%`);
  marker.hidden = false;
}

function renderShiftGoal() {
  const shift = shiftWindow(), before = shift.wallTime < SHIFT_START;
  const history = shiftHistory?.start === shift.start ? shiftHistory : null;
  const data = before || localShiftReady || history ?
    shiftAnalytics(state.operations, dailyCallGoal, shift, history?.rows) : null;
  const complete = before || Boolean(history?.complete);
  const real = data?.completed ?? null;
  const expected = data?.expected ?? Math.floor(dailyCallGoal * shiftWorkedSeconds(shift.wallTime) / SHIFT_WORK_SECONDS);
  const actual = real === null ? '—' : `${complete ? '' : '≥'}${real}`;
  const projection = complete && data?.projected != null ? String(data.projected) : '—';
  const difference = !complete ? 'Recuento parcial' : data?.delta ?
    `${data.delta > 0 ? '+' : '−'}${Math.abs(data.delta)} ${Math.abs(data.delta) === 1 ? 'llamada' : 'llamadas'}` : 'En ritmo';
  const phase = data?.phase;
  let status = '';
  if (before) status = 'Turno desde las 09:00';
  else if (!complete) status = history?.failed ? 'Histórico no disponible · recuento parcial' :
    history ? 'Histórico parcial · límite del servidor' : 'Consultando el histórico…';
  else if (phase === 'lunch') status = 'Pausa 14:00–15:00';
  else if (phase === 'after') status = 'Turno terminado';
  else if (real >= dailyCallGoal) status = 'Objetivo alcanzado';
  else if (data?.projected === null) status = 'Calculando ritmo · primeros 30 min';

  setShiftText('shift-goal-count', `${actual}/${dailyCallGoal}`);
  setShiftText('shift-goal-projected', projection);
  setShiftText('shift-goal-expected', `Esperadas: ${expected}`);
  setShiftText('shift-goal-delta', difference);
  setShiftText('shift-goal-status', status);
  $('shift-goal-status').hidden = !status;
  const tracker = $('shift-goal');
  tracker.dataset.tone = complete ? data?.tone ?? 'neutral' : 'neutral';
  tracker.setAttribute('aria-label', `Objetivo diario: ${actual} de ${dailyCallGoal}. Escala de ${dailyCallScaleMax} llamadas. Esperadas: ${expected}. ${difference}. Previsión: ${projection}. ${status}`);
  paintShiftSegments(real, expected);
  latestShiftAnalytics = {data, complete, status};
  if (!$('shift-popover').hidden) renderShiftPopover();
}

function renderShiftHourlyChart(hours) {
  const key = hours.map(h => `${h.count}:${+h.future}:${+h.partial}`).join(',');
  if (key === hourlyChartKey) return;
  hourlyChartKey = key;
  const chart = $('shift-hourly-chart'), max = Math.max(1, ...hours.map(h => h.count));
  chart.innerHTML = hours.map(h => `<div class="shift-hour" data-lunch="${h.lunch}" data-future="${h.future}" data-partial="${h.partial}">
    <div class="shift-hour-plot"><span class="shift-hour-value">${h.future ? '—' : h.count}</span><span class="shift-hour-bar" style="--bar-height:${h.count / max * 100}%"></span></div>
    <span class="shift-hour-label">${String(h.hour).padStart(2, '0')}h</span></div>`).join('');
  chart.setAttribute('aria-label', hours.length ? 'Llamadas por hora: ' + hours.map(h =>
    `${h.hour}:00, ${h.future ? 'futura' : `${h.count} llamadas`}${h.lunch ? ', comida' : ''}`).join('; ') : 'Sin datos');
}

const rateFormat = new Intl.NumberFormat('es-ES', {maximumFractionDigits:1});
function renderShiftPopover() {
  if (!latestShiftAnalytics) return;
  const {data, complete, status} = latestShiftAnalytics;
  setShiftText('shift-pop-status', status || 'Turno 09:00–18:00 · comida 14:00–15:00');
  setShiftText('shift-eta-label', complete && data?.eta.kind === 'achieved' ? 'Objetivo alcanzado a las' : 'Hora estimada del objetivo');
  setShiftText('shift-eta', complete ? data?.eta.text ?? '—' : '—');
  const rate = data?.rate;
  setShiftText('shift-rate', complete && rate != null ? `${rateFormat.format(rate)} llamadas/h` : '—');
  const duration = data?.durations;
  const format = seconds => seconds == null ? '—' : durationClock(Math.round(seconds));
  setShiftText('shift-duration-avg', format(duration?.average));
  setShiftText('shift-duration-max', format(duration?.max));
  setShiftText('shift-duration-min', format(duration?.min));
  setShiftText('shift-duration-coverage', `Duraciones medidas: ${duration?.count ?? 0}/${duration?.total ?? 0}${complete ? '' : ' · histórico parcial'}`);
  renderShiftHourlyChart(data?.hourly ?? []);
}

function closeShiftPopover() {
  clearTimeout(shiftPopoverTimer);
  shiftPopoverPinned = false;
  $('shift-popover').hidden = true;
  $('shift-goal').setAttribute('aria-expanded', 'false');
}

function initShiftPopover() {
  const trigger = $('shift-goal'), bubble = $('shift-popover');
  function open() {
    clearTimeout(shiftPopoverTimer);
    if (settingsDialog.open) return;
    setDownloadMenu(false);
    if (bubble.hidden) {
      bubble.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      renderShiftPopover();
    }
  }
  function scheduleClose() {
    clearTimeout(shiftPopoverTimer);
    shiftPopoverTimer = setTimeout(() => {
      if (!shiftPopoverPinned && !trigger.matches(':hover, :focus-visible') &&
          !bubble.matches(':hover, :focus-within')) closeShiftPopover();
    }, 150);
  }
  trigger.addEventListener('pointerenter', event => { if (event.pointerType === 'mouse') open(); });
  trigger.addEventListener('pointerleave', scheduleClose);
  trigger.addEventListener('focus', () => { if (trigger.matches(':focus-visible')) open(); });
  trigger.addEventListener('blur', scheduleClose);
  trigger.addEventListener('click', () => {
    if (shiftPopoverPinned) closeShiftPopover();
    else {
      shiftPopoverPinned = true;
      open();
    }
  });
  bubble.addEventListener('pointerenter', () => clearTimeout(shiftPopoverTimer));
  bubble.addEventListener('pointerleave', scheduleClose);
  bubble.addEventListener('focusout', scheduleClose);
  document.addEventListener('pointerdown', event => {
    if (!bubble.hidden && !trigger.contains(event.target) && !bubble.contains(event.target)) closeShiftPopover();
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || bubble.hidden) return;
    event.preventDefault();
    if (bubble.contains(document.activeElement)) trigger.focus();
    closeShiftPopover();
  });
}

async function refreshShiftHistory() {
  if (document.hidden || shiftHistoryRequest) return;
  const shift = shiftWindow();
  if (shift.wallTime < SHIFT_START || (shiftHistoryAttempt?.start === shift.start && shift.now - shiftHistoryAttempt.now < 30_000)) return;
  shiftHistoryAttempt = shift;
  shiftHistoryRequest = fetchShiftHistory(path => api(path, {signal:AbortSignal.timeout(8000)}), shift);
  try {
    shiftHistory = {start:shift.start, ...await shiftHistoryRequest};
  } catch {
    const rows = shiftHistory?.start === shift.start ? shiftHistory.rows : [];
    shiftHistory = {start:shift.start, rows, complete:false, failed:true};
  } finally {
    shiftHistoryRequest = null;
    renderShiftGoal();
  }
}

async function refreshState() {
  refreshShiftHistory();
  const request = ++stateRequest;
  try {
    const fresh = await panelMessage('GET_STATE');
    if (request !== stateRequest) return;
    if (!sameCall(state.active, fresh.active)) {
      selection++;
      $('previous-call').checked = false;
      clearCallProgress();
      showStatus('upload-status');
      showStatus('download-status');
      $('call-metadata').open = false;
      setDownloadMenu(false);
      showStatus('row-pick-status');
    } else if (state.rowPick && !fresh.rowPick) {
      showStatus('row-pick-status');
    }
    state = fresh;
    localShiftReady = true;
    renderShiftGoal();
    renderActive();
    if (view === 'list') renderList();
    else refreshDetailState();
  } catch {}
}

const mediaMessages = {
  outside:'Abre la pestaña de Verint.',
  'not-connected':'No se pudo conectar al reproductor. Vuelve a abrir el panel de la extensión.',
  waiting:'Reproductor conectado. Si la llamada está en pausa, reanuda el audio.',
  loading:'Leyendo manifiesto…',
  unreadable:'No se pudo leer la respuesta de audio.',
  unsupported:'Formato de audio no compatible.',
  'original-tracks-unavailable':'No se pueden obtener todas las pistas originales de este manifiesto.',
};

const mainCallFields = new Set(['audio_start_time', 'duration', 'personal_name', 'ani', 'dnis']);
function callMetadataRows(fields, excluded) {
  return Object.entries(CALL_FIELDS)
    .filter(([key]) => !excluded?.has(key) && fields?.[key])
    .map(([key,label]) => `<dt>${esc(label)}</dt><dd>${esc(fields[key])}</dd>`).join('');
}

function renderActive() {
  const active = state.active, text = $('active-text'), job = callJobs.get(active?.tabId);
  const metadata = state.callMetadata;
  const start = metadata?.audio_start_time ?? '';
  const stamp = /^(.+?)[ T](\d{2}:\d{2}(?::\d{2})?)$/.exec(start);
  $('call-date').textContent = (stamp?.[1] ?? start) || '—';
  $('call-time').textContent = stamp?.[2] ?? '—';
  const seconds = active?.totalSeconds;
  $('call-duration').textContent = metadata?.duration ||
    (Number.isFinite(seconds) && seconds >= 0 ? durationClock(Math.round(seconds)) : '—');
  $('call-employee').textContent = metadata?.personal_name || '—';
  $('call-from').textContent = metadata?.ani || '—';
  $('call-to').textContent = metadata?.dnis || '—';
  const extension = active?.extension || '.mp4';
  const details = callMetadataRows(metadata, mainCallFields);
  const technical = active ? `<dt>Método de extracción</dt><dd>${esc(active.method || '—')}</dd>
    <dt>Fragmentos</dt><dd>${esc(active.fragments ?? '—')}</dd>
    <dt>Nombre de archivo</dt><dd>${active.suggestedName ? esc(active.suggestedName + extension) : '—'}</dd>
    ${active.originalTrackFiles > 1 ? `<dt>Archivos originales</dt><dd>${esc(active.originalTrackFiles)} · solo descarga local</dd>` : ''}` : '';
  $('call-metadata').hidden = !(technical || details);
  $('call-metadata-fields').innerHTML = technical + details;
  const picking = Boolean(state.rowPick);
  const pick = $('pick-row-btn');
  pick.hidden = !active || Boolean(metadata);
  pick.disabled = Boolean(job) || changingRowPick;
  pick.textContent = picking ? 'Cancelar selección' : 'Seleccionar fila';
  $('unmatched-call').hidden = pick.hidden || picking;
  if (picking && !changingRowPick) showStatus('row-pick-status', 'Haz clic en cualquier celda de la fila en Verint. Pulsa Esc para cancelar.');
  const multipleTracks = active?.originalTrackFiles > 1;
  const blocked = !active || Boolean(job) || picking || changingRowPick;
  $('extract-btn').disabled = blocked || multipleTracks;
  $('download-btn').textContent = multipleTracks ? 'Descargar pistas originales' :
    active?.mixedCapture ? 'Capturar audio de la pestaña' : `Descargar ${extension.slice(1).toUpperCase()}`;
  $('download-btn').disabled = blocked;
  $('download-toggle').disabled = blocked;
  if (blocked) setDownloadMenu(false);
  $('previous-call').disabled = !active || Boolean(job);
  text.hidden = Boolean(active) && !multipleTracks;
  text.textContent = active ? (multipleTracks ? 'Esta llamada tiene varios archivos originales. Descárgalos por separado.' : '') :
    mediaMessages[state.mediaStatus] ?? mediaMessages.outside;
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
function renderFields(ev) {
  const fields = ev.campos;
  return FIELD_ORDER.filter(key => Object.hasOwn(fields, key)).map(key => {
    const field = fields[key], structured = field && typeof field === 'object';
    const answer = (structured ? field.respuesta : field) ?? '—';
    const justification = structured ? field.justificacion : '';
    const isExplanation = key === '18.1';
    const expandedText = isExplanation ?
      [answer !== '—' && answer, justification !== answer && justification].filter(Boolean).join('\n\n') : justification;
    const label = isExplanation ? (expandedText ? 'Ver explicación' : '—') : answer;
    const color = ['Sí','Cierre imperativo','Cierre suave'].includes(label) ? 'ok' :
      ['No','No lanza cierre'].includes(label) ? 'ko' : 'neutral';
    return `<details class="field"><summary><span class="field-name">${esc(FIELD_LABELS[key])}</span><span class="field-value ${color}">${esc(label)}</span></summary><div class="justification">${expandedText ? timestamped(expandedText) : 'Sin explicación disponible.'}</div></details>`;
  }).join('');
}
function renderSegments(segs){if(!segs.length)return'';return`<details class="section"><summary><strong>Transcripción</strong></summary><div style="margin-top:8px">${segs.map(s=>{const st=Number(s.start)||0,op=s.speaker==='SPEAKER_OPERADOR',sp=op?'Operador':s.speaker==='SPEAKER_CLIENTE'?'Cliente':'Sin identificar',tm=`${String(Math.floor(st/60)).padStart(2,'0')}:${String(Math.floor(st%60)).padStart(2,'0')}`;return`<button type="button" class="segment" data-seek="${st}"><span class="segment-meta"><span class="${op?'speaker-op':'speaker-cl'}">${sp}</span> · ${s.timestamp_estimated?'≈ ':''}${tm}</span>${esc(s.text||'')}</button>`;}).join('')}</div></details>`;}
function detailOperation() {
  return state.operations.find(op => String(op.evaluationId) === detailId);
}

function renderDetailState(op = detailOperation() ?? detailQueue) {
  const d = detailData;
  if (!d) return;
  const active = ACTIVE.has(d.status);
  const markup = `<div class="eval-meta">${statusBadge(d.status)}<span>#${esc(d.id)}</span><span>${esc(formatDate(d.created_at))}</span>${active && d.deepseek_retry_state === 'attributing' ? '<span>Separando turnos…</span>' : ''}</div>
    ${active ? queueTiming(op ?? (d.queue && queueSnapshot(d.status, d.queue)), true) : ''}
    ${executionTiming(d.execution, d.status)}
    ${d.status === 'error' ? `<p class="status-line error">${esc(d.error_message || 'La evaluación terminó con error.')}</p>` : ''}`;
  if (markup !== detailStateMarkup) {
    $('detail-state').innerHTML = markup;
    detailStateMarkup = markup;
  }
  updateEstimates();
}

function syncDetailAudio(url) {
  const slot = $('detail-audio-slot'), audio = slot.firstElementChild;
  if (!url) {
    if (audio) {
      audio.pause();
      audio.remove();
    }
  } else if (!audio) {
    const player = document.createElement('audio');
    player.id = 'detail-audio';
    player.controls = true;
    player.preload = 'metadata';
    player.src = url;
    slot.append(player);
  } else if (audio.src !== url) {
    audio.src = url;
  }
}

function renderDetail(d) {
  const ev = parseEvaluation(d), score = d.score ?? ev?.score, segs = parseSegments(d);
  const exec = d.execution || d.configured_execution, encodedId = encodeURIComponent(d.id);
  $('detail-title').textContent = d.user_filename || d.original_filename || `Evaluación ${d.id}`;
  $('detail-title').hidden = false;
  let markup = score != null ? `<div class="score">${esc(score)}<span>/100</span></div>` : '';
  if (exec) markup += `<p class="meta-box">Modelo: ${esc(exec.model || '—')} · Proveedor: ${esc(exec.provider || '—')}</p>`;
  const fields = callMetadataRows(d.call_metadata);
  if (fields) markup += `<details class="section"><summary>Metadatos de la llamada</summary><dl class="metadata-list">${fields}</dl></details>`;
  if (ev?.campos) markup += `<section class="section"><h3>Evaluación</h3><div>${renderFields(ev)}</div></section>`;
  if (ev?.comentario) markup += `<section class="section"><h3>Comentario</h3><div class="comment">${renderComment(String(ev.comentario))}</div></section>`;
  if (segs.length) markup += renderSegments(segs);
  else if (d.transcript_labeled) markup += `<details class="section"><summary><strong>Transcripción</strong></summary><div class="justification" style="margin-top:8px">${esc(d.transcript_labeled)}</div></details>`;
  markup += `<div class="actions">
    <a class="secondary" href="${API}/#eval/${encodedId}" target="_blank" rel="noopener">Abrir en Verosec</a>
    ${ENVIRONMENTS[environment].queue ? `<a class="secondary" href="${API}/api/evaluations/${encodedId}/markdown.zip" target="_blank" rel="noopener">Descargar ZIP</a>` : ''}
    <button type="button" class="secondary" id="detail-download">Descargar MP4</button>
    <button type="button" class="secondary" id="rename-btn">Renombrar</button>
    <button type="button" class="secondary" id="protect-btn">${d.protected ? 'Quitar protección' : 'Proteger'}</button>
    <button type="button" class="secondary" id="retry-evaluate-btn">Reevaluar</button>
    <button type="button" class="secondary" id="retry-transcribe-btn">Retranscribir</button>
    <button type="button" class="secondary" id="detail-refresh">Actualizar</button>
  </div>`;
  $('detail-result').innerHTML = markup;
}

function renderWithdrawnDetail(op) {
  cancelDetailLoad();
  if (detailData?.status === 'withdrawn') {
    renderDetailState(op);
    return;
  }
  detailData = {
    id:detailId, status:'withdrawn', created_at:op?.createdAt ?? detailData?.created_at,
    user_filename:op?.userFilename ?? detailData?.user_filename,
    original_filename:op?.originalFilename ?? detailData?.original_filename,
  };
  detailQueue = null;
  $('detail-title').textContent = detailData.user_filename || detailData.original_filename || `Evaluación ${detailId}`;
  $('detail-title').hidden = false;
  renderDetailState(op);
  syncDetailAudio('');
  $('detail-result').replaceChildren();
  showStatus('detail-feedback');
  showStatus('detail-load-status', 'La evaluación ya no está disponible en Verosec.');
}

function refreshDetailState() {
  const op = detailOperation();
  if (op?.state === 'withdrawn') {
    renderWithdrawnDetail(op);
    return;
  }
  renderDetailState(op);
  if (op && ['done', 'error'].includes(op.status) && detailData?.status !== op.status && detailData?.status !== 'withdrawn' && !document.hidden) loadDetail(detailId);
}

function cancelDetailLoad() {
  clearTimeout(detailTimer);
  detailTimer = null;
  detailRequest?.abort();
  detailRequest = null;
}

function queueSnapshot(status, item, total) {
  const deadline = Date.parse(item?.estimate?.ready_at);
  return {status, queueState:item?.queue_state, position:item?.position, total,
    estimatedReadyAt:Number.isFinite(deadline) ? deadline : null, estimateSamples:item?.estimate?.sample_count};
}

async function loadHistoricalQueue(d, controller) {
  if (!ACTIVE.has(d.status) || !ENVIRONMENTS[environment].queue || detailOperation()) {
    detailQueue = null;
    return;
  }
  detailQueue = d.queue ? queueSnapshot(d.status, d.queue) : null;
  try {
    const data = await api(`/api/evaluations/queue?ids=${encodeURIComponent(d.id)}`, {signal:controller.signal});
    if (detailRequest !== controller) return;
    if (!Array.isArray(data.items)) throw new Error('Respuesta de cola no válida.');
    const item = data.items.find(entry => String(entry.id) === detailId);
    if (item) detailQueue = queueSnapshot(d.status, item, data.total);
  } catch {
    if (detailRequest === controller && !detailQueue) detailQueue = {status:d.status, estimateUnavailable:true};
  }
}

async function loadDetail(id, force = false) {
  if (view !== 'detail' || detailId !== id || (detailRequest && !force)) return;
  cancelDetailLoad();
  const controller = new AbortController();
  detailRequest = controller;
  try {
    const d = await api(`/api/evaluations/${encodeURIComponent(id)}`, {signal:controller.signal});
    if (detailRequest !== controller) return;
    if (force || !detailData || !ACTIVE.has(d.status) || !ACTIVE.has(detailData.status)) renderDetail(d);
    detailData = d;
    syncDetailAudio(audioUrl(d));
    const download = $('detail-download');
    download.hidden = !d.stored_name;
    download.disabled = pendingRecordings.has(id);
    showStatus('detail-load-status');
    renderDetailState();
    await loadHistoricalQueue(d, controller);
    if (detailRequest === controller) renderDetailState();
  } catch (error) {
    if (detailRequest !== controller) return;
    if (error.status === 404) renderWithdrawnDetail(detailOperation());
    else showStatus('detail-load-status', `No se pudo cargar la evaluación: ${error.message}`, true);
  } finally {
    if (detailRequest === controller) {
      detailRequest = null;
      if (!document.hidden && ACTIVE.has(detailData?.status)) detailTimer = setTimeout(() => loadDetail(id), 2000);
    }
  }
}

$('detail-content').addEventListener('click', async event => {
  const seek = event.target.closest('[data-seek]');
  if (seek) {
    const audio = $('detail-audio');
    if (audio) {
      audio.currentTime = Number(seek.dataset.seek);
      audio.play().catch(() => {});
    }
    return;
  }
  const d = detailData, id = detailId;
  const button = event.target.closest('button');
  if (!button || !d) return;
  const path = `/api/evaluations/${encodeURIComponent(id)}`;
  showStatus('detail-feedback');
  try {
    switch (button.id) {
      case 'detail-refresh':
        loadDetail(id, true);
        return;
      case 'detail-download':
        if (pendingRecordings.has(id)) return;
        pendingRecordings.add(id);
        button.disabled = true;
        try {
          await startDownload('DOWNLOAD_RECORDING', {id});
          if (detailId === id && $('detail-download')) showStatus('detail-feedback', 'Descarga iniciada en Chrome.');
        } finally {
          pendingRecordings.delete(id);
          if (detailId === id && $('detail-download')) $('detail-download').disabled = false;
        }
        return;
      case 'rename-btn': {
        const name = prompt('Nuevo nombre', d.user_filename || '')?.trim().slice(0, 50);
        if (!name) return;
        await api(`${path}/rename`, {method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({user_filename:name})});
        refreshState();
        break;
      }
      case 'protect-btn':
        await api(`${path}/protect`, {method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({protected:!d.protected})});
        break;
      case 'retry-evaluate-btn':
      case 'retry-transcribe-btn':
        await panelMessage('RETRY_EVALUATION', {id, action:button.id === 'retry-evaluate-btn' ? 'evaluate' : 'transcribe'});
        break;
      default:
        return;
    }
    loadDetail(id, true);
  } catch (error) {
    if (detailId === id && detailData?.status !== 'withdrawn') showStatus('detail-feedback', error.message, true);
  }
});

function openDetail(id) {
  if (view === 'list') listScrollTop = document.querySelector('.panel-shell > main').scrollTop;
  view = 'detail';
  detailId = id;
  detailData = null;
  detailQueue = null;
  detailStateMarkup = undefined;
  $('list-view').hidden = true;
  $('detail-view').hidden = false;
  $('detail-title').hidden = true;
  $('detail-state').replaceChildren();
  $('detail-result').replaceChildren();
  showStatus('detail-feedback');
  showStatus('detail-load-status', 'Cargando evaluación…');
  $('back-btn').scrollIntoView({block:'start'});
  updateEstimates();
  const op = detailOperation();
  if (op?.state === 'withdrawn') renderWithdrawnDetail(op);
  else loadDetail(id, true);
}

function backToList(restoreScroll = false) {
  view = 'list';
  detailId = null;
  detailData = null;
  detailQueue = null;
  cancelDetailLoad();
  syncDetailAudio('');
  $('detail-view').hidden = true;
  $('list-view').hidden = false;
  showStatus('operation-status');
  renderList();
  document.querySelector('.panel-shell > main').scrollTop = restoreScroll ? listScrollTop : 0;
}
document.querySelectorAll('.tab').forEach(button => button.addEventListener('click', () => {
  tab = button.dataset.tab;
  document.querySelectorAll('.tab').forEach(entry => entry.classList.toggle('active', entry === button));
  backToList();
  if (tab === 'history' && !historyItems) loadHistory();
}));
$('back-btn').addEventListener('click', () => backToList(true));

function clearCallProgress() {
  $('progress-wrap').hidden = true;
  $('progress-bar').style.width = '0%';
  const stop = $('stop-capture-btn');
  if (stop) {
    stop.hidden = true;
    stop.disabled = false;
  }
}
function isSelectedJob(job) {
  return job.selection === selection && job.environment === environment && sameCall(job, state.active);
}

async function runCallAction(download) {
  const active = state.active;
  if (!active || callJobs.has(active.tabId)) return;
  const {tabId, streamId} = active, fields = {tabId, streamId};
  if (!download) fields.extractButtonPressedAt = new Date().toISOString();
  if (active.mixedCapture) {
    if (!confirm('Se grabará el audio de la pestaña desde este momento. No se recuperará lo que ya sonó y no se conservan las pistas originales. ¿Continuar?')) return;
    fields.allowMixedCapture = true;
  }
  const previousCall = !download && $('previous-call').checked;
  const statusId = download ? 'download-status' : 'upload-status';
  const job = {tabId, streamId, environment, selection, statusId};
  callJobs.set(tabId, job);
  renderActive();
  $('progress-wrap').hidden = false;
  showStatus(statusId, download ? 'Preparando descarga…' : 'Iniciando extracción…');
  try {
    let downloads = 0;
    if (download) ({downloads} = await startDownload('DOWNLOAD_ACTIVE', fields));
    else await panelMessage('EXTRACT_ACTIVE', {...fields, previousCall});
    const methodNote = job.method ? ` Método: ${job.method}.` : '';
    const fallbackNote = job.fallback ? ' Respaldo activado.' : '';
    if (isSelectedJob(job) && (download || !job.completed)) {
      const downloadText = downloads > 1 ? `Descargas iniciadas en Chrome: ${downloads} archivos originales.` : 'Descarga iniciada en Chrome.';
      showStatus(statusId, download ? `${downloadText}${methodNote}${fallbackNote}` :
        `Llamada preparada y añadida a la cola de subida.${methodNote}${fallbackNote}`);
    }
  } catch (error) {
    if (isSelectedJob(job)) showStatus(statusId, error.message, true);
  } finally {
    callJobs.delete(tabId);
    if (isSelectedJob(job)) clearCallProgress();
    renderActive();
    refreshState();
  }
}

$('pick-row-btn').addEventListener('click', async () => {
  const active = state.active;
  if (!active || changingRowPick) return;
  const {tabId, streamId} = active;
  const requestId = state.rowPick;
  changingRowPick = true;
  showStatus('row-pick-status');
  renderActive();
  try {
    await panelMessage(requestId ? 'CANCEL_ROW_PICK' : 'START_ROW_PICK', {tabId, streamId, requestId});
  } catch (error) {
    if (sameCall(active, state.active)) showStatus('row-pick-status', error.message, true);
  } finally {
    changingRowPick = false;
    renderActive();
    refreshState();
  }
});

const downloadToggle = $('download-toggle'), downloadMenu = $('download-menu'), downloadButton = $('download-btn');
function setDownloadMenu(open, restoreFocus = false) {
  if (open) closeShiftPopover();
  if (downloadMenu.hidden === !open) return;
  downloadMenu.hidden = !open;
  downloadToggle.setAttribute('aria-expanded', String(open));
  if (open) downloadButton.focus();
  else if (restoreFocus && !downloadToggle.disabled) downloadToggle.focus();
}
downloadToggle.addEventListener('click', () => setDownloadMenu(downloadMenu.hidden, true));
downloadToggle.addEventListener('keydown', event => {
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    setDownloadMenu(true);
  }
});
$('call-split').addEventListener('focusout', event => {
  if (!event.currentTarget.contains(event.relatedTarget)) setDownloadMenu(false);
});
document.addEventListener('pointerdown', event => {
  if (!$('call-split').contains(event.target)) setDownloadMenu(false);
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || downloadMenu.hidden) return;
  event.preventDefault();
  setDownloadMenu(false, true);
});

const settingsDialog = $('settings-dialog');
$('settings-btn').addEventListener('click', () => {
  closeShiftPopover();
  setDownloadMenu(false);
  settingsDialog.showModal();
});
$('settings-close').addEventListener('click', () => settingsDialog.close());
settingsDialog.addEventListener('click', event => {
  if (event.target === settingsDialog) settingsDialog.close();
});

$('extract-btn').addEventListener('click', () => runCallAction(false));
downloadButton.addEventListener('click', () => {
  setDownloadMenu(false, true);
  runCallAction(true);
});
$('stop-capture-btn')?.addEventListener('click', async () => {
  const active = state.active;
  if (!active) return;
  const button = $('stop-capture-btn');
  button.disabled = true;
  try {
    await panelMessage('STOP_CAPTURE', {tabId:active.tabId, streamId:active.streamId});
  } catch (error) {
    button.disabled = false;
    showStatus('upload-status', error.message, true);
  }
});

chrome.runtime.onMessage.addListener(message => {
  if (!message || !environment) return;
  if (message.type === 'ACTIVE_UPDATED' || message.type === 'STATE_UPDATED') refreshState();
  else if (message.type === 'UPLOAD_PROGRESS') {
    const job = callJobs.get(message.tabId);
    if (!job || !isSelectedJob(job) || !sameCall(job, message) || message.environment !== job.environment) return;
    job.completed = message.stage === 'done';
    if (message.fallback) job.fallback = true;
    if (message.method) job.method = message.method;
    const stop = $('stop-capture-btn');
    if (stop) {
      const capturing = message.stage === 'capturing';
      stop.hidden = !capturing;
      if (!capturing) stop.disabled = false;
    }
    const prefix = message.fallback && !/respaldo/i.test(message.message || '') ? 'Aviso de respaldo: ' : '';
    showStatus(job.statusId, `${prefix}${message.message}`);
    $('progress-bar').style.width = `${message.percent || 0}%`;
  }
});

document.addEventListener('visibilitychange', () => {
  updateEstimates();
  if (document.hidden) {
    closeShiftPopover();
    clearTimeout(detailTimer);
    detailTimer = null;
  } else if (view === 'detail' && ACTIVE.has(detailData?.status)) loadDetail(detailId);
});

async function checkHealth() {
  const label = ENVIRONMENTS[environment].label;
  try {
    const data = await api('/api/health');
    $('health').dataset.state = 'connected';
    const version = String(data.version || '?');
    setShiftText('connection-label', 'Conectado');
    setShiftText('version', `${/^v/i.test(version) ? version : `v${version}`} · ${label}`);
  } catch {
    $('health').dataset.state = 'offline';
    setShiftText('connection-label', 'Sin conexión');
    setShiftText('version', label);
  }
}

async function initFilenameSettings() {
  const form = $('filename-form'), options = $('filename-options'), save = form.querySelector('button');
  let saved = await selectedFilenameFields();
  const status = $('settings-status');
  for (const [key,label] of Object.entries(CALL_FIELDS)) {
    const row = document.createElement('label'), box = document.createElement('input');
    box.type = 'checkbox';
    box.name = 'filenameField';
    box.value = key;
    box.checked = saved.includes(key);
    row.append(box, label);
    options.append(row);
  }
  $('filename-fields').disabled = false;
  const chosen = () => new FormData(form).getAll('filenameField');
  const updateSave = () => {
    const fields = chosen();
    save.disabled = fields.length === saved.length && fields.every((key,index) => key === saved[index]);
  };
  form.addEventListener('change', updateSave);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = chosen();
    save.disabled = true;
    try {
      await chrome.storage.local.set({[FILENAME_FIELDS_KEY]:fields});
      saved = fields;
      status.textContent = 'Campos guardados.';
      refreshState();
    } catch (error) {
      status.textContent = error.message;
    } finally { updateSave(); }
  });
}

async function initShiftGoalSettings() {
  const form = $('shift-goal-form'), goalInput = $('shift-goal-input'), scaleInput = $('shift-scale-input');
  const save = form.querySelector('button'), status = $('settings-status');
  function apply(goal, scale) {
    dailyCallGoal = isShiftGoal(goal) ? goal : DEFAULT_SHIFT_GOAL;
    dailyCallScaleMax = isShiftScale(scale) ? scale : DEFAULT_SHIFT_VISUAL_MAX;
    goalInput.value = dailyCallGoal;
    scaleInput.value = dailyCallScaleMax;
    save.disabled = true;
    initShiftSegments();
    renderShiftGoal();
  }
  const stored = await chrome.storage.local.get([SHIFT_GOAL_KEY, SHIFT_SCALE_KEY]);
  apply(stored[SHIFT_GOAL_KEY], stored[SHIFT_SCALE_KEY]);
  goalInput.disabled = scaleInput.disabled = false;
  const updateSave = () => {
    const goal = goalInput.valueAsNumber, scale = scaleInput.valueAsNumber;
    save.disabled = !isShiftGoal(goal) || !isShiftScale(scale) ||
      (goal === dailyCallGoal && scale === dailyCallScaleMax);
  };
  form.addEventListener('input', updateSave);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const goal = goalInput.valueAsNumber, scale = scaleInput.valueAsNumber;
    if (save.disabled || !isShiftGoal(goal) || !isShiftScale(scale)) return;
    save.disabled = true;
    try {
      await chrome.storage.local.set({[SHIFT_GOAL_KEY]:goal, [SHIFT_SCALE_KEY]:scale});
      apply(goal, scale);
      status.textContent = 'Ajustes de rendimiento guardados.';
    } catch (error) {
      status.textContent = error.message;
    } finally { updateSave(); }
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    const goal = changes[SHIFT_GOAL_KEY], scale = changes[SHIFT_SCALE_KEY];
    if (area === 'local' && (goal || scale)) apply(goal ? goal.newValue : dailyCallGoal, scale ? scale.newValue : dailyCallScaleMax);
  });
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
  const port = chrome.runtime.connect({name:`verosec-panel:${panelSessionId}`});
  window.addEventListener('pagehide', () => {
    port.disconnect();
    cancelDetailLoad();
    stopEstimates();
    closeShiftPopover();
  }, {once:true});
  initShiftSegments();
  initShiftPopover();
  initFilenameSettings().catch(error => { $('settings-status').textContent = error.message; });
  initShiftGoalSettings().catch(error => { $('settings-status').textContent = error.message; });
  checkHealth();
  setInterval(checkHealth, 30000);
  if (tab === 'history') loadHistory();
  refreshState();
  setInterval(refreshState, 3000);
}
initPanel().catch(error => { $('settings-status').textContent = error.message; });
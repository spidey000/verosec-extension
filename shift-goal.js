'use strict';

const SHIFT_GOAL_KEY = 'dailyCallGoal';
const DEFAULT_SHIFT_GOAL = 70;
const SHIFT_START = 9 * 3600;
const LUNCH_START = 14 * 3600;
const LUNCH_END = 15 * 3600;
const SHIFT_END = 18 * 3600;
const SHIFT_WORK_SECONDS = SHIFT_END - SHIFT_START - (LUNCH_END - LUNCH_START);
const shiftClock = new Intl.DateTimeFormat('en-GB', {
  timeZone:'Europe/Madrid', hourCycle:'h23', hour:'2-digit', minute:'2-digit', second:'2-digit',
});

function isShiftGoal(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= 9999;
}

function shiftWindow(now = Date.now()) {
  const [hours, minutes, seconds] = shiftClock.format(now).split(':').map(Number);
  const wallTime = hours * 3600 + minutes * 60 + seconds;
  // Madrid's offset is stable within the shift. Before 09:00 the range is not queried.
  const midnight = Math.floor(now / 1000) * 1000 - wallTime * 1000;
  return {now, wallTime, start:midnight + SHIFT_START * 1000, end:midnight + SHIFT_END * 1000};
}

async function fetchShiftHistory(api, {start, end}) {
  const limit = 200;
  let items, legacy = false;
  try {
    const query = new URLSearchParams({start:new Date(start).toISOString(), end:new Date(end).toISOString()});
    items = await api(`/api/evaluations/history-range?${query}`);
  } catch (error) {
    // Older APIs route this path through the numeric evaluation ID endpoint.
    if (error.status !== 404 && error.status !== 422) throw error;
    legacy = true;
    items = await api(`/api/evaluations?limit=${limit}`);
  }
  if (!Array.isArray(items)) throw new Error('Respuesta de histórico no válida');
  const earliestUtcDay = Math.floor(start / 86_400_000) * 86_400_000;
  let crossedStartDay = false;
  const rows = [];
  for (const item of items) {
    const date = String(item?.created_at ?? '').trim().replace(' ', 'T');
    const createdAt = Date.parse(/(?:Z|[+-]\d\d:\d\d)$/i.test(date) ? date : `${date}Z`);
    if (!Number.isFinite(createdAt) || !item.id) throw new Error('Fecha o identificador de histórico no válido');
    if (createdAt < earliestUtcDay) crossedStartDay = true;
    if (createdAt >= start && createdAt < end) rows.push({evaluationId:item.id, createdAt});
  }
  return {rows, complete:!legacy || items.length < limit || crossedStartDay};
}

function shiftProgress(operations, goal, {now, wallTime, start, end} = shiftWindow(), history = []) {
  if (wallTime < SHIFT_START) return {completed:0, projected:null, tone:'neutral', phase:'before'};
  const evaluations = new Set();
  for (const source of [operations, history]) {
    for (const op of source) {
      if (op.evaluationId && op.state !== 'withdrawn' && op.createdAt >= start && op.createdAt < end && op.createdAt <= now) {
        evaluations.add(String(op.evaluationId));
      }
    }
  }
  const completed = evaluations.size;
  const phase = wallTime >= SHIFT_END ? 'after' : wallTime >= LUNCH_START && wallTime < LUNCH_END ? 'lunch' : 'working';
  const worked = Math.min(wallTime, LUNCH_START) - SHIFT_START + Math.max(0, Math.min(wallTime, SHIFT_END) - LUNCH_END);
  const projected = worked >= 30 * 60 ? Math.floor(completed * SHIFT_WORK_SECONDS / worked) : null;
  const tone = completed >= goal || projected >= goal ? 'green' : projected === null ? 'neutral' :
    projected >= goal * 0.9 ? 'yellow' : 'red';
  return {completed, projected, tone, phase};
}

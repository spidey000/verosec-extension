'use strict';

const SHIFT_GOAL_KEY = 'dailyCallGoal';
const DEFAULT_SHIFT_GOAL = 65;
const SHIFT_SCALE_KEY = 'dailyCallScaleMax';
const SHIFT_VISIBILITY_KEY = 'showDailyCallTracker';
const DEFAULT_SHIFT_VISUAL_MAX = 65;
const SHIFT_START = 9 * 3600;
const LUNCH_START = 14 * 3600;
const LUNCH_END = 15 * 3600;
const SHIFT_END = 18 * 3600;
const SHIFT_WORK_SECONDS = SHIFT_END - SHIFT_START - (LUNCH_END - LUNCH_START);
const SHIFT_MIN_PACE_SECONDS = 30 * 60;
const shiftClock = new Intl.DateTimeFormat('en-GB', {
  timeZone:'Europe/Madrid', hourCycle:'h23', hour:'2-digit', minute:'2-digit', second:'2-digit',
});

function isShiftGoal(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= 9999;
}

function isShiftScale(value) {
  return Number.isSafeInteger(value) && value >= 10 && value <= 200;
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
    if (createdAt >= start && createdAt < end) {
      rows.push({
        evaluationId:item.id,
        createdAt,
        durationSeconds:validShiftDuration(item.audio_duration) ? item.audio_duration : null,
        durationQuality:item.duration_quality === 'measured' || item.duration_quality === 'estimated' ?
          item.duration_quality : 'unknown',
      });
    }
  }
  return {rows, complete:!legacy || items.length < limit || crossedStartDay};
}

function validShiftDuration(seconds) {
  return Number.isFinite(seconds) && seconds > 0;
}

function shiftDurationRank(quality) {
  return quality === 'measured' ? 2 : quality === 'estimated' ? 1 : 0;
}

function collectShiftCalls(operations, {now, wallTime, start, end}, history) {
  const rows = new Map();
  if (wallTime < SHIFT_START) return rows;
  for (const source of [operations, history]) {
    for (const op of source) {
      if (!op?.evaluationId || op.state === 'withdrawn' || !Number.isFinite(op.createdAt) ||
          op.createdAt < start || op.createdAt >= end || op.createdAt > now) continue;

      const id = String(op.evaluationId);
      let row = rows.get(id);
      if (!row) {
        row = {createdAt:op.createdAt, durationSeconds:null, durationQuality:null};
        rows.set(id, row);
      }
      // Eligible remote timestamps take precedence, independently of duration quality.
      row.createdAt = op.createdAt;
      if (validShiftDuration(op.durationSeconds) && (row.durationSeconds === null ||
          shiftDurationRank(op.durationQuality) >= shiftDurationRank(row.durationQuality))) {
        row.durationSeconds = op.durationSeconds;
        row.durationQuality = op.durationQuality;
      }
    }
  }
  return rows;
}

function shiftWorkedSeconds(wallTime) {
  return Math.max(0, Math.min(wallTime, LUNCH_START) - SHIFT_START) +
    Math.max(0, Math.min(wallTime, SHIFT_END) - LUNCH_END);
}

function shiftProgressSummary(completed, goal, wallTime, worked) {
  if (wallTime < SHIFT_START) return {completed:0, projected:null, tone:'neutral', phase:'before'};
  const phase = wallTime >= SHIFT_END ? 'after' : wallTime >= LUNCH_START && wallTime < LUNCH_END ? 'lunch' : 'working';
  const projected = worked >= SHIFT_MIN_PACE_SECONDS ? Math.floor(completed * SHIFT_WORK_SECONDS / worked) : null;
  const tone = completed >= goal || projected >= goal ? 'green' : projected === null ? 'neutral' :
    projected >= goal * 0.9 ? 'yellow' : 'red';
  return {completed, projected, tone, phase};
}

function shiftProgress(operations, goal, shift = shiftWindow(), history = []) {
  const rows = collectShiftCalls(operations, shift, history);
  return shiftProgressSummary(rows.size, goal, shift.wallTime, shiftWorkedSeconds(shift.wallTime));
}

function shiftGoalEta(goal, rows, wallTime, worked) {
  if (rows.size >= goal) {
    const ordered = [...rows.values()].sort((a, b) => a.createdAt - b.createdAt);
    return {kind:'achieved', text:shiftClock.format(ordered[goal - 1].createdAt).slice(0, 5)};
  }
  if (wallTime >= SHIFT_END) return {kind:'missed', text:'No alcanzado'};
  if (worked < SHIFT_MIN_PACE_SECONDS || rows.size === 0) return {kind:'unknown', text:'—'};

  const targetWork = goal * worked / rows.size;
  if (targetWork > SHIFT_WORK_SECONDS) return {kind:'outside', text:'Fuera del turno'};

  const morning = LUNCH_START - SHIFT_START;
  const targetWall = targetWork <= morning ? SHIFT_START + targetWork : LUNCH_END + targetWork - morning;
  const minute = Math.ceil(targetWall / 60);
  const hours = String(Math.floor(minute / 60)).padStart(2, '0');
  const minutes = String(minute % 60).padStart(2, '0');
  return {kind:'projected', text:`${hours}:${minutes}`};
}

function shiftAnalytics(operations, goal, shift = shiftWindow(), history = []) {
  const rows = collectShiftCalls(operations, shift, history);
  const worked = shiftWorkedSeconds(shift.wallTime);
  const progress = shiftProgressSummary(rows.size, goal, shift.wallTime, worked);
  const expected = Math.floor(goal * worked / SHIFT_WORK_SECONDS);

  const hourMs = 3600_000;
  const firstHour = SHIFT_START / 3600;
  const lunchHour = LUNCH_START / 3600;
  const hourly = Array.from({length:(SHIFT_END - SHIFT_START) / 3600}, (_, index) => {
    const start = shift.start + index * hourMs;
    const future = shift.now < start;
    const hour = firstHour + index;
    return {hour, count:0, lunch:hour === lunchHour, future, partial:!future && shift.now < start + hourMs};
  });
  let count = 0, sum = 0, max = -Infinity, min = Infinity;
  for (const row of rows.values()) {
    hourly[Math.floor((row.createdAt - shift.start) / hourMs)].count++;
    if (row.durationQuality === 'measured') {
      count++;
      sum += row.durationSeconds;
      max = Math.max(max, row.durationSeconds);
      min = Math.min(min, row.durationSeconds);
    }
  }

  return {
    ...progress,
    worked, expected,
    delta:progress.completed - expected,
    rate:worked >= SHIFT_MIN_PACE_SECONDS ? progress.completed * 3600 / worked : null,
    eta:shiftGoalEta(goal, rows, shift.wallTime, worked),
    hourly,
    durations:{count, total:rows.size, average:count ? sum / count : null, max:count ? max : null, min:count ? min : null},
  };
}

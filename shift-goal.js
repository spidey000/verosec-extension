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

function shiftProgress(operations, goal, now = Date.now()) {
  const [hours, minutes, seconds] = shiftClock.format(now).split(':').map(Number);
  const wallTime = hours * 3600 + minutes * 60 + seconds;
  if (wallTime < SHIFT_START) return {completed:0, projected:null, tone:'neutral', phase:'before'};

  // Madrid's clock changes before 09:00; at any point in or after the shift,
  // the offset is the same as it was at the start of the shift.
  const midnight = Math.floor(now / 1000) * 1000 - wallTime * 1000;
  const start = midnight + SHIFT_START * 1000, end = midnight + SHIFT_END * 1000;
  const evaluations = new Set();
  for (const op of operations) {
    if (op.evaluationId && op.state !== 'withdrawn' && op.createdAt >= start && op.createdAt < end && op.createdAt <= now) {
      evaluations.add(String(op.evaluationId));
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

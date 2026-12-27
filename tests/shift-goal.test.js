const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');

const source = readFileSync(join(__dirname, '../shift-goal.js'), 'utf8');
const {shiftProgress, shiftWindow, fetchShiftHistory, isShiftGoal, goal} = runInNewContext(
  `${source}\n({shiftProgress,shiftWindow,fetchShiftHistory,isShiftGoal,goal:DEFAULT_SHIFT_GOAL})`, {URLSearchParams},
);
const calls = (count, createdAt = '2026-01-21T08:25:00Z') => Array.from({length:count}, (_, index) => ({
  evaluationId:index + 1, state:'uploaded', createdAt:Date.parse(createdAt),
}));
const progress = (operations, time, target = goal, history = []) => ({
  ...shiftProgress(operations, target, shiftWindow(Date.parse(time)), history),
});

test('la primera hora proyecta el ritmo a ocho horas; no exige llegar al objetivo al empezar', () => {
  const oneHour = '2026-01-21T09:00:00Z';
  assert.deepEqual(progress(calls(9), oneHour), {completed:9, projected:72, tone:'green', phase:'working'});
  assert.deepEqual(progress(calls(8), oneHour), {completed:8, projected:64, tone:'yellow', phase:'working'});
  assert.deepEqual(progress(calls(7), oneHour), {completed:7, projected:56, tone:'red', phase:'working'});
  assert.equal(progress(calls(9), oneHour, 85).tone, 'red');
});

test('antes del turno y los primeros 30 min no se asigna un color de ritmo', () => {
  assert.deepEqual(progress(calls(9), '2026-01-21T07:59:59Z'), {completed:0, projected:null, tone:'neutral', phase:'before'});
  assert.deepEqual(progress(calls(9), '2026-01-21T08:25:00Z'), {completed:9, projected:null, tone:'neutral', phase:'working'});
  assert.equal(progress(calls(9), '2026-01-21T08:30:00Z').projected, 144);
  assert.equal(progress(calls(70), '2026-01-21T08:25:00Z').tone, 'green');
});

test('la pausa de comida no consume tiempo de trabajo y la previsión se reanuda a las 15:00', () => {
  for (const [time, phase] of [['13:00','lunch'],['13:35','lunch'],['14:00','working']]) {
    assert.deepEqual(progress(calls(45), `2026-01-21T${time}:00Z`), {completed:45, projected:72, tone:'green', phase});
  }
  assert.equal(progress(calls(45), '2026-01-21T15:00:00Z').projected, 60);
});

test('al cierre se cuentan más de 50 confirmadas, sin retiradas, duplicadas ni fuera de turno', () => {
  const operations = calls(69, '2026-07-14T07:00:00Z');
  operations.push({...operations[0],evaluationId:'1'}, {state:'prepared',createdAt:Date.parse('2026-07-14T08:00:00Z')},
    {evaluationId:70,state:'withdrawn',createdAt:Date.parse('2026-07-14T08:00:00Z')},
    {evaluationId:71,createdAt:Date.parse('2026-07-14T16:00:00Z')},
    {evaluationId:72,createdAt:Date.parse('2026-07-14T06:59:59Z')},
    {evaluationId:73,createdAt:Date.parse('2026-07-13T10:00:00Z')});
  assert.deepEqual(progress(operations, '2026-07-14T16:01:00Z'), {completed:69, projected:69, tone:'yellow', phase:'after'});
});

test('histórico completo de más de 200 evaluaciones: incluye otras instalaciones y no duplica Mis llamadas', async () => {
  const end = '2026-07-14T16:01:00Z';
  const shift = shiftWindow(Date.parse(end));
  const remote = Array.from({length:213}, (_, index) => ({id:index+1, created_at:'2026-07-14 08:00:00'}));
  remote.push({id:900, created_at:'2026-07-14T06:59:59Z'}, {id:901, created_at:'2026-07-14T16:00:00Z'});
  const data = await fetchShiftHistory(async path => {
    const url = new URL(path, 'https://test.invalid');
    assert.equal(url.pathname, '/api/evaluations/history-range');
    assert.equal(url.searchParams.get('start'), '2026-07-14T07:00:00.000Z');
    assert.equal(url.searchParams.get('end'), '2026-07-14T16:00:00.000Z');
    return remote;
  }, shift);
  assert.equal(data.complete, true);
  const local = calls(1, '2026-07-14T08:00:00Z');
  local.push({...local[0],evaluationId:999});
  assert.equal(progress(local, end, goal, data.rows).completed, 214);
});

test('la lista antigua no se considera completa si se agota dentro del mismo día', async () => {
  const shift = shiftWindow(Date.parse('2026-07-14T15:00:00Z'));
  const api = async path => {
    if (path.includes('history-range')) throw Object.assign(new Error('ruta no disponible'), {status:422});
    assert.equal(path, '/api/evaluations?limit=200');
    return Array.from({length:200}, (_, index) => ({id:index+1, created_at:'2026-07-14T10:00:00Z'}));
  };
  assert.equal((await fetchShiftHistory(api, shift)).complete, false);
  assert.equal((await fetchShiftHistory(async path => (await api(path)).slice(0,199), shift)).complete, true);
});

test('el ajuste acepta objetivos enteros positivos dentro del límite del campo', () => {
  assert.equal(goal,70);
  for (const value of [1,70,100,9999]) assert.equal(isShiftGoal(value),true);
  for (const value of [0,-5,2.5,NaN,10000,'70',undefined]) assert.equal(isShiftGoal(value),false);
});

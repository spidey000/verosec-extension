const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');

const source = readFileSync(join(__dirname, '../shift-goal.js'), 'utf8');
const {shiftProgress, isShiftGoal, goal} = runInNewContext(`${source}\n({shiftProgress,isShiftGoal,goal:DEFAULT_SHIFT_GOAL})`);
const calls = (count, createdAt = '2026-01-21T08:25:00Z') => Array.from({length:count}, (_, index) => ({
  evaluationId:index + 1, state:'uploaded', createdAt:Date.parse(createdAt),
}));
const progress = (operations, time, target = goal) => ({...shiftProgress(operations, target, Date.parse(time))});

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

test('el ajuste acepta objetivos enteros positivos dentro del límite del campo', () => {
  assert.equal(goal,70);
  for (const value of [1,70,100,9999]) assert.equal(isShiftGoal(value),true);
  for (const value of [0,-5,2.5,NaN,10000,'70',undefined]) assert.equal(isShiftGoal(value),false);
});

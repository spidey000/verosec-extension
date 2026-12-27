const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');

const source = readFileSync(join(__dirname, '../shift-goal.js'), 'utf8');
const {shiftProgress, shiftAnalytics, shiftWindow, fetchShiftHistory, isShiftGoal, isShiftScale, goal, scaleMax} =
  runInNewContext(`${source}\n({
    shiftProgress,shiftAnalytics,shiftWindow,fetchShiftHistory,isShiftGoal,isShiftScale,
    goal:DEFAULT_SHIFT_GOAL,scaleMax:DEFAULT_SHIFT_VISUAL_MAX
  })`, {URLSearchParams});
const calls = (count, createdAt = '2026-01-21T08:25:00Z') => Array.from({length:count}, (_, index) => ({
  evaluationId:index + 1, state:'uploaded', createdAt:Date.parse(createdAt),
}));
const progress = (operations, time, target = goal, history = []) => ({
  ...shiftProgress(operations, target, shiftWindow(Date.parse(time)), history),
});
const analytics = (operations, time, target = goal, history = []) =>
  shiftAnalytics(operations, target, shiftWindow(Date.parse(time)), history);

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
  assert.equal(progress(calls(65), '2026-01-21T08:25:00Z').tone, 'green');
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
  assert.deepEqual(progress(operations, '2026-07-14T16:01:00Z'), {completed:69, projected:69, tone:'green', phase:'after'});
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
  assert.equal(goal,65);
  for (const value of [1,70,100,9999]) assert.equal(isShiftGoal(value),true);
  for (const value of [0,-5,2.5,NaN,10000,'70',undefined]) assert.equal(isShiftGoal(value),false);
});

test('a las 13:00 de Madrid, 42/70 equivale a +7 y ETA 16:40', () => {
  const shift = shiftWindow(Date.parse('2026-01-21T12:00:00Z'));
  const rows = [];
  for (const [hour, count] of [9,11,10,12].entries()) {
    for (let i = 0; i < count; i++) rows.push({
      evaluationId:rows.length + 1,
      createdAt:shift.start + hour * 3600_000 + i * 60_000,
    });
  }
  const a = shiftAnalytics([],70,shift,rows);
  assert.equal(a.completed,42);
  assert.equal(a.worked,4 * 3600);
  assert.equal(a.expected,35);
  assert.equal(a.delta,7);
  assert.equal(a.projected,84);
  assert.equal(a.rate,10.5);
  assert.deepEqual({...a.eta},{kind:'projected',text:'16:40'});
  assert.deepEqual(Array.from(a.hourly, bucket => bucket.count),[9,11,10,12,0,0,0,0,0]);
});

test('la comida congela las esperadas pero cuenta altas y actualiza la ETA', () => {
  const operations = calls(43);
  operations.push({evaluationId:44,createdAt:Date.parse('2026-01-21T13:15:00Z')});
  const opening = analytics(operations,'2026-01-21T13:00:00Z',70);
  const lunch = analytics(operations,'2026-01-21T13:15:00Z',70);
  const resumed = analytics(operations,'2026-01-21T14:00:00Z',70);
  for (const a of [opening,lunch,resumed]) {
    assert.equal(a.worked,5 * 3600);
    assert.equal(a.expected,43);
  }
  assert.equal(opening.delta,0);
  assert.equal(opening.rate,8.6);
  assert.deepEqual({...opening.eta},{kind:'outside',text:'Fuera del turno'});
  assert.equal(lunch.delta,1);
  assert.equal(lunch.rate,8.8);
  assert.deepEqual({...lunch.eta},{kind:'projected',text:'17:58'});
  assert.deepEqual({...lunch.hourly[5]},{hour:14,count:1,lunch:true,future:false,partial:true});
  assert.equal(resumed.hourly[5].partial,false);
  assert.equal(analytics(operations,'2026-01-21T14:01:00Z').worked,5 * 3600 + 60);
});

test('la ETA respeta las 14:00 y 18:00 exactas, la pausa y el límite de cierre', () => {
  const time = '2026-01-21T12:00:00Z';
  for (const [count, text] of [[56,'14:00'],[55,'15:06'],[35,'18:00']]) {
    assert.deepEqual({...analytics(calls(count),time,70).eta},{kind:'projected',text});
  }
  const projectedOutside = analytics(calls(34),time,70);
  assert.deepEqual({...projectedOutside.eta},{kind:'outside',text:'Fuera del turno'});
  const closed = analytics(calls(69),'2026-01-21T17:00:00Z',70);
  assert.equal(closed.worked,8 * 3600);
  assert.equal(closed.expected,70);
  assert.equal(closed.projected,69);
  assert.deepEqual({...closed.eta},{kind:'missed',text:'No alcanzado'});
});

test('antes de 30 minutos solo hay ETA si el objetivo ya se logró, a la hora del registro N', () => {
  const operations = [
    {evaluationId:1,createdAt:Date.parse('2026-01-21T08:20:00Z')},
    {evaluationId:2,createdAt:Date.parse('2026-01-21T08:03:00Z')},
    {evaluationId:3,createdAt:Date.parse('2026-01-21T08:10:59Z')},
  ];
  const before = analytics(operations,'2026-01-21T07:59:59Z',2);
  assert.equal(before.worked,0);
  assert.equal(before.expected,0);
  assert.equal(before.rate,null);
  assert.deepEqual({...before.eta},{kind:'unknown',text:'—'});
  assert.ok(before.hourly.every(bucket => bucket.future && !bucket.partial && bucket.count === 0));
  const achieved = analytics(operations,'2026-01-21T08:25:00Z',2);
  assert.equal(achieved.projected,null);
  assert.equal(achieved.rate,null);
  assert.equal(achieved.tone,'green');
  assert.deepEqual({...achieved.eta},{kind:'achieved',text:'09:10'});
  assert.deepEqual({...analytics(operations,'2026-01-21T08:29:59Z',4).eta},{kind:'unknown',text:'—'});
  assert.deepEqual({...analytics(operations,'2026-01-21T08:30:00Z',4).eta},{kind:'projected',text:'09:40'});
  const empty = analytics([],'2026-01-21T08:30:00Z');
  assert.equal(empty.rate,0);
  assert.deepEqual({...empty.eta},{kind:'unknown',text:'—'});
});

test('en invierno y verano las franjas usan la hora Madrid y distinguen futuro, parcial y pausa', () => {
  for (const start of ['2026-01-21T08:00:00Z','2026-07-14T07:00:00Z']) {
    const epoch = Date.parse(start);
    const now = epoch + 5.5 * 3600_000;
    const operations = [0,1,5,5.5,5.51,6].map((hour, index) => ({
      evaluationId:index + 1, createdAt:epoch + hour * 3600_000,
    }));
    const a = shiftAnalytics(operations,goal,shiftWindow(now));
    assert.deepEqual(Array.from(a.hourly, b => [b.hour,b.count,b.lunch,b.future,b.partial]),[
      [9,1,false,false,false],[10,1,false,false,false],[11,0,false,false,false],
      [12,0,false,false,false],[13,0,false,false,false],[14,2,true,false,true],
      [15,0,false,true,false],[16,0,false,true,false],[17,0,false,true,false],
    ]);
    assert.equal(a.hourly.reduce((n, bucket) => n + bucket.count, 0),a.completed);
  }
});

test('solo las filas elegibles intervienen y el timestamp remoto elegible gana por ID', () => {
  const time = '2026-01-21T11:00:00Z';
  const at = hour => Date.parse(`2026-01-21T${hour}:00Z`);
  const operations = [
    {evaluationId:1,createdAt:at('08:15')},
    {evaluationId:2,createdAt:at('08:30')},
    {evaluationId:3,createdAt:at('08:40'),state:'withdrawn'},
    {evaluationId:4,createdAt:NaN},
    {evaluationId:5,createdAt:at('17:00')},
    {evaluationId:6,createdAt:at('07:59')},
    {createdAt:at('08:50'),state:'prepared'},
    {evaluationId:8,createdAt:String(at('08:55'))},
    {evaluationId:9,createdAt:at('08:45'),state:'withdrawn'},
  ];
  const history = [
    {evaluationId:'1',createdAt:at('09:00')},
    {evaluationId:'2',createdAt:at('11:01')},
    {evaluationId:9,createdAt:at('10:00')},
  ];
  const a = analytics(operations,time,goal,history);
  assert.equal(a.completed,3);
  assert.deepEqual(Array.from(a.hourly, bucket => bucket.count),[1,1,1,0,0,0,0,0,0]);
  assert.equal(progress(operations,time,goal,history).completed,3);
});

test('la cobertura usa una duración medida por evaluación sin reemplazarla por estimaciones', () => {
  const operations = calls(8).map((op, i) => ({
    ...op, durationSeconds:[60,30,180,null,-1,Infinity,0,99][i],
    durationQuality:i === 1 ? 'estimated' : i === 7 ? 'unknown' : 'measured',
  }));
  const history = [
    {...operations[0],evaluationId:'1',durationSeconds:600,durationQuality:'estimated'},
    {...operations[1],durationSeconds:120,durationQuality:'measured'},
    {...operations[2],durationSeconds:NaN},
    {...operations[3],durationSeconds:'240'},
  ];
  const a = analytics(operations,'2026-01-21T09:00:00Z',goal,history);
  assert.deepEqual({...a.durations},{count:3,total:8,average:120,max:180,min:60});
});

test('el histórico normaliza calidad y no supone que una duración numérica esté medida', async () => {
  const shift = shiftWindow(Date.parse('2026-01-21T11:00:00Z'));
  const created_at = '2026-01-21 08:15:00';
  const remote = [
    {id:1,created_at,audio_duration:60},
    {id:2,created_at,audio_duration:120,duration_quality:'estimated'},
    {id:3,created_at,audio_duration:180,duration_quality:'unrecognized'},
    {id:4,created_at,audio_duration:'240',duration_quality:'measured'},
    {id:5,created_at,audio_duration:null,duration_quality:'measured'},
  ];
  const legacy = await fetchShiftHistory(async path => {
    if (path.includes('history-range')) throw Object.assign(new Error('ruta no disponible'), {status:404});
    return remote;
  }, shift);
  assert.equal(legacy.complete,true);
  assert.deepEqual(Array.from(legacy.rows, row => [row.durationSeconds,row.durationQuality]),[
    [60,'unknown'],[120,'estimated'],[180,'unknown'],[null,'measured'],[null,'measured'],
  ]);
  assert.deepEqual({...shiftAnalytics([],goal,shift,legacy.rows).durations},{
    count:0,total:5,average:null,max:null,min:null,
  });
  const current = await fetchShiftHistory(async () => [
    ...remote, {id:6,created_at,audio_duration:372.4,duration_quality:'measured'},
  ], shift);
  assert.deepEqual({...shiftAnalytics([],goal,shift,current.rows).durations},{
    count:1,total:6,average:372.4,max:372.4,min:372.4,
  });
});

test('la escala visual tiene un valor inicial y rango independientes del objetivo', () => {
  assert.equal(scaleMax,65);
  for (const value of [10,80,100,150,200]) assert.equal(isShiftScale(value),true);
  for (const value of [1,9,10.5,201,'100',undefined,NaN,Infinity]) assert.equal(isShiftScale(value),false);
  assert.equal(isShiftGoal(1),true);
  assert.equal(isShiftGoal(201),true);
  const a = analytics(calls(135),'2026-01-21T16:00:00Z',140);
  assert.equal(a.completed,135);
  assert.equal(a.expected,122);
  assert.equal(a.projected,154);
});

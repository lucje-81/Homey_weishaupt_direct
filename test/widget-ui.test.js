'use strict';

// Runs the script of the widget page against a tiny fake DOM and a fake Homey view API.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const vm = require('vm');

const html = fs.readFileSync(`${__dirname}/../widgets/rooms/public/index.html`, 'utf8');
const script = html.match(/<script type="text\/javascript">([\s\S]*)<\/script>/)[1];

function load(state, { language = 'nl-BE', apiFails = false } = {}) {
  const els = {};
  const el = id => (els[id] = els[id] || { id, innerHTML: '', textContent: '', className: '', listeners: {}, addEventListener(t, f) { this.listeners[t] = f; } });
  const timers = [];
  const calls = [];
  const sandbox = {
    navigator: { language },
    document: { getElementById: el, body: { scrollHeight: 300 } },
    setTimeout: (f, ms) => { const t = { f, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: t => { if (t) t.cleared = true; },
    setInterval: () => 0,
    console
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  const Homey = {
    ready: () => {},
    setHeight: () => Promise.resolve(),
    api: async (method, path, body) => {
      calls.push({ method, path, body });
      if (method === 'GET') return state;
      if (apiFails) throw new Error('Not allowed');
      const b = JSON.parse(JSON.stringify(state[0]));
      if (path === '/mode') b.circuits.find(c => c.index === body.circuit).mode = body.mode;
      else if (path === '/dhw') b.dhw[body.preset] = body.value;
      else if (path === '/dhw-push') b.pushed = true;
      else b.circuits.find(c => c.index === body.circuit).presets[body.preset] = body.value;
      return [b][0];
    }
  };
  return { sandbox, els, timers, calls, Homey, el };
}

const STATE = [{
  id: 'b1', name: 'Boiler', available: true, allowWrite: true,
  dhw: { temp: 50.6, target: 50, normal: 50, reduced: 40 },
  circuits: [
    { index: 1, name: 'Radiatoren', room: 22.4, humidity: null, active: 'normal', mode: 'normal', presets: { comfort: 22, normal: 21, reduced: 18 } },
    { index: 2, name: 'Vloer', room: 22, humidity: 45, active: 'comfort', mode: 'time_program_1', presets: { comfort: 21, normal: 20, reduced: 17 } }
  ]
}];

test('widget page: both circuits with measured temperature, humidity and the three set points', async () => {
  const w = load(STATE);
  w.sandbox.onHomeyReady(w.Homey);
  await new Promise(r => setImmediate(r));
  const out = w.els.content.innerHTML;
  assert.ok(out.includes('Radiatoren') && out.includes('Vloer'));
  assert.ok(out.includes('22,4°'), 'measured temperature, Dutch decimal comma');
  assert.ok(out.includes('45,0 %'), 'humidity of circuit 2');
  for (const v of ['22,0°', '21,0°', '18,0°', '20,0°', '17,0°']) assert.ok(out.includes(v), v);
  assert.equal((out.match(/row active/g) || []).length, 2, 'the active preset of each circuit is marked');
});

test('widget page: a click changes by 0.5 and is sent once after a short pause', async () => {
  const w = load(STATE);
  w.sandbox.onHomeyReady(w.Homey);
  await new Promise(r => setImmediate(r));
  const click = (k, d) => w.els.content.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { k, d: String(d) } }) } });
  click('b1|1|reduced', 1);
  click('b1|1|reduced', 1);
  assert.ok(w.els.content.innerHTML.includes('19,0°'), 'two clicks -> 19.0 shown at once');
  assert.equal(w.calls.filter(c => c.method === 'POST').length, 0, 'nothing sent yet');
  const live = w.timers.filter(t => !t.cleared);
  assert.equal(live.length, 1, 'only the last timer is alive');
  await live[0].f();
  const post = w.calls.find(c => c.method === 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(post.body)), { id: 'b1', circuit: 1, preset: 'reduced', value: 19 });
  assert.ok(w.els.content.innerHTML.includes('19,0°'));
});

test('widget page: an error is shown and the old value comes back', async () => {
  const w = load(STATE, { apiFails: true });
  w.sandbox.onHomeyReady(w.Homey);
  await new Promise(r => setImmediate(r));
  w.els.content.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { k: 'b1|2|comfort', d: '-1' } }) } });
  await w.timers.filter(t => !t.cleared)[0].f();
  assert.ok(w.els.msg.textContent.includes('Not allowed'));
  assert.equal(w.els.msg.className.includes('err'), true);
  assert.ok(w.els.content.innerHTML.includes('21,0°'), 'back to the value of the boiler');
});

test('widget page: changing is disabled when the boiler setting does not allow it', async () => {
  const w = load([{ ...STATE[0], allowWrite: false }], { language: 'en-GB' });
  w.sandbox.onHomeyReady(w.Homey);
  await new Promise(r => setImmediate(r));
  assert.ok(w.els.content.innerHTML.includes('disabled'));
  assert.ok(w.els.msg.textContent.includes('Allow changes'));
  assert.ok(w.els.content.innerHTML.includes('22.4°'), 'English decimal point');
});

test('widget page: the circle fixes the mode, the drop-down offers all modes, and - / + never touch the mode', async () => {
  const w = load(STATE);
  w.sandbox.onHomeyReady(w.Homey);
  await new Promise(r => setImmediate(r));
  const out = w.els.content.innerHTML;
  assert.equal((out.match(/radio on/g) || []).length, 1, 'only circuit 1 has a preset as its mode (circuit 2 runs a time program)');
  assert.ok(out.includes('<option value="time_program_1" selected>'), 'the drop-down shows the mode of circuit 2');
  for (const m of ['standby', 'time_program_2', 'time_program_3', 'summer', 'comfort', 'normal', 'reduced']) assert.ok(out.includes(`value="${m}"`), m);

  const click = el => w.els.content.listeners.click({ target: { closest: () => el } });
  click({ disabled: false, dataset: { radio: 'b1|1|reduced' } });
  await new Promise(r => setImmediate(r));
  const post = w.calls.find(c => c.method === 'POST');
  assert.equal(post.path, '/mode');
  assert.deepEqual(JSON.parse(JSON.stringify(post.body)), { id: 'b1', circuit: 1, mode: 'reduced' });
  assert.ok(w.els.content.innerHTML.includes('radio on" data-radio="b1|1|reduced"'), 'the circle moved to reduced');

  // the drop-down
  w.els.content.listeners.change({ target: { dataset: { modeSelect: 'b1|2' }, value: 'summer' } });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(JSON.parse(JSON.stringify(w.calls.filter(c => c.path === '/mode')[1].body)), { id: 'b1', circuit: 2, mode: 'summer' });

  // + only changes a temperature: a preset request, never a mode request
  const before = w.calls.filter(c => c.path === '/mode').length;
  click({ disabled: false, dataset: { k: 'b1|1|normal', d: '1' } });
  await w.timers.filter(t => !t.cleared).pop().f();
  assert.equal(w.calls.filter(c => c.path === '/mode').length, before);
  assert.ok(w.calls.some(c => c.path === '/preset'));
});

test('widget page: hot water block with measured temperature and the two set points in steps of 1 K', async () => {
  const w = load(STATE);
  w.sandbox.onHomeyReady(w.Homey);
  await new Promise(r => setImmediate(r));
  const out = w.els.content.innerHTML;
  assert.ok(out.includes('Warm water') && out.includes('50,6°') && out.includes('doel 50,0°'));
  assert.ok(out.includes('50°') && out.includes('40°'));

  w.els.content.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { k: 'b1|dhw|reduced', d: '1' } }) } });
  w.els.content.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { k: 'b1|dhw|reduced', d: '1' } }) } });
  assert.ok(w.els.content.innerHTML.includes('42°'), 'two clicks of 1 K');
  await w.timers.filter(t => !t.cleared).pop().f();
  const post = w.calls.find(c => c.method === 'POST');
  assert.equal(post.path, '/dhw');
  assert.deepEqual(JSON.parse(JSON.stringify(post.body)), { id: 'b1', preset: 'reduced', value: 42 });
  assert.ok(w.els.content.innerHTML.includes('42°'));
});

test('widget page: the hot water push button sends one request', async () => {
  const w = load(STATE);
  w.sandbox.onHomeyReady(w.Homey);
  await new Promise(r => setImmediate(r));
  assert.ok(w.els.content.innerHTML.includes('data-push="b1"'), 'button present');
  w.els.content.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { push: 'b1' } }) } });
  await new Promise(r => setImmediate(r));
  const posts = w.calls.filter(c => c.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, '/dhw-push');
  assert.deepEqual(JSON.parse(JSON.stringify(posts[0].body)), { id: 'b1' });
  assert.ok(w.els.msg.textContent.includes('Push gestart'));
});

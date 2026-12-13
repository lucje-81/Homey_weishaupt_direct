'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { REGISTERS, CAPABILITY_IDS } = require('../lib/registers');
const { buildRequestVG, parseVG } = require('../lib/capi');
const fixtures = require('./fixtures/telegrams.json');

const en = require('../locales/en.json');
const nl = require('../locales/nl.json');
const appJson = require('../app.json');

// translate function backed by the English locale file (same lookup as Homey's __)
const lookup = (dict, key) => key.split('.').reduce((o, k) => (o && o[k] !== undefined ? o[k] : undefined), dict);
const t = (key, tokens = {}) => {
  const v = lookup(en, key);
  if (typeof v !== 'string') return key;
  return v.replace(/\{\{(\w+)\}\}/g, (_, k) => String(tokens[k]));
};

const byId = id => REGISTERS.find(r => r.id === id);
const decode = (id, hexBytes) => byId(id).toCapabilities(Buffer.from(hexBytes, 'hex'), t);

test('every register is one of the documented telegrams (request AND sample answer)', () => {
  const answers = new Map(fixtures.map(p => [p.req, p.res]));
  for (const reg of REGISTERS) {
    const req = buildRequestVG({ mi: reg.mi, mx: reg.mx, ox: reg.ox, os: reg.os, vs: reg.vs });
    assert.ok(answers.has(req), `${reg.id}: request ${req} not found in the table`);
    const res = parseVG(answers.get(req));
    assert.equal(res.cm, 0x02, `${reg.id}: sample answer is not a read response`);
    assert.deepEqual([res.mi, res.mx, res.ox, res.os], [reg.mi, reg.mx, reg.ox, reg.os]);
  }
});

test('decodes the sample answers from the table to sensible values', () => {
  const sample = id => {
    const reg = byId(id);
    const req = buildRequestVG({ mi: reg.mi, mx: reg.mx, ox: reg.ox, os: reg.os, vs: reg.vs });
    const res = parseVG(fixtures.find(p => p.req === req).res);
    return reg.toCapabilities(res.bytes, t);
  };

  assert.deepEqual(sample('boiler_temp'), { 'measure_temperature.boiler': 17.0 }); // 0x00aa
  assert.deepEqual(sample('flow_temp'), { 'measure_temperature.flow': 56.2 }); // 0x0232
  assert.deepEqual(sample('outdoor_temp'), { 'measure_temperature.outdoor': 8.8 }); // 0x0058
  assert.deepEqual(sample('dhw_temp'), { 'measure_temperature.dhw': 57.8, 'measure_temperature.dhw_actual': 57.8 }); // 0x0242; the second one has a tile of its own
  assert.deepEqual(sample('system_pressure'), { system_pressure: 1.22 }); // 0x007a
  assert.deepEqual(sample('heat_yesterday_total'), { heat_yesterday_total: 14.22 }); // 0x058e
  assert.deepEqual(sample('heat_yesterday_heating'), { heat_yesterday_heating: 10.78 }); // 0x0436
  assert.deepEqual(sample('heat_yesterday_dhw'), { heat_yesterday_dhw: 3.44 }); // 0x0158
  assert.deepEqual(sample('heat_power'), { measure_power: 0 });
  assert.equal(sample('heating_mode').heating_mode, 'Time program 1');

  // heating circuit 2 (sub group 01)
  assert.deepEqual(sample('flow_temp_2'), { 'measure_temperature.flow2': 43.8 }); // 0x01b6
  assert.deepEqual(sample('flow_target_2'), { 'measure_temperature.flow_target2': 43.6 }); // 0x01b4
  assert.deepEqual(sample('heating_mode_2'), { heating_mode2: 'Time program 1' });
  assert.equal(sample('wtc_phase').wtc_phase, 'Normal operation');
  assert.deepEqual(sample('burner_phase'), { burner_phase: 'Burner off', burner_active: false });
  assert.deepEqual(sample('fault'), { 'alarm_generic.fault': false, fault_info: 'No fault' });

  // sanity: heating + hot water = total (documented sample day)
  assert.equal(
    Number((sample('heat_yesterday_heating').heat_yesterday_heating + sample('heat_yesterday_dhw').heat_yesterday_dhw).toFixed(2)),
    sample('heat_yesterday_total').heat_yesterday_total
  );
});

test('real answer from a boiler with two circuits (35.9 / 35.7 degC, mode Comfort)', () => {
  assert.deepEqual(decode('flow_temp_2', '0167'), { 'measure_temperature.flow2': 35.9 });
  assert.deepEqual(decode('flow_target_2', '0165'), { 'measure_temperature.flow_target2': 35.7 });
  assert.deepEqual(decode('heating_mode_2', '0c'), { heating_mode2: 'Comfort' });
});

test('temperatures: negative values and "no sensor" (0x8000)', () => {
  assert.deepEqual(decode('outdoor_temp', 'ffcb'), { 'measure_temperature.outdoor': -5.3 });
  assert.deepEqual(decode('outdoor_temp', '8000'), { 'measure_temperature.outdoor': null });
  assert.deepEqual(decode('outdoor_temp', ''), { 'measure_temperature.outdoor': null });
});

test('heat output: 0.01 kW -> W for 2 and 4 byte answers', () => {
  assert.deepEqual(decode('heat_power', '0bb8'), { measure_power: 30000 }); // 30.00 kW
  assert.deepEqual(decode('heat_power', '000004d2'), { measure_power: 12340 }); // 12.34 kW
});

test('burner phases: active only while the flame is on', () => {
  assert.deepEqual(decode('burner_phase', '01'), { burner_phase: 'Pre-purge', burner_active: false });
  assert.deepEqual(decode('burner_phase', '02'), { burner_phase: 'Burner on: controlled operation', burner_active: true });
  assert.deepEqual(decode('burner_phase', '03'), { burner_phase: 'Burner on: regulated operation', burner_active: true });
  assert.deepEqual(decode('burner_phase', '04'), { burner_phase: 'Post-purge', burner_active: false });
  assert.equal(decode('burner_phase', '63').burner_phase, 'Unknown (code 99)');
  assert.deepEqual(decode('burner_phase', ''), { burner_phase: null, burner_active: null });
});

test('fault register: real answer from a boiler, fault, warning, info, none, empty', () => {
  // real answer: ffff 0103 0001 0700 -> info message 1 of module 7/0 (no alarm)
  assert.deepEqual(decode('fault', 'ffff010300010700'), { 'alarm_generic.fault': false, fault_info: 'Maintenance due' });
  // another info number has no own text yet -> generic text with number and module
  assert.deepEqual(decode('fault', 'ffff010300090700'), { 'alarm_generic.fault': false, fault_info: 'Info 9 (module 7/0)' });

  // word0 is the "CANopen specific" word and is ignored; then status, number, module
  assert.deepEqual(decode('fault', '0000011100170703'), { 'alarm_generic.fault': true, fault_info: 'Fault 23 (module 7/3)' });
  assert.deepEqual(decode('fault', '0000010200050703'), { 'alarm_generic.fault': false, fault_info: 'Warning 5 (module 7/3)' });
  assert.deepEqual(decode('fault', '0000000000000000'), { 'alarm_generic.fault': false, fault_info: 'No fault' });
  assert.deepEqual(decode('fault', 'ffff000000000000'), { 'alarm_generic.fault': false, fault_info: 'No fault' });

  // too short -> no value
  assert.deepEqual(decode('fault', ''), { 'alarm_generic.fault': null, fault_info: null });
  assert.deepEqual(decode('fault', '0111001707'), { 'alarm_generic.fault': null, fault_info: null });
});

test('every capability a register writes exists in app.json (driver or built-in)', () => {
  const driverCaps = new Set(appJson.drivers[0].capabilities);
  for (const id of CAPABILITY_IDS) {
    assert.ok(driverCaps.has(id), `capability ${id} is written by the code but not listed in app.json`);
  }
  const COMMANDS = ['button.dhw_push']; // buttons are not filled from a register
  for (const id of driverCaps) {
    assert.ok(CAPABILITY_IDS.includes(id) || COMMANDS.includes(id), `capability ${id} is in app.json but never written`);
    const base = id.split('.')[0];
    const custom = Object.keys(appJson.capabilities);
    const builtIn = ['measure_temperature', 'measure_humidity', 'measure_power', 'alarm_generic', 'target_temperature', 'button'];
    assert.ok(custom.includes(id) || builtIn.includes(base), `capability ${id} is neither custom nor built-in`);
  }
  // sub-capabilities need a title
  for (const id of driverCaps) {
    if (id.includes('.')) {
      assert.ok(appJson.drivers[0].capabilitiesOptions[id].title.en, `no title for ${id}`);
    }
  }
});

test('locales: en and nl have identical keys and every label code resolves', () => {
  const flatten = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' ? flatten(v, `${p}${k}.`) : [`${p}${k}`]));
  assert.deepEqual(flatten(nl).sort(), flatten(en).sort());

  // all codes from the table that are labelled must exist
  for (const code of [0, 1, 2, 3, 4]) assert.ok(lookup(en, `burner.${code}`));
  for (const code of [0, 10, 15, 20, 24, 25, 30, 35, 40, 45, 50, 55, 60, 70]) assert.ok(lookup(en, `wtc_phase.${code}`));
  for (let code = 1; code <= 13; code += 1) assert.ok(lookup(en, `mode.${code}`));
});

test('settings registers: read the current values', () => {
  assert.deepEqual(decode('heating_preset', '06'), { heating_mode_set: 'comfort' });
  assert.deepEqual(decode('heating_preset', '01'), { heating_mode_set: 'standby' });
  assert.deepEqual(decode('heating_preset', '63'), { heating_mode_set: null }, 'unknown code -> no value');
  assert.deepEqual(decode('heating_preset_2', '04'), { heating_mode_set2: 'time_program_3' });
  assert.deepEqual(decode('system_mode', '03'), { system_mode: 'automatic' });
  assert.deepEqual(decode('system_mode', '02'), { system_mode: 'summer' });
  assert.deepEqual(decode('room_comfort', '00dc'), { 'target_temperature.comfort': 22 });
  assert.deepEqual(decode('room_normal_2', '00d2'), { 'target_temperature.normal2': 21 });
  assert.deepEqual(decode('room_reduced', '00a0'), { 'target_temperature.reduced': 16 });
});

test('settings registers: the sample answers from the table decode', () => {
  const sample = id => {
    const reg = byId(id);
    const req = buildRequestVG({ mi: reg.mi, mx: reg.mx, ox: reg.ox, os: reg.os, vs: reg.vs });
    return reg.toCapabilities(parseVG(fixtures.find(p => p.req === req).res).bytes, t);
  };
  assert.deepEqual(sample('heating_preset'), { heating_mode_set: 'time_program_1' }); // 02
  assert.deepEqual(sample('system_mode'), { system_mode: 'automatic' }); // 03
  assert.deepEqual(sample('room_comfort'), { 'target_temperature.comfort': 22 }); // 0x00dc
  assert.deepEqual(sample('room_normal'), { 'target_temperature.normal': 21 }); // 0x00d2
  assert.deepEqual(sample('room_reduced'), { 'target_temperature.reduced': 16 }); // 0x00a0
});

test('write encoders: only known values, temperatures rounded to 0.5 K and limited to 5..30 degC', () => {
  const { WRITABLE } = require('../lib/registers');
  const enc = (cap, v) => WRITABLE[cap].write.encode(v);

  const modes = { standby: 1, time_program_1: 2, time_program_2: 3, time_program_3: 4, summer: 5, comfort: 6, normal: 7, reduced: 8 };
  for (const [id, code] of Object.entries(modes)) {
    assert.equal(enc('heating_mode_set', id), code);
    assert.equal(enc('heating_mode_set2', id), code);
  }
  assert.deepEqual(['standby', 'summer', 'automatic'].map(v => enc('system_mode', v)), [1, 2, 3]);
  for (const bad of ['', 'auto', 'Comfort', 6, null, undefined, '__proto__', 'constructor']) {
    assert.throws(() => enc('heating_mode_set', bad), RangeError, `mode ${String(bad)}`);
  }
  assert.throws(() => enc('system_mode', 'comfort'), RangeError, 'a circuit mode is not a system mode');

  assert.equal(enc('target_temperature.comfort', 21.5), 215);
  assert.equal(enc('target_temperature.normal', 20), 200);
  assert.equal(enc('target_temperature.reduced', 21.3), 215, 'rounded to the nearest 0.5');
  assert.equal(enc('target_temperature.reduced2', 16.2), 160);
  assert.equal(enc('target_temperature.comfort', 5), 50);
  assert.equal(enc('target_temperature.comfort', 30), 300);
  for (const bad of [4.9, 30.1, 0, -5, 100, NaN, Infinity, 'abc', undefined]) {
    assert.throws(() => enc('target_temperature.comfort', bad), RangeError, `temperature ${String(bad)}`);
  }
  // hot water: step 1 K, 10..65 degC
  assert.equal(enc('target_temperature.dhw', 50), 500);
  assert.equal(enc('target_temperature.dhw', 48.6), 490, 'rounded to whole degrees');
  assert.equal(enc('target_temperature.dhw_reduced', 10), 100);
  assert.equal(enc('target_temperature.dhw_reduced', 65), 650);
  for (const bad of [9.4, 65.6, 0, -5, 90, NaN, 'abc', undefined]) {
    assert.throws(() => enc('target_temperature.dhw', bad), RangeError, `hot water ${String(bad)}`);
  }
  assert.equal(Object.keys(WRITABLE).length, 11);
});

test('i18n.format fills {{tokens}} and leaves unknown ones alone', () => {
  const { format } = require('../lib/i18n');
  assert.equal(format('Flow temperature {{circuit}}', { circuit: 'Radiatoren' }), 'Flow temperature Radiatoren');
  assert.equal(format('{{kind}} {{number}} (module {{module}})', { kind: 'Fault', number: 23, module: '7/3' }), 'Fault 23 (module 7/3)');
  assert.equal(format('{{a}} {{b}}', { a: 1 }), '1 {{b}}');
});

test('app.json: required files exist', () => {
  const root = path.join(__dirname, '..');
  const files = [
    appJson.icon,
    ...Object.values(appJson.images),
    appJson.drivers[0].icon,
    ...Object.values(appJson.drivers[0].images)
  ];
  for (const cap of Object.values(appJson.capabilities)) if (cap.icon) files.push(cap.icon);
  for (const f of files) assert.ok(fs.existsSync(path.join(root, f)), `${f} missing`);
  assert.ok(fs.existsSync(path.join(root, 'drivers/wtc/pair/configure.html')));
});

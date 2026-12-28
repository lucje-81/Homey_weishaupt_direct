'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const Homey = require('./mock-homey'); // must come first
const { FakeBoiler } = require('./fake-boiler');
const appJson = require('../app.json');
const { REGISTERS } = require('../lib/registers');
const WtcDevice = require('../drivers/wtc/device');
const CircuitDevice = require('../drivers/circuit/device');
const CircuitDriver = require('../drivers/circuit/driver');

const CAPS = appJson.drivers.find(d => d.id === 'wtc').capabilities;
const CIRCUIT_CAPS = appJson.drivers.find(d => d.id === 'circuit').capabilities;

async function setup({ capabilities = CAPS, status = 81, status2 = 82 } = {}) {
  Homey.registry.wtc.length = 0;
  Homey.registry.circuit.length = 0;
  const boiler = await new FakeBoiler().start();
  boiler.overrides['010200257e05000100'] = `020200257e050001${status.toString(16)}`;
  boiler.overrides['010201257e05000100'] = `020201257e050001${status2.toString(16)}`;
  boiler.overrides['010200255802000200'] = '020200255802000200d2'; // 21.0
  boiler.overrides['010201255802000200'] = '020201255802000200c8'; // 20.0

  const main = Homey.Device.create(WtcDevice, {
    capabilities,
    data: { id: 'mac-1' },
    settings: { host: '127.0.0.1', username: 'admin', password: 'secret', interval: 60, allow_write: true, circuit1_name: 'Radiatoren', circuit2_name: 'Vloer' }
  });
  Homey.registry.wtc.push(main);
  await main.onInit();
  main._client.port = boiler.port;
  main._client.gapMs = 0;
  main._client.timeoutMs = 500;

  const circuits = [];
  for (const index of [1, 2]) {
    const c = Homey.Device.create(CircuitDevice, {
      capabilities: CIRCUIT_CAPS,
      data: { id: `mac-1-c${index}`, parent: 'mac-1', circuit: index },
      settings: {}
    });
    Homey.registry.circuit.push(c);
    await c.onInit();
    circuits.push(c);
  }
  return { boiler, main, circuits, stop: async () => { await main.onUninit(); await boiler.stop(); } };
}

test('the thermostat of each circuit shows the room set point that the controller applies', async () => {
  const { main, circuits, stop } = await setup();
  try {
    await main._poll(); // pushes the values to the thermostat devices
    assert.equal(circuits[0].getCapabilityValue('target_temperature'), 21);
    assert.equal(circuits[1].getCapabilityValue('target_temperature'), 20);
    assert.equal(circuits[0].getCapabilityValue('heating_mode_set'), main.getCapabilityValue('heating_mode_set'));
    assert.equal(main.getCapabilityValue('heating_status'), 'Normal');
    assert.equal(main.getCapabilityValue('heating_status2'), 'Reduced');
  } finally { await stop(); }
});

test('the slider changes the temperature that is active now: normal -> normal register, reduced -> reduced register', async () => {
  const { boiler, main, circuits, stop } = await setup();
  try {
    await main._poll();
    await circuits[0].userSets('target_temperature', 21.5);
    await circuits[1].userSets('target_temperature', 17);
    assert.deepEqual(boiler.writes, [
      '030200253a02000200d7', // circuit 1, status 81 (normal): 21.5 C
      '0302012539020002 00aa'.replace(' ', '') // circuit 2, status 82 (reduced): 17.0 C
    ]);
    assert.equal(main.getCapabilityValue('target_temperature.normal'), 21.5);
    assert.equal(main.getCapabilityValue('target_temperature.reduced2'), 17);
  } finally { await stop(); }
});

test('comfort status writes the comfort register', async () => {
  const { boiler, main, circuits, stop } = await setup({ status: 80 });
  try {
    await main._poll();
    await circuits[0].userSets('target_temperature', 22);
    assert.deepEqual(boiler.writes, ['030200253b02000200dc']);
  } finally { await stop(); }
});

test('no comfort/normal/reduced active (e.g. frost protection): nothing is written', async () => {
  const { boiler, main, circuits, stop } = await setup({ status: 84 });
  try {
    await main._poll();
    await assert.rejects(circuits[0].userSets('target_temperature', 22), /nothing to change/);
    assert.equal(boiler.writes.length, 0);
  } finally { await stop(); }
});

test('the thermostat refuses to change while "allow changes" is off', async () => {
  const { boiler, main, circuits, stop } = await setup();
  try {
    await main._poll();
    main._settings.allow_write = false;
    await assert.rejects(circuits[0].userSets('target_temperature', 22), /Allow changes/);
    assert.equal(boiler.writes.length, 0);
  } finally { await stop(); }
});

test('the mode picker of a circuit writes the circuit mode', async () => {
  const { boiler, main, circuits, stop } = await setup();
  try {
    await main._poll();
    await circuits[1].userSets('heating_mode_set', 'comfort');
    assert.deepEqual(boiler.writes, ['030201253302000106']);
    assert.equal(circuits[1].getCapabilityValue('heating_mode_set'), 'comfort');
  } finally { await stop(); }
});

test('flow action: the measured temperature of a sensor is shown on the thermostat', async () => {
  const { circuits, stop } = await setup();
  try {
    await circuits[0].setMeasuredTemperature(20.46);
    assert.equal(circuits[0].getCapabilityValue('measure_temperature'), 20.5);
    await assert.rejects(circuits[0].setMeasuredTemperature('abc'));
    await assert.rejects(circuits[0].setMeasuredTemperature(99));
    assert.equal(circuits[0].getCapabilityValue('measure_temperature'), 20.5);
  } finally { await stop(); }
});

test('the flow action card is wired to the device of the circuit', async () => {
  const driver = new CircuitDriver();
  driver.homey = new Homey.MockHomey();
  await driver.onInit();
  const calls = [];
  await Homey.flowListeners.set_room_temperature({ device: { setMeasuredTemperature: v => calls.push(v) }, temperature: 19.5 });
  assert.deepEqual(calls, [19.5]);
});

test('pairing the circuits: one per heating circuit of every boiler, named after the circuit', async () => {
  const { stop } = await setup();
  try {
    const driver = new CircuitDriver();
    driver.homey = new Homey.MockHomey();
    const list = await driver.onPairListDevices();
    assert.deepEqual(list.map(d => d.name), ['Radiatoren', 'Vloer']);
    assert.deepEqual(list.map(d => d.data), [
      { id: 'mac-1-c1', parent: 'mac-1', circuit: 1 },
      { id: 'mac-1-c2', parent: 'mac-1', circuit: 2 }
    ]);
  } finally { await stop(); }

  const CIRCUIT2 = require('../lib/registers').CIRCUIT2_CAPABILITIES;
  const one = await setup({ capabilities: CAPS.filter(c => !CIRCUIT2.includes(c)) });
  try {
    const driver = new CircuitDriver();
    driver.homey = new Homey.MockHomey();
    assert.equal((await driver.onPairListDevices()).length, 1);
  } finally { await one.stop(); }
});

test('a thermostat whose boiler device is gone becomes unavailable', async () => {
  const { circuits, stop } = await setup();
  try {
    Homey.registry.wtc.length = 0;
    circuits[0].refreshFromMain();
    assert.equal(circuits[0].getAvailable(), false);
  } finally { await stop(); }
});

test('new registers: set point and status decode; every thermostat capability exists in app.json', () => {
  assert.ok(REGISTERS.find(r => r.id === 'room_setpoint'));
  const tCaps = new Set([...appJson.drivers.find(d => d.id === 'circuit').capabilities]);
  for (const c of tCaps) assert.ok(['target_temperature', 'measure_temperature', 'heating_mode_set'].includes(c) || appJson.capabilities[c], c);
});

test('status without value (255): the actual mode, or else the one matching preset, decides what the slider changes', async () => {
  // mode "Comfort" (12) known
  const a = await setup({ status2: 255 });
  try {
    a.boiler.overrides['010201257e04000100'] = '020201257e0400010c';
    await a.main._poll();
    assert.equal(a.main.getCapabilityValue('heating_status2'), null, 'no "unknown (code 255)" text');
    await a.circuits[1].userSets('target_temperature', 21);
    assert.deepEqual(a.boiler.writes, ['030201253b02000200d2']);
  } finally { await a.stop(); }

  // mode is a time program (no preset), but the set point equals only the reduced temperature
  const b = await setup({ status2: 255 });
  try {
    b.boiler.overrides['010201257e04000100'] = '020201257e04000106';
    b.boiler.overrides['010201253b02000200'] = '020201253b02000200dc'; // comfort 22
    b.boiler.overrides['010201253a02000200'] = '020201253a02000200d2'; // normal 21
    b.boiler.overrides['010201253902000200'] = '020201253902000200c8'; // reduced 20 = set point 20
    await b.main._poll();
    delete b.boiler.overrides['010201253902000200']; // from now on the fake boiler stores what is written
    await b.circuits[1].userSets('target_temperature', 19.5);
    assert.deepEqual(b.boiler.writes, ['0302012539020002 00c3'.replace(' ', '')]);
  } finally { await b.stop(); }

  // ambiguous: set point equals two presets -> nothing is guessed
  const c = await setup({ status2: 255 });
  try {
    c.boiler.overrides['010201257e04000100'] = '020201257e04000106';
    c.boiler.overrides['010201253b02000200'] = '020201253b02000200c8';
    c.boiler.overrides['010201253a02000200'] = '020201253a02000200c8';
    c.boiler.overrides['010201253902000200'] = '020201253902000200aa';
    await c.main._poll();
    await assert.rejects(c.circuits[1].userSets('target_temperature', 19.5), /nothing to change/);
    assert.equal(c.boiler.writes.length, 0);
  } finally { await c.stop(); }
});

test('the room temperature measured by the boiler (room device) feeds the thermostat of each circuit', async () => {
  const { main, circuits, stop } = await setup();
  try {
    await main._poll();
    assert.equal(main.getCapabilityValue('measure_temperature.room'), 22.4);
    assert.equal(main.getCapabilityValue('measure_temperature.room2'), 22);
    assert.equal(circuits[0].getCapabilityValue('measure_temperature'), 22.4);
    assert.equal(circuits[1].getCapabilityValue('measure_temperature'), 22);
  } finally { await stop(); }
});

test('no room device connected (0x8000): the thermostat keeps what it had; a linked Homey sensor takes priority', async () => {
  const { boiler, main, circuits, stop } = await setup();
  try {
    boiler.overrides['010200258b02000200'] = '020200258b0200028000';
    await circuits[0].setMeasuredTemperature(19.5); // e.g. from a Homey sensor
    await main._poll();
    assert.equal(main.getCapabilityValue('measure_temperature.room'), null);
    assert.equal(circuits[0].getCapabilityValue('measure_temperature'), 19.5, 'null does not overwrite');

    circuits[1]._linked = true; // a Homey sensor is followed: the boiler value must not overwrite it
    await circuits[1].setMeasuredTemperature(21.3);
    circuits[1].refreshFromMain();
    assert.equal(circuits[1].getCapabilityValue('measure_temperature'), 21.3);
  } finally { await stop(); }
});

test('humidity of the room device: shown on the boiler device; the thermostat gets a humidity capability only when a value exists', async () => {
  const { main, circuits, stop } = await setup();
  try {
    await main._poll();
    assert.equal(main.getCapabilityValue('measure_humidity.room2'), 45); // 0x01c2
    assert.equal(main.getCapabilityValue('measure_humidity.room'), null, 'no humidity sensor on circuit 1 (0)');
    await new Promise(r => setImmediate(r));
    assert.equal(circuits[1].getCapabilityValue('measure_humidity'), 45);
    assert.equal(circuits[0].hasCapability('measure_humidity'), false, 'no empty humidity tile');
  } finally { await stop(); }
});

test('the three room temperatures use the dial again (not the slider of 1.5.3); the widget shows them all at once', async () => {
  const { main, stop } = await setup();
  try {
    await main._poll();
    for (const x of ['comfort', 'normal', 'reduced']) {
      assert.equal(main.getCapabilityOptions(`target_temperature.${x}`).uiComponent, 'thermostat', x);
      assert.equal(main.getCapabilityOptions(`target_temperature.${x}2`).uiComponent, 'thermostat', `${x}2`);
      assert.equal(main.getCapabilityOptions(`target_temperature.${x}`).max, 30);
      assert.equal(appJson.drivers.find(d => d.id === 'wtc').capabilitiesOptions[`target_temperature.${x}`].uiComponent, 'thermostat');
    }
    assert.equal(main.getCapabilityValue('measure_temperature.room'), 22.4);
  } finally { await stop(); }
});

test('the measured room temperature is also given to measure_temperature.<preset>, so the dial shows it for every selection', async () => {
  const { main, stop } = await setup();
  try {
    await main._poll();
    for (const x of ['comfort', 'normal', 'reduced']) {
      assert.equal(main.getCapabilityValue(`measure_temperature.${x}`), 22.4, x);
      assert.equal(main.getCapabilityValue(`measure_temperature.${x}2`), 22, `${x}2`);
      assert.ok(main.hasCapability(`target_temperature.${x}`), 'the target has the same dot suffix');
    }
    assert.equal(main.getCapabilityOptions('measure_temperature.reduced2').title, 'Measured temperature Vloer (reduced)');
  } finally { await stop(); }
});

test('widget: state of all circuits and changing one of the three room temperatures', async () => {
  const widget = require('../widgets/rooms/api');
  const { boiler, main, stop } = await setup({ status: 81 });
  try {
    await main._poll();
    const [state] = await widget.getState({ homey: main.homey });
    assert.equal(state.allowWrite, true);
    assert.equal(state.circuits.length, 2);
    assert.equal(state.circuits[0].name, 'Radiatoren');
    assert.equal(state.circuits[0].room, 22.4);
    assert.equal(state.circuits[0].active, 'normal');
    assert.equal(state.circuits[1].humidity, 45);
    assert.deepEqual(Object.keys(state.circuits[0].presets), ['comfort', 'normal', 'reduced']);

    const after = await widget.setPreset({ homey: main.homey, body: { id: 'mac-1', circuit: 1, preset: 'reduced', value: 18.5 } });
    assert.deepEqual(boiler.writes, ['0302002539020002 00b9'.replace(' ', '')]); // reduced register, circuit 1, 18.5
    assert.equal(after.circuits[0].presets.reduced, 18.5);

    await assert.rejects(widget.setPreset({ homey: main.homey, body: { id: 'mac-1', circuit: 3, preset: 'comfort', value: 20 } }));
    await assert.rejects(widget.setPreset({ homey: main.homey, body: { id: 'unknown', circuit: 1, preset: 'comfort', value: 20 } }));
    await assert.rejects(widget.setPreset({ homey: main.homey, body: { id: 'mac-1', circuit: 1, preset: 'comfort', value: 99 } }));
  } finally { await stop(); }
});

test('widget: the manifest declares it and the files exist', () => {
  const fs = require('fs');
  assert.ok(appJson.widgets.rooms.api.getState && appJson.widgets.rooms.api.setPreset);
  assert.equal(appJson.compatibility, '>=12.3.0');
  for (const f of ['api.js', 'public/index.html', 'widget.compose.json']) assert.ok(fs.existsSync(`${__dirname}/../widgets/rooms/${f}`), f);
});

test('widget: the mode of a circuit can be changed and is part of the state', async () => {
  const widget = require('../widgets/rooms/api');
  const { boiler, main, stop } = await setup();
  try {
    await main._poll();
    const before = await widget.getState({ homey: main.homey });
    assert.ok('mode' in before[0].circuits[0]);
    const after = await widget.setMode({ homey: main.homey, body: { id: 'mac-1', circuit: 2, mode: 'reduced' } });
    assert.deepEqual(boiler.writes, ['030201253302000108']); // circuit 2 mode "reduced" (8)
    assert.equal(after.circuits[1].mode, 'reduced');
    await assert.rejects(widget.setMode({ homey: main.homey, body: { id: 'mac-1', circuit: 3, mode: 'reduced' } }));
    await assert.rejects(widget.setMode({ homey: main.homey, body: { id: 'mac-1', circuit: 1, mode: 'nonsense' } }));
  } finally { await stop(); }
});

test('widget: under a time program the active preset comes from the status, else from the set point in effect; status and mode texts are shown', async () => {
  const widget = require('../widgets/rooms/api');
  const { boiler, main, circuits, stop } = await setup({ status: 67 }); // 67: a status that is not comfort/normal/reduced
  try {
    boiler.overrides['010200253b02000200'] = '020200253b02000200dc'; // comfort 22
    boiler.overrides['010200253a02000200'] = '020200253a02000200d2'; // normal 21
    boiler.overrides['010200253902000200'] = '020200253902000200c8'; // reduced 20
    await main._poll();
    const [state] = await widget.getState({ homey: main.homey });
    assert.equal(state.circuits[0].active, 'normal', 'the set point in effect (21) equals only "normal"');
    assert.equal(main._activePreset(1), null, 'the thermostat slider still refuses to guess from a status like this');
    assert.ok(typeof state.circuits[0].status === 'string' && state.circuits[0].status.length > 0, 'status text');
    assert.ok('actualMode' in state.circuits[0]);
  } finally { await stop(); }
});

test('the flow card sets the active set point from a number: rounded to 0.5, not written again when unchanged', async () => {
  const { boiler, main, circuits, stop } = await setup();
  try {
    await main._poll();
    await circuits[0].setSetpoint(22.3); // status 81 (normal) -> normal register, 22.5 C
    assert.deepEqual(boiler.writes, ['030200253a02000200e1']);
    await circuits[0].setCapabilityValue('target_temperature', 22.5); // what the controller reports back
    await circuits[0].setSetpoint(22.4); // also 22.5: nothing to write
    assert.equal(boiler.writes.length, 1);
    main._lastWriteAt.clear(); // the 60 s gap between writes
    await circuits[0].setSetpoint(40); // kept within 5..30
    assert.equal(boiler.writes[1], '030200253a020002012c');
    await assert.rejects(circuits[0].setSetpoint('x'));
  } finally { await stop(); }
});

test('hot water set points: read from the boiler, written through the widget, and paired with the measured hot water temperature', async () => {
  const widget = require('../widgets/rooms/api');
  const { boiler, main, stop } = await setup();
  try {
    await main._poll();
    assert.equal(main.getCapabilityValue('target_temperature.dhw'), 40, '0x0190 from the table sample');
    assert.equal(main.getCapabilityValue('target_temperature.dhw_reduced'), 40);
    // Homey pairs target_temperature.dhw with measure_temperature.dhw (same dot suffix)
    assert.ok(main.hasCapability('measure_temperature.dhw'));
    const [state] = await widget.getState({ homey: main.homey });
    assert.deepEqual(Object.keys(state.dhw), ['temp', 'target', 'normal', 'reduced']);
    assert.equal(state.dhw.normal, 40);

    const after = await widget.setDhw({ homey: main.homey, body: { id: 'mac-1', preset: 'reduced', value: 45 } });
    assert.deepEqual(boiler.writes, ['0303002538020002 01c2'.replace(' ', '')]); // MI 03, OX 2538, 45.0 degC
    assert.equal(after.dhw.reduced, 45);
    await assert.rejects(widget.setDhw({ homey: main.homey, body: { id: 'mac-1', preset: 'reduced', value: 99 } }));
    await assert.rejects(widget.setDhw({ homey: main.homey, body: { id: 'mac-1', preset: 'comfort', value: 45 } }));
  } finally { await stop(); }
});

function requestedVGsOf(boiler) {
  return boiler.requests.flatMap(r => {
    const capi = JSON.parse(r.body).CAPI;
    return Array.from({ length: capi.NN }, (_, i) => capi[`N${String(i + 1).padStart(2, '0')}`].VG);
  });
}

test('hot water push: one write of 1, only when changes are allowed, not more often than every 30 s, never polled', async () => {
  const widget = require('../widgets/rooms/api');
  const { boiler, main, stop } = await setup();
  try {
    await main._poll();
    assert.equal(requestedVGsOf(boiler).filter(vg => vg.slice(6, 10) === '2549').length, 0, 'the push register is never read');
    await widget.startDhwPush({ homey: main.homey, body: { id: 'mac-1' } });
    assert.deepEqual(boiler.writes, ['030300254902000101']);
    await assert.rejects(widget.startDhwPush({ homey: main.homey, body: { id: 'mac-1' } }), /Wacht|Wait|snel|fast/i, 'too soon');
    assert.equal(boiler.writes.length, 1);
    await assert.rejects(widget.startDhwPush({ homey: main.homey, body: { id: 'nope' } }));

    main._lastWriteAt.set('button.dhw_push', 0); // 30 s later
    boiler.writeMode = 'reject';
    await assert.rejects(widget.startDhwPush({ homey: main.homey, body: { id: 'mac-1' } }), 'a refusal by the boiler is an error');
  } finally { await stop(); }
});

test('hot water push: refused while changes are switched off', async () => {
  const { boiler, main, stop } = await setup();
  try {
    await main.setSettings({ allow_write: false });
    await assert.rejects(main.startDhwPush());
    assert.deepEqual(boiler.writes, []);
  } finally { await stop(); }
});

test('the tiles of the boiler device are put in the wanted order once; a second start leaves them alone', async () => {
  const { CAPABILITY_ORDER } = require('../lib/registers');
  const { main, stop } = await setup({ capabilities: [...CAPS].reverse() }); // an older, mixed-up order
  try {
    assert.deepEqual(main.getCapabilities(), CAPABILITY_ORDER);
    assert.equal(main.getStoreValue('capabilityLayout'), 2);
    main._caps.delete('measure_temperature.room');
    await main._ensureCapabilities(); // the layout is already marked as done: no second re-order
    assert.equal(main.getCapabilities().at(-1), 'measure_temperature.room', 'only the missing one is added, at the end');
  } finally { await stop(); }
});

test('the order list equals the capability list of the driver and has the hot water temperature in the hot water block', () => {
  const { CAPABILITY_ORDER } = require('../lib/registers');
  assert.deepEqual(CAPABILITY_ORDER, appJson.drivers.find(d => d.id === 'wtc').capabilities);
  assert.ok(CAPABILITY_ORDER.indexOf('measure_temperature.dhw') > CAPABILITY_ORDER.indexOf('measure_temperature.reduced'));
});

test('a fixed mode decides which room temperature the flow card changes, also at the heating limit', async () => {
  const { boiler, main, circuits, stop } = await setup({ status: 67 }); // 67: not comfort/normal/reduced (e.g. heating limit)
  try {
    await main._poll();
    assert.equal(main._activePreset(1), null);
    await main.setCapabilityValue('heating_mode_set', 'comfort');
    assert.equal(main._activePreset(1), 'comfort');
    boiler.writes.length = 0;
    await circuits[0].setSetpoint(23.5);
    assert.deepEqual(boiler.writes, ['030200253b02000200eb']); // comfort register, 23.5 C
  } finally { await stop(); }
});

test('flow action: hot water push on the boiler device', async () => {
  const WtcDriver = require('../drivers/wtc/driver');
  const driver = new WtcDriver();
  driver.homey = new Homey.MockHomey();
  await driver.onInit();
  assert.equal(appJson.flow.actions.find(a => a.id === 'start_dhw_push').args[0].filter, 'driver_id=wtc');
  let called = 0;
  await Homey.flowListeners.start_dhw_push({ device: { startDhwPush: async () => { called++; return true; } } });
  assert.equal(called, 1);
});

test('flow action: set the mode of a circuit (not written when unchanged, invalid mode refused)', async () => {
  const { main, circuits, stop } = await setup();
  try {
    await main._poll();
    const driver = new CircuitDriver();
    driver.homey = new Homey.MockHomey();
    await driver.onInit();
    assert.equal(appJson.flow.actions.find(a => a.id === 'set_circuit_mode').args[0].filter, 'driver_id=circuit');
    const current = circuits[1].getCapabilityValue('heating_mode_set');
    const writes = [];
    const orig = main.setCircuitMode.bind(main);
    main.setCircuitMode = async (i, v) => { writes.push([i, v]); return orig(i, v); };
    await Homey.flowListeners.set_circuit_mode({ device: circuits[1], mode: { id: current } });
    assert.deepEqual(writes, []);
    const other = current === 'reduced' ? 'comfort' : 'reduced';
    await Homey.flowListeners.set_circuit_mode({ device: circuits[1], mode: { id: other } });
    assert.deepEqual(writes, [[2, other]]);
    await assert.rejects(Homey.flowListeners.set_circuit_mode({ device: circuits[1], mode: { id: 'bogus' } }));
  } finally { await stop(); }
});

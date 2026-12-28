'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const Homey = require('./mock-homey'); // must come first: installs the `homey` module mock
const { FakeBoiler } = require('./fake-boiler');
const appJson = require('../app.json');
const { REGISTERS } = require('../lib/registers');
const WtcDevice = require('../drivers/wtc/device');
const WtcDriver = require('../drivers/wtc/driver');

const CAPS = appJson.drivers[0].capabilities;
const CIRCUIT2 = require('../lib/registers').CIRCUIT2_CAPABILITIES;
const ONE_CIRCUIT_CAPS = CAPS.filter(c => !CIRCUIT2.includes(c));

async function setup(boilerOpts = {}, settings = {}, capabilities = CAPS) {
  const boiler = await new FakeBoiler(boilerOpts).start();
  const device = Homey.Device.create(WtcDevice, {
    capabilities,
    settings: { host: '127.0.0.1', username: 'admin', password: 'secret', interval: 60, ...settings }
  });
  await device.onInit();
  device._client.port = boiler.port; // fake server listens on a random port
  device._client.gapMs = 0;
  device._client.timeoutMs = 500;
  return { boiler, device, stop: async () => { await device.onUninit(); await boiler.stop(); } };
}

const requestedVGs = boiler => boiler.requests.flatMap(r => {
  const capi = JSON.parse(r.body).CAPI;
  return Object.keys(capi).filter(k => k !== 'NN').map(k => capi[k].VG);
});

test('first poll fills every capability from the (fake) boiler', async () => {
  const { device, boiler, stop } = await setup({}, { allow_write: true });
  try {
    await device._poll();

    assert.equal(device.getCapabilityValue('measure_temperature.boiler'), 17);
    assert.equal(device.getCapabilityValue('measure_temperature.flow'), 56.2);
    assert.equal(device.getCapabilityValue('measure_temperature.outdoor'), 8.8);
    assert.equal(device.getCapabilityValue('measure_temperature.flow2'), 43.8);
    assert.equal(device.getCapabilityValue('heating_mode2'), 'Time program 1');
    assert.equal(device.getCapabilityValue('measure_temperature.dhw'), 57.8);
    assert.equal(device.getCapabilityValue('system_pressure'), 1.22);
    assert.equal(device.getCapabilityValue('heat_yesterday_total'), 14.22);
    assert.equal(device.getCapabilityValue('burner_active'), false);
    assert.equal(device.getCapabilityValue('burner_phase'), 'Burner off');
    assert.equal(device.getCapabilityValue('alarm_generic.fault'), false);
    assert.equal(device.getCapabilityValue('fault_info'), 'No fault');
    assert.equal(device.getAvailable(), true);

    // every capability got a value (a flow rate / power of 0 is fine, undefined is not)
    for (const cap of CAPS.filter(c => c !== 'button.dhw_push')) assert.notEqual(device.getCapabilityValue(cap), undefined, `${cap} never set`);

    // all registers asked once, strictly in batches <= 5
    assert.equal(requestedVGs(boiler).length, REGISTERS.length);
    assert.ok(boiler.requests.every(r => JSON.parse(r.body).CAPI.NN <= 5));
    assert.equal(boiler.maxActive, 1);

    // next poll is scheduled at the configured interval
    assert.equal(device.homey.pendingTimer.ms, 60000);
  } finally {
    await stop();
  }
});

test('circuit names from the settings end up in the capability titles', async () => {
  const { device, stop } = await setup({}, { circuit1_name: 'Radiatoren', circuit2_name: ' Vloerverwarming ' });
  try {
    assert.equal(device.getCapabilityOptions('measure_temperature.flow').title, 'Flow temperature Radiatoren');
    assert.equal(device.getCapabilityOptions('measure_temperature.flow2').title, 'Flow temperature Vloerverwarming');
    assert.equal(device.getCapabilityOptions('heating_mode2').title, 'Current mode Vloerverwarming');
    assert.equal(device.getCapabilityOptions('heating_mode_set2').title, 'Set mode Vloerverwarming');
    assert.equal(device.getCapabilityOptions('target_temperature.comfort2').title, 'Room temperature comfort Vloerverwarming');
    assert.equal(device.getCapabilityOptions('target_temperature.comfort2').max, 30, 'temperature limits survive a title change');

    // changing the names in the settings updates the titles
    await device.onSettings({ newSettings: { ...device.getSettings(), circuit1_name: '', circuit2_name: 'Vloer' }, oldSettings: {}, changedKeys: [] });
    assert.equal(device.getCapabilityOptions('measure_temperature.flow').title, 'Flow temperature Circuit 1');
    assert.equal(device.getCapabilityOptions('measure_temperature.flow_target2').title, 'Flow set point Vloer');
  } finally {
    await stop();
  }
});

test('no raw {{token}} ever reaches a title or a value (Homey does not fill them)', async () => {
  const faultReq = '010100263f00000800';
  const { device, stop } = await setup({ overrides: { [faultReq]: '020100263f0000080000011100170703' } });
  try {
    await device._poll();
    for (const cap of CAPS) {
      const options = device.getCapabilityOptions(cap);
      if (options && options.title) assert.ok(!options.title.includes('{{'), `title of ${cap}: ${options.title}`);
      const value = device.getCapabilityValue(cap);
      if (typeof value === 'string') assert.ok(!value.includes('{{'), `value of ${cap}: ${value}`);
    }
    assert.equal(device.getCapabilityValue('fault_info'), 'Fault 23 (module 7/3)');
    assert.equal(device.getCapabilityValue('alarm_generic.fault'), true);
  } finally {
    await stop();
  }
});

test('the real answer of a boiler (info message 1 of module 7/0) shows as text only', async () => {
  const faultReq = '010100263f00000800';
  const { device, stop } = await setup({ overrides: { [faultReq]: '020100263f000008ffff010300010700' } });
  try {
    await device._poll();
    assert.equal(device.getCapabilityValue('fault_info'), 'Maintenance due');
    assert.equal(device.getCapabilityValue('alarm_generic.fault'), false);
  } finally {
    await stop();
  }
});

test('a warning from the boiler is shown as text without raising the fault alarm', async () => {
  const faultReq = '010100263f00000800';
  const { device, stop } = await setup({ overrides: { [faultReq]: '020100263f0000080000010200050703' } });
  try {
    await device._poll();
    assert.equal(device.getCapabilityValue('fault_info'), 'Warning 5 (module 7/3)');
    assert.equal(device.getCapabilityValue('alarm_generic.fault'), false);
  } finally {
    await stop();
  }
});

test('a boiler without second circuit: circuit 2 registers are never requested', async () => {
  const { device, boiler, stop } = await setup({}, { allow_write: true }, ONE_CIRCUIT_CAPS);
  try {
    await device.onSettings({ newSettings: device.getSettings(), oldSettings: {}, changedKeys: [] }); // titles must not throw
    await device._poll();
    const asked = requestedVGs(boiler);
    assert.ok(!asked.includes('010201250702000200'), 'circuit 2 flow temperature was requested');
    assert.equal(asked.length, REGISTERS.filter(r => r.capabilities.some(c => ONE_CIRCUIT_CAPS.includes(c))).length);
    assert.equal(device.getCapabilityValue('measure_temperature.flow'), 56.2);
    assert.equal(device.hasCapability('measure_temperature.flow2'), false);
  } finally {
    await stop();
  }
});

test('a poll right after the first one asks for nothing; later only the due groups', async () => {
  const { device, boiler, stop } = await setup({}, { allow_write: true });
  try {
    await device._poll();
    const afterFirst = boiler.requests.length;

    await device._poll();
    assert.equal(boiler.requests.length, afterFirst, 'nothing is due yet');

    // 61 s later: fast group only (medium needs 120 s, slow 600 s)
    for (const st of device._registerState.values()) st.lastRead -= 61000;
    await device._poll();
    const fast = REGISTERS.filter(r => r.group === 'fast').length;
    assert.equal(requestedVGs(boiler).length - REGISTERS.length, fast);

    // 125 s after the start: fast + medium, still no slow (daily totals)
    boiler.requests.length = 0;
    for (const st of device._registerState.values()) st.lastRead -= 65000;
    await device._poll();
    const fastMedium = REGISTERS.filter(r => r.group !== 'slow').length;
    assert.equal(requestedVGs(boiler).length, fastMedium);
  } finally {
    await stop();
  }
});

test('the refresh interval setting scales all groups', async () => {
  const { device, stop } = await setup({}, { interval: 120 });
  try {
    assert.equal(device._groupIntervalS('fast'), 120);
    assert.equal(device._groupIntervalS('medium'), 240);
    assert.equal(device._groupIntervalS('slow'), 1200);
    device._settings.interval = 5; // below the minimum
    assert.equal(device._intervalS(), 30);
  } finally {
    await stop();
  }
});

test('wrong password: device becomes unavailable with a clear message and polls slowly', async () => {
  const { device, stop } = await setup({}, { password: 'wrong' });
  try {
    await device._poll();
    assert.equal(device.getAvailable(), false);
    assert.match(device._unavailableMessage, /user name or password/i);
    assert.equal(device.homey.pendingTimer.ms, 600000);
  } finally {
    await stop();
  }
});

test('unreachable boiler: unavailable after 3 failures, backs off, recovers by itself', async () => {
  const { device, boiler, stop } = await setup();
  try {
    boiler.mode = 'http500';
    await device._poll();
    assert.equal(device.getAvailable(), true, 'one failure is tolerated');
    assert.equal(device.homey.pendingTimer.ms, 120000, 'backoff x2');
    await device._poll();
    assert.equal(device.getAvailable(), true);
    assert.equal(device.homey.pendingTimer.ms, 240000, 'backoff x4');
    await device._poll();
    assert.equal(device.getAvailable(), false);
    assert.match(device._unavailableMessage, /not reachable/i);
    assert.ok(device.homey.pendingTimer.ms <= 600000);

    boiler.mode = 'ok';
    await device._poll();
    assert.equal(device.getAvailable(), true);
    assert.equal(device.getCapabilityValue('measure_temperature.boiler'), 17);
    assert.equal(device.homey.pendingTimer.ms, 60000, 'back to the normal interval');
  } finally {
    await stop();
  }
});

test('a register that keeps answering with an error is switched off and shows no value', async () => {
  const pressureReq = '010901261402000200';
  const { device, boiler, stop } = await setup({ overrides: { [pressureReq]: '05090126140200020001' } });
  try {
    for (let i = 0; i < 3; i += 1) await device._poll();
    assert.equal(device.getCapabilityValue('system_pressure'), null);
    assert.equal(device.getAvailable(), true, 'one dead register must not make the device unavailable');
    assert.equal(device.getCapabilityValue('measure_temperature.boiler'), 17, 'other values keep working');

    boiler.requests.length = 0;
    for (const st of device._registerState.values()) st.lastRead -= 700000;
    await device._poll();
    assert.ok(!requestedVGs(boiler).includes(pressureReq), 'disabled register is no longer polled');
  } finally {
    await stop();
  }
});

test('changing settings restarts polling with the new connection data', async () => {
  const { device, boiler, stop } = await setup({}, { password: 'wrong' });
  try {
    await device._poll();
    assert.equal(device.getAvailable(), false);

    device._settings = { ...device._settings, password: 'secret' };
    await device.onSettings({ newSettings: device._settings, oldSettings: {}, changedKeys: ['password'] });
    assert.equal(device.homey.pendingTimer.ms, 1000);
    assert.equal(device._client.password, 'secret', 'client uses the new credentials');
    device._client.port = boiler.port; // configure() resets the port to 80; the fake boiler listens elsewhere
    device._client.gapMs = 0;

    await device._poll();
    assert.equal(device.getAvailable(), true);
    assert.equal(device.getCapabilityValue('measure_temperature.flow'), 56.2);
  } finally {
    await stop();
  }
});

test('deleting the device stops polling', async () => {
  const { device, stop } = await setup();
  try {
    await device.onDeleted();
    const before = device.homey.timers.length;
    await device._poll();
    assert.equal(device.homey.timers.length, before, 'no new timer after delete');
  } finally {
    await stop();
  }
});

test('pairing: connects, uses the MAC address as device id, rejects bad credentials', async () => {
  const boiler = await new FakeBoiler().start();
  try {
    const driver = new WtcDriver();
    driver.homey = new Homey.MockHomey();
    const handlers = {};
    await driver.onPair({ setHandler: (name, fn) => { handlers[name] = fn; } });

    await assert.rejects(handlers.list_devices(), /Not connected/);
    await assert.rejects(handlers.connect({ host: '' }), /Enter the IP address/);

    // The pairing code talks to port 80; point the client at the fake boiler via the host:port form is not
    // supported, so patch the client class port for this test only.
    const capi = require('../lib/capi');
    const original = capi.CapiClient.prototype.configure;
    capi.CapiClient.prototype.configure = function patched(opts) { original.call(this, { ...opts, port: boiler.port }); };
    try {
      await assert.rejects(handlers.connect({ host: '127.0.0.1', username: 'admin', password: 'nope' }), /user name or password/i);

      assert.equal(await handlers.connect({ host: 'http://127.0.0.1/', username: 'admin', password: 'secret' }), true);
      const [dev] = await handlers.list_devices();
      assert.equal(dev.data.id, '00:11:22:33:44:55');
      assert.equal(dev.name, 'Weishaupt WTC (WEM-SG)');
      assert.deepEqual(dev.settings, {
        host: '127.0.0.1', username: 'admin', password: 'secret', interval: 60, circuit1_name: '', circuit2_name: ''
      });
      assert.deepEqual(dev.capabilities, CAPS, 'second circuit detected -> all capabilities');

      // unreachable boiler -> readable message with the detail filled in
      capi.CapiClient.prototype.configure = function dead(opts) { original.call(this, { ...opts, port: 1, timeoutMs: 800 }); };
      await assert.rejects(
        handlers.connect({ host: '127.0.0.1', username: 'admin', password: 'secret' }),
        err => /Could not connect to the boiler \(.+\)/.test(err.message) && !err.message.includes('{{')
      );
      capi.CapiClient.prototype.configure = function patched(opts) { original.call(this, { ...opts, port: boiler.port }); };

      // boiler that answers with an error for circuit 2 -> circuit 2 capabilities are left out
      boiler.overrides['010201250702000200'] = '05020125070200020001';
      await handlers.connect({ host: '127.0.0.1', username: 'admin', password: 'secret' });
      const [single] = await handlers.list_devices();
      assert.deepEqual(single.capabilities, ONE_CIRCUIT_CAPS);

      // circuit 2 answers "no sensor" (0x8000) -> also treated as not present
      boiler.overrides['010201250702000200'] = '0202012507020002' + '8000';
      await handlers.connect({ host: '127.0.0.1', username: 'admin', password: 'secret' });
      assert.deepEqual((await handlers.list_devices())[0].capabilities, ONE_CIRCUIT_CAPS);
    } finally {
      capi.CapiClient.prototype.configure = original;
    }
  } finally {
    await boiler.stop();
  }
});

// -- writing ---------------------------------------------------------------------------------

test('writing is refused (and nothing is sent) while "allow changes" is off', async () => {
  const { device, boiler, stop } = await setup();
  try {
    await device._poll();
    const before = boiler.requests.length;
    await assert.rejects(device.userSets('heating_mode_set', 'comfort'), /Allow changes/);
    assert.equal(boiler.writes.length, 0);
    assert.equal(boiler.requests.length, before);
  } finally { await stop(); }
});

test('circuit mode, system mode and room temperatures: exact telegrams, confirmed by read-back', async () => {
  const { device, boiler, stop } = await setup({}, { allow_write: true });
  try {
    await device._poll();
    await device.userSets('heating_mode_set', 'comfort');
    await device.userSets('system_mode', 'standby');
    await device.userSets('target_temperature.comfort', 21.5);
    await device.userSets('heating_mode_set2', 'time_program_3');
    await device.userSets('target_temperature.reduced2', 16);

    assert.deepEqual(boiler.writes, [
      '030200253302000106',
      '030100261e00000101',
      '030200253b02000200d7',
      '030201253302000104',
      '0302012539020002 00a0'.replace(' ', '')
    ]);
    assert.equal(device.getCapabilityValue('heating_mode_set'), 'comfort');
    assert.equal(device.getCapabilityValue('system_mode'), 'standby');
    assert.equal(device.getCapabilityValue('target_temperature.comfort'), 21.5);
    assert.equal(device.getCapabilityValue('heating_mode_set2'), 'time_program_3');
    assert.equal(device.getCapabilityValue('target_temperature.reduced2'), 16);
  } finally { await stop(); }
});

test('a temperature is rounded to 0.5; invalid values never reach the boiler', async () => {
  const { device, boiler, stop } = await setup({}, { allow_write: true });
  try {
    await device.userSets('target_temperature.normal', 21.3);
    assert.deepEqual(boiler.writes, ['030200253a02000200d7']);
    for (const [cap, v] of [['target_temperature.normal', 35], ['target_temperature.normal', 2], ['heating_mode_set', 'turbo'], ['system_mode', 'comfort']]) {
      await assert.rejects(device.userSets(cap, v), /Invalid value/);
    }
    assert.equal(boiler.writes.length, 1);
  } finally { await stop(); }
});

test('the boiler refuses: error shown, no new value', async () => {
  const { device, boiler, stop } = await setup({}, { allow_write: true });
  try {
    await device._poll();
    const before = device.getCapabilityValue('system_mode');
    boiler.writeMode = 'reject';
    await assert.rejects(device.userSets('system_mode', 'summer'), /refused/);
    assert.equal(device.getCapabilityValue('system_mode'), before);
  } finally { await stop(); }
});

test('acknowledged but not applied: the value shown is what the boiler reports, and an error is raised', async () => {
  const { device, boiler, stop } = await setup({}, { allow_write: true });
  try {
    await device._poll();
    const actual = device.getCapabilityValue('heating_mode_set');
    boiler.writeMode = 'ignore';
    await assert.rejects(device.userSets('heating_mode_set', 'summer'), /did not accept/);
    assert.equal(device.getCapabilityValue('heating_mode_set'), actual);
  } finally { await stop(); }
});

test('the same setting cannot be changed twice within a minute', async () => {
  const { device, boiler, stop } = await setup({}, { allow_write: true });
  try {
    await device.userSets('heating_mode_set', 'comfort');
    await assert.rejects(device.userSets('heating_mode_set', 'normal'), /too quickly/);
    await device.userSets('system_mode', 'automatic'); // another setting is fine
    assert.equal(boiler.writes.length, 2);
  } finally { await stop(); }
});

test('a poll that started before a write cannot overwrite the new value', async () => {
  const { device, stop } = await setup({}, { allow_write: true });
  try {
    await device._poll();
    const startedAt = Date.now() - 1000;
    await device.userSets('heating_mode_set', 'comfort');
    const reg = REGISTERS.find(r => r.id === 'heating_preset');
    await device._apply([reg], [{ ok: true, bytes: Buffer.from([0x02]) }], startedAt);
    assert.equal(device.getCapabilityValue('heating_mode_set'), 'comfort');
  } finally { await stop(); }
});

test('migration: an older device gets the new capabilities, circuit 2 only when it has circuit 2', async () => {
  const OLD = ONE_CIRCUIT_CAPS.filter(c => !c.startsWith('target_temperature') && !['heating_mode_set', 'system_mode'].includes(c));
  const one = await setup({}, {}, OLD);
  try {
    assert.ok(one.device.hasCapability('heating_mode_set'));
    assert.ok(one.device.hasCapability('system_mode'));
    assert.ok(one.device.hasCapability('target_temperature.comfort'));
    assert.ok(!one.device.hasCapability('heating_mode_set2'));
    assert.ok(!one.device.hasCapability('target_temperature.comfort2'));
  } finally { await one.stop(); }

  const two = await setup({}, {}, [...OLD, ...CIRCUIT2.filter(c => c.startsWith('measure_temperature') || c === 'heating_mode2')]);
  try {
    assert.ok(two.device.hasCapability('heating_mode_set2'));
    assert.ok(two.device.hasCapability('target_temperature.reduced2'));
  } finally { await two.stop(); }
});

test('the settings registers are not read while "allow changes" is off, and are read when it is on', async () => {
  const SETTINGS_OX = ['2533', '261e', '253b', '253a', '2539', '2538'];
  const off = await setup();
  try {
    await off.device._poll();
    const asked = requestedVGs(off.boiler).filter(vg => SETTINGS_OX.includes(vg.slice(6, 10)));
    assert.deepEqual(asked, [], 'no settings telegram while switched off');
  } finally { await off.stop(); }

  const on = await setup({}, { allow_write: true });
  try {
    await on.device._poll();
    const asked = requestedVGs(on.boiler).filter(vg => SETTINGS_OX.includes(vg.slice(6, 10)));
    assert.equal(asked.length, REGISTERS.filter(r => r.write).length, 'every settings register is read once');
    assert.equal(on.device.getCapabilityValue('system_mode'), 'automatic');
  } finally { await on.stop(); }
});

test('a stuck boiler that keeps repeating an old answer: no values change, polling backs off, writes are refused', async () => {
  const { device, boiler, stop } = await setup({}, { allow_write: true });
  try {
    await device._poll();
    const before = device.getCapabilityValue('measure_temperature.flow2');
    const reg = REGISTERS.find(r => r.id === 'flow_temp_2');
    boiler.stale = '02020125070200020161'; // the same answer for every request
    device._registerState.clear(); // make every register due again
    await device._poll();
    assert.equal(device._failures, 1, 'counted as a failed poll');
    assert.equal(device.getCapabilityValue('measure_temperature.flow2'), before, 'the stale answer is not shown');
    assert.ok(reg);
    const writesBefore = boiler.writes.length;
    await assert.rejects(device.userSets('system_mode', 'standby'), /reach|unreachable|connect/i);
    assert.equal(boiler.writes.length, writesBefore, 'nothing is written to a stuck boiler');
  } finally { await stop(); }
});

test('flow trigger fires only when the outdoor temperature changes', async () => {
  const { device, stop } = await setup();
  try {
    const fired = [];
    device.homey.flow.getDeviceTriggerCard = id => ({ trigger: async (d, tokens) => { fired.push({ id, tokens }); } });
    await device._setCaps({ 'measure_temperature.outdoor': 8.8 });
    await device._setCaps({ 'measure_temperature.outdoor': 8.8 });
    await device._setCaps({ 'measure_temperature.outdoor': 8.3 });
    assert.deepEqual(fired, [
      { id: 'outdoor_temperature_changed', tokens: { temperature: 8.8 } },
      { id: 'outdoor_temperature_changed', tokens: { temperature: 8.3 } }
    ]);
  } finally { await stop(); }
});

test('flow trigger fires when the burner starts, not when it stops or at the first reading', async () => {
  const { device, stop } = await setup();
  try {
    const fired = [];
    device.homey.flow.getDeviceTriggerCard = id => ({ trigger: async () => { fired.push(id); } });
    await device._setCaps({ burner_active: true });   // first value: unknown before -> no trigger
    await device._setCaps({ burner_active: false });
    await device._setCaps({ burner_active: true });
    await device._setCaps({ burner_active: true });
    assert.deepEqual(fired, ['burner_started']);
  } finally { await stop(); }
});

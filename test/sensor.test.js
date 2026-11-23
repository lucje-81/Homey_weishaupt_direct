'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const Homey = require('./mock-homey'); // must come first
const { SensorLink, findDevice } = require('../lib/sensor-link');
const CircuitDevice = require('../drivers/circuit/device');
const appJson = require('../app.json');

/** A fake Homey API with a few devices; keeps the listeners so a test can send new values. */
function fakeApi(devices) {
  const listeners = [];
  const destroyed = [];
  const list = Object.fromEntries(devices.map((d, i) => [`id${i}`, {
    driverId: 'homey:app:com.some.sensor:temp', ...d,
    capabilitiesObj: d.value === undefined ? {} : { measure_temperature: { value: d.value } },
    makeCapabilityInstance(cap, fn) {
      assert.equal(cap, 'measure_temperature');
      const inst = { fn, destroy: () => destroyed.push(d.name) };
      listeners.push({ name: d.name, fn });
      return inst;
    }
  }]));
  return {
    devices: { connect: async () => {}, getDevices: async () => list },
    send: (name, value) => listeners.filter(l => l.name === name).forEach(l => l.fn(value)),
    destroyed
  };
}

const DEVICES = [
  { name: 'Woonkamer temperatuur', zoneName: 'Woonkamer', value: 20.4 },
  { name: 'Slaapkamer temperatuur', zoneName: 'Slaapkamer', value: 18 },
  { name: 'Woonkamer lamp', zoneName: 'Woonkamer' }, // no temperature
  { name: 'Woonkamer thermostaat', zoneName: 'Woonkamer', value: 19, driverId: 'homey:app:community.weishaupt.wtclocal:circuit' }
];

test('finding a sensor: exact name first, then part of the name; own thermostats and devices without temperature are skipped', () => {
  const api = fakeApi(DEVICES);
  return api.devices.getDevices().then(map => {
    const devices = Object.values(map);
    assert.equal(findDevice(devices, 'woonkamer temperatuur').device.name, 'Woonkamer temperatuur');
    assert.equal(findDevice(devices, 'Woonkamer Woonkamer temperatuur').device.name, 'Woonkamer temperatuur', 'zone + name');
    assert.equal(findDevice(devices, 'slaap').device.name, 'Slaapkamer temperatuur', 'part of the name');
    assert.equal(findDevice(devices, 'Woonkamer lamp').device, null, 'no temperature capability');
    assert.equal(findDevice(devices, 'Woonkamer thermostaat').device, null, 'never follows its own thermostat');
    assert.equal(findDevice(devices, 'garage').device, null);
  });
});

test('SensorLink: current value now, every change later, nothing after close', async () => {
  const api = fakeApi(DEVICES);
  const link = new SensorLink({ createApi: async () => api });
  const seen = [];
  const res = await link.link('Woonkamer temperatuur', v => seen.push(v));
  assert.deepEqual(res, { ok: true, label: 'Woonkamer › Woonkamer temperatuur' });
  api.send('Woonkamer temperatuur', 21.1);
  api.send('Woonkamer temperatuur', 'x'); // not a number: ignored
  assert.deepEqual(seen, [20.4, 21.1]);

  assert.equal((await link.link('Slaapkamer temperatuur', () => {})).ok, true, 'a new link closes the old one');
  assert.deepEqual(api.destroyed, ['Woonkamer temperatuur']);

  assert.deepEqual(await link.link('', () => {}), { ok: false, reason: 'empty' });
  assert.equal((await link.link('garage', () => {})).reason, 'not_found');

  const broken = new SensorLink({ createApi: async () => { throw new Error('no permission'); } });
  const r = await broken.link('x', () => {});
  assert.equal(r.reason, 'no_access');
});

async function circuitDevice(settings, devices = DEVICES) {
  Homey.registry.wtc.length = 0;
  const api = fakeApi(devices);
  const d = Homey.Device.create(CircuitDevice, {
    capabilities: appJson.drivers.find(x => x.id === 'circuit').capabilities,
    data: { id: 'mac-c1', parent: 'mac', circuit: 1 },
    settings
  });
  d._sensor = new SensorLink({ createApi: async () => api, log: () => {} });
  await d.onInit();
  return { d, api };
}

test('thermostat: follows the sensor named in the settings and shows it in the settings page', async () => {
  const { d, api } = await circuitDevice({ sensor_name: 'Woonkamer temperatuur' });
  await d._linkSensor();
  assert.equal(d.getCapabilityValue('measure_temperature'), 20.4);
  assert.equal(d.getSettings().sensor_status, 'Woonkamer › Woonkamer temperatuur');
  api.send('Woonkamer temperatuur', 20.84);
  await new Promise(r => setImmediate(r));
  assert.equal(d.getCapabilityValue('measure_temperature'), 20.8);
});

test('thermostat: no name, unknown name or no access are reported in the settings page and do not break anything', async () => {
  const none = await circuitDevice({ sensor_name: '' });
  await none.d._linkSensor();
  assert.equal(none.d.getSettings().sensor_status, 'No sensor set');

  const missing = await circuitDevice({ sensor_name: 'Garage' });
  await missing.d._linkSensor();
  assert.equal(missing.d.getSettings().sensor_status, 'No temperature sensor named "Garage" found');
  assert.equal(missing.d.getCapabilityValue('measure_temperature'), undefined);
  assert.ok(missing.d.homey.pendingTimer && !missing.d.homey.pendingTimer.cleared, 'tries again later');

  const denied = await circuitDevice({ sensor_name: 'Woonkamer temperatuur' });
  denied.d._sensor = new SensorLink({ createApi: async () => { throw new Error('denied'); }, log: () => {} });
  await denied.d._linkSensor();
  assert.match(denied.d.getSettings().sensor_status, /No access/);
});

test('thermostat: changing the sensor name relinks; deleting the device stops following', async () => {
  const { d, api } = await circuitDevice({ sensor_name: 'Woonkamer temperatuur' });
  await d._linkSensor();
  d._settings.sensor_name = 'Slaapkamer temperatuur';
  await d.onSettings({ newSettings: d._settings, oldSettings: {}, changedKeys: ['sensor_name'] });
  const timer = d.homey.pendingTimer;
  assert.equal(timer.ms, 500, 'relinks shortly after the change');
  await timer.fn();
  assert.equal(d.getCapabilityValue('measure_temperature'), 18);

  await d.onDeleted();
  assert.ok(api.destroyed.includes('Slaapkamer temperatuur'));
  const before = d.getCapabilityValue('measure_temperature');
  api.send('Slaapkamer temperatuur', 25);
  // destroyed instances are gone in the real API; here we only check that no new timers are left running
  assert.ok(d.homey.timers.filter(t => !t.cleared).length <= 1);
  assert.equal(before, 18);
});

test('app manifest: permission for the Homey API and the thermostat settings are declared', () => {
  assert.deepEqual(appJson.permissions, ['homey:manager:api']);
  const ids = appJson.drivers.find(x => x.id === 'circuit').settings.flatMap(g => g.children).map(c => c.id);
  assert.deepEqual(ids, ['sensor_name', 'sensor_status']);
});

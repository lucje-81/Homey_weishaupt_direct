'use strict';

/**
 * Follows the temperature of another Homey device (a room sensor), looked up by its name.
 * Uses the Homey API (permission homey:manager:api). `createApi` is injectable for tests.
 */

const OWN_APP = 'community.weishaupt.wtclocal';
const CAPABILITY = 'measure_temperature';
const apis = new WeakMap(); // homey -> Promise<HomeyAPI>, shared by all thermostat devices

function defaultCreateApi(homey) {
  if (!apis.has(homey)) {
    const { HomeyAPI } = require('homey-api'); // loaded here so tests do not need it
    apis.set(homey, HomeyAPI.createAppAPI({ homey }));
  }
  return apis.get(homey);
}

const norm = text => String(text || '').trim().toLowerCase();

/** exact name first (also "zone name"), then names that contain the text */
function findDevice(devices, wanted) {
  const w = norm(wanted);
  const candidates = devices.filter(d => d && d.capabilitiesObj && d.capabilitiesObj[CAPABILITY]
    && !String(d.driverId || d.driverUri || '').includes(OWN_APP));
  const exact = candidates.filter(d => norm(d.name) === w || norm(`${d.zoneName || ''} ${d.name}`) === w);
  if (exact.length > 0) return { device: exact[0], ambiguous: exact.length > 1 };
  const partial = candidates.filter(d => norm(d.name).includes(w));
  return { device: partial[0] || null, ambiguous: partial.length > 1 };
}

class SensorLink {
  constructor({ homey, createApi, log }) {
    this._createApi = createApi || (() => defaultCreateApi(homey));
    this._log = log || (() => {});
    this._instance = null;
  }

  /**
   * Start following the sensor called `name`. Calls onValue(number) now and after every change.
   * Resolves { ok: true, label } or { ok: false, reason: 'empty' | 'not_found' | 'no_access', detail }.
   */
  async link(name, onValue) {
    this.close();
    if (!norm(name)) return { ok: false, reason: 'empty' };

    let devices;
    let api;
    try {
      api = await this._createApi();
      if (api.devices && typeof api.devices.connect === 'function') await api.devices.connect();
      devices = Object.values(await api.devices.getDevices());
    } catch (err) {
      this._log('Sensor link: no access to the Homey API', err.message);
      return { ok: false, reason: 'no_access', detail: err.message };
    }

    const { device, ambiguous } = findDevice(devices, name);
    if (!device) return { ok: false, reason: 'not_found' };
    if (ambiguous) this._log(`Sensor link: several devices match "${name}", using ${device.name}`);

    const current = device.capabilitiesObj[CAPABILITY].value;
    if (typeof current === 'number') onValue(current);
    this._instance = device.makeCapabilityInstance(CAPABILITY, value => {
      if (typeof value === 'number') onValue(value);
    });
    return { ok: true, label: device.zoneName ? `${device.zoneName} › ${device.name}` : device.name };
  }

  close() {
    if (this._instance && typeof this._instance.destroy === 'function') {
      try { this._instance.destroy(); } catch (err) { /* already gone */ }
    }
    this._instance = null;
  }
}

module.exports = { SensorLink, findDevice };

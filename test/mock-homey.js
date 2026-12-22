'use strict';

/**
 * Tiny stand-in for the `homey` module so the device/driver code can be unit tested
 * without a Homey. Only what the app uses is implemented.
 * Must be required BEFORE the device/driver modules.
 */

const Module = require('module');
const en = require('../locales/en.json');

const lookup = (key) => key.split('.').reduce((o, k) => (o && o[k] !== undefined ? o[k] : undefined), en);

const registry = { wtc: [], circuit: [] }; // devices per driver, like Homey's driver.getDevices()
const flowListeners = {};

class MockHomey {
  constructor() {
    this.timers = [];
    this.drivers = { getDriver: id => ({ getDevices: () => registry[id] || [] }) };
    this.triggered = [];
    this.flow = { getDeviceTriggerCard: id => ({ trigger: async (dev, tokens) => { this.triggered.push({ id, tokens }); } }), getActionCard: id => ({ registerRunListener: fn => { flowListeners[id] = fn; } }) };
  }

  // Like the real Homey (seen on a Homey Pro): __() does NOT fill {{tokens}}; the app must do that itself.
  __(key) {
    const v = lookup(key);
    return typeof v === 'string' ? v : key;
  }

  setTimeout(fn, ms) {
    const timer = { fn, ms, cleared: false };
    this.timers.push(timer);
    return timer;
  }

  clearTimeout(timer) {
    if (timer) timer.cleared = true;
  }

  get pendingTimer() {
    const live = this.timers.filter(t => !t.cleared);
    return live[live.length - 1];
  }
}

class Device {
  /** test helper: stands in for the Homey runtime wiring up a device */
  static create(DeviceClass, { settings, capabilities, data }) {
    const d = new DeviceClass();
    d.homey = new MockHomey();
    d._settings = { ...settings };
    d._data = data || { id: 'test-boiler' };
    d._caps = new Map(capabilities.map(c => [c, undefined]));
    d._options = new Map();
    d._listeners = new Map();
    d._available = true;
    d._unavailableMessage = null;
    d.logs = [];
    return d;
  }

  log(...a) { (this.logs || []).push(a.join(' ')); }
  error(...a) { (this.logs || []).push(`ERROR ${a.join(' ')}`); }
  getName() { return 'Test boiler'; }
  getSettings() { return this._settings; }
  async setSettings(o) { Object.assign(this._settings, o); }
  getData() { return this._data; }
  hasCapability(c) { return this._caps.has(c); }
  getCapabilities() { return Array.from(this._caps.keys()); }
  async setCapabilityValue(c, v) {
    if (!this._caps.has(c)) throw new Error(`no capability ${c}`);
    this._caps.set(c, v);
  }
  getCapabilityValue(c) { return this._caps.get(c); }
  async setCapabilityOptions(c, o) {
    if (!this._caps.has(c)) throw new Error(`no capability ${c}`);
    this._options.set(c, o);
  }
  getCapabilityOptions(c) { return this._options.get(c); }
  getStoreValue(k) { return this._store ? this._store.get(k) : undefined; }
  async setStoreValue(k, v) { (this._store = this._store || new Map()).set(k, v); }
  async addCapability(c) { this._caps.set(c, undefined); }
  async removeCapability(c) { this._caps.delete(c); }
  registerCapabilityListener(c, fn) { this._listeners.set(c, fn); }
  /** simulate the user changing a value in Homey */
  async userSets(c, v) { return this._listeners.get(c)(v); }
  getAvailable() { return this._available; }
  async setAvailable() { this._available = true; this._unavailableMessage = null; }
  async setUnavailable(msg) { this._available = false; this._unavailableMessage = msg; }
}

class Driver {
  log() {}
  error() {}
}

class App {
  log() {}
}

const mock = { Device, Driver, App, MockHomey, registry, flowListeners };

const originalLoad = Module._load;
Module._load = function patched(request, ...rest) {
  if (request === 'homey') return mock;
  return originalLoad.call(this, request, ...rest);
};

module.exports = mock;

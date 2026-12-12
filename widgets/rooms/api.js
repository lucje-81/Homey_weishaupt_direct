'use strict';

function boilers(homey) {
  return homey.drivers.getDriver('wtc').getDevices();
}

function findBoiler(homey, id) {
  const device = boilers(homey).find(d => d.getData().id === id);
  if (!device) throw new Error('Boiler not found');
  return device;
}

module.exports = {
  /** All boilers with their circuits: measured temperature, humidity and the three room temperatures. */
  async getState({ homey }) {
    return boilers(homey).map(device => device.getWidgetState());
  },

  /** Body: { id, circuit: 1|2, preset: 'comfort'|'normal'|'reduced', value: number } */
  async setPreset({ homey, body }) {
    const { id, circuit, preset, value } = body || {};
    const device = findBoiler(homey, id);
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error('Invalid temperature');
    await device.setPresetTemperature(Number(circuit), preset, n);
    return device.getWidgetState();
  },

  /** Body: { id, preset: 'normal'|'reduced', value: number } */
  async setDhw({ homey, body }) {
    const { id, preset, value } = body || {};
    const device = findBoiler(homey, id);
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error('Invalid temperature');
    await device.setDhwTemperature(preset, n);
    return device.getWidgetState();
  },

  /** Body: { id } */
  async startDhwPush({ homey, body }) {
    const device = findBoiler(homey, (body || {}).id);
    await device.startDhwPush();
    return device.getWidgetState();
  },

  /** Body: { id, circuit: 1|2, mode: 'standby'|'time_program_1'|...|'comfort'|'normal'|'reduced' } */
  async setMode({ homey, body }) {
    const { id, circuit, mode } = body || {};
    const device = findBoiler(homey, id);
    if (![1, 2].includes(Number(circuit))) throw new Error('Invalid circuit');
    await device.setCircuitMode(Number(circuit), String(mode));
    return device.getWidgetState();
  }
};

'use strict';

function boilers(homey) {
  return homey.drivers.getDriver('wtc').getDevices();
}

module.exports = {
  /** All boilers with their circuits: measured temperature, humidity and the three room temperatures. */
  async getState({ homey }) {
    return boilers(homey).map(device => device.getWidgetState());
  },

  /** Body: { id, circuit: 1|2, preset: 'comfort'|'normal'|'reduced', value: number } */
  async setPreset({ homey, body }) {
    const { id, circuit, preset, value } = body || {};
    const device = boilers(homey).find(d => d.getData().id === id);
    if (!device) throw new Error('Boiler not found');
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error('Invalid temperature');
    await device.setPresetTemperature(Number(circuit), preset, n);
    return device.getWidgetState();
  }
};

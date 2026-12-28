'use strict';

const Homey = require('homey');
const { SensorLink } = require('../../lib/sensor-link');
const { translate } = require('../../lib/i18n');

const RELINK_EVERY_MS = 10 * 60 * 1000; // the sensor may not exist yet, or was renamed

class CircuitDevice extends Homey.Device {
  async onInit() {
    const { circuit } = this.getData();
    this._index = circuit;
    this._stopped = false;
    this._linked = false;
    this._sensor = this._sensor || new SensorLink({ homey: this.homey, log: (...a) => this.log(...a) });

    this.registerCapabilityListener('target_temperature', value => this._boiler().setRoomTemperature(this._index, value));
    this.registerCapabilityListener('heating_mode_set', value => this._boiler().setCircuitMode(this._index, value));

    // the boiler device may not be ready yet; it also pushes its values after every poll
    this.homey.setTimeout(() => this.refreshFromMain(), 5000);
    this.refreshFromMain();

    this._relinkTimer = this.homey.setTimeout(() => this._linkSensor(), 10000);
  }

  async onSettings({ changedKeys }) {
    if (changedKeys && changedKeys.includes('sensor_name')) {
      this.homey.clearTimeout(this._relinkTimer);
      this._relinkTimer = this.homey.setTimeout(() => this._linkSensor(), 500);
    }
  }

  async onDeleted() { this._stop(); }

  async onUninit() { this._stop(); }

  _stop() {
    this._stopped = true;
    this.homey.clearTimeout(this._relinkTimer);
    this._sensor.close();
  }

  _t(key, tokens) {
    return translate(this.homey, key, tokens);
  }

  /** Follow the Homey sensor whose name is in the settings; shows the result in the settings page. */
  async _linkSensor() {
    if (this._stopped) return;
    const name = String(this.getSettings().sensor_name || '').trim();
    let status;
    this._linked = false;
    try {
      const result = await this._sensor.link(name, value => this.setMeasuredTemperature(value).catch(this.error));
      this._linked = result.ok;
      if (result.ok) status = result.label;
      else if (result.reason === 'empty') status = this._t('sensor.not_set');
      else if (result.reason === 'not_found') status = this._t('sensor.not_found', { name });
      else status = this._t('sensor.no_access');
    } catch (err) {
      this.error('Sensor link failed', err.message);
      status = this._t('sensor.no_access');
    }
    await this.setSettings({ sensor_status: status }).catch(this.error);

    // nothing found (yet): try again later, but only when a name is set
    if (!this._linked && name && !this._stopped) {
      this._relinkTimer = this.homey.setTimeout(() => this._linkSensor(), RELINK_EVERY_MS);
    }
  }

  _boiler() {
    const { parent } = this.getData();
    const boiler = this.homey.drivers.getDriver('wtc').getDevices().find(d => d.getData().id === parent);
    if (!boiler) throw new Error('The boiler device of this circuit was not found');
    return boiler;
  }

  /** Copy what the boiler device knows about this circuit. */
  refreshFromMain() {
    let view;
    try {
      view = this._boiler().getCircuitView(this._index);
    } catch (err) {
      this.setUnavailable(err.message).catch(this.error);
      return;
    }
    if (!view.available) return;
    if (!this.getAvailable()) this.setAvailable().catch(this.error);
    if (typeof view.setpoint === 'number') this.setCapabilityValue('target_temperature', view.setpoint).catch(this.error);
    if (view.mode) this.setCapabilityValue('heating_mode_set', view.mode).catch(this.error);
    // the room temperature measured by the boiler's room device; a linked Homey sensor takes priority
    // humidity only exists when the room device has a sensor: the capability is added the first time a value arrives
    if (typeof view.humidity === 'number') this._showHumidity(view.humidity).catch(this.error);
    if (!this._linked && typeof view.room === 'number') this.setCapabilityValue('measure_temperature', view.room).catch(this.error);
  }

  async _showHumidity(value) {
    if (!this.hasCapability('measure_humidity')) await this.addCapability('measure_humidity');
    await this.setCapabilityValue('measure_humidity', value);
  }

  /** The measured room temperature from a Homey sensor (flow action or linked sensor); overrides the boiler's own value. */
  /**
   * Flow: set the room set point (of the preset that is active now) to a number, tags allowed.
   * Rounded to 0.5 and kept within 5..30; the same value as now is not written again.
   */
  async setSetpoint(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error('Invalid temperature');
    const v = Math.round(Math.min(30, Math.max(5, n)) * 2) / 2;
    if (this.getCapabilityValue('target_temperature') === v) return true;
    await this._boiler().setRoomTemperature(this._index, v);
    return true;
  }

  /** Flow: set the operating mode; nothing is written when the circuit already has that mode. */
  async setMode(mode) {
    const MODES = ['standby', 'time_program_1', 'time_program_2', 'time_program_3', 'summer', 'comfort', 'normal', 'reduced'];
    if (!MODES.includes(mode)) throw new Error('Invalid mode');
    if (this.getCapabilityValue('heating_mode_set') === mode) return true;
    await this._boiler().setCircuitMode(this._index, mode);
    return true;
  }

  async setMeasuredTemperature(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < -30 || n > 60) throw new Error('Invalid temperature');
    await this.setCapabilityValue('measure_temperature', Math.round(n * 10) / 10);
    return true;
  }
}

module.exports = CircuitDevice;

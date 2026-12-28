'use strict';

const Homey = require('homey');
const { CapiClient } = require('../../lib/capi');
const { REGISTERS, CIRCUIT2_CAPABILITIES, WRITABLE, CAPABILITY_ORDER, CAPABILITY_LAYOUT_VERSION, TARGET_TEMPERATURE_OPTIONS, DHW_TARGET_OPTIONS, DHW_PUSH, DHW_PUSH_MIN_GAP_MS, PRESET_BY_STATUS, PRESET_BY_MODE, toU } = require('../../lib/registers');
const { translate } = require('../../lib/i18n');
const manifest = require('../../app.json');

const DRIVER_CAPABILITIES = manifest.drivers.find(d => d.id === 'wtc').capabilities;
const MIN_WRITE_GAP_MS = 60000; // per capability: the boiler documents >= 60 s between changes and stores them in limited-cycle memory

const MIN_INTERVAL_S = 30;
const DEFAULT_INTERVAL_S = 60;
const SLOW_MIN_S = 600;
const MAX_BACKOFF_S = 600;
const UNAVAILABLE_AFTER_FAILURES = 3;
const DISABLE_REGISTER_AFTER_ERRORS = 3;

class WtcDevice extends Homey.Device {
  async onInit() {
    this._registerState = new Map(); // register id -> { lastRead, errors, disabled }
    this._failures = 0;
    this._polling = false;
    this._timer = null;
    this._stopped = false;
    this._lastWriteAt = new Map(); // capability -> timestamp of the last accepted write
    this._raw = new Map(); // register id -> raw value of registers that other code needs as a number

    this._client = new CapiClient({ ...this._connectionFrom(this.getSettings()), log: (...a) => this.log(...a) });
    this.log('WTC device initialised', this.getName());

    await this._ensureCapabilities();
    await this._applyTitles(this.getSettings());
    this._registerWriteListeners();

    this._schedule(2);
  }

  async onSettings({ newSettings }) {
    await this._applyTitles(newSettings);
    this._client.configure({ ...this._connectionFrom(newSettings), log: (...a) => this.log(...a) });
    this._failures = 0;
    this._registerState.clear();
    this._schedule(1); // poll again shortly; getSettings() returns the new values by then
  }

  async onDeleted() {
    this._stop();
  }

  async onUninit() {
    this._stop();
  }

  // -- helpers ---------------------------------------------------------------------------------

  _connectionFrom(settings) {
    return { host: settings.host, username: settings.username, password: settings.password };
  }

  _intervalS(settings = this.getSettings()) {
    const n = Number(settings.interval);
    return Number.isFinite(n) ? Math.max(MIN_INTERVAL_S, n) : DEFAULT_INTERVAL_S;
  }

  _groupIntervalS(group, settings) {
    const base = this._intervalS(settings);
    if (group === 'fast') return base;
    if (group === 'medium') return base * 2;
    return Math.max(SLOW_MIN_S, base * 10);
  }

  /** Titles of the heating-circuit capabilities contain the circuit names chosen in the settings. */
  async _applyTitles(settings) {
    const name1 = String(settings.circuit1_name || '').trim() || this._t('circuit.default1');
    const name2 = String(settings.circuit2_name || '').trim() || this._t('circuit.default2');
    const titles = [
      ['measure_temperature.flow', 'titles.flow', name1],
      ['measure_temperature.flow_target', 'titles.flow_target', name1],
      ['heating_mode', 'titles.mode', name1],
      ['heating_mode_set', 'titles.mode_set', name1],
      ['heating_status', 'titles.status', name1],
      ['measure_temperature.setpoint', 'titles.setpoint', name1],
      ['measure_temperature.room', 'titles.room', name1],
      ['measure_humidity.room', 'titles.humidity', name1],
      ['measure_temperature.comfort', 'titles.measured_comfort', name1],
      ['measure_temperature.normal', 'titles.measured_normal', name1],
      ['measure_temperature.reduced', 'titles.measured_reduced', name1],
      ['measure_temperature.dhw_actual', 'titles.dhw_actual', ''],
      ['target_temperature.dhw', 'titles.dhw_normal', ''],
      ['target_temperature.dhw_reduced', 'titles.dhw_reduced', ''],
      ['button.dhw_push', 'titles.dhw_push', ''],
      ['target_temperature.comfort', 'titles.room_comfort', name1],
      ['target_temperature.normal', 'titles.room_normal', name1],
      ['target_temperature.reduced', 'titles.room_reduced', name1],
      ['measure_temperature.flow2', 'titles.flow', name2],
      ['measure_temperature.flow_target2', 'titles.flow_target', name2],
      ['heating_mode2', 'titles.mode', name2],
      ['heating_mode_set2', 'titles.mode_set', name2],
      ['heating_status2', 'titles.status', name2],
      ['measure_temperature.setpoint2', 'titles.setpoint', name2],
      ['measure_temperature.room2', 'titles.room', name2],
      ['measure_humidity.room2', 'titles.humidity', name2],
      ['measure_temperature.comfort2', 'titles.measured_comfort', name2],
      ['measure_temperature.normal2', 'titles.measured_normal', name2],
      ['measure_temperature.reduced2', 'titles.measured_reduced', name2],
      ['target_temperature.comfort2', 'titles.room_comfort', name2],
      ['target_temperature.normal2', 'titles.room_normal', name2],
      ['target_temperature.reduced2', 'titles.room_reduced', name2]
    ];
    for (const [capability, key, circuit] of titles) {
      if (!this.hasCapability(capability)) continue;
      try {
        // Only the title (plus the limits for temperatures) is passed: getCapabilityOptions() of a custom
        // capability also returns definition fields that Homey rejects as options ("Invalid Capability").
        const options = { title: this._t(key, { circuit }) };
        if (capability.startsWith('target_temperature.')) {
          // the dial (one room temperature at a time, chosen in the drop-down); explicit, so that an earlier 'slider' is undone
          Object.assign(options, capability.startsWith('target_temperature.dhw') ? DHW_TARGET_OPTIONS : TARGET_TEMPERATURE_OPTIONS, { uiComponent: 'thermostat' });
          try {
            await this.setCapabilityOptions(capability, options);
          } catch (err) {
            delete options.uiComponent; // Homey refused it: keep the old look, but keep the limits and the title
            await this.setCapabilityOptions(capability, options);
          }
        } else {
          await this.setCapabilityOptions(capability, options);
        }
      } catch (err) {
        this.error(`Could not set title of ${capability}`, err.message);
      }
    }
  }

  /** Devices paired with an older version get the capabilities that were added later (circuit 2 only if present). */
  async _ensureCapabilities() {
    const hasCircuit2 = this.hasCapability('measure_temperature.flow2');
    await this._applyCapabilityOrder(hasCircuit2);
    for (const capability of DRIVER_CAPABILITIES) {
      if (this.hasCapability(capability)) continue;
      if (CIRCUIT2_CAPABILITIES.includes(capability) && !hasCircuit2) continue;
      try {
        await this.addCapability(capability);
        this.log(`Added capability ${capability}`);
      } catch (err) {
        this.error(`Could not add capability ${capability}`, err.message);
      }
    }
  }

  /**
   * Homey keeps capabilities in the order in which they were added and has no way to move one. Once per layout
   * version the capabilities of this app are therefore removed and added again in the wanted order. Values
   * (and Insights history) of these capabilities start again; the next poll fills them.
   */
  async _applyCapabilityOrder(hasCircuit2) {
    if (this.getStoreValue('capabilityLayout') === CAPABILITY_LAYOUT_VERSION) return;
    const wanted = CAPABILITY_ORDER.filter(c => hasCircuit2 || !CIRCUIT2_CAPABILITIES.includes(c));
    const mine = this.getCapabilities().filter(c => CAPABILITY_ORDER.includes(c));
    const inOrder = mine.length === wanted.length && mine.every((c, i) => c === wanted[i]);
    if (!inOrder && mine.length > 0) {
      this.log('Putting the capabilities in the new order');
      try {
        for (const c of mine) await this.removeCapability(c);
        for (const c of wanted) await this.addCapability(c);
      } catch (err) {
        this.error('Could not re-order the capabilities', err.message);
        return; // the missing ones are added by _ensureCapabilities; the order is tried again at the next start
      }
    }
    await this.setStoreValue('capabilityLayout', CAPABILITY_LAYOUT_VERSION);
  }

  _registerWriteListeners() {
    if (this.hasCapability('button.dhw_push')) this.registerCapabilityListener('button.dhw_push', () => this.startDhwPush());
    for (const capability of Object.keys(WRITABLE)) {
      if (!this.hasCapability(capability)) continue;
      this.registerCapabilityListener(capability, value => this._write(capability, value));
    }
  }

  /**
   * Change a setting on the boiler: validate -> write -> read back -> only then show the new value.
   * Throws (so Homey shows an error and keeps the old value) when anything is not as expected.
   */
  async _write(capability, value) {
    const reg = WRITABLE[capability];
    if (!reg) throw new Error(this._t('errors.write_invalid'));
    if (!this.getSettings().allow_write) throw new Error(this._t('errors.write_disabled'));

    let raw;
    try {
      raw = reg.write.encode(value);
    } catch (err) {
      throw new Error(this._t('errors.write_invalid'));
    }

    if (this._failures > 0 || !this.getAvailable()) throw new Error(this._t('errors.unreachable'));

    const now = Date.now();
    if (now - (this._lastWriteAt.get(capability) || 0) < MIN_WRITE_GAP_MS) {
      throw new Error(this._t('errors.write_too_fast'));
    }
    this._lastWriteAt.set(capability, now);
    this.log(`Write ${capability} = ${value} (raw ${raw})`);

    let result;
    try {
      result = await this._client.write(reg, raw);
    } catch (err) {
      this.error('Write failed', err.message);
      throw new Error(this._t(err.code === 'AUTH' ? 'errors.auth' : 'errors.unreachable'));
    }
    if (!result.ok) {
      this.error(`Boiler refused the write: ${result.error} ${result.detail || ''}`);
      throw new Error(this._t('errors.write_rejected'));
    }

    // The boiler must now report the new value; the app shows what the boiler reports.
    let back;
    try {
      [back] = await this._client.read([reg]);
    } catch (err) {
      throw new Error(this._t('errors.unreachable'));
    }
    const confirmed = back && back.ok && toRaw(back.bytes) === raw;
    if (back && back.ok) await this._setCaps(reg.toCapabilities(back.bytes, this._t.bind(this)));
    if (!confirmed) {
      this.error(`Write not confirmed: expected ${raw}, boiler reports ${back && back.ok ? toRaw(back.bytes) : back && back.error}`);
      throw new Error(this._t('errors.write_not_confirmed'));
    }
    this.log(`Write confirmed: ${capability} = ${value}`);
    return true;
  }

  // -- thermostat devices (one per heating circuit) ---------------------------------------------

  circuitName(index) {
    const settings = this.getSettings();
    const name = String(settings[`circuit${index}_name`] || '').trim();
    return name || this._t(`circuit.default${index}`);
  }

  hasCircuit(index) {
    return index === 1 || this.hasCapability('measure_temperature.flow2');
  }

  /** What a thermostat device of circuit `index` should show. */
  getCircuitView(index) {
    const suffix = index === 2 ? '2' : '';
    return {
      setpoint: this.getCapabilityValue(`measure_temperature.setpoint${suffix}`),
      room: this.getCapabilityValue(`measure_temperature.room${suffix}`),
      humidity: this.getCapabilityValue(`measure_humidity.room${suffix}`),
      mode: this.getCapabilityValue(`heating_mode_set${suffix}`),
      available: this.getAvailable()
    };
  }

  _notifyCircuits() {
    let devices = [];
    try {
      devices = this.homey.drivers.getDriver('circuit').getDevices();
    } catch (err) {
      return; // the circuit driver is not available (yet)
    }
    for (const device of devices) {
      try {
        device.refreshFromMain();
      } catch (err) {
        this.error('Could not refresh thermostat device', err.message);
      }
    }
  }

  /**
   * Which of comfort / normal / reduced the controller applies now: from the status; when that has no value
   * from the actual mode; otherwise from the one preset that equals the current room set point.
   */
  _activePreset(index) {
    const suffix = index === 2 ? '2' : '';
    // a fixed mode (comfort / normal / reduced chosen by hand) always uses that room temperature, also while the
    // status says something else, such as the heating limit when the room is already warm enough
    const fixed = this.getCapabilityValue(`heating_mode_set${suffix}`);
    if (['comfort', 'normal', 'reduced'].includes(fixed)) return fixed;
    const status = this._raw.get(index === 2 ? 'heating_status_2' : 'heating_status');
    // a real status that is not comfort/normal/reduced (frost protection, summer ...) means: nothing to change
    if (status !== undefined && status !== null && status !== 255) return PRESET_BY_STATUS[status] || null;
    const byMode = PRESET_BY_MODE[this._raw.get(index === 2 ? 'heating_mode_2' : 'heating_mode')];
    if (byMode) return byMode;
    return this._presetBySetpoint(index);
  }

  /** The one of comfort / normal / reduced that equals the room set point in effect; null when none or several. */
  _presetBySetpoint(index) {
    const suffix = index === 2 ? '2' : '';
    const setpoint = this.getCapabilityValue(`measure_temperature.setpoint${suffix}`);
    const same = ['comfort', 'normal', 'reduced']
      .filter(p => this.getCapabilityValue(`target_temperature.${p}${suffix}`) === setpoint);
    return typeof setpoint === 'number' && same.length === 1 ? same[0] : null;
  }

  /**
   * The thermostat slider of a circuit changes the room temperature that the controller applies right now:
   * comfort, normal or reduced, as reported by "Status Heizkreis".
   */
  async setRoomTemperature(index, value) {
    const suffix = index === 2 ? '2' : '';
    const preset = this._activePreset(index);
    if (!preset) throw new Error(this._t('errors.no_active_preset'));
    await this._write(`target_temperature.${preset}${suffix}`, value);

    // the controller needs a moment to apply the new value; show what it reports
    const reg = REGISTERS.find(r => r.id === (index === 2 ? 'room_setpoint_2' : 'room_setpoint'));
    try {
      const [res] = await this._client.read([reg]);
      if (res && res.ok) await this._apply([reg], [res], 0);
    } catch (err) {
      this.log('Could not read the new room set point', err.message);
    }
    this._notifyCircuits();
    return true;
  }

  /** What the dashboard widget shows: per circuit the measured temperature, humidity and the three room temperatures. */
  getWidgetState() {
    const circuits = [];
    for (const index of [1, 2]) {
      const suffix = index === 2 ? '2' : '';
      if (index === 2 && !this.hasCapability('measure_temperature.flow2')) continue;
      const get = c => {
        const v = this.getCapabilityValue(c);
        return typeof v === 'number' ? v : null;
      };
      circuits.push({
        index,
        name: this.circuitName(index),
        room: get(`measure_temperature.room${suffix}`),
        humidity: get(`measure_humidity.room${suffix}`),
        // under a time program the status says which one applies; when it has no (known) code, the set point
        // that is in effect tells it, provided it equals exactly one of the three
        active: this._activePreset(index) || this._presetBySetpoint(index),
        status: this.getCapabilityValue(`heating_status${suffix}`) || null,
        actualMode: this.getCapabilityValue(`heating_mode${suffix}`) || null,
        mode: this.getCapabilityValue(`heating_mode_set${suffix}`) || null,
        presets: {
          comfort: get(`target_temperature.comfort${suffix}`),
          normal: get(`target_temperature.normal${suffix}`),
          reduced: get(`target_temperature.reduced${suffix}`)
        }
      });
    }
    const num = c => (typeof this.getCapabilityValue(c) === 'number' ? this.getCapabilityValue(c) : null);
    return {
      id: this.getData().id,
      name: this.getName(),
      dhw: {
        temp: num('measure_temperature.dhw'),
        target: num('measure_temperature.dhw_target'),
        normal: num('target_temperature.dhw'),
        reduced: num('target_temperature.dhw_reduced')
      },
      available: this.getAvailable(),
      allowWrite: Boolean(this.getSettings().allow_write),
      circuits
    };
  }

  /** Change one of the three room temperatures of a circuit (used by the widget). */
  async setPresetTemperature(index, preset, value) {
    if (![1, 2].includes(index) || !['comfort', 'normal', 'reduced'].includes(preset)) {
      throw new Error(this._t('errors.write_invalid'));
    }
    await this._write(`target_temperature.${preset}${index === 2 ? '2' : ''}`, value);
    this._notifyCircuits();
    return true;
  }

  /** Start a hot water push (one-off load). A command: the boiler's acknowledgement is the confirmation. */
  async startDhwPush() {
    if (!this.getSettings().allow_write) throw new Error(this._t('errors.write_disabled'));
    if (this._failures > 0 || !this.getAvailable()) throw new Error(this._t('errors.unreachable'));
    const now = Date.now();
    if (now - (this._lastWriteAt.get('button.dhw_push') || 0) < DHW_PUSH_MIN_GAP_MS) {
      throw new Error(this._t('errors.write_too_fast'));
    }
    this._lastWriteAt.set('button.dhw_push', now);
    this.log('Start hot water push');
    let result;
    try {
      result = await this._client.write(DHW_PUSH, 1);
    } catch (err) {
      this.error('Hot water push failed', err.message);
      throw new Error(this._t(err.code === 'AUTH' ? 'errors.auth' : 'errors.unreachable'));
    }
    if (!result.ok) {
      this.error(`Boiler refused the hot water push: ${result.error} ${result.detail || ''}`);
      throw new Error(this._t('errors.write_rejected'));
    }
    this.log('Hot water push started');
    return true;
  }

  /** Change the hot water set point (normal or reduced); used by the widget. */
  async setDhwTemperature(preset, value) {
    if (!['normal', 'reduced'].includes(preset)) throw new Error(this._t('errors.write_invalid'));
    await this._write(preset === 'normal' ? 'target_temperature.dhw' : 'target_temperature.dhw_reduced', value);
    return true;
  }

  async setCircuitMode(index, value) {
    await this._write(index === 2 ? 'heating_mode_set2' : 'heating_mode_set', value);
    this._notifyCircuits();
    // the controller needs a moment to apply the new mode: read the status again shortly after
    for (const ms of [3000, 20000]) {
      this.homey.setTimeout(() => this._refreshStatus(index).catch(err => this.log('Status refresh failed', err.message)), ms);
    }
    return true;
  }

  async _refreshStatus(index) {
    if (this._stopped) return;
    const ids = index === 2 ? ['heating_status_2', 'heating_mode_2', 'room_setpoint_2'] : ['heating_status', 'heating_mode', 'room_setpoint'];
    const regs = REGISTERS.filter(r => ids.includes(r.id));
    const results = await this._client.read(regs);
    await this._apply(regs, results, 0);
    this._notifyCircuits();
  }

  _state(id) {
    if (!this._registerState.has(id)) this._registerState.set(id, { lastRead: 0, errors: 0, disabled: false });
    return this._registerState.get(id);
  }

  _t(key, tokens) {
    return translate(this.homey, key, tokens);
  }

  _stop() {
    this._stopped = true;
    if (this._timer) {
      this.homey.clearTimeout(this._timer);
      this._timer = null;
    }
  }

  _schedule(seconds) {
    if (this._stopped) return;
    if (this._timer) this.homey.clearTimeout(this._timer);
    this._timer = this.homey.setTimeout(() => {
      this._timer = null;
      this._poll().catch(err => this.error('Unexpected poll error', err));
    }, Math.round(seconds * 1000));
  }

  // -- polling ---------------------------------------------------------------------------------

  async _poll() {
    if (this._polling || this._stopped) return;
    this._polling = true;
    let nextS = this._intervalS();

    try {
      const now = Date.now();
      const due = REGISTERS.filter(reg => {
        // skip registers whose values this device has no capability for (e.g. no second heating circuit)
        if (!reg.capabilities.some(c => this.hasCapability(c))) return false;
        // the settings registers are only touched when the user switched changes on
        if (reg.write && !this.getSettings().allow_write) return false;
        const st = this._state(reg.id);
        if (st.disabled) return false;
        return now - st.lastRead >= this._groupIntervalS(reg.group) * 1000 - 2000;
      });

      if (due.length > 0) {
        const results = await this._client.read(due);
        // A boiler/WEM that keeps repeating an old answer shows up as answers to other requests.
        const wrong = results.filter(r => !r.ok && r.error === 'mismatch').length;
        if (wrong >= 3 || (results.length === 1 && wrong === 1 && this._failures > 0)) {
          const err = new Error(`${wrong} answers belong to other requests; the boiler seems stuck`);
          err.code = 'STALE';
          throw err;
        }
        await this._apply(due, results, now);
        this._notifyCircuits();
      }

      this._failures = 0;
      if (!this.getAvailable()) await this.setAvailable();
    } catch (err) {
      this._failures += 1;
      this.error(`Poll failed (${this._failures}x): ${err.message}`);
      nextS = Math.min(this._intervalS() * 2 ** Math.min(this._failures, 5), MAX_BACKOFF_S);
      if (err.code === 'AUTH') nextS = MAX_BACKOFF_S;

      if (err.code === 'AUTH') {
        await this.setUnavailable(this._t('errors.auth')).catch(this.error);
      } else if (this._failures >= UNAVAILABLE_AFTER_FAILURES) {
        await this.setUnavailable(this._t('errors.unreachable')).catch(this.error);
      }
    } finally {
      this._polling = false;
      this._schedule(nextS);
    }
  }

  async _apply(registers, results, startedAt = 0) {
    const now = Date.now();
    for (let i = 0; i < registers.length; i += 1) {
      const reg = registers[i];
      const res = results[i];
      const st = this._state(reg.id);

      if (!res.ok) {
        st.errors += 1;
        this.log(`Register ${reg.id}: ${res.error}${res.detail ? ` (${res.detail})` : ''}`);
        if (st.errors >= DISABLE_REGISTER_AFTER_ERRORS) {
          st.disabled = true;
          this.log(`Register ${reg.id} disabled (boiler keeps answering with an error)`);
          await this._setCaps(reg.toCapabilities(Buffer.alloc(0), this._t.bind(this)));
        }
        continue;
      }

      st.errors = 0;
      st.lastRead = now;
      if (reg.raw) this._raw.set(reg.id, toU(res.bytes));
      // a value that was written while this poll was running is newer than what the poll read
      if (reg.capabilities.some(c => (this._lastWriteAt.get(c) || 0) > startedAt)) continue;
      await this._setCaps(reg.toCapabilities(res.bytes, this._t.bind(this)));
    }
  }

  _fireBurnerStarted() {
    try {
      this.homey.flow.getDeviceTriggerCard('burner_started')
        .trigger(this, {})
        .catch(err => this.error('Flow trigger failed', err.message));
    } catch (err) {
      this.error('Flow trigger failed', err.message);
    }
  }

  _fireOutdoorChanged(temperature) {
    try {
      this.homey.flow.getDeviceTriggerCard('outdoor_temperature_changed')
        .trigger(this, { temperature })
        .catch(err => this.error('Flow trigger failed', err.message));
    } catch (err) {
      this.error('Flow trigger failed', err.message);
    }
  }

  async _setCaps(map) {
    for (const [capability, value] of Object.entries(map)) {
      if (!this.hasCapability(capability)) continue;
      try {
        const before = capability === 'measure_temperature.outdoor' || capability === 'burner_active' ? this.getCapabilityValue(capability) : undefined;
        await this.setCapabilityValue(capability, value === undefined ? null : value);
        if (capability === 'measure_temperature.outdoor' && typeof value === 'number' && value !== before) {
          this._fireOutdoorChanged(value);
        }
        if (capability === 'burner_active' && value === true && before === false) this._fireBurnerStarted();
      } catch (err) {
        this.error(`Could not set ${capability}`, err.message);
      }
    }
  }
}

/** Unsigned big endian value of the answer bytes. */
function toRaw(bytes) {
  return bytes.length >= 1 && bytes.length <= 6 ? bytes.readUIntBE(0, bytes.length) : null;
}

module.exports = WtcDevice;

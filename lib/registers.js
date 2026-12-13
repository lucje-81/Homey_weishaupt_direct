'use strict';

/**
 * Registers that are read from the Weishaupt Systemgeraet (WEM-SG).
 * Source: community table "Weishaupt CAPI CanApiJson table" (MI/MX/OX/OS/VS + resolution).
 *
 * To expose another value: add an entry here and add the capability to app.json.
 * Only read commands exist in this app on purpose.
 *
 * group:  fast   -> polled every <interval> seconds          (table: "s", >= 30 s)
 *         medium -> every 2 x <interval>                     (table: "m", >= 60 s)
 *         slow   -> every max(10 min, 10 x <interval>)       (table: "l", >= 10 min)
 */

const NO_VALUE = -32768; // 0x8000 = "no sensor / no value" for temperatures

const toS16 = bytes => (bytes.length >= 2 ? bytes.readInt16BE(0) : null);
const toU = bytes => (bytes.length >= 1 && bytes.length <= 6 ? bytes.readUIntBE(0, bytes.length) : null);

/** Temperature in 0.1 degC (signed 16 bit); 0x8000 means "no value". */
function temperature(bytes) {
  const raw = toS16(bytes);
  if (raw === null || raw === NO_VALUE) return null;
  return Math.round(raw) / 10;
}

/** Relative humidity in 0.1 %; 0x8000 (no value) and 0 (no humidity sensor in the room device) give no value. */
function humidity(bytes) {
  const raw = toS16(bytes);
  if (raw === null || raw === NO_VALUE || raw <= 0 || raw > 1000) return null;
  return Math.round(raw) / 10;
}

/** Unsigned value times a factor, rounded to avoid floating point noise. */
function scaled(bytes, factor, decimals) {
  const raw = toU(bytes);
  if (raw === null) return null;
  return Number((raw * factor).toFixed(decimals));
}

/** Translate a numeric code with locale keys like "burner.3"; fall back to "Unknown (code N)". */
function label(t, prefix, code) {
  const key = `${prefix}.${code}`;
  const text = t(key);
  return text && text !== key ? text : t('unknown', { code });
}

const heatingMode = capability => (b, t) => {
  const code = toU(b);
  return { [capability]: code === null ? null : label(t, 'mode', code) };
};

/** "Status Heizkreis" codes that say which room temperature the controller applies right now. */
const PRESET_BY_STATUS = { 80: 'comfort', 81: 'normal', 82: 'reduced', 17: 'comfort', 18: 'normal', 19: 'reduced' };

/** The same for the "actual mode" register (codes as in the mode.* texts); used when the status has no value. */
const PRESET_BY_MODE = { 12: 'comfort', 11: 'normal', 10: 'reduced' };

const heatingStatus = capability => (b, t) => {
  const code = toU(b);
  // 255 (0xFF) is the controller's "no value": show nothing instead of "unknown"
  return { [capability]: code === null || code === 255 ? null : label(t, 'status', code) };
};

/**
 * The room temperature of a circuit. Homey pairs target_temperature.<x> with measure_temperature.<x> in the device
 * view (same dot suffix), so the same value is also given to measure_temperature.comfort / normal / reduced:
 * whichever room temperature is selected in the dial then shows the measured temperature too.
 */
function pairedWithTargets(suffix, value) {
  return {
    [`measure_temperature.room${suffix}`]: value,
    [`measure_temperature.comfort${suffix}`]: value,
    [`measure_temperature.normal${suffix}`]: value,
    [`measure_temperature.reduced${suffix}`]: value
  };
}

// ---- writable settings -----------------------------------------------------------------------
// Values come from the community table: "Betriebsart Heizkreis Vorgabe" and "Systembetriebsart".
const MODE_VALUES = {
  standby: 1, time_program_1: 2, time_program_2: 3, time_program_3: 4, summer: 5, comfort: 6, normal: 7, reduced: 8
};
const SYSTEM_MODE_VALUES = { standby: 1, summer: 2, automatic: 3 };

/** Room set point limits (degC) accepted by this app; resolution of the boiler is 0.5 K. */
const TARGET_TEMPERATURE_OPTIONS = { min: 5, max: 30, step: 0.5 };

/** Hot water set point limits (degC) accepted by this app; resolution of the boiler is 1 K. The boiler may refuse more. */
const DHW_TARGET_OPTIONS = { min: 10, max: 65, step: 1 };

/** Enum register: reading maps code -> id, writing maps id -> code (unknown ids are refused). */
function enumRegister(capability, values) {
  const byCode = Object.fromEntries(Object.entries(values).map(([id, code]) => [code, id]));
  return {
    toCapabilities: b => {
      const code = toU(b);
      return { [capability]: code === null ? null : (byCode[code] || null) };
    },
    write: {
      encode(value) {
        if (!Object.prototype.hasOwnProperty.call(values, value)) throw new RangeError(`Unsupported value: ${value}`);
        return values[value];
      }
    }
  };
}

/** Room set point register in 0.1 degC; writing rounds to 0.5 K and refuses values outside the limits. */
function roomTemperature(capability) {
  return {
    toCapabilities: b => ({ [capability]: temperature(b) }),
    write: {
      encode(value) {
        const n = Number(value);
        if (!Number.isFinite(n) || n < TARGET_TEMPERATURE_OPTIONS.min || n > TARGET_TEMPERATURE_OPTIONS.max) {
          throw new RangeError(`Temperature out of range: ${value}`);
        }
        return Math.round((Math.round(n * 2) / 2) * 10);
      }
    }
  };
}

/** Hot water set point register in 0.1 degC; writing rounds to 1 K and refuses values outside the limits. */
function dhwTemperature(capability) {
  return {
    toCapabilities: b => ({ [capability]: temperature(b) }),
    write: {
      encode(value) {
        const n = Number(value);
        if (!Number.isFinite(n) || n < DHW_TARGET_OPTIONS.min || n > DHW_TARGET_OPTIONS.max) {
          throw new RangeError(`Temperature out of range: ${value}`);
        }
        return Math.round(n) * 10;
      }
    }
  };
}

/**
 * Each register has toCapabilities(bytes, t) -> { <capabilityId>: value }.
 * `t` is a translate function (key, tokens) -> string.
 */
const REGISTERS = [
  // ---- boiler (WTC) ---------------------------------------------------------------------
  {
    id: 'boiler_temp', group: 'fast', mi: 0x07, mx: 0x00, ox: 0x2532, os: 0x00, vs: 2,
    toCapabilities: b => ({ 'measure_temperature.boiler': temperature(b) })
  },
  {
    id: 'burner_phase', group: 'fast', mi: 0x07, mx: 0x00, ox: 0x2541, os: 0x00, vs: 1,
    toCapabilities: (b, t) => {
      const code = toU(b);
      if (code === null) return { burner_phase: null, burner_active: null };
      return {
        burner_phase: label(t, 'burner', code),
        burner_active: code === 2 || code === 3 // 2 = on (controlled), 3 = on (regulated)
      };
    }
  },
  {
    id: 'wtc_phase', group: 'fast', mi: 0x09, mx: 0x01, ox: 0x2639, os: 0x00, vs: 1,
    toCapabilities: (b, t) => {
      const code = toU(b);
      return { wtc_phase: code === null ? null : label(t, 'wtc_phase', code) };
    }
  },
  {
    id: 'system_pressure', group: 'medium', mi: 0x09, mx: 0x01, ox: 0x2614, os: 0x02, vs: 2,
    toCapabilities: b => ({ system_pressure: scaled(b, 0.01, 2) }) // 0.01 bar
  },
  {
    id: 'flow_rate', group: 'medium', mi: 0x09, mx: 0x01, ox: 0x2613, os: 0x02, vs: 2,
    toCapabilities: b => ({ flow_rate: scaled(b, 1, 0) }) // l/h
  },
  {
    id: 'heat_power', group: 'medium', mi: 0x09, mx: 0x01, ox: 0x2631, os: 0x02, vs: 4,
    // 0.01 kW -> W. (The table shows a 4-byte request but a 2-byte sample answer; both are handled.)
    toCapabilities: b => ({ measure_power: scaled(b, 10, 0) })
  },
  {
    id: 'heat_yesterday_total', group: 'slow', mi: 0x09, mx: 0x01, ox: 0x2628, os: 0x02, vs: 4,
    toCapabilities: b => ({ heat_yesterday_total: scaled(b, 0.01, 2) }) // 0.01 kWh
  },
  {
    id: 'heat_yesterday_heating', group: 'slow', mi: 0x09, mx: 0x01, ox: 0x2626, os: 0x02, vs: 4,
    toCapabilities: b => ({ heat_yesterday_heating: scaled(b, 0.01, 2) })
  },
  {
    id: 'heat_yesterday_dhw', group: 'slow', mi: 0x09, mx: 0x01, ox: 0x2627, os: 0x02, vs: 4,
    toCapabilities: b => ({ heat_yesterday_dhw: scaled(b, 0.01, 2) })
  },

  // ---- system controller (SG) ------------------------------------------------------------
  {
    id: 'outdoor_temp', group: 'medium', mi: 0x01, mx: 0x00, ox: 0x26b1, os: 0x02, vs: 2,
    toCapabilities: b => ({ 'measure_temperature.outdoor': temperature(b) })
  },
  {
    id: 'flow_temp', group: 'fast', mi: 0x02, mx: 0x00, ox: 0x2507, os: 0x02, vs: 2, // heating circuit 1, actual
    toCapabilities: b => ({ 'measure_temperature.flow': temperature(b) })
  },
  {
    id: 'flow_target', group: 'medium', mi: 0x02, mx: 0x00, ox: 0x2559, os: 0x02, vs: 2, // heating circuit 1, current set point
    toCapabilities: b => ({ 'measure_temperature.flow_target': temperature(b) })
  },
  {
    id: 'dhw_temp', group: 'fast', mi: 0x03, mx: 0x00, ox: 0x2529, os: 0x02, vs: 2,
    // measure_temperature.dhw is paired with target_temperature.dhw (the dial shows it there, and Homey then hides it
    // from the list of values): a second capability gives it a tile of its own
    toCapabilities: b => ({ 'measure_temperature.dhw': temperature(b), 'measure_temperature.dhw_actual': temperature(b) })
  },
  {
    id: 'dhw_target', group: 'medium', mi: 0x03, mx: 0x00, ox: 0x252c, os: 0x02, vs: 2,
    toCapabilities: b => ({ 'measure_temperature.dhw_target': temperature(b) })
  },
  // hot water set points (normal / reduced); step 1 K, the boiler accepts a write per value once a minute
  { id: 'dhw_normal', group: 'slow', mi: 0x03, mx: 0x00, ox: 0x2539, os: 0x02, vs: 2, ...dhwTemperature('target_temperature.dhw') },
  { id: 'dhw_reduced', group: 'slow', mi: 0x03, mx: 0x00, ox: 0x2538, os: 0x02, vs: 2, ...dhwTemperature('target_temperature.dhw_reduced') },
  {
    id: 'heating_mode', group: 'medium', raw: true, mi: 0x02, mx: 0x00, ox: 0x257e, os: 0x04, vs: 1, // heating circuit 1
    toCapabilities: heatingMode('heating_mode')
  },

  // ---- heating circuit 2 (same codes as circuit 1 but sub group MX = 01; needs the circuit module) ----
  {
    id: 'flow_temp_2', group: 'fast', mi: 0x02, mx: 0x01, ox: 0x2507, os: 0x02, vs: 2,
    toCapabilities: b => ({ 'measure_temperature.flow2': temperature(b) })
  },
  {
    id: 'flow_target_2', group: 'medium', mi: 0x02, mx: 0x01, ox: 0x2559, os: 0x02, vs: 2,
    toCapabilities: b => ({ 'measure_temperature.flow_target2': temperature(b) })
  },
  {
    id: 'heating_mode_2', group: 'medium', raw: true, mi: 0x02, mx: 0x01, ox: 0x257e, os: 0x04, vs: 1,
    toCapabilities: heatingMode('heating_mode2')
  },

  // ---- settings that can also be written (see `write`) --------------------------------------------
  // current room set point and status of each circuit (read only; they drive the thermostat devices)
  { id: 'room_setpoint', group: 'medium', mi: 0x02, mx: 0x00, ox: 0x2558, os: 0x02, vs: 2, toCapabilities: b => ({ 'measure_temperature.setpoint': temperature(b) }) },
  { id: 'room_setpoint_2', group: 'medium', mi: 0x02, mx: 0x01, ox: 0x2558, os: 0x02, vs: 2, toCapabilities: b => ({ 'measure_temperature.setpoint2': temperature(b) }) },
  // room temperature as measured by the room device of each circuit (found by scanning; same value as 250f / 25b2)
  { id: 'room_temperature', group: 'medium', mi: 0x02, mx: 0x00, ox: 0x258b, os: 0x02, vs: 2, toCapabilities: b => pairedWithTargets('', temperature(b)) },
  { id: 'room_temperature_2', group: 'medium', mi: 0x02, mx: 0x01, ox: 0x258b, os: 0x02, vs: 2, toCapabilities: b => pairedWithTargets('2', temperature(b)) },
  // humidity of the room device (only a WEM-RG2 has one); same block as the room temperature
  { id: 'room_humidity', group: 'medium', mi: 0x02, mx: 0x00, ox: 0x25b6, os: 0x02, vs: 2, toCapabilities: b => ({ 'measure_humidity.room': humidity(b) }) },
  { id: 'room_humidity_2', group: 'medium', mi: 0x02, mx: 0x01, ox: 0x25b6, os: 0x02, vs: 2, toCapabilities: b => ({ 'measure_humidity.room2': humidity(b) }) },
  { id: 'heating_status', group: 'medium', mi: 0x02, mx: 0x00, ox: 0x257e, os: 0x05, vs: 1, raw: true, toCapabilities: heatingStatus('heating_status') },
  { id: 'heating_status_2', group: 'medium', mi: 0x02, mx: 0x01, ox: 0x257e, os: 0x05, vs: 1, raw: true, toCapabilities: heatingStatus('heating_status2') },
  { id: 'heating_preset', group: 'medium', mi: 0x02, mx: 0x00, ox: 0x2533, os: 0x02, vs: 1, ...enumRegister('heating_mode_set', MODE_VALUES) },
  { id: 'heating_preset_2', group: 'medium', mi: 0x02, mx: 0x01, ox: 0x2533, os: 0x02, vs: 1, ...enumRegister('heating_mode_set2', MODE_VALUES) },
  { id: 'system_mode', group: 'medium', mi: 0x01, mx: 0x00, ox: 0x261e, os: 0x00, vs: 1, ...enumRegister('system_mode', SYSTEM_MODE_VALUES) },

  { id: 'room_comfort', group: 'slow', mi: 0x02, mx: 0x00, ox: 0x253b, os: 0x02, vs: 2, ...roomTemperature('target_temperature.comfort') },
  { id: 'room_normal', group: 'slow', mi: 0x02, mx: 0x00, ox: 0x253a, os: 0x02, vs: 2, ...roomTemperature('target_temperature.normal') },
  { id: 'room_reduced', group: 'slow', mi: 0x02, mx: 0x00, ox: 0x2539, os: 0x02, vs: 2, ...roomTemperature('target_temperature.reduced') },
  { id: 'room_comfort_2', group: 'slow', mi: 0x02, mx: 0x01, ox: 0x253b, os: 0x02, vs: 2, ...roomTemperature('target_temperature.comfort2') },
  { id: 'room_normal_2', group: 'slow', mi: 0x02, mx: 0x01, ox: 0x253a, os: 0x02, vs: 2, ...roomTemperature('target_temperature.normal2') },
  { id: 'room_reduced_2', group: 'slow', mi: 0x02, mx: 0x01, ox: 0x2539, os: 0x02, vs: 2, ...roomTemperature('target_temperature.reduced2') },

  {
    id: 'fault', group: 'medium', mi: 0x01, mx: 0x00, ox: 0x263f, os: 0x00, vs: 8,
    /**
     * 8 bytes = four 16 bit words (big endian), one per register 120..123 of the table:
     *   word0 (reg 120): "CANopen specific" - not used here (0xFFFF on a real boiler)
     *   word1 (reg 121): bits 15..8 > 0 = message active; bit 4 = system (else module) message;
     *                    bits 3..0 = kind (1 fault, 2 warning, 3 info)
     *   word2 (reg 122): message number
     *   word3 (reg 123): module (high byte = module id, low byte = module index)
     * Checked against a real answer: ffff 0103 0001 0700 = info message 1 of module 7/0.
     */
    toCapabilities: (b, t) => {
      if (b.length < 8) return { 'alarm_generic.fault': null, fault_info: null };
      const word0 = b.readUInt16BE(2);
      const number = b.readUInt16BE(4);
      const module = b.readUInt16BE(6);
      const active = (word0 >> 8) > 0;
      if (!active) return { 'alarm_generic.fault': false, fault_info: t('fault.none') };
      const kind = word0 & 0x0f;
      const kindText = t(`fault.kind.${kind}`);
      // messages with a known meaning get their own text: locales "fault.known.<kind>_<number>"
      const known = t(`fault.known.${kind}_${number}`);
      const hasKnown = known && known !== `fault.known.${kind}_${number}`;
      return {
        // warnings (2) and info messages (3) are shown in the text but do not raise the alarm
        'alarm_generic.fault': kind !== 2 && kind !== 3,
        fault_info: hasKnown ? known : t('fault.active', {
          kind: kindText === `fault.kind.${kind}` ? t('fault.kind.1') : kindText,
          number,
          module: `${module >> 8}/${module & 0xff}`
        })
      };
    }
  }
];

/**
 * Hot water push: writing 1 starts a one-off hot water load. It is a command, not a setting: it is never polled and
 * it is not read back (what the boiler reports afterwards is not documented); the acknowledgement is enough.
 */
const DHW_PUSH = { id: 'dhw_push', mi: 0x03, mx: 0x00, ox: 0x2549, os: 0x02, vs: 1 };
const DHW_PUSH_MIN_GAP_MS = 30000; // the table: not more often than every 30 s

// Capability ids each register writes (derived once, with an all-zero sample answer)
for (const reg of REGISTERS) {
  reg.capabilities = Object.keys(reg.toCapabilities(Buffer.alloc(8), k => k));
}

/** All capability ids that this register set can write. */
const CAPABILITY_IDS = Array.from(new Set(REGISTERS.flatMap(r => r.capabilities)));

/**
 * Order of the tiles of the boiler device: boiler data by kind (status, temperatures, hydraulics and power, heat yield,
 * faults and system mode), then circuit 2 (floor heating), circuit 1 (radiators) and finally hot water.
 * Must equal the capability list of the driver in app.json. Raising the version re-orders existing devices once.
 */
const CAPABILITY_ORDER = [
  "burner_active",
  "burner_phase",
  "wtc_phase",
  "measure_temperature.boiler",
  "measure_temperature.outdoor",
  "system_pressure",
  "flow_rate",
  "measure_power",
  "heat_yesterday_total",
  "heat_yesterday_heating",
  "heat_yesterday_dhw",
  "alarm_generic.fault",
  "fault_info",
  "system_mode",
  "heating_mode2",
  "heating_status2",
  "heating_mode_set2",
  "measure_temperature.room2",
  "measure_humidity.room2",
  "measure_temperature.setpoint2",
  "measure_temperature.flow2",
  "measure_temperature.flow_target2",
  "target_temperature.comfort2",
  "target_temperature.normal2",
  "target_temperature.reduced2",
  "measure_temperature.comfort2",
  "measure_temperature.normal2",
  "measure_temperature.reduced2",
  "heating_mode",
  "heating_status",
  "heating_mode_set",
  "measure_temperature.room",
  "measure_humidity.room",
  "measure_temperature.setpoint",
  "measure_temperature.flow",
  "measure_temperature.flow_target",
  "target_temperature.comfort",
  "target_temperature.normal",
  "target_temperature.reduced",
  "measure_temperature.comfort",
  "measure_temperature.normal",
  "measure_temperature.reduced",
  "measure_temperature.dhw",
  "measure_temperature.dhw_target",
  "measure_temperature.dhw_actual",
  "target_temperature.dhw",
  "target_temperature.dhw_reduced",
  "button.dhw_push"
];
const CAPABILITY_LAYOUT_VERSION = 2;

/** Capabilities that only exist when the boiler has a second heating circuit. */
const CIRCUIT2_CAPABILITIES = [
  'measure_temperature.flow2', 'measure_temperature.flow_target2', 'heating_mode2', 'heating_mode_set2',
  'target_temperature.comfort2', 'target_temperature.normal2', 'target_temperature.reduced2',
  'measure_temperature.setpoint2', 'heating_status2', 'measure_temperature.room2', 'measure_humidity.room2',
  'measure_temperature.comfort2', 'measure_temperature.normal2', 'measure_temperature.reduced2'
];

/** capability id -> register, for every capability that can be set from Homey */
const WRITABLE = Object.fromEntries(REGISTERS.filter(r => r.write).map(r => [r.capabilities[0], r]));

module.exports = {
  REGISTERS, CAPABILITY_IDS, CIRCUIT2_CAPABILITIES, WRITABLE, CAPABILITY_ORDER, CAPABILITY_LAYOUT_VERSION, TARGET_TEMPERATURE_OPTIONS, DHW_TARGET_OPTIONS, DHW_PUSH, DHW_PUSH_MIN_GAP_MS, PRESET_BY_STATUS, PRESET_BY_MODE, temperature, humidity, scaled, toU
};

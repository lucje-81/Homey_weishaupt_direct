'use strict';

const Homey = require('homey');

class CircuitDriver extends Homey.Driver {
  async onInit() {
    // Flow action: pass the temperature of a room sensor to the thermostat of a circuit
    this.homey.flow.getActionCard('set_room_temperature').registerRunListener(async args => {
      return args.device.setMeasuredTemperature(args.temperature);
    });
    // Flow action: set the room set point to a number or a tag (e.g. calculated from radiator valves)
    this.homey.flow.getActionCard('set_room_setpoint').registerRunListener(async args => {
      return args.device.setSetpoint(args.temperature);
    });
    // Flow action: set the operating mode of the circuit (e.g. reduced while the room is warm enough)
    this.homey.flow.getActionCard('set_circuit_mode').registerRunListener(async args => {
      return args.device.setMode(args.mode && args.mode.id ? args.mode.id : args.mode);
    });
    this.log('Circuit driver initialised');
  }

  /** The circuits of every boiler that is already added: no connection details needed. */
  async onPairListDevices() {
    const boilers = this.homey.drivers.getDriver('wtc').getDevices();
    const list = [];
    for (const boiler of boilers) {
      const parent = boiler.getData().id;
      for (const index of [1, 2]) {
        if (!boiler.hasCircuit(index)) continue;
        list.push({
          name: boiler.circuitName(index),
          data: { id: `${parent}-c${index}`, parent, circuit: index }
        });
      }
    }
    return list;
  }
}

module.exports = CircuitDriver;

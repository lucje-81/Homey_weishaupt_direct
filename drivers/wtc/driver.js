'use strict';

const Homey = require('homey');
const { CapiClient } = require('../../lib/capi');
const { REGISTERS, CIRCUIT2_CAPABILITIES } = require('../../lib/registers');
const { translate } = require('../../lib/i18n');
const manifest = require('../../app.json');

const ALL_CAPABILITIES = manifest.drivers.find(d => d.id === 'wtc').capabilities;

class WtcDriver extends Homey.Driver {
  async onInit() {
    // Flow action: start a one-off hot water load (same as the button on the device)
    this.homey.flow.getActionCard('start_dhw_push').registerRunListener(async args => args.device.startDhwPush());
    this.log('WTC driver initialised');
  }

  _t(key, tokens) {
    return translate(this.homey, key, tokens);
  }

  async onPair(session) {
    let found = null;

    // Called from pair/configure.html
    session.setHandler('connect', async data => {
      const host = String((data && data.host) || '')
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\/.*$/, '');
      const username = String((data && data.username) || '').trim();
      const password = String((data && data.password) || '');

      if (!host) throw new Error(this._t('pair.errors.no_host'));

      const client = new CapiClient({ host, username, password, timeoutMs: 8000, log: (...a) => this.log(...a) });
      let mac;
      try {
        mac = await client.readMac();
      } catch (err) {
        this.error('Pairing: connection test failed', err.message);
        if (err.code === 'AUTH') throw new Error(this._t('pair.errors.auth'));
        throw new Error(this._t('pair.errors.unreachable', { detail: err.message }));
      }

      let name = null;
      try {
        name = await client.readHostname();
      } catch (err) {
        // optional
      }

      // Does the boiler have a second heating circuit? (flow temperature of circuit 2 must give a real value)
      let circuit2 = false;
      try {
        const reg = REGISTERS.find(r => r.id === 'flow_temp_2');
        const [res] = await client.read([reg]);
        circuit2 = Boolean(res.ok && reg.toCapabilities(res.bytes, k => k)['measure_temperature.flow2'] !== null);
      } catch (err) {
        // optional: a failure here simply means "no second circuit"
      }

      found = { host, username, password, mac, name, circuit2 };
      return true;
    });

    session.setHandler('list_devices', async () => {
      if (!found) throw new Error(this._t('pair.errors.not_connected'));
      return [
        {
          name: `Weishaupt WTC (${found.name || found.host})`,
          data: { id: found.mac || found.host },
          capabilities: found.circuit2
            ? ALL_CAPABILITIES
            : ALL_CAPABILITIES.filter(c => !CIRCUIT2_CAPABILITIES.includes(c)),
          settings: {
            host: found.host,
            username: found.username,
            password: found.password,
            interval: 60,
            circuit1_name: '',
            circuit2_name: ''
          }
        }
      ];
    });
  }
}

module.exports = WtcDriver;

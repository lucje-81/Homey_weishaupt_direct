'use strict';

/**
 * Fake Weishaupt Systemgeraet for tests.
 *  - answers like the real device: HTTP/1.0, no Content-Length, closes the connection
 *  - HTTP Basic auth
 *  - answers with the sample telegrams from the community table (test/fixtures/telegrams.json)
 *  - records every request so tests can inspect headers, batch sizes and concurrency
 */

const http = require('http');
const fixtures = require('./fixtures/telegrams.json');

const MAC = [0x00, 0x11, 0x22, 0x33, 0x44, 0x55]; // made up
const byRequest = new Map(fixtures.map(p => [p.req, p.res]));

class FakeBoiler {
  constructor({ user = 'admin', pass = 'secret', overrides = {} } = {}) {
    this.user = user;
    this.pass = pass;
    this.overrides = { ...overrides }; // request VG -> response VG (or function)
    this.requests = []; // { headers, body, n }
    this.mode = 'ok'; // ok | hang | http500
    this.stale = null; // when set: answer every request with this telegram (a stuck boiler)
    this.writeMode = 'accept'; // accept | reject | ignore (acknowledge but do not store)
    this.writes = []; // write telegrams received
    this.state = new Map(); // header (MI MX OX OS) -> stored value (hex) after a write
    this.active = 0;
    this.maxActive = 0;
    this.server = http.createServer((req, res) => this._handle(req, res));
  }

  async start() {
    await new Promise(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    return this;
  }

  stop() {
    return new Promise(resolve => {
      this.server.closeAllConnections && this.server.closeAllConnections();
      this.server.close(() => resolve());
    });
  }

  _answer(vg) {
    if (this.stale) return this.stale;
    if (Object.prototype.hasOwnProperty.call(this.overrides, vg)) return this.overrides[vg];
    const cm = vg.slice(0, 2);
    const mi = vg.slice(2, 4);
    const ox = vg.slice(6, 10);
    const os = parseInt(vg.slice(10, 12), 16);
    if (mi === '06' && ox === '250c' && os >= 1 && os <= 6) {
      return `02${vg.slice(2, 16)}${MAC[os - 1].toString(16).padStart(2, '0')}`;
    }
    if (cm === '11' && mi === '06' && ox === '2505') {
      return `12${vg.slice(2, 16)}WEM-SG`;
    }
    if (cm === '03') {
      const key = vg.slice(2, 12);
      this.writes.push(vg);
      if (this.writeMode === 'reject') return `05${vg.slice(2, 16)}0001`;
      if (this.writeMode === 'accept') this.state.set(key, vg.slice(16));
      return `04${vg.slice(2, 16)}`;
    }
    if (cm === '01' && this.state.has(vg.slice(2, 12))) {
      return `02${vg.slice(2, 16)}${this.state.get(vg.slice(2, 12))}`;
    }
    if (byRequest.has(vg)) return byRequest.get(vg);
    return `05${vg.slice(2, 16)}0001`; // device error
  }

  _handle(req, res) {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    const finish = () => { this.active -= 1; };

    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      this.requests.push({ headers: req.headers, body, method: req.method, url: req.url, rawHeaders: req.rawHeaders });

      if (this.mode === 'hang') return; // never answer
      if (this.mode === 'http500') {
        res.writeHead(500);
        res.end('boom');
        return finish();
      }

      const expected = `Basic ${Buffer.from(`${this.user}:${this.pass}`).toString('base64')}`;
      if (req.headers.authorization !== expected) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="WEM"' });
        res.end();
        return finish();
      }

      let json;
      try {
        json = JSON.parse(body);
      } catch (e) {
        res.writeHead(400);
        res.end();
        return finish();
      }

      const out = { NN: json.CAPI.NN };
      for (let i = 1; i <= json.CAPI.NN; i += 1) {
        const key = `N${String(i).padStart(2, '0')}`;
        const answer = this._answer(json.CAPI[key].VG);
        out[key] = { VG: typeof answer === 'function' ? answer() : answer };
      }

      // HTTP/1.0 style: no Content-Length, connection closes after the body
      res.socket.write('HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n');
      res.socket.end(JSON.stringify({ ID: json.ID, SRC: 'SYS', CAPI: out }));
      return finish();
    });
  }
}

module.exports = { FakeBoiler, MAC_TEXT: MAC.map(b => b.toString(16).padStart(2, '0')).join(':') };

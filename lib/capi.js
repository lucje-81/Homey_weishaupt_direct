'use strict';

/**
 * Minimal client for the local "CanApiJson" interface of the Weishaupt
 * Systemgeraet (WEM-SG) found in WTC-G(W/B) gas boilers.
 *
 *   POST http://<ip>/ajax/CanApiJson.json   (HTTP Basic auth)
 *   {"ID":"12345678","SRC":"DDC","CAPI":{"NN":2,"N01":{"VG":"<hex>"},"N02":{"VG":"<hex>"}}}
 *
 * A "VG" telegram is: CM(1) MI(1) MX(1) OX(2) OS(1) VS(2) VA(x)   (hex, big endian)
 *   CM 01 = read numeric, 02 = numeric response, 05 = error, 11 = read string, 12 = string response
 *
 * Protocol knowledge: community reverse engineering (see README). READ-ONLY on purpose.
 *
 * The embedded web server is very small. A forum report says that frequent polling made it
 * hang, so this client: sends requests strictly one at a time, keeps a minimum gap between
 * requests, uses small batches and sends only the headers the browser UI sends
 * (no User-Agent / Accept / Content-Type).
 */

const http = require('http');

const PATH = '/ajax/CanApiJson.json';
const MAX_BATCH = 5; // forum: max seen in the wild is 10; stay well below
const MIN_GAP_MS = 300; // minimum pause between two HTTP requests
const REQUEST_ID = '12345678';

class CapiError extends Error {
  /**
   * @param {string} message
   * @param {'AUTH'|'HTTP'|'TIMEOUT'|'NETWORK'|'PROTOCOL'} code
   */
  constructor(message, code) {
    super(message);
    this.name = 'CapiError';
    this.code = code;
  }
}

const hex = (n, bytes) => n.toString(16).padStart(bytes * 2, '0');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Build the hex telegram for a numeric (CM 01) or string (CM 11) read request. */
function buildRequestVG({ cm = 0x01, mi, mx, ox, os, vs }) {
  return hex(cm, 1) + hex(mi, 1) + hex(mx, 1) + hex(ox, 2) + hex(os, 1) + hex(vs, 2) + '00';
}

/** Build the hex telegram for a numeric write (CM 03): header + the value in `vs` bytes (big endian). */
function buildWriteVG({ mi, mx, ox, os, vs, value }) {
  return hex(0x03, 1) + hex(mi, 1) + hex(mx, 1) + hex(ox, 2) + hex(os, 1) + hex(vs, 2) + hex(value, vs);
}

/**
 * Split a VG telegram into header fields and payload.
 * For numeric responses the payload is hex (returned as Buffer in `bytes`);
 * for string responses (CM 0x12) the payload is plain ASCII text.
 */
function parseVG(vg) {
  // header = CM(1) MI(1) MX(1) OX(2) OS(1) VS(2) = 8 bytes = 16 hex chars; the rest is the payload
  if (typeof vg !== 'string' || vg.length < 16 || !/^[0-9a-fA-F]{16}/.test(vg)) {
    throw new CapiError(`Unexpected telegram: ${JSON.stringify(vg)}`, 'PROTOCOL');
  }
  const cm = parseInt(vg.slice(0, 2), 16);
  const out = {
    cm,
    mi: parseInt(vg.slice(2, 4), 16),
    mx: parseInt(vg.slice(4, 6), 16),
    ox: parseInt(vg.slice(6, 10), 16),
    os: parseInt(vg.slice(10, 12), 16),
    vs: parseInt(vg.slice(12, 16), 16)
  };
  const payload = vg.slice(16);
  out.payload = payload;
  if (cm === 0x12 || cm === 0x14) {
    out.text = payload.replace(/\0/g, '').trim();
    out.bytes = Buffer.alloc(0);
  } else {
    const clean = /^[0-9a-fA-F]*$/.test(payload) && payload.length % 2 === 0 ? payload : '';
    out.bytes = Buffer.from(clean, 'hex');
  }
  return out;
}

class CapiClient {
  /**
   * @param {object} opts
   * @param {string} opts.host        IP address or host name of the Systemgeraet
   * @param {number} [opts.port=80]
   * @param {string} [opts.username]
   * @param {string} [opts.password]
   * @param {number} [opts.timeoutMs=10000]
   * @param {number} [opts.gapMs=MIN_GAP_MS]
   * @param {Function} [opts.log]
   */
  constructor(opts) {
    this.configure(opts);
    this._queue = Promise.resolve();
    this._lastRequestEnd = 0;
  }

  configure(opts = {}) {
    // Values that are not passed keep their current setting (first call: defaults).
    this.host = opts.host;
    this.port = opts.port || this.port || 80;
    this.username = opts.username || '';
    this.password = opts.password || '';
    this.timeoutMs = opts.timeoutMs || this.timeoutMs || 10000;
    this.gapMs = opts.gapMs !== undefined ? opts.gapMs : (this.gapMs !== undefined ? this.gapMs : MIN_GAP_MS);
    this.log = opts.log || this.log || (() => {});
  }

  /**
   * Read a list of registers. Returns one result per register (same order):
   *   { ok: true, bytes: Buffer, vs }  or  { ok: false, error: 'device'|'missing'|'mismatch', detail }
   * Throws CapiError for transport problems (auth, network, timeout, bad JSON).
   */
  async read(registers) {
    const results = [];
    for (let i = 0; i < registers.length; i += MAX_BATCH) {
      const chunk = registers.slice(i, i + MAX_BATCH);
      const batch = await this._enqueue(() => this._readBatch(chunk));
      results.push(...batch);
    }
    return results;
  }

  /**
   * Write a numeric value (CM 03). `raw` is the already scaled integer that fits in `reg.vs` bytes.
   * Returns { ok: true } when the boiler did not answer with an error telegram (CM 05).
   * NOTE: whether a write really took effect must be confirmed by reading the register back.
   */
  async write(reg, raw) {
    const vs = reg.vs;
    if (!Number.isInteger(raw) || raw < 0 || raw >= 256 ** vs) {
      throw new CapiError(`Value ${raw} does not fit in ${vs} byte(s)`, 'PROTOCOL');
    }
    const vg = buildWriteVG({ mi: reg.mi, mx: reg.mx, ox: reg.ox, os: reg.os, vs, value: raw });
    const capi = await this._enqueue(() => this._transact([vg]));
    const entry = capi.N01;
    if (!entry || !entry.VG) return { ok: false, error: 'missing' };
    let t;
    try {
      t = parseVG(entry.VG);
    } catch (err) {
      return { ok: false, error: 'mismatch', detail: err.message };
    }
    if (t.cm === 0x05) return { ok: false, error: 'device', detail: t.payload };
    return { ok: true, cm: t.cm };
  }

  /** MAC address of the Systemgeraet (unique and stable -> used as device id). */
  async readMac() {
    const regs = [1, 2, 3, 4, 5, 6].map(os => ({ mi: 0x06, mx: 0x00, ox: 0x250c, os, vs: 1 }));
    const res = await this.read(regs);
    if (res.some(r => !r.ok || r.bytes.length < 1)) {
      throw new CapiError('Could not read MAC address from the boiler', 'PROTOCOL');
    }
    return res.map(r => hex(r.bytes[0], 1)).join(':');
  }

  /** Host name (e.g. "WEM-SG"). Returns null when unavailable. */
  async readHostname() {
    const [r] = await this._enqueue(() => this._readBatch([{ cm: 0x11, mi: 0x06, mx: 0x00, ox: 0x2505, os: 0x00, vs: 0x10 }]));
    return r && r.ok && r.text ? r.text : null;
  }

  // -- internals -----------------------------------------------------------------------------

  _enqueue(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.catch(() => {});
    return run;
  }

  /** Send one or more telegrams in a single POST and return the CAPI section of the answer. */
  async _transact(vgs) {
    const wait = this._lastRequestEnd + this.gapMs - Date.now();
    if (wait > 0) await sleep(wait);

    const capi = { NN: vgs.length };
    vgs.forEach((vg, idx) => {
      capi[`N${String(idx + 1).padStart(2, '0')}`] = { VG: vg };
    });
    const body = JSON.stringify({ ID: REQUEST_ID, SRC: 'DDC', CAPI: capi });

    let text;
    try {
      text = await this._post(body);
    } finally {
      this._lastRequestEnd = Date.now();
    }

    let json;
    try {
      json = JSON.parse(text);
    } catch (err) {
      throw new CapiError(`Response is not valid JSON: ${text.slice(0, 80)}`, 'PROTOCOL');
    }
    if (!json || !json.CAPI) {
      throw new CapiError('Response has no CAPI section', 'PROTOCOL');
    }
    return json.CAPI;
  }

  async _readBatch(chunk) {
    const capi = await this._transact(chunk.map(buildRequestVG));

    return chunk.map((reg, idx) => {
      const entry = capi[`N${String(idx + 1).padStart(2, '0')}`];
      if (!entry || !entry.VG) return { ok: false, error: 'missing' };
      let t;
      try {
        t = parseVG(entry.VG);
      } catch (err) {
        return { ok: false, error: 'mismatch', detail: err.message };
      }
      if (t.cm === 0x05) return { ok: false, error: 'device', detail: t.payload };
      if (t.mi !== reg.mi || t.mx !== reg.mx || t.ox !== reg.ox || t.os !== reg.os) {
        return { ok: false, error: 'mismatch', detail: entry.VG };
      }
      return { ok: true, vs: t.vs, bytes: t.bytes, text: t.text };
    });
  }

  _post(body) {
    return new Promise((resolve, reject) => {
      const auth = Buffer.from(`${this.username}:${this.password}`).toString('base64');
      const req = http.request(
        {
          host: this.host,
          port: this.port,
          path: PATH,
          method: 'POST',
          agent: false,
          headers: {
            Host: this.host,
            Authorization: `Basic ${auth}`,
            Referer: `http://${this.host}/`,
            'Content-Length': Buffer.byteLength(body),
            Connection: 'keep-alive'
          }
        },
        res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('error', err => reject(new CapiError(err.message, 'NETWORK')));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (res.socket) res.socket.destroy();
            if (res.statusCode === 401 || res.statusCode === 403) {
              return reject(new CapiError('Authentication failed (wrong user name or password)', 'AUTH'));
            }
            if (res.statusCode !== 200) {
              return reject(new CapiError(`HTTP ${res.statusCode}`, 'HTTP'));
            }
            return resolve(text);
          });
        }
      );
      req.setTimeout(this.timeoutMs, () => {
        req.destroy();
        reject(new CapiError(`Timeout after ${this.timeoutMs} ms`, 'TIMEOUT'));
      });
      req.on('error', err => reject(new CapiError(err.message, 'NETWORK')));
      req.write(body);
      req.end();
    });
  }
}

module.exports = { CapiClient, CapiError, buildRequestVG, buildWriteVG, parseVG, MAX_BATCH, MIN_GAP_MS };

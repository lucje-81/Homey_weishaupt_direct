'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { CapiClient, CapiError, buildRequestVG, buildWriteVG, parseVG } = require('../lib/capi');
const { FakeBoiler, MAC_TEXT } = require('./fake-boiler');
const fixtures = require('./fixtures/telegrams.json');

const REG = { mi: 0x07, mx: 0x00, ox: 0x2532, os: 0x00, vs: 2 }; // boiler temperature

async function withBoiler(opts, fn) {
  const boiler = await new FakeBoiler(opts).start();
  const client = new CapiClient({ host: '127.0.0.1', port: boiler.port, username: 'admin', password: 'secret', gapMs: 0, timeoutMs: 1500 });
  try {
    await fn(boiler, client);
  } finally {
    await boiler.stop();
  }
}

test('buildRequestVG reproduces every documented read request', () => {
  let checked = 0;
  for (const { req } of fixtures) {
    const f = parseVG(req);
    if (f.cm !== 0x01 && f.cm !== 0x11) continue;
    assert.equal(buildRequestVG({ cm: f.cm, mi: f.mi, mx: f.mx, ox: f.ox, os: f.os, vs: f.vs }), req);
    checked += 1;
  }
  assert.ok(checked > 40, `only ${checked} requests checked`);
});

test('parseVG: numeric, string and error telegrams', () => {
  const t = parseVG('020700253200000200aa');
  assert.deepEqual([t.cm, t.mi, t.mx, t.ox, t.os, t.vs], [2, 7, 0, 0x2532, 0, 2]);
  assert.equal(t.bytes.readUInt16BE(0), 0xaa);

  const s = parseVG('1206002505000010WEM-SG');
  assert.equal(s.text, 'WEM-SG');

  const e = parseVG('05010027f90200020001');
  assert.equal(e.cm, 5);

  assert.throws(() => parseVG('zz'), CapiError);
});

test('reads values from the (fake) boiler with the headers the browser UI uses', async () => {
  await withBoiler({}, async (boiler, client) => {
    const [r] = await client.read([REG]);
    assert.equal(r.ok, true);
    assert.equal(r.bytes.readUInt16BE(0), 0x00aa);

    const req = boiler.requests[0];
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/ajax/CanApiJson.json');
    assert.equal(req.headers.referer, `http://127.0.0.1/`);
    assert.equal(req.headers['content-type'], undefined);
    assert.equal(req.headers['user-agent'], undefined);
    assert.equal(req.headers.accept, undefined);
    const body = JSON.parse(req.body);
    assert.equal(body.SRC, 'DDC');
    assert.equal(body.CAPI.NN, 1);
    assert.equal(body.CAPI.N01.VG, '010700253200000200');
  });
});

test('splits large reads into batches of at most 5 telegrams', async () => {
  await withBoiler({}, async (boiler, client) => {
    const regs = Array.from({ length: 12 }, () => REG);
    const res = await client.read(regs);
    assert.equal(res.length, 12);
    assert.deepEqual(boiler.requests.map(r => JSON.parse(r.body).CAPI.NN), [5, 5, 2]);
  });
});

test('never sends two requests at the same time, even for concurrent callers', async () => {
  await withBoiler({}, async (boiler, client) => {
    await Promise.all([client.read([REG, REG]), client.read([REG]), client.readMac()]);
    assert.equal(boiler.maxActive, 1);
  });
});

test('keeps a minimum gap between requests', async () => {
  const boiler = await new FakeBoiler().start();
  const client = new CapiClient({ host: '127.0.0.1', port: boiler.port, username: 'admin', password: 'secret', gapMs: 250 });
  try {
    const t0 = Date.now();
    await client.read(Array.from({ length: 10 }, () => REG)); // 2 requests
    assert.ok(Date.now() - t0 >= 240, 'second request must wait for the gap');
  } finally {
    await boiler.stop();
  }
});

test('reports device errors per register instead of failing the whole read', async () => {
  const bad = '010700253200000200';
  await withBoiler({ overrides: { [bad]: '05070025320000020001' } }, async (boiler, client) => {
    const [a, b] = await client.read([REG, { mi: 0x07, mx: 0, ox: 0x2541, os: 0, vs: 1 }]);
    assert.equal(a.ok, false);
    assert.equal(a.error, 'device');
    assert.equal(b.ok, true);
  });
});

test('flags a response that belongs to a different register', async () => {
  await withBoiler({ overrides: { '010700253200000200': '020700253300000200aa' } }, async (boiler, client) => {
    const [a] = await client.read([REG]);
    assert.equal(a.ok, false);
    assert.equal(a.error, 'mismatch');
  });
});

test('wrong password -> CapiError AUTH', async () => {
  await withBoiler({}, async (boiler, client) => {
    client.configure({ host: '127.0.0.1', port: boiler.port, username: 'admin', password: 'wrong', gapMs: 0 });
    await assert.rejects(client.read([REG]), err => err instanceof CapiError && err.code === 'AUTH');
  });
});

test('HTTP 500 -> CapiError HTTP, hanging boiler -> TIMEOUT, closed port -> NETWORK', async () => {
  await withBoiler({}, async (boiler, client) => {
    boiler.mode = 'http500';
    await assert.rejects(client.read([REG]), err => err.code === 'HTTP');

    boiler.mode = 'hang';
    client.configure({ host: '127.0.0.1', port: boiler.port, username: 'admin', password: 'secret', gapMs: 0, timeoutMs: 300 });
    await assert.rejects(client.read([REG]), err => err.code === 'TIMEOUT');
  });

  const dead = new CapiClient({ host: '127.0.0.1', port: 1, username: 'a', password: 'b', gapMs: 0, timeoutMs: 500 });
  await assert.rejects(dead.read([REG]), err => err.code === 'NETWORK');
});

test('a failed request does not block the next caller', async () => {
  await withBoiler({}, async (boiler, client) => {
    boiler.mode = 'http500';
    await assert.rejects(client.read([REG]));
    boiler.mode = 'ok';
    const [r] = await client.read([REG]);
    assert.equal(r.ok, true);
  });
});

test('readMac and readHostname', async () => {
  await withBoiler({}, async (boiler, client) => {
    assert.equal(await client.readMac(), MAC_TEXT);
    assert.equal(await client.readHostname(), 'WEM-SG');
  });
});

test('write telegrams: command 03, header, value in vs bytes', () => {
  assert.equal(buildWriteVG({ mi: 2, mx: 0, ox: 0x2533, os: 2, vs: 1, value: 6 }), '030200253302000106');
  assert.equal(buildWriteVG({ mi: 2, mx: 1, ox: 0x253b, os: 2, vs: 2, value: 215 }), '030201253b02000200d7');
  assert.equal(buildWriteVG({ mi: 1, mx: 0, ox: 0x261e, os: 0, vs: 1, value: 3 }), '030100261e00000103');
});

test('write: acknowledged, refused and impossible values', async () => {
  const REGW = { mi: 0x02, mx: 0x00, ox: 0x2533, os: 0x02, vs: 1 };
  await withBoiler({}, async (boiler, client) => {
    assert.deepEqual(await client.write(REGW, 6), { ok: true, cm: 4 });
    assert.deepEqual(boiler.writes, ['030200253302000106']);

    // read-back returns what was written
    const [r] = await client.read([REGW]);
    assert.equal(r.bytes[0], 6);

    boiler.writeMode = 'reject';
    const refused = await client.write(REGW, 7);
    assert.equal(refused.ok, false);
    assert.equal(refused.error, 'device');

    await assert.rejects(client.write(REGW, 256), err => err.code === 'PROTOCOL', 'does not fit in one byte');
    await assert.rejects(client.write(REGW, -1), err => err.code === 'PROTOCOL');
    await assert.rejects(client.write(REGW, 1.5), err => err.code === 'PROTOCOL');
    assert.equal(boiler.writes.length, 2, 'invalid values never reach the boiler');
  });
});

test('write uses the same single-file queue as reading', async () => {
  const REGW = { mi: 0x02, mx: 0x00, ox: 0x2533, os: 0x02, vs: 1 };
  await withBoiler({}, async (boiler, client) => {
    await Promise.all([client.read([REGW, REGW]), client.write(REGW, 6), client.read([REGW])]);
    assert.equal(boiler.maxActive, 1);
  });
});

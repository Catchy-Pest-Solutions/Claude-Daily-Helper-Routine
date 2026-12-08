const test = require('node:test');
const assert = require('node:assert/strict');
const { createBriostack, serviceInstructionsPatch } = require('../lib/briostack');

function fakeFetch(responses) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : undefined });
    const { status = 200, body = '' } = responses.shift() || {};
    return { ok: status < 400, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
  };
  return { fetchImpl, calls };
}

const client = (fetchImpl) => createBriostack({ apiKey: 'test', baseUrl: 'https://example.test/rest/v1/', pauseMs: 0, fetchImpl });

test('patch body has only the fields given', () => {
  assert.deepEqual(serviceInstructionsPatch({ regular: 'Gate code 1234\nDog in yard' }), {
    regularServiceInstructions: 'Gate code 1234\nDog in yard',
  });
  assert.deepEqual(serviceInstructionsPatch({ initial: 'a', regular: 'b' }), {
    initialServiceInstructions: 'a',
    regularServiceInstructions: 'b',
  });
});

test('patch body rejects what Briostack would reject', () => {
  assert.throws(() => serviceInstructionsPatch({}), /initial and\/or regular/);
  assert.throws(() => serviceInstructionsPatch({ regular: '' }), /can't be empty/);
  assert.throws(() => serviceInstructionsPatch({ regular: '   ' }), /can't be empty/);
  assert.throws(() => serviceInstructionsPatch({ initial: 'x'.repeat(256) }), /256 characters/);
  assert.throws(() => serviceInstructionsPatch({ initial: 5 }), /must be a string/);
  assert.doesNotThrow(() => serviceInstructionsPatch({ initial: 'x'.repeat(255) }));
});

test('getServiceInstructions reads the single-service record', async () => {
  const { fetchImpl, calls } = fakeFetch([
    { body: { serviceId: '10002', initialServiceInstructions: 'First visit: full interior', regularServiceInstructions: 'Exterior only' } },
    { body: { serviceId: '10003' } },
  ]);
  const bs = client(fetchImpl);
  assert.deepEqual(await bs.getServiceInstructions('10004', '10002'), { initial: 'First visit: full interior', regular: 'Exterior only' });
  assert.deepEqual(await bs.getServiceInstructions('10004', '10003'), { initial: null, regular: null });
  assert.equal(calls[0].url, 'https://example.test/rest/v1/customers/10004/services/10002');
  assert.equal(calls[0].method, 'GET');
});

test('setServiceInstructions PATCHes only the given field', async () => {
  const { fetchImpl, calls } = fakeFetch([{ status: 204 }]);
  await client(fetchImpl).setServiceInstructions('10004', '10002', { regular: 'Exterior only' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'PATCH');
  assert.equal(calls[0].url, 'https://example.test/rest/v1/customers/10004/services/10002');
  assert.deepEqual(calls[0].body, { regularServiceInstructions: 'Exterior only' });
});

test('setServiceInstructions refuses bad text without calling Briostack', async () => {
  const { fetchImpl, calls } = fakeFetch([]);
  await assert.rejects(client(fetchImpl).setServiceInstructions('10004', '10002', { regular: '' }), /can't be empty/);
  assert.equal(calls.length, 0);
});

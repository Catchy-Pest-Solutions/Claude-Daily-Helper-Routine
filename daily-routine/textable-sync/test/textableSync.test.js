const test = require('node:test');
const assert = require('node:assert');
const { contactName, isReplaceableName, pickCustomerPerPhone, planContact, syncCustomerContact } = require('../contacts');

const cust = (id, status, phone, extra = {}) => ({ customerId: String(id), status, firstName: 'Jane', lastName: 'Smith', primaryPhone: { number: phone }, ...extra });

test('contactName: "First Last #id", skipping blank and "null" parts', () => {
  assert.strictEqual(contactName(cust(12345, 'Active', '')), 'Jane Smith #12345');
  assert.strictEqual(contactName({ customerId: '1', firstName: 'null', lastName: ' Smoky  Elk Rentals ' }), 'Smoky Elk Rentals #1');
  assert.strictEqual(contactName({ customerId: '2', firstName: null, lastName: '' }), '#2');
});

test('isReplaceableName: blank, phone-only or sync-written names only', () => {
  for (const n of [null, '', '  ', '+18285551234', '(828) 555-1234', 'Jane Smith #12345', 'Old Name #1']) assert.ok(isReplaceableName(n), n);
  for (const n of ['Jane Smith', 'Mom', 'Bob - gutter guy']) assert.ok(!isReplaceableName(n), n);
});

test('pickCustomerPerPhone: best status wins a shared number, then the newest record', () => {
  const byPhone = pickCustomerPerPhone([
    cust(10, 'Scratch', '+18285551234'),
    cust(11, 'Active', '+18285551234'),
    cust(9, 'Active', '+18285551234'),
    cust(20, 'Complete', '+18285550000'),
    cust(21, 'Scratch', '+18285550000'),
    cust(30, 'Active', ''),
    { customerId: '31', status: 'Active' },
  ]);
  assert.deepStrictEqual(Object.keys(byPhone).sort(), ['8285550000', '8285551234']);
  assert.strictEqual(byPhone['8285551234'].customerId, '11');
  assert.strictEqual(byPhone['8285550000'].customerId, '20');
});

test('planContact: creates, renames only replaceable names, fills email only when empty', () => {
  const c = cust(12345, 'Active', '+18285551234', { primaryEmail: { address: 'jane@example.com' } });
  assert.deepStrictEqual(planContact(c, null), { action: 'create', fields: { full_name: 'Jane Smith #12345', email: 'jane@example.com' } });
  assert.deepStrictEqual(planContact(c, { id: 'x', full_name: '+18285551234', email: '' }), { action: 'update', fields: { full_name: 'Jane Smith #12345', email: 'jane@example.com' } });
  assert.deepStrictEqual(planContact(c, { id: 'x', full_name: 'Jane (gutters)', email: '' }), { action: 'update', fields: { email: 'jane@example.com' } });
  assert.deepStrictEqual(planContact(c, { id: 'x', full_name: 'Jane Smith #12345', email: 'other@example.com' }), { action: 'unchanged', fields: {} });
  assert.deepStrictEqual(planContact(cust(1, 'Active', ''), null), { action: 'create', fields: { full_name: 'Jane Smith #1' } });
});

test('syncCustomerContact: looks up the number, then creates or updates; never throws', async () => {
  const calls = [];
  const client = (existing, fail) => ({
    findExisting: async (phones) => {
      calls.push(['find', phones]);
      if (fail) throw new Error('Textable down');
      return existing ? { [phones[0]]: existing } : {};
    },
    create: async (phone, fields) => calls.push(['create', phone, fields]),
    update: async (id, fields) => calls.push(['update', id, fields]),
  });
  const c = cust(5, 'Pending', '+1 (828) 555-1234');
  assert.strictEqual(await syncCustomerContact(c, client(null)), 'created');
  assert.deepStrictEqual(calls.slice(-2), [['find', ['8285551234']], ['create', '8285551234', { full_name: 'Jane Smith #5' }]]);
  assert.strictEqual(await syncCustomerContact(c, client({ id: 'abc', full_name: '+18285551234' })), 'updated');
  assert.deepStrictEqual(calls.at(-1), ['update', 'abc', { full_name: 'Jane Smith #5' }]);
  assert.strictEqual(await syncCustomerContact(c, client({ id: 'abc', full_name: 'Jane Smith #5' })), 'unchanged');
  assert.strictEqual(await syncCustomerContact(cust(6, 'Active', ''), client(null)), 'skipped (no phone)');
  assert.strictEqual(await syncCustomerContact(c, client(null, true)), 'failed: Textable down');
});

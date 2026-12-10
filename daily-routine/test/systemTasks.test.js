const test = require('node:test');
const assert = require('node:assert/strict');

const config = require('../src/callReview/config');
const { handleSystemTasks, systemTaskLines, parseBilling, parseDocument } = require('../src/callReview/systemTasks');

const NOW = Date.parse('2026-12-02T16:50:00Z');
const LINK = 'https://catchypestsolutions.briostack.com/office/documentSignature?authKey=abc_DEF-123';

function fakes({ tasks, customers, comms = {}, invoices = {}, textStatus = 'sent' }) {
  const calls = { patched: [], texts: [], emails: [], logged: [] };
  const brio = {
    listTasks: async () => tasks.map(({ description, ...t }) => t),
    getTask: async (id) => tasks.find((t) => t.taskId === id),
    getCustomer: async (id) => customers[id],
    listCommunications: async (id) => comms[id] || [],
    getCommunication: async (id, cid) => (comms[id] || []).find((c) => c.communicationId === cid),
    createCommunication: async (id, body) => {
      calls.logged.push({ id, ...body });
      return { communicationId: 'new' };
    },
    updateTask: async (id, body) => calls.patched.push({ id, ...body }),
    findInvoice: async (id) => invoices[id] || null,
    findCustomerById: async (id) => ({ amountDue: customers[id].amountDue }),
    getServiceById: async () => ({ serviceCategoryName: 'HomeShield - Signature Pest Control ' }),
  };
  const textable = {
    send: async (m) => {
      calls.texts.push(m);
      return textStatus;
    },
  };
  const sendMail = async (m) => calls.emails.push(m);
  return { brio, textable, sendMail, calls };
}

const beth = {
  firstName: 'BETH',
  lastName: 'Darnell',
  primaryPhone: { number: '+18285550100', textNotifications: true, contactMethodId: '1' },
  primaryEmail: { address: 'beth@example.com', contactMethodId: '2' },
  amountDue: 58,
};
const pleaseSign = {
  communicationId: 'c1',
  subject: 'Please sign: Service Agreement',
  date: '2026-11-25T08:20:50.346-07:00',
  createdBy: 'Steve',
  content: `Email sent to beth@example.com:<a href="${LINK}">Review</a><a href="${LINK}">again</a>`,
};
const docReview = {
  taskId: '1',
  taskTypeId: 'DOCUMENT_REVIEW',
  title: 'There is an oustanding electronic signature document.',
  createdDate: '2026-12-01T12:00:45.408-07:00',
  party: { partyId: '19935', firstName: 'Beth', lastName: 'Darnell' },
  description: 'The electronic signature document with ID 18173 on service 22012 has been outstanding for more than 2 days.',
};

test('parses task descriptions', () => {
  assert.deepEqual(parseDocument(docReview.description), { documentId: '18173', serviceId: '22012' });
  assert.deepEqual(parseBilling('Customer #17640 auto invoice payment for invoice #40784 for $1,029.00 on 11/28/2026 failed after 1 attempts with this message: Payment was not authorized.'), {
    invoiceId: '40784',
    amount: 1029,
    date: '11/28/2026',
    reason: 'Payment was not authorized',
  });
});

test('unsigned agreement: texts the link once, logs it, closes both tasks', async () => {
  const second = { ...docReview, taskId: '2' };
  const f = fakes({ tasks: [docReview, second], customers: { 19935: beth }, comms: { 19935: [pleaseSign] } });
  const r = await handleSystemTasks({ ...f, settings: config.systemTasks, nowMs: NOW });
  assert.equal(f.calls.texts.length, 1);
  assert.equal(f.calls.texts[0].to, '+18285550100');
  assert.match(f.calls.texts[0].message, /^Hi Beth, this is Dan with Catchy Pest Solutions/);
  assert.equal(f.calls.texts[0].message.split(LINK).length, 2, 'link appears once');
  assert.match(f.calls.logged[0].subject, /\(task 1\)/);
  assert.deepEqual(f.calls.patched.map((p) => [p.id, p.statusId]), [['1', 'ORDER_REQMNT_COMPLETED'], ['2', 'ORDER_REQMNT_COMPLETED']]);
  assert.deepEqual(r.problems, []);
});

test('unsigned agreement: no link or failed text leaves the task open', async () => {
  let f = fakes({ tasks: [docReview], customers: { 19935: beth } });
  let r = await handleSystemTasks({ ...f, settings: config.systemTasks, nowMs: NOW });
  assert.match(r.results[0].leftOpen, /Please sign/);
  assert.equal(f.calls.patched.length, 0);

  f = fakes({ tasks: [docReview], customers: { 19935: beth }, comms: { 19935: [pleaseSign] }, textStatus: 'failed: Textable 500' });
  r = await handleSystemTasks({ ...f, settings: config.systemTasks, nowMs: NOW });
  assert.equal(f.calls.patched.length, 0);
  assert.equal(f.calls.logged.length, 0);
  assert.equal(r.problems.length, 1);
});

test('retry: a task already logged is closed without another text', async () => {
  const done = { communicationId: 'c9', subject: '[AI TASK] Signing reminder text (task 1)', date: '2026-12-02T09:51:00-07:00' };
  const f = fakes({ tasks: [docReview], customers: { 19935: beth }, comms: { 19935: [pleaseSign, done] } });
  await handleSystemTasks({ ...f, settings: config.systemTasks, nowMs: NOW });
  assert.equal(f.calls.texts.length, 0);
  assert.equal(f.calls.patched.length, 1);
});

test('expired agreement: logs when it was emailed and closes', async () => {
  const expired = { ...docReview, taskTypeId: 'DOCUMENT_EXPIRED', createdDate: '2026-12-15T12:00:00-07:00', description: 'An electronic signature document with ID 18031 on service 21670 passed its expiration date and is now invalid.' };
  const f = fakes({ tasks: [expired], customers: { 19935: beth }, comms: { 19935: [pleaseSign] } });
  await handleSystemTasks({ ...f, settings: config.systemTasks, nowMs: Date.parse('2026-12-16T16:50:00Z') });
  assert.equal(f.calls.texts.length, 0);
  assert.match(f.calls.logged[0].content, /never signed the service agreement for HomeShield - Signature Pest Control .*emailed to them on Nov 25, 2026 by Steve/);
  assert.equal(f.calls.patched[0].statusId, 'ORDER_REQMNT_COMPLETED');
});

test('failed payment: texts and emails with the portal, or skips when already paid', async () => {
  const billing = {
    taskId: '5',
    taskTypeId: 'BILLING',
    title: 'Auto Invoice Payment Failed',
    party: { partyId: '17640', firstName: 'Tracy', lastName: 'Passmore' },
    description: 'Customer #17640 auto invoice payment for invoice #40784 for $29.00 on 11/28/2026 failed after 1 attempts with this message: Payment was not authorized.',
  };
  const tracy = { ...beth, firstName: 'Tracy', lastName: 'Passmore' };
  let f = fakes({ tasks: [billing], customers: { 17640: tracy }, invoices: { 40784: { totalAmount: 29, paidAmount: 0 } } });
  let r = await handleSystemTasks({ ...f, settings: config.systemTasks, nowMs: NOW });
  assert.match(f.calls.texts[0].message, /\$29\.00 on 11\/28 didn't go through \("Payment was not authorized"\)\. Your current balance is \$58\.00\./);
  assert.match(f.calls.texts[0].message, /to update your card, or update it yourself anytime in your customer portal at https:\/\/catchypestsolutions\.briostack\.com\/customer\/ \(just log in with your email address, beth@example\.com\)\. Thank you!$/);
  assert.match(f.calls.emails[0].bodyText, /Just log in with your email address, beth@example\.com\./);
  assert.equal(f.calls.emails[0].to, 'beth@example.com');
  assert.match(f.calls.emails[0].bodyText, /Payment was not authorized\./);
  assert.equal(f.calls.logged.length, 2);
  assert.equal(r.results[0].action, 'texted and emailed');
  assert.equal(f.calls.patched.length, 1);
  assert.match(systemTaskLines(r).join('\n'), /💳 Payment failed: Tracy Passmore \$29\.00 \(owes \$58\.00\) — texted and emailed, closed/);

  f = fakes({ tasks: [billing], customers: { 17640: tracy }, invoices: { 40784: { totalAmount: 29, paidAmount: 29 } } });
  r = await handleSystemTasks({ ...f, settings: config.systemTasks, nowMs: NOW });
  assert.equal(f.calls.texts.length + f.calls.emails.length, 0);
  assert.equal(f.calls.patched.length, 1);

  // An expired card says so in plain words, and the portal line still names the login email.
  const expiredCard = { ...billing, description: billing.description.replace('Payment was not authorized', 'The card has expired') };
  f = fakes({ tasks: [expiredCard], customers: { 17640: tracy }, invoices: { 40784: { totalAmount: 29, paidAmount: 0 } } });
  await handleSystemTasks({ ...f, settings: config.systemTasks, nowMs: NOW });
  assert.match(f.calls.texts[0].message, /didn't go through because the card on file has expired\./);
  assert.match(f.calls.texts[0].message, /to add your new card, or add it yourself anytime .*\(just log in with your email address, beth@example\.com\)\./);
  assert.match(f.calls.emails[0].bodyText, /The card we have on file has expired\./);

  // No email in Briostack: text only, no portal line.
  f = fakes({ tasks: [billing], customers: { 17640: { ...tracy, primaryEmail: null } }, invoices: { 40784: { totalAmount: 29, paidAmount: 0 } } });
  await handleSystemTasks({ ...f, settings: config.systemTasks, nowMs: NOW });
  assert.doesNotMatch(f.calls.texts[0].message, /portal/);
  assert.equal(f.calls.emails.length, 0);
});

test('dry run sends and closes nothing', async () => {
  const f = fakes({ tasks: [docReview], customers: { 19935: beth }, comms: { 19935: [pleaseSign] } });
  const r = await handleSystemTasks({ ...f, settings: config.systemTasks, nowMs: NOW, dryRun: true });
  assert.equal(f.calls.texts.length + f.calls.patched.length + f.calls.logged.length, 0);
  assert.match(r.results[0].message, /ready to sign/);
});

test('failed payment: an SMS log refused for an email-list contact method is retried on the phone', async () => {
  const billing = {
    taskId: '7',
    taskTypeId: 'BILLING',
    title: 'Auto Invoice Payment Failed',
    party: { partyId: '19935', firstName: 'Beth', lastName: 'Darnell' },
    description: 'Customer #19935 auto invoice payment for invoice #40784 for $49.00 on 12/07/2026 failed after 1 attempts with this message: Payment was not authorized.',
  };
  const listEntry = { communicationId: 'c5', subject: 'Newsletter', date: '2026-05-05T08:40:10-06:00', contactMethods: [{ contactMethodId: '37275', contactMethodType: 'UNKNOWN' }] };
  const f = fakes({ tasks: [billing], customers: { 19935: beth }, comms: { 19935: [listEntry] }, invoices: { 40784: { balance: 49 } } });
  const create = f.brio.createCommunication;
  f.brio.createCommunication = async (id, body) => {
    if (body.communicationTypeId === 'SMS' && body.contactMethods?.[0]?.contactMethodId === '37275') {
      throw new Error(`Briostack POST customers/${id}/communications -> 400 contactMethodType EMAIL_LIST is not allowed for SMS`);
    }
    return create(id, body);
  };
  const r = await handleSystemTasks({ ...f, settings: config.systemTasks, nowMs: NOW });
  assert.deepEqual(r.problems, []);
  assert.equal(f.calls.texts.length, 1);
  assert.equal(f.calls.logged.find((l) => l.communicationTypeId === 'SMS').contactMethods[0].contactMethodId, '1');
  assert.equal(f.calls.patched.length, 1);
});

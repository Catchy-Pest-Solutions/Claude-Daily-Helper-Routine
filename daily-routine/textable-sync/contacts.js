// Briostack customers -> ATS Texting (Textable) contacts. See README.md.
//
// Each phone number gets one contact named "First Last #<Briostack ID>",
// with the customer's email when the contact has none. Textable API facts
// (verified Dec 1, 2026):
// - POST /api/v2/contacts/duplicates {uid, phone_numbers (max 5000)}
//   returns {match_results: [{id, phone_number, full_name, email, lists}]}
//   for the numbers that already have a contact. Read-only.
// - POST /api/v2/contacts {uid, phone_number, full_name, email} creates;
//   PATCH /api/v2/contacts/{id} with only the fields to change updates.
// - The API has no custom fields, and GET never returns notes or opt-out,
//   so the sync writes only the name and email and never touches notes,
//   optedOut or isArchived.
const { normalizePhone } = require('../src/callReview/callAnalysis');

const BASE = 'https://atscall-txb.textable.app/api/v2/';

// Which customer names a phone number shared by several records: the most
// current relationship wins, then the newest record.
const STATUS_RANK = ['Active', 'Pending', 'Hold', 'Needs Review', 'Complete', 'Cancel In', 'Cancel Out', 'Scratch'];
const rank = (status) => {
  const i = STATUS_RANK.indexOf(status);
  return i === -1 ? STATUS_RANK.length : i;
};

const clean = (v) => (v == null || v === 'null' ? '' : String(v).trim());

// "Jane Smith #12345". Businesses usually have only a last name.
function contactName(customer) {
  const name = [clean(customer.firstName), clean(customer.lastName)].filter(Boolean).join(' ').replace(/\s+/g, ' ');
  return `${name} #${customer.customerId}`.trim();
}

// A name the sync may overwrite: blank, just a phone number (Textable's
// default), or one the sync wrote ("... #12345"). Names typed in the app
// are kept.
function isReplaceableName(name) {
  const n = clean(name);
  return !n || !/[a-z]/i.test(n) || /#\d+$/.test(n);
}

// Briostack list rows -> { phone10: customer } with one customer per number.
function pickCustomerPerPhone(customers) {
  const byPhone = {};
  for (const c of customers) {
    const phone = normalizePhone(c.primaryPhone?.number);
    if (!phone) continue;
    const cur = byPhone[phone];
    const better = !cur || rank(c.status) < rank(cur.status) || (rank(c.status) === rank(cur.status) && Number(c.customerId) > Number(cur.customerId));
    if (better) byPhone[phone] = c;
  }
  return byPhone;
}

// What to write for one number. existing = the contact's duplicates row, or
// null. Returns { action: 'create'|'update'|'unchanged', fields }.
function planContact(customer, existing) {
  const name = contactName(customer);
  const email = clean(customer.primaryEmail?.address ?? customer.email);
  if (!existing) return { action: 'create', fields: { full_name: name, ...(email ? { email } : {}) } };
  const fields = {};
  if (isReplaceableName(existing.full_name) && clean(existing.full_name) !== name) fields.full_name = name;
  if (!clean(existing.email) && email) fields.email = email;
  return { action: Object.keys(fields).length ? 'update' : 'unchanged', fields };
}

function createContactsClient({ uid, token, fetchImpl = fetch, pauseMs = 250 }) {
  const headers = { Authorization: `Bearer ${uid}:${token}`, 'Content-Type': 'application/json' };
  let requests = 0;

  async function call(method, path, body) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await fetchImpl(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
      requests++;
      const text = await res.text();
      if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
      if (res.status === 429) {
        await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
        continue;
      }
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        // not JSON
      }
      if (!res.ok) throw new Error(`Textable ${method} ${path.split('/')[0]} -> ${res.status} ${String(json?.message || json?.error || text).slice(0, 120)}`);
      return json;
    }
    throw new Error(`Textable ${method} ${path.split('/')[0]} kept returning 429`);
  }

  // { phone10: contact } for the numbers that already have a contact.
  async function findExisting(phones10) {
    const out = {};
    for (let i = 0; i < phones10.length; i += 5000) {
      const body = await call('POST', 'contacts/duplicates', { uid, phone_numbers: phones10.slice(i, i + 5000).map((p) => `+1${p}`) });
      for (const c of body?.match_results || []) {
        const p = normalizePhone(c.phone_number);
        if (p) out[p] = c;
      }
    }
    return out;
  }

  return {
    findExisting,
    create: (phone10, fields) => call('POST', 'contacts', { uid, phone_number: `+1${phone10}`, ...fields }),
    update: (id, fields) => call('PATCH', `contacts/${id}`, fields),
    requestCount: () => requests,
  };
}

// One customer's contact, for routines that just created or texted someone
// (the new-customer follow-up). customer: a Briostack customer record.
// Returns 'created', 'updated', 'unchanged', 'skipped (no phone)' or
// 'failed: ...'. Never throws.
async function syncCustomerContact(customer, client) {
  const phone = normalizePhone(customer.primaryPhone?.number ?? customer.phone);
  if (!phone) return 'skipped (no phone)';
  try {
    const existing = (await client.findExisting([phone]))[phone] || null;
    const { action, fields } = planContact(customer, existing);
    if (action === 'create') await client.create(phone, fields);
    else if (action === 'update') await client.update(existing.id, fields);
    return action === 'create' ? 'created' : action === 'update' ? 'updated' : 'unchanged';
  } catch (err) {
    return `failed: ${err.message}`;
  }
}

module.exports = { contactName, isReplaceableName, pickCustomerPerPhone, planContact, createContactsClient, syncCustomerContact, STATUS_RANK };

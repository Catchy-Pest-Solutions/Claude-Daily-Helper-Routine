#!/usr/bin/env node
// Names ATS Texting (Textable) contacts after Briostack customers. See
// README.md.
//
//   node textable-sync/sync.js [--apply] [--days N | --since ISO] [--limit N] [--out FILE]
//
// Without --apply it only reports what it would change. Without --days or
// --since it walks every customer (the backfill, ~50 Briostack requests);
// with them, only customers modified since then (the daily sync), plus the
// other records sharing each of their phone numbers. --limit caps the
// number of writes (testing). --out writes the per-contact details (names
// and numbers: keep it out of the repo).
//
// Prints one JSON line:
//   {"mode","customers","phones","create","update","unchanged","written","failed"}
require('../lead-followup/lib/proxy');
const fs = require('node:fs');
const { parseArgs } = require('../lead-followup/lib/env');
const { createBriostack } = require('../lead-followup/lib/briostack');
const { textableCredentials } = require('../src/callReview/textable');
const { pickCustomerPerPhone, planContact, createContactsClient } = require('./contacts');
const { normalizePhone } = require('../src/callReview/callAnalysis');

// Briostack date-time filters need a full timestamp with an offset.
const isoSince = (args) => {
  if (args.since) return new Date(args.since).toISOString().replace('Z', '+00:00');
  if (args.days) return new Date(Date.now() - Number(args.days) * 86400000).toISOString().replace('Z', '+00:00');
  return null;
};

// Every customer matching expr, 100 at a time by customerId.
async function listAll(brio, expr) {
  const all = [];
  let last = 0;
  for (;;) {
    const rows = await brio.listCustomers(`${expr ? `${expr} and ` : ''}customerId > ${last}`);
    if (!rows.length) break;
    all.push(...rows);
    last = rows[rows.length - 1].customerId;
    if (rows.length < 100) break;
  }
  return all;
}

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ['days', 'since', 'limit', 'out'], flags: ['apply'] });
  const creds = textableCredentials();
  if (!creds) throw new Error('missing TEXTABLE_ACCOUNT_UID / TEXTABLE_API_TOKEN');
  const brio = createBriostack({ pauseMs: 700 });
  const textable = createContactsClient(creds);
  const since = isoSince(args);

  let customers;
  if (since) {
    // Changed records, then everyone sharing their numbers, so a shared
    // number is still named after the right record.
    const changed = await listAll(brio, `modifiedDate > "${since}"`);
    const phones = [...new Set(changed.map((c) => c.primaryPhone?.number).filter((p) => normalizePhone(p)))];
    const byId = new Map(changed.map((c) => [c.customerId, c]));
    for (const p of phones) for (const c of await brio.findCustomersByPhone(p)) byId.set(c.customerId, c);
    customers = [...byId.values()];
  } else {
    customers = await listAll(brio, '');
  }

  const byPhone = pickCustomerPerPhone(customers);
  const phones = Object.keys(byPhone);
  const existing = await textable.findExisting(phones);

  const counts = { create: 0, update: 0, unchanged: 0, written: 0, failed: 0 };
  const details = [];
  const limit = args.limit ? Number(args.limit) : Infinity;
  for (const phone of phones) {
    const c = byPhone[phone];
    const { action, fields } = planContact(c, existing[phone] || null);
    counts[action]++;
    const row = { customerId: c.customerId, status: c.status, phone, action, fields, was: existing[phone] ? { name: existing[phone].full_name, email: existing[phone].email } : null };
    if (args.apply && action !== 'unchanged' && counts.written + counts.failed < limit) {
      try {
        if (action === 'create') await textable.create(phone, fields);
        else await textable.update(existing[phone].id, fields);
        counts.written++;
        row.result = 'ok';
      } catch (err) {
        counts.failed++;
        row.result = err.message;
      }
    }
    details.push(row);
  }

  if (args.out) fs.writeFileSync(args.out, JSON.stringify({ generatedAt: new Date().toISOString(), since, apply: !!args.apply, details }, null, 2));
  const failures = details.filter((d) => d.result && d.result !== 'ok').slice(0, 5).map((d) => `${d.customerId}: ${d.result}`);
  console.log(JSON.stringify({ mode: args.apply ? 'apply' : 'dry-run', since, customers: customers.length, phones: phones.length, ...counts, ...(failures.length ? { firstFailures: failures } : {}) }));
  if (counts.failed) process.exitCode = 1;
}

main().catch((err) => {
  console.log(JSON.stringify({ error: err.message }));
  process.exitCode = 1;
});

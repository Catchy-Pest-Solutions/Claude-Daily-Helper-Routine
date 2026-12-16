#!/usr/bin/env node
// Step 1 of a sent quote. Reads the rep's submission from Drive, looks the
// customer up in Briostack, recomputes the price and writes the work folder:
//   $S/record.json    the quote record (lib/record.js)
//   $S/contact.json   who gets the text and email (test mode: Daniel)
//   $S/photos/*.jpg   the photos of the problems
//   $S/signature.png  the customer's signature, when they signed on site
//   $S/brief.json     what the routine writes words.json from (also printed)
//
//   node daily-routine/remediation-quote/collect.js --event $S/payload.json --out $S
//
// Prints one JSON status: collected | already_sent (a record exists for
// this draft) | error.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('../lead-followup/lib/env');
const { createBriostack } = require('../lead-followup/lib/briostack');
const drive = require('./lib/drive');
const R = require('./lib/record');
const P = require('./lib/pricing');
const { loadConfig, readJson, writeJson, normalizePhone, parseEvent } = require('./lib/common');

async function customerFacts(brio, customerId, config) {
  const c = await brio.getCustomer(customerId);
  if (!c) throw new Error(`no Briostack customer ${customerId}`);
  const services = await brio.getServices(customerId);
  const notPlan = (n) => config.notPlanCategories.some((x) => String(n || '').toLowerCase().includes(x));
  const plans = services.filter((s) => s.statusId === 'CSC_ACTIVE' && !notPlan(s.serviceCategoryName)).map((s) => s.serviceCategoryName);
  const open = services.find((s) => String(s.serviceCategoryId) === config.briostack.categoryId && ['CSC_ACTIVE', 'CSC_PENDING'].includes(s.statusId));
  const a = c.primaryAddress || {};
  const first = String(c.firstName || '').trim();
  return {
    customerId: String(customerId),
    name: [first, c.lastName].filter(Boolean).join(' ').trim(),
    first: first || String(c.lastName || '').trim(),
    address: [a.address, a.city, a.stateOrProvince].filter(Boolean).join(', '),
    street: a.address || '',
    plans,
    serviceId: open ? String(open.serviceId) : null,
    email: c.primaryEmail?.address || null,
    phones: [c.primaryPhone, c.secondaryPhone].filter((p) => p?.number && p.textNotifications !== false).map((p) => normalizePhone(p.number)).filter(Boolean),
    contactIds: { phone: c.primaryPhone?.contactMethodId || null, email: c.primaryEmail?.contactMethodId || null },
    raw: { primaryAddress: c.primaryAddress },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ['event', 'out'] });
  const out = args.out;
  if (!out || !args.event) throw new Error('usage: collect.js --event <payload.json> --out <dir>');
  const event = parseEvent(fs.readFileSync(args.event, 'utf8'));
  if (event.event !== 'remediation_quote') throw new Error(`not a quote event: ${event.event}`);
  const config = loadConfig();
  fs.mkdirSync(path.join(out, 'photos'), { recursive: true });

  const prior = await drive.findRecords({ draftId: event.draftId });
  if (prior.length) {
    const status = { status: 'already_sent', quoteId: prior[0].appProperties.quoteId };
    writeJson(path.join(out, 'collect.json'), status);
    return console.log(JSON.stringify(status));
  }

  const submission = await drive.readJson(event.submissionFileId);
  if (submission.rep !== event.rep || submission.draftId !== event.draftId) throw new Error('the submission does not match the event');
  const brio = createBriostack();
  const customer = await customerFacts(brio, submission.customerId, config);
  const record = R.buildRecord({ submission, config, customer });
  record.folderId = event.folderId;

  // Photos of the problems (the PDF shows up to 3 per problem).
  const files = await drive.listFolder(event.folderId);
  const names = new Map(files.map((f) => [f.id, f.name]));
  let count = 0;
  for (const item of record.checklist) {
    for (const id of item.photos) {
      if (!names.has(id)) continue;
      fs.writeFileSync(path.join(out, 'photos', `${id}.jpg`), await drive.download(id));
      count++;
    }
  }

  // The customer's signature (signed on site): the PDF's agreement page.
  const sig = record.accepted?.signature;
  if (sig) {
    if (!names.has(sig.fileId)) throw new Error('the signature is not in the quote folder');
    fs.writeFileSync(path.join(out, 'signature.png'), await drive.download(sig.fileId));
  }

  const test = config.testMode;
  const contact = {
    test,
    textTo: test ? (config.testPhone ? normalizePhone(config.testPhone) : null) : customer.phones[0] || null,
    emailTo: test ? config.testEmail : customer.email,
    customerPhone: customer.phones[0] || null,
    customerEmail: customer.email,
    contactIds: customer.contactIds,
    serviceAddress: customer.raw.primaryAddress || null,
  };
  writeJson(path.join(out, 'record.json'), record);
  writeJson(path.join(out, 'contact.json'), contact);

  // pdfPhotos: the photos the PDF shows for each problem (the first 3 that
  // downloaded), as files to look at for the red circles (words.json).
  const pdfPhotos = (p) => p.photos.filter((id) => fs.existsSync(path.join(out, 'photos', `${id}.jpg`))).slice(0, 3)
    .map((id) => ({ id, file: path.join(path.resolve(out), 'photos', `${id}.jpg`) }));
  const problems = R.problems(record).map((p) => ({ key: p.key, label: p.label, reading: p.reading, repNote: p.note, photos: p.photos.length, pdfPhotos: pdfPhotos(p), coveredBy: p.coveredBy, outOfScope: p.outOfScope }));
  const brief = {
    quoteId: record.quoteId,
    customerFirst: customer.first,
    rep: record.rep.name,
    scopes: record.scopes,
    homeownerHome: record.homeownerHome,
    problems,
    clear: record.checklist.filter((c) => c.status === 'clear').map((c) => c.label),
    couldNotCheck: record.checklist.filter((c) => c.status === 'unknown').map((c) => `${c.label}${c.note ? ` (${c.note})` : ''}`),
    repNotes: record.notes,
    options: Object.fromEntries(P.OPTIONS.map((k) => [k, { name: record.options[k].name, total: record.options[k].total, lines: record.options[k].lines.filter((l) => l.text).map((l) => l.text) }])),
    write: 'words.json: { "summary": "2-4 plain sentences for the customer: what we found and what the work fixes", "findings": { "<problem key>": "one or two sentences about that problem, from the rep note" } }',
  };
  writeJson(path.join(out, 'brief.json'), brief);
  const status = { status: 'collected', quoteId: record.quoteId, customer: customer.name, customerId: customer.customerId, rep: record.rep.name, scopes: record.scopes, essential: record.options.essential.total, complete: record.options.complete.total, photos: count, test, textTo: !!contact.textTo, emailTo: !!contact.emailTo };
  writeJson(path.join(out, 'collect.json'), status);
  console.log(JSON.stringify(status));
  console.log(JSON.stringify(brief, null, 1));
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`collect failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { customerFacts, readJson };

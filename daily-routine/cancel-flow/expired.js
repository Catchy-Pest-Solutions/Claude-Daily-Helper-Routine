#!/usr/bin/env node
// Cancel form, follow-up: links that expired without the customer finishing
// the form (Daniel, Dec 19, 2026). For each one, adds a Communications entry
// "[AI TASK] Cancel form not finished (task N)" so the office sees that the
// customer never answered and nothing was cancelled or paused. Sends nothing
// to the customer. Once per link (the entry is the marker), so it's safe to
// re-run. Test-mode links are left out.
//
//   node daily-routine/cancel-flow/expired.js [--days 7] [--dry-run]
//
// Prints one JSON line: { checked, logged: [{ name, customerId, taskId, form }], skipped, failed }.
// The daily summary routine runs it (daily-summary/ROUTINE_PROMPT.md, Step 9C).
require('../lead-followup/lib/proxy');
const fs = require('node:fs');
const path = require('node:path');
const { requireEnv, parseArgs } = require('../lead-followup/lib/env');
const { createBriostack } = require('../lead-followup/lib/briostack');
const cal = require('../src/callReview/calendar');
const rules = require('./lib/rules');
const drive = require('./lib/drive');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ['days'], flags: ['dry-run'] });
  const dry = !!args['dry-run'];
  const days = Math.max(1, Math.min(60, Number(args.days) || 7));
  const brio = createBriostack({ apiKey: requireEnv(['BRIOSTACK_API_KEY']).BRIOSTACK_API_KEY });
  const nowMs = Date.now();

  // One extra day so a link made just before the window still counts for "newer link" checks.
  const files = await drive.listRecords(config.driveFolderName, days + 1);
  const records = [];
  for (const f of files) records.push(await drive.loadRecordById(f.id).catch(() => null));
  const inWindow = records.filter((r) => r && Date.parse(r.expiresAt) >= nowMs - days * 86400000);

  const comms = {};
  for (const r of inWindow) {
    const id = String(r.customerId || '');
    if (id && !r.testMode && !(id in comms)) comms[id] = await brio.listCommunications(id).catch(() => null);
  }
  // Customers whose Communications tab didn't load are left for the next run.
  const decisions = rules.expiredLinks(records.filter(Boolean), (id) => comms[id] || null, nowMs)
    .filter((d) => inWindow.includes(d.record))
    .map((d) => (d.action === 'log' && comms[String(d.record.customerId)] === null ? { ...d, action: 'fail', why: 'Communications tab did not load' } : d));

  const logged = [];
  const failed = [];
  for (const d of decisions.filter((x) => x.action === 'log')) {
    const r = d.record;
    const customerId = String(r.customerId);
    const entry = {
      name: r.page?.firstName || null,
      customerId,
      taskId: r.taskId,
      form: d.mode,
      sent: `${cal.formatDay(Date.parse(r.createdAt))} ${cal.formatTime(Date.parse(r.createdAt))}`,
    };
    if (dry) {
      logged.push({ ...entry, result: 'not logged (dry run)' });
      continue;
    }
    try {
      // Briostack requires a contact method: an existing entry's, else the customer's phone or email.
      let cm = rules.contactMethodFor(comms[customerId]);
      if (!cm) {
        const c = await brio.getCustomer(customerId);
        cm = rules.contactMethodFor([], c.primaryPhone?.contactMethodId || c.primaryEmail?.contactMethodId);
      }
      if (!cm) throw new Error('no phone or email contact method on the customer');
      await brio.createCommunication(customerId, {
        subject: rules.expiredMarker(r.taskId, d.mode),
        content: rules.expiredNote({
          record: r,
          mode: d.mode,
          sentLabel: entry.sent,
          expiredLabel: `${cal.formatDay(Date.parse(r.expiresAt))} ${cal.formatTime(Date.parse(r.expiresAt))}`,
        }),
        communicationTypeId: 'SMS',
        date: cal.easternIso(nowMs),
        ...(cm ? { contactMethods: [{ contactMethodId: cm }] } : {}),
      });
      logged.push({ ...entry, result: 'logged' });
    } catch (e) {
      failed.push({ ...entry, error: String(e.message).slice(0, 160) });
    }
  }
  for (const d of decisions.filter((x) => x.action === 'fail')) failed.push({ customerId: String(d.record.customerId), taskId: d.record.taskId, error: d.why });

  console.log(JSON.stringify({ dryRun: dry, days, checked: decisions.length, logged, skipped: decisions.filter((x) => x.action === 'skip').length, failed }));
}

main().catch((err) => {
  console.error(err.stack || String(err));
  process.exit(1);
});

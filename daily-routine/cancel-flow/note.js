#!/usr/bin/env node
// Adds the routine's AI back-office summary to a task as a task note.
//
//   node daily-routine/cancel-flow/note.js --task ID --file $S/summary.txt [--subject TEXT]
require('../lead-followup/lib/proxy');
const fs = require('node:fs');
const { requireEnv, parseArgs } = require('../lead-followup/lib/env');
const { createBriostack } = require('../lead-followup/lib/briostack');

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ['task', 'file', 'subject'] });
  if (!args.task || !args.file) throw new Error('usage: note.js --task ID --file summary.txt');
  const detail = fs.readFileSync(args.file, 'utf8').trim().slice(0, 8000);
  if (!detail) throw new Error('the summary file is empty');
  const brio = createBriostack({ apiKey: requireEnv(['BRIOSTACK_API_KEY']).BRIOSTACK_API_KEY });
  await brio.addTaskNote(args.task, { subject: args.subject || '[AI TASK] Account summary (internal)', detail });
  console.log(JSON.stringify({ status: 'noted', task: args.task, chars: detail.length }));
}

main().catch((err) => {
  console.error(err.stack || String(err));
  process.exit(1);
});

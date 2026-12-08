#!/usr/bin/env node
// Daily call review. Pulls the ATS call log for the run window, finds
// missed calls nobody has returned, looks each caller up in Briostack,
// creates callback tasks, and prints the Slack messages for the routine to
// send.
//
// Usage: node src/callReview/run.js [--dry-run] [--now=2026-09-30T16:05:00Z]
//   --dry-run   look everything up but don't create Briostack tasks
//   --now=ISO   pretend the run happens at this instant (for testing)
//
// Prints one JSON object:
//   { status: "ok" | "skipped" | "error", window, ownerMessage,
//     officeOnlyMessage, officeOnlyThread, officeOnlyInstructions, tasks,
//     followUpTexts, likelyRobocalls, apiUsage, problems }
// Missed callers who aren't in Briostack also get a follow-up text
// (followUpText.js; config.textFollowUp.mode). --dry-run only previews them.
// The routine DMs ownerMessage to Daniel and posts officeOnlyMessage (a
// one-line summary) to #office-only, with officeOnlyThread (the to-do list)
// as a thread reply under it. officeOnlyMessage is null only when the run
// failed; officeOnlyThread is null when there's nothing to do.
const path = require('node:path');

try {
  process.loadEnvFile(path.join(__dirname, '..', '..', '..', '.env'));
} catch {
  // No .env file: rely on the routine's environment variables.
}

const config = require('./config');
const cal = require('./calendar');
const { createAtsClient } = require('./atsClient');
const { createBriostackCallbackClient } = require('./briostack');
const { analyzeCalls, dailyTotals, formatPhone } = require('./callAnalysis');
const { buildTask } = require('./taskBuilder');
const reports = require('./reports');
const { sendFollowUpTexts } = require('./followUpText');
const { createTextableClient, textableCredentials } = require('./textable');
const { handleSystemTasks, createMailer } = require('./systemTasks');

// Pull a little before the window so calls that straddle the start are
// seen whole (and then excluded, since they belong to the previous run).
const LEAD_IN_MS = 30 * 60 * 1000;

function parseArgs(argv) {
  const args = { dryRun: false, nowMs: Date.now() };
  for (const a of argv) {
    if (a === '--dry-run') args.dryRun = true;
    else if (a.startsWith('--now=')) args.nowMs = Date.parse(a.slice(6));
  }
  return args;
}

async function runCallReview({ nowMs, dryRun, ats, brio, textable = null, systemTasks = null }) {
  const window = cal.runWindow(nowMs);
  if (window.skip) return { status: 'skipped', window, reason: `${window.today} is ${window.reason}` };

  const problems = [];
  let step = 'ATS call log';
  try {
    const legs = await ats.searchCalls(window.startMs - LEAD_IN_MS, nowMs);

    step = 'ATS texts';
    let texts = null;
    let outboundTexts = [];
    try {
      const inbound = await ats.searchInboundTexts(window.startMs, nowMs);
      outboundTexts = await ats.searchOutboundTexts(window.startMs, nowMs);
      texts = { inbound: inbound.length, outbound: outboundTexts.length };
    } catch (err) {
      problems.push(`Couldn't read ATS texts: ${err.message}`);
    }

    step = 'call analysis';
    const analysis = analyzeCalls(legs, { ...window, nowMs }, config, { outboundTexts });

    step = 'Briostack';
    const canCreate = Boolean(brio && config.taskTypeId && !dryRun);
    const tasks = [];
    const alreadyOpen = [];
    const likelyRobocalls = [];
    const textCandidates = [];
    let openTasks = null;
    if (brio) {
      try {
        openTasks = await brio.listOpenTasks();
      } catch (err) {
        problems.push(`Couldn't check Briostack for open tasks, so duplicates are possible: ${err.message}`);
      }
    }
    for (const entry of analysis.needsCallback) {
      if ((openTasks || []).some((t) => String(t.title || '').includes(formatPhone(entry.phone)))) {
        alreadyOpen.push(entry);
        continue;
      }
      let customer = null;
      let lookedUp = false;
      if (brio) {
        try {
          customer = await brio.findCustomerByPhone(entry.phone, entry.callerNameIsPlace ? null : entry.callerName);
          lookedUp = true;
        } catch (err) {
          problems.push(`Briostack lookup failed for ${formatPhone(entry.phone)}: ${err.message}`);
        }
      }
      // Only skip the task once Briostack confirms it isn't a customer.
      if (entry.robocallPattern && lookedUp && !customer) {
        likelyRobocalls.push(entry);
        continue;
      }
      const task = buildTask(entry, customer, { config, today: window.today, checkedAtMs: nowMs, lookedUp });
      task.summary = reports.missSummary(entry);
      task.shortSummary = reports.missSummary(entry, { short: true });
      task.outcome = entry.misses[0].outcome;
      task.missCount = entry.misses.length;
      task.firstMissMs = entry.misses[0].startMs;
      tasks.push(task);
      if (!customer) textCandidates.push({ task, lookedUp });
    }

    // Follow-up texts go out before the tasks are made, so a task can say
    // the caller was texted.
    step = 'follow-up texts';
    const followUp = await sendFollowUpTexts({ candidates: textCandidates, textable, settings: config.textFollowUp, nowMs, dryRun, problems });
    for (const r of followUp.results) {
      if (r.status !== 'sent') continue;
      const task = tasks.find((t) => t.phone === r.phone);
      task.texted = true;
      task.description = task.description.replace(
        /\nCreated automatically/,
        `\nTexted them ${cal.formatDay(r.sentAtMs)} ${cal.formatTime(r.sentAtMs)} asking for a good time to call. Check ATS Texting for a reply before calling.\nCreated automatically`,
      );
    }

    step = 'Briostack';
    if (canCreate) {
      for (const task of tasks) {
        try {
          task.briostackTaskId = await brio.createTask(task);
          task.created = true;
        } catch (err) {
          task.error = err.message;
          problems.push(`Couldn't create the task for ${task.displayName} ${task.phone}: ${err.message}`);
        }
      }
    }
    if (!brio) problems.push("Briostack isn't connected (BRIOSTACK_API_KEY missing), so no tasks were created.");
    else if (!config.taskTypeId) problems.push('No callback task type is set in config.js yet, so no Briostack tasks were created.');
    if (dryRun) problems.push('Dry run: tasks were built but not created in Briostack.');

    const doubleCallMisses = analysis.missedCalls.filter(
      (m) => m.handled?.doubleCall && !m.handled.doubleCall.followed && m.callerType !== 'current',
    );

    // Briostack's automatic tasks (signatures, failed payments). Never fails
    // the run; anything unfinished stays open and lands in problems.
    step = 'Briostack automatic tasks';
    let systemTaskResult = null;
    if (systemTasks) {
      try {
        systemTaskResult = await systemTasks({ nowMs, dryRun });
        problems.push(...systemTaskResult.problems);
      } catch (err) {
        problems.push(`Couldn't handle Briostack's automatic tasks (they're still open): ${err.message}`);
      }
    }

    step = 'weekly trend';
    let weekly = null;
    if (isFirstRunOfWeek(window)) {
      try {
        weekly = await weeklyTrend(ats, window);
      } catch (err) {
        problems.push(`Weekly trend skipped: ${err.message}`);
      }
    }

    const apiUsage = {
      ats: ats.requestCount(),
      briostack: (brio ? brio.requestCount() : 0) + (systemTaskResult?.requests || 0),
      textable: textable ? textable.requestCount() : 0,
    };
    const robocalls = likelyRobocalls.map((e) => ({ phone: e.phone, callerName: e.callerName, calls: e.misses.length, summary: reports.missSummary(e) }));
    return {
      status: 'ok',
      window: { ...window, label: reports.windowLabel(window) },
      tasks,
      apiUsage,
      problems,
      ...officeOnly(reports.officeOnlyPost({ tasks, doubleCallMisses, earlierOpen: earlierCallbackTasks(openTasks, nowMs), config })),
      followUpTexts: followUp,
      systemTasks: systemTaskResult,
      alreadyOpen: alreadyOpen.map((e) => e.phone),
      likelyRobocalls: robocalls,
      ownerMessage: reports.fitOwnerReport({ window, analysis, tasks, followUp, alreadyOpen, likelyRobocalls: robocalls, texts, apiUsage, problems, weekly, doubleCallMisses, systemTasks: systemTaskResult, config }),
    };
  } catch (err) {
    return {
      status: 'error',
      window,
      step,
      error: err.message,
      ownerMessage: reports.failureReport({ step, error: err.message, window, config }),
      officeOnlyMessage: null,
      officeOnlyThread: null,
    };
  }
}

// #office-only gets a short summary in the channel and the to-do list as a
// thread reply under it.
function officeOnly({ summary, thread }) {
  return {
    officeOnlyMessage: summary,
    officeOnlyThread: thread,
    officeOnlyInstructions: thread
      ? 'Post officeOnlyMessage to #office-only (C09LNB93MQW), then post officeOnlyThread as a thread reply to that message (thread_ts = its ts). Both exactly as written.'
      : 'Post officeOnlyMessage to #office-only (C09LNB93MQW) exactly as written. No thread reply.',
  };
}

// Callback tasks from earlier runs still open in Briostack, per person.
// Fetched before today's tasks were made, so none of today's are counted.
// Field names follow what POST /tasks accepts (employeeId, dueDate); a task
// without them still counts, under "Unassigned" and not overdue.
function earlierCallbackTasks(openTasks, nowMs) {
  if (!openTasks) return null;
  const nameOf = Object.fromEntries(Object.values(config.staff).map((s) => [String(s.briostackEmployeeId), s.name]));
  const byPerson = {};
  let total = 0;
  for (const t of openTasks) {
    if (!/Call back \(/.test(String(t.title || ''))) continue;
    const name = nameOf[String(t.employeeId ?? t.employee?.employeeId ?? '')] || 'Unassigned';
    byPerson[name] = byPerson[name] || { open: 0, overdue: 0 };
    byPerson[name].open++;
    const due = Date.parse(t.dueDate || '');
    if (Number.isFinite(due) && due < nowMs) byPerson[name].overdue++;
    total++;
  }
  return { total, byPerson };
}

// Monday's run (or the day after a Monday holiday) carries the weekly trend.
function isFirstRunOfWeek(window) {
  return cal.weekdayOf(window.today) <= cal.weekdayOf(window.startDate);
}

// Totals for the last N full weeks (Mon 00:00 -> Mon 00:00, Eastern).
async function weeklyTrend(ats, window) {
  const thisMonday = cal.addDays(window.today, -((cal.weekdayOf(window.today) + 6) % 7));
  const weeks = [];
  for (let i = config.weeklyTrendWeeks; i >= 1; i--) {
    const from = cal.addDays(thisMonday, -7 * i);
    weeks.push({ from, fromMs: cal.easternToMs(from), toMs: cal.easternToMs(cal.addDays(from, 7)) });
  }
  const legs = await ats.searchCalls(weeks[0].fromMs, weeks[weeks.length - 1].toMs);
  return weeks.map((wk) => {
    const days = Object.values(dailyTotals(legs, wk.fromMs, wk.toMs, config));
    const sum = (k) => days.reduce((s, d) => s + d[k], 0);
    return {
      label: cal.formatDay(wk.fromMs).replace(/^\w+, /, ''),
      inbound: sum('inbound'),
      answered: sum('answered'),
      missed: sum('missed'),
      newCalls: sum('newCalls'),
      newMissed: sum('newMissed'),
    };
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const env = process.env;
  const ats = createAtsClient({ username: env.ATS_USERNAME, password: env.ATS_PASSWORD, customerId: config.atsCustomerId });
  const brio = env.BRIOSTACK_API_KEY
    ? createBriostackCallbackClient({ baseUrl: env.BRIOSTACK_BASE_URL || 'https://catchypestsolutions.briostack.io/rest/v1/', apiKey: env.BRIOSTACK_API_KEY, config })
    : null;
  const creds = textableCredentials(env);
  const textable = creds ? createTextableClient(creds) : null;
  // Briostack's automatic tasks use the fuller Briostack client from the
  // new-customer follow-up (communications, task updates).
  let systemTasks = null;
  if (env.BRIOSTACK_API_KEY && config.systemTasks?.enabled) {
    const { createBriostack } = require('../../lead-followup/lib/briostack');
    const brio2 = createBriostack();
    const sendMail = createMailer(config.systemTasks);
    systemTasks = async ({ nowMs, dryRun }) => {
      const r = await handleSystemTasks({ brio: brio2, textable, sendMail, settings: config.systemTasks, nowMs, dryRun });
      return { ...r, requests: brio2.requestCount() };
    };
  }
  const result = await runCallReview({ ...args, ats, brio, textable, systemTasks });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

if (require.main === module) {
  main().catch((err) => {
    process.stdout.write(
      JSON.stringify({ status: 'error', step: 'startup', error: err.message, ownerMessage: reports.failureReport({ step: 'startup', error: err.message, config }) }, null, 2) + '\n',
    );
  });
}

module.exports = { runCallReview, isFirstRunOfWeek, earlierCallbackTasks };

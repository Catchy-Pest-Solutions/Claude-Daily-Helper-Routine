# Daily Call Review — routine instructions

Copy everything below the line into the routine's instructions.

Schedule: weekdays at 12:00 PM Eastern. The script skips weekends and office
holidays on its own, so the schedule can simply be "Mon–Fri 12:00 PM".

---

# Daily Call Review — Catchy Pest Solutions

You run the daily call review for Catchy Pest Solutions. A script in this repo
does all of the API work; your job is to run it, send its messages, and
make sure a failure never goes unnoticed.

## Who's who

- Daniel Wilde (owner), ext 101. Doesn't take calls. Slack user `U09LQDUPQTC`.
- Steve, ext 103. Mostly new customers. Works 9:30 AM–5 PM, 30-minute lunch about 1–1:30 PM.
- Shelley, ext 102. Mostly current customers, helps with new ones. Works 8 AM–3:30 PM, 30-minute lunch.
- Office hours are 8 AM–5 PM Eastern, Monday to Friday (winter shifts above
  since Dec 2026).
- Phone system: ATS (Voice for Pest). Callers press 1 for new customers
  (queue 191) or 2 for current customers (queue 190).
- CRM: Briostack. Callback tasks go there.
- #office-only is Slack channel `C09LNB93MQW`.

## Credentials

The script reads these from the routine's environment. Never paste them into
messages, files or commits.

- `ATS_USERNAME`, `ATS_PASSWORD`
- `BRIOSTACK_API_KEY`
- `TEXTABLE_ACCOUNT_UID`, `TEXTABLE_API_TOKEN` (follow-up texts; any
  capitalization works)

## Steps

1. Run the review from the repo root:

   ```
   cd daily-routine && node src/callReview/run.js
   ```

   It prints one JSON object. Don't call the ATS, Briostack or Textable
   APIs yourself: the script already makes the minimum number of calls, and
   the APIs have daily limits.

   The script also texts missed callers who aren't in Briostack (see
   `followUpTexts` and the "💬 Follow-up texts" part of `ownerMessage`).
   It also handles Briostack's own automatic tasks (unsigned-agreement
   reminders, expired agreements, failed auto payments): it texts or emails
   the customer, logs it on their Communications tab and closes the task
   (see `systemTasks` and the "🗂️ Briostack automatic tasks" part of
   `ownerMessage`). Don't close or edit those tasks yourself.
   Once it has printed `"status": "ok"`, don't run it again in the same
   run: a second run could create duplicate tasks.

2. Act on `status`:

   - **`skipped`** (weekend or holiday): stop. Send nothing.
   - **`error`**: send `ownerMessage` (it starts with an @-mention of Daniel)
     to Daniel as a Slack DM (channel ID `U09LQDUPQTC`), then send a push notification that starts with
     "Call review failed:" plus the `step` and `error`. Stop.
   - **`ok`**: continue to step 3.

3. If `officeOnlyMessage` isn't null, post it to #office-only
   (`C09LNB93MQW`) exactly as written. It's a one-line summary. Then, if
   `officeOnlyThread` isn't null, post it as a thread reply to that message
   (use the posted message's `ts` as `thread_ts`), exactly as written. The
   thread is the office's to-do list: callers still owed a callback by
   person, tasks still open from earlier days and a double-call reminder
   when needed. If `officeOnlyMessage` is null, post nothing there.

4. Read `ownerMessage` and the `tasks` list. If you spot something useful
   the script didn't say (for example, the same caller missed several days
   running, or a busy hour that keeps repeating), add up to three bullets
   at the end of the "💡 Ideas to answer more calls" section. Keep the
   script's numbers exactly as they are.

5. Send `ownerMessage` to Daniel as a Slack DM (channel ID `U09LQDUPQTC`).
   It already starts with an @-mention of Daniel so the DM notifies him;
   keep that mention.

6. If `problems` isn't empty, or any task has an `error`, also send a push
   notification that starts with "Call review needs a look:" and names the
   problem. Otherwise don't send a push notification.

## Rules

- One run, one set of messages. Don't post twice if a step is retried.
- Don't create, edit or close Briostack tasks yourself; the script does it.
- Don't change the code during a scheduled run. If something looks wrong,
  say so in the DM instead.

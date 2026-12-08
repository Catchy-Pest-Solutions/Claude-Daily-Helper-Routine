# Same-address cross-sell scheduling check

Final step for the daily routine. Given the customers with appointments
scheduled today, checks whether any of them have another active service at
the same address that's due or coming due, with no technician assigned yet,
so the office can add it to today's route.

## How it plugs into the daily routine

1. Earlier steps already resolve which customers have an appointment today
   and have their `customerId`s.
2. Run: `node src/cli.js <customerId> [<customerId> ...]`
   (or pipe a JSON array of customer IDs on stdin).
3. The script prints a JSON result: `{ opportunities, diagnostics, slackMessage, slackChannelId }`.
4. If `slackMessage` is non-null, send it to `#office-only` (channel ID in
   `slackChannelId` / `SLACK_CHANNEL_ID` env var). If it's `null`, send nothing.
   Sending itself happens via the routine's Slack connector — this script
   only produces the message text, it does not call Slack.

## Setup

Copy `.env.example` to `.env` at the repo root and fill in:

- `BRIOSTACK_BASE_URL` — `https://catchypestsolutions.briostack.io/rest/v1/`
- `BRIOSTACK_API_KEY`
- `SLACK_CHANNEL_ID` — `#office-only`'s channel ID

## Findings from live-API verification

These were unknowns going in; all confirmed against the real Briostack API
(not assumed from docs), since several of them contradicted the initial spec:

- **Auth**: `X-Api-Key: <key>` header. `Authorization: Bearer` and other
  header/query-param variants return 403.
- **Filtering**: The top-level collection endpoints (`/services`,
  `/appointments`) silently ignore `customerId`, `page`, `offset`, and date
  query params — they always return the same default page. Only the nested
  `/customers/{id}/services` and `/customers/{id}/appointments` routes
  actually filter server-side. This client always uses the nested routes.
- **`CSC_ACTIVE`** is a real, correct status value for an active service.
- **`recommendedDate` does not exist on the Service schema at all.** It lives
  on the **Appointment** record, not the Service record, as the spec
  suspected might need checking. `nextAppointmentDate` lives on the Service
  record, as expected.
- **When they disagree**, `nextAppointmentDate` (service) consistently
  matches the actually-scheduled `appointmentDate` on the pending
  appointment; `recommendedDate` can be an earlier, superseded "ideal" date
  that no longer matches what's actually on the schedule. The implementation
  prefers `nextAppointmentDate` and only falls back to `recommendedDate` when
  `nextAppointmentDate` is empty, and logs a diagnostic whenever the two
  disagree so this stays visible if the pattern ever changes.
- **Technician assignment lives on the Appointment record**, not the
  Service record, as `primaryTechnicianId`.
- **"Unassigned" is represented by the complete absence of the
  `primaryTechnicianId` key** on the appointment JSON object — not `null`,
  not `""`, not the literal string `"Unassigned"`. Confirmed across 13 real
  pending appointments (10 unassigned / 3 assigned in the sample).
- **Pending/upcoming appointments have `statusId: "SVC_TICK_ACTIVE"`**
  (`status: "Open"`). Historical ones use `SVC_TICK_COMPLETED`,
  `SVC_TICK_CANCELLED`, `SVC_TICK_RESOLVED`, or `SVC_TICK_SKIPPED`.
- **Address** lives on the Appointment record as a structured
  `serviceAddress` object (`address`, `city`, `stateOrProvince`,
  `postalCode`, ...) — the Service record has no address field at all, so
  same-address comparisons are done between appointments' `serviceAddress`,
  not customer-level address.
- **Dates are plain `YYYY-MM-DD` strings with no time/timezone component**,
  so the only timezone-sensitive part of this feature is computing "today"
  in US/Eastern (`Intl.DateTimeFormat` with `timeZone: 'America/New_York'`);
  date comparisons themselves are plain calendar-day arithmetic.
- One service was seen with `statusId: "CSC_PENDING"` — a status not
  mentioned in the spec. Per the spec's exact wording, only `CSC_ACTIVE`
  qualifies, so `CSC_PENDING` services are excluded; flagging this in case
  the business actually wants those included too.

## Testing

- `npm test` runs the automated suite (`test/crossSellCheck.test.js`) against
  a mocked Briostack client, covering all 7 required scenarios plus edge
  cases surfaced during live verification (boundary of the 30-day window,
  missing pending appointment, `nextAppointmentDate`/`recommendedDate`
  conflict, non-active service statuses, same-category exclusion).
- `node test/live-smoke-test.js <customerId> ...` runs the real logic against
  the live API for given customers and prints diagnostics/opportunities/Slack
  message without sending anything. Verified against real customers `12025`
  and `12506` (today's real completed appointments) — correctly found and
  excluded an out-of-window service and correctly flagged the
  `nextAppointmentDate` vs `recommendedDate` conflict on real data.

# Service instructions (read and write)

Each Briostack service has two instruction fields, `initialServiceInstructions`
and `regularServiceInstructions` (the Initial and Regular Service Instructions
on the service). Scripts read and set them through the shared client,
`lead-followup/lib/briostack.js`:

```js
const { createBriostack } = require('./lead-followup/lib/briostack');
const bs = createBriostack();
await bs.getServiceInstructions(customerId, serviceId); // { initial, regular }, null where empty
await bs.setServiceInstructions(customerId, serviceId, { regular: 'Exterior only\nGate code 1234' });
```

Tested against the live API on Dec 8, 2026 (Dan The Bug Man, customer 10004,
service 10002; the original text was put back afterwards):

- **Reading needs one call per service.** The fields are only on a single
  `GET customers/{id}/services/{sid}`. `GET /services` and
  `GET customers/{id}/services` leave them out entirely.
- **Writing is `PATCH customers/{id}/services/{sid}`** with just the field(s)
  to change. It returns 204, and every other field on the service (the other
  instruction field, prices, schedule, address, contract) stays as it was;
  only `modifiedDate` moves. Initial and regular can be set separately.
- **Line breaks are kept** (`\n` in the JSON string).
- **1-255 characters each.** An empty string and 256+ characters both return
  400 `"... size must be between 1 and 255"`, and the saved text is left
  alone. So instructions **can't be cleared** through the API; the closest is
  overwriting with something short. `setServiceInstructions` checks this
  before calling Briostack and throws instead (`serviceInstructionsPatch`
  builds and checks the body). Leaving a key out keeps that field's text.
- Tests: `lead-followup/test/serviceInstructions.test.js` (in `npm test`).

# Daily call review

Weekday noon routine: pulls the ATS call log since noon on the previous
business day, finds missed inbound calls nobody has returned, creates a
Briostack callback task for each caller, and builds two Slack messages (the
#office-only callback list and the owner's daily call report).

- Run: `node src/callReview/run.js [--dry-run] [--now=ISO]`
- Routine instructions to paste: `CALL_REVIEW_ROUTINE_PROMPT.md`
- Office setup (extensions, lunches, queues, who gets which task):
  `src/callReview/config.js`
- Needs `ATS_USERNAME`, `ATS_PASSWORD` and `BRIOSTACK_API_KEY` in the
  environment.
- Likely robocalls (caller ID only a town, every call about a minute silent
  at the phone menu, number not in Briostack) get no callback task; they're
  listed in the owner's report instead. Tune or turn off with `robocall` in
  `config.js`.

- Follow-up texts: a missed caller who isn't in Briostack (so never a
  current or former customer), still owed a callback, not a likely
  robocall or a business caller ID ("Best Pro Servic"), with no open callback task and no ATS Texting conversation in
  the last 14 days gets one text from 828-263-4804:
  "Hi! We got your call yesterday and haven't been able to connect with you
  yet. Just reply here with a good time to reach you and we'll give you a
  call, or call us at (828) 263-4804 whenever it's convenient. -Daniel,
  Catchy Pest Solutions". The text goes out before the Briostack task is
  made, so the task (and the #office-only line, marked 💬) says they were
  texted. Only sent 8 AM–7 PM Eastern on business days. `textFollowUp.mode`
  in `config.js`: `off`, `preview` (listed in Daniel's report, nothing
  sent), `test` (each text goes to `testPhone` with "TEST for <number>:"
  on top) or `live` (the default since Nov 11). `--dry-run` always previews. Code:
  `src/callReview/followUpText.js` and `textable.js`; needs
  `TEXTABLE_ACCOUNT_UID` and `TEXTABLE_API_TOKEN`.

- Briostack's automatic tasks (since Dec 1, 2026): every run also handles
  the open tasks Briostack creates itself (`createdBy` "system"), then
  closes them. **Document Review** (an e-signature document unsigned for
  2 days, made 2 PM ET): text the customer the signing link(s) from the
  "Please sign" email on their Communications tab (every link from the
  last 20 days; one reminder per customer every 3 days). **Document
  Expired** (20 days, 2 PM ET): log "never signed, emailed on <date> by
  <who>" on Communications. **Auto Invoice Payment Failed** (about 8 AM
  ET): text and email (as office@, signed "Dan") the amount, Briostack's
  decline message and the balance, asking them to call or update the card
  in the customer portal; skipped if the invoice is already paid. Each
  action is logged on Communications as "[AI TASK] ... (task N)" and a
  task with that entry is only closed on a retry, never re-sent. A task
  stays open when its message couldn't go out, and the owner's report
  lists every task under "🗂️ Briostack automatic tasks". Settings:
  `systemTasks` in `config.js`; code `src/callReview/systemTasks.js`;
  standalone `node src/callReview/systemTasks.js [--dry-run]`. Email needs
  `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`.
- Slack caps a message at 5,000 characters: when the owner's report runs
  long, only the slowest returned calls are listed.

How ATS data maps to "missed" is documented at the top of
`src/callReview/callAnalysis.js`. What the Briostack API does and doesn't
support (no phone search; which task fields it accepts) is documented at
the top of `src/callReview/briostack.js`. Tasks aren't created until
`taskTypeId` is set in `config.js`.

# New-customer follow-up

When the office creates a customer in Briostack, a routine texts and emails
them (a confirmation if they booked, a quote follow-up if not), signed by
whoever took the call. Scripts, templates, the Apps Script relay and setup
steps are in `lead-followup/` (start with `lead-followup/README.md`).

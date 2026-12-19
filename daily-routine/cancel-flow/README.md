# Cancel form

Every cancellation goes through one short web form that tries, politely, to
keep the customer, and hands the office a finished task either way
(Daniel, Dec 7, 2026).

## How it flows

1. **Office** creates a Briostack task for the customer in the **Cancel
   Request** group (19996) *or* assigned to **Claude AI** (19995). Either
   one is enough, so a forgotten field doesn't lose it.
2. **Briostack** sends every task create/change webhook to the Apps Script
   web app (`relay/Code.gs`). It looks the task up and forwards only open
   cancel tasks to the routine (dedupes on task + customer, so picking a
   customer later re-fires it).
3. **Routine, `start.js`**: first a dry run, so the routine reads what the
   office wrote in the task description (`officeNote` in `start.json`,
   `[AI TASK]` notes left out; Daniel, Dec 14, 2026). It sends with
   `--sign-company` (signed "Catchy Pest Solutions" instead of the task
   creator's first name) or `--no-fee` (no $50 fee on the page or the final
   bill) when the note asks, and holds and Slacks Daniel when the note asks
   for something else. The note is saved with the link and shows on Steve
   B's results task and in Daniel's Slack. Then for real: builds the page data (plans, address, coverage,
   monthly price, prepay price, $50 fee yes/no), saves it in office@'s
   Drive folder **AI Cancel Form Links** as `<token>.json`, texts the
   customer `catchypestsolutions.com/cancel/?t=<token>` from the office
   number and emails it from office@ (whichever they have, both usually),
   signed by whoever created the task, and logs it on the
   Communications tab (`[AI TASK] Cancel form sent (task N)`), then closes
   the Cancel Request task with a note (Daniel, Dec 9, 2026: once the link
   is sent it's the customer's move; if they never finish, nothing follows
   up). It closes only when the text or email went out: no customer, no
   plan, no contact or a failed send leave the task open for the office.
   The link works for 24 hours.
4. **Customer** opens the WordPress page (`wordpress/cancel-page.html`),
   which loads its data from Apps Script: picks a service, a reason, leaves
   optional feedback for the owners, sees up to two offers, and either
   takes one or confirms the cancellation (30-day notice, the $50 fee only
   when it clearly applies, final visit day).
5. **Apps Script** logs the answers in the "Cancel Form" Sheet and forwards
   them to the routine. Nothing happens unless the form is finished.
6. **Routine, `finish.js`**: creates the results task for **Steve B** (next
   steps and the protocol checklist; on a cancel, the exact final bill
   worked out from the plan's invoices and appointments), texts the customer a short
   confirmation from the office number (the office never has to), logs `[AI TASK] Cancel form completed
   (task N, service S)`, closes the Cancel Request task if it's still open, and writes the last
   60 days of the account to `context.txt`. The routine writes a short
   internal summary, adds it to Steve's task (`note.js`) and DMs Daniel.

7. **Unfinished forms, `expired.js`** (Daniel, Dec 19, 2026): the daily
   summary routine runs `node daily-routine/cancel-flow/expired.js --days 7`
   (Step 9C). Every live link that expired without the form being finished
   gets one Communications entry, `[AI TASK] Cancel form not finished (task
   N)` (or `Freeze form`), saying when it went out and expired, that nothing
   was cancelled or paused, and to make a new Cancel Request task for a
   fresh link. Skipped: finished forms, links still open, a customer with a
   newer link, entries already logged, test-mode links. Sends nothing to
   the customer. `--dry-run` lists what it would log.

Steve's task is never in the Cancel Request group or assigned to Claude AI,
so it can't start the flow again.

## Freeze form (Daniel, Dec 16, 2026)

Customers who only want to pause (freeze, put on hold, stop for the
season) get the **freeze form** instead: same Cancel Request task, same
link and page, but `start.js --freeze` saves the link with mode `freeze`
and the page then shows only "Which service would you like to pause?",
2 / 3 / 4 months and an optional note. Nothing about cancelling, no fee,
no offers. The text says "your link to pause your service with us".

The routine decides: the dry run writes `history.txt` (Communications tab
with bodies, appointments, the last ATS Texting message, `historyDays`),
the routine also searches Gmail for the customer, and sends the freeze
form when they asked to pause and nothing says they want to end it. Mixed
or unclear: it sends the cancel form (which offers a freeze) and tells
Daniel. It always sends one form or the other. See `ROUTINE_PROMPT.md`.

`finish.js` turns a freeze form into a `Freeze form: PAUSED until <month>`
task for Steve B (freeze steps only; no final bill), logs `[AI TASK] Freeze
form completed ...` and texts the pause confirmation. The page knows the
mode from the plans in the link record (`mode` on each plan), so the Apps
Script relay needs no change. `start.js --freeze` checks the live page for
`data-modes="cancel freeze"` first and refuses (`freeze_page_not_live`; the routine then sends the cancel
form instead) until the new `cancel-page.html` is pasted into WordPress. Demo:
`?t=demo-freeze`.

## The rules (all in `lib/rules.js` + `config.json` + `content.json`)

- **Offers by reason** (most saveable reasons first on the page):
  results: free fix visit → freeze · pesticides (Signature/Critter only):
  plant-based / no-bait at the same price → freeze · price: annual prepay
  (monthly × 10 + $9) → loyalty rate · don't need it now (asks "is it
  mostly…" first): freeze → loyalty rate · moving: move the plan (setup fee
  waived) → transfer to the buyer · other: loyalty rate → freeze. A plan
  with no loyalty rate gets "a manager finds a better price" in its place.
- **Loyalty rate** (Daniel, Dec 8, 2026; `loyaltyRate`, % in
  `config.json` `loyaltyPercent`, wording in `content.json` `loyalty`):
  "You've been with us since <Month Year>", a lower recurring price
  (rounded down to the dollar) for less service. Signature and Critter 20%
  off, 4 visits a year instead of 5; Catchy Club 25% off, a visit every 2
  months; Mosquito 20% off, treatments every 5–6 weeks (per-treatment price
  when it's billed per service; no offer when prepaid, i.e. no recurring
  price); TermiteShield 20% off, same 6-month visits, damage warranty
  waived (legal line on the page; `finish.js` adds a `DAMAGE WARRANTY
  WAIVED <date>` line to the service's initial and regular instructions).
  No minimum tenure. Prepay is offered before it and never at the lower
  rate. The agreement and any $50 fee stay as they are.
- **Freeze**: 2, 3 or 4 months, same price, no new initial fee.
- **Visit on a save** (Daniel, Dec 8): every save but a freeze, transfer
  or manager quote (fix, eco, prepay, loyalty, move) has the customer pick
  a visit day (next 3 business days, tomorrow only before noon Eastern, or
  "Other date"; a move only gets "Pick a day" at the new home) or "Keep my
  schedule", the default everywhere but the free fix. Keep names the plan's
  next booked visit from the link's snapshot (`nextVisit`). Optional notes
  for the tech. Steve's task says SCHEDULE ... on that exact day with the note,
  and lists any open appointment to move instead. Nothing is booked
  automatically.
- **Fix / final visit days**: weekdays, office holidays skipped. Fix: next
  3 business days (tomorrow only before noon Eastern). Final visit: business
  days 3–5. Either can be "Other date". Final visit is required for Critter,
  Termite and Catchy Club (stations come out), optional for Signature,
  none for Mosquito. We never book the appointment; Steve does. The final
  visit's tech note names the plan's stations, never both (Daniel, Dec 16):
  Critter "REMOVE ALL RODENT STATIONS", TermiteShield "REMOVE ALL TERMITE
  STATIONS", Catchy Club "REMOVE ALL STATIONS ON THE PROPERTY", Signature
  just "perform complimentary final service if customer would like"
  (`finalVisitNote`).
- **$50 early-cancel fee**: shown only when *all* of these hold, otherwise
  never mentioned (Daniel: "if anything is unclear, don't charge it"):
  no other active plan (the trapping companion service doesn't count) ·
  a 12-month contract in Briostack that hasn't ended · signed on or after
  June 1, 2026 · the initial visit was the 12-month price (a discount of
  $50+, or a net price in `twelveMonthInitialPrices`). Always a flat $50.
- **30-day notice**: always shown, worded "if your monthly charge hasn't
  processed since your last visit, one more month ($59) is added" (Daniel,
  Dec 8; "a month", never "every 4 weeks").
- **Final bill** (`finalBill`, Daniel Dec 8, 2026): one month's 30-day
  notice only if no monthly charge (an invoice on the plan with an amount,
  not the initial) has processed since the last completed visit, plus the
  $50 fee when the page showed it. Steve's task gives the total, the
  invoices it rests on, any unpaid invoice and the open appointments to
  cancel, then "Delete the recurring invoice schedule". Declined final
  visit (Signature): no appointment, one invoice for the bill. finish.js
  reads the plan's newest 6 invoices in one call by `serviceId` (a
  `customerId` filter hung for 10+ minutes); if they can't be read the
  task says to check them. No pop-up alert (dropped Dec 8).
- Wording: never "safe / non-toxic / harmless / chemical-free / all-natural"
  (knowledge base rule). The test suite checks `content.json`.

## Files

| File | What |
|---|---|
| `start.js` | Part A: send the link (`--payload` or `--task`, `--dry-run`, `--freeze`); writes `history.txt` |
| `finish.js` | Part B: results task, log, close, `context.txt` |
| `note.js` | Adds the routine's summary as a task note |
| `lib/rules.js` | Fee rule, page data, offers, results task text (pure, tested) |
| `lib/drive.js` | Link records in office@'s Drive |
| `lib/history.js` | The account history text (start.js `history.txt`, finish.js `context.txt`) |
| `config.json` | IDs, test mode, prices, fee rule |
| `content.json` | Page copy per plan: coverage lines, fix and eco offers |
| `relay/Code.gs` | Apps Script: webhook filter, page data, submit |
| `wordpress/cancel-page.html` | The page (paste into a Custom HTML block) |
| `ROUTINE_PROMPT.md` | The routine's instructions |

Test: `npm test` (`test/cancelFlow.test.js`).

Demo for the office: `catchypestsolutions.com/cancel/?t=demo` runs the page on a
built-in sample customer (`DEMO` in `cancel-page.html`); nothing is fetched,
saved or sent.

## Setup

1. **Sheet + Apps Script** (signed in as office@): create a Google Sheet
   "Cancel Form", Extensions > Apps Script, paste `relay/Code.gs`.
   Project Settings > Script Properties: `RELAY_SECRET` (any long random
   string), `ROUTINE_URL`, `ROUTINE_TOKEN` (step 3), `BRIOSTACK_API_KEY`.
   Run `authorize` once and allow access. Deploy > New deployment > Web app,
   execute as **Me**, access **Anyone**. Copy the `/exec` URL.
2. **WordPress**: new page, slug `cancel`, one Custom HTML block with
   `wordpress/cancel-page.html`, `APPS_SCRIPT_URL` set to the `/exec` URL.
   Keep it out of menus and search (noindex if your SEO plugin offers it).
3. **Routine**: new Claude Code routine on this repo, API trigger, prompt
   "Follow daily-routine/cancel-flow/ROUTINE_PROMPT.md exactly.", Slack
   connector on. Its fire URL and token go into the Script Properties.
4. **Webhook**: Briostack `POST webhooks` with the `/exec?key=RELAY_SECRET`
   URL and events `WHEVENT_TASK_CREATE`, `WHEVENT_TASK_CHANGE` (admin key).
5. **Test** with `testMode: true`: create a Cancel Request task on a test
   customer. The text goes to the test phone, the results task to Daniel.
   When it's right, set `testMode` to false.

**Live webhook (created Dec 7, 2026): ID `10001`**, "AI cancel form relay",
events `WHEVENT_TASK_CREATE` + `WHEVENT_TASK_CHANGE`, `retries: 2`,
`retryInterval: 3600`. `PATCH webhooks/10001` to change it (no DELETE);
`GET` shows the key, so never print that response.

The first real delivery shows Briostack's task payload in Apps Script >
Executions; `taskId_` in `Code.gs` already tries `taskId`, `/tasks/N` and
`id`.

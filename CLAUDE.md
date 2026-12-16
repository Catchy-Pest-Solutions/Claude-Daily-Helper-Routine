# Catchy Pest Solutions daily routines

Scripts the scheduled Claude routines run for Catchy Pest Solutions (pest
control, owner Daniel Wilde). Code lives in `daily-routine/`.

Reference docs, read the relevant one before touching an integration:

- `daily-routine/README.md`: Briostack API findings, the cross-sell check,
  and the daily call review (ATS phone API).
- `daily-routine/CALL_REVIEW_ROUTINE_PROMPT.md`: who's who in the office and
  the call review routine's instructions.
- `daily-routine/TEXTABLE_API.md`: sending texts from the business number
  (+1 828-263-4804, the office's caller ID) through the ATS Texting /
  Textable API.
- `daily-routine/ATS_TRANSCRIPTS_GUIDE.md`: finding calls and AI transcripts
  in the ATS phone API.
- `daily-routine/lead-followup/README.md`: the new-customer follow-up
  routine (prepare/render/send scripts, the Apps Script relay, test mode).
- `daily-routine/wdir/WDIR_RULES.md`: the Official NC Wood-Destroying
  Insect Information Report (WDIR 100) the inspection findings routine
  fills from a tech's WDIR post, signs and emails to the office.
- `daily-routine/payroll/README.md`: the Thursday 6 PM commission payroll
  (technician 6% production split by clock hours, office 4% on initials,
  Slack DMs after Daniel approves), plus the inspection findings bonus and
  the Google review pool, listed alphabetically by last name for
  QuickBooks. Instructions: `payroll/ROUTINE_PROMPT.md`.
- `daily-routine/textable-sync/README.md`: names ATS Texting contacts
  "First Last #<Briostack ID>" from Briostack customers (backfill, daily
  sync in the daily summary, `syncCustomerContact` for other scripts).
- `daily-routine/cancel-flow/README.md`: the cancel form (Cancel Request
  task -> texted link -> WordPress form with rules-based retention offers ->
  results task for Steve B), plus the freeze form (pause only, `start.js
  --freeze`) when the customer only asked to put service on hold. Routine
  instructions: `cancel-flow/ROUTINE_PROMPT.md`.
- `daily-routine/remediation-quote/README.md`: the remediation quote app
  (reps quote encapsulation, exclusion, bat remediation and attic
  insulation, plus core plans, on site in a WordPress page backed
  by an Apps Script relay; the routine sends the PDF quote, logs it in
  Briostack and books sold jobs; the PDF has a scope of work page with what
  each service doesn't include). Price book in `remediation-quote/config.json`.
  Bats are quoted only here: the inspection findings routine books an
  Inspection & Quote visit for them.
  Routine instructions: `remediation-quote/ROUTINE_PROMPT.md`.
- `daily-routine/review-rotation/README.md`: Google review rotation. The
  Briostack "Review - ..." notifications link to
  catchypestsolutions.com/review/, which spreads customers evenly over the
  active Business Profiles (no customer twice on one profile, same profile
  for one visit; Waynesville paused until Jan 1, 2027) from the "Review
  Rotation" Sheet.
- `daily-routine/daily-summary/ROUTINE_PROMPT.md`: the daily technician
  route DMs (`daily-summary/tech-route.js`: stops in order, trap counts and
  the inspection findings each tech can post at each stop), office
  check-list and same-address add-on tasks (Briostack API + Slack). Change
  the routine by editing this file.

Credentials come from the environment (see `.env.example`). Never write
them into files, messages or commits.

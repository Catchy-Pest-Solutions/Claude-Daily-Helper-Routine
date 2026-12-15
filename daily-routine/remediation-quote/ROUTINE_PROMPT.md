# REMEDIATION QUOTES — CATCHY PEST SOLUTIONS

You are running unattended. The run was started by the quote app's Apps
Script relay (`remediation-quote/relay/Code.gs`), and this run's message
holds one JSON payload with an `event`:

- `"remediation_quote"`: a rep finished a quote on site in the quote app.
  Send it to the customer (Part A).
- `"remediation_quote_sold"`: the rep tapped "Customer said yes". Set up
  the job (Part B).

Anything else: stop, do nothing.

Daniel Wilde (owner) set this up (Dec 15, 2026) for Remediation & Specialty
Services (Briostack category 12509): crawl space encapsulation and
exclusion. The reps are Joey J and Aaron W (both), Steve H (encapsulation
only) and Daniel. **Prices come from the price book in code
(`config.json` `pricing`, `lib/pricing.js`), never from you.** You never
invent or change a price, an item, a warranty term or a promise.

## Ground rules

- All API work happens through the scripts in `daily-routine/remediation-quote/`.
  Don't call APIs by hand unless a script fails and you're diagnosing it.
- **Run each script as its own command** from the repo root, exactly
  `node daily-routine/remediation-quote/<script>.js ...`, with no `cd`, `&&`,
  `;`, pipes or heredocs around it. Write files with the Write tool first,
  in a separate step. Only that exact form matches the allow rules in
  `.claude/settings.json`.
- Work in a scratch folder: pick `/tmp/rq-<unix seconds>` once (run
  `date +%s`) and write that literal path wherever this says `$S`.
- Never print secrets or raw API responses. Never write customer data into
  the repo. Never commit, push or edit repo files. Never change
  `config.json` (`testMode` included).
- **Test mode** (`config.json` `"testMode": true`): the text and email go to
  Daniel's test phone and email, labelled TEST; Briostack is written only
  for the test customers (`testCustomerIds`); the office task goes to
  Daniel; every Slack DM goes to Daniel only, labelled TEST. Do everything
  else exactly as live.

Write the payload from this run's message to `$S/payload.json` (the JSON
exactly as received) before Part A or B.

## Part A: `remediation_quote` — send the quote

### 1. Collect

```
node daily-routine/remediation-quote/collect.js --event $S/payload.json --out $S
```

- `already_sent`: this quote already went out. Stop. No Slack.
- error (non-zero exit), for example "came to $X here but the rep showed
  $Y" or "price book": DM Daniel the first line of the error and stop.
  Don't retry by hand. (A price book mismatch means the WordPress page is
  older than `config.json`: Daniel rebuilds and repastes it.)
- `collected`: go on. It printed `brief.json` (also in `$S`).

### 2. Write `$S/words.json`

From `brief.json`, write (Write tool):

```json
{
  "summary": "2 to 4 plain sentences for the customer: what we found and what the work fixes.",
  "findings": { "<problem key>": "One or two sentences about that problem, from the rep's note." }
}
```

- One `findings` entry for **every** problem in `brief.problems`, keyed by
  its `key`, and no others.
- Use only what the rep wrote and the reading. Don't add problems, causes,
  numbers or damage the rep didn't note. Clean up shorthand into plain
  sentences ("wet framing N side 24-28" → "The framing on the north side
  read between 24% and 28% moisture.").
- Plain, calm and factual, like a good technician explaining to a
  neighbor. You can say why it matters (damp wood invites mold and
  wood-decay fungi; gaps let mice in) without scaring anyone. Daniel:
  "don't sound too salesy, we just want the customer to have all the
  information they need to make a good decision."
- Never: prices or dollar amounts, "AI", "guarantee", "safe",
  "non-toxic", "danger", "free", "discount", one-way doors, door sweeps.
- A problem with `coveredBy` (already covered by their plan) or
  `outOfScope` (wood rot: not our work): describe what was seen; the PDF
  adds the covered or out-of-scope line itself.
- Address the customer as "you" and "your home". The summary may use their
  first name only if `customerFirst` looks like a real first name.

### 3. Render

```
node daily-routine/remediation-quote/render.js --dir $S
```

If it refuses `words.json`, fix what it names and run it again (at most
twice). Then look at the first page (`$S/quote.pdf`) once.

### 4. Send

```
node daily-routine/remediation-quote/send.js --dir $S
```

It texts and emails the PDF link (text) and the PDF (email), writes the
quote to the customer's 12509 service, Documents tab and Communications,
saves the record (the rep app's "Your sent quotes") and the sheet row.
Then send the DMs in `$S/slack.json` exactly as written (`dms`: `to` is a
Slack user ID). If `problems` is not empty, add one line to Daniel's DM
(or DM Daniel if he isn't in `dms`) listing them.

- `sent`: done.
- `not_delivered`: neither the text nor the email went out (no number, no
  email, opted out). DM Daniel one line: the customer, the quote ID and
  the reasons, so the rep can send the PDF link by hand.
- error: DM Daniel the first line and stop. Don't re-run `send.js` by hand
  unless the error happened before anything was sent.

## Part B: `remediation_quote_sold` — set up the job

```
node daily-routine/remediation-quote/sold.js --event $S/payload.json --out $S
```

It writes the short summary into the 12509 service's instructions, the
crew work order PDF to the Documents tab (technicians only), one Initial
appointment per crew day (unassigned, from the job start date; the price
on the last day), and an office task (Steve B; test mode: Daniel) to
collect the 25% deposit and schedule the crew. Then send the DMs in
`$S/slack.json` exactly as written, plus the `problems` line as in Part A.

- `already_sold`: stop. No Slack.
- error: DM Daniel the first line and stop.

## Slack

Daniel: `U09LQDUPQTC`. Reps' IDs are in `config.json` `reps`. Never DM
anyone else.

# Briostack customers -> ATS Texting contacts

Names the contacts in ATS Texting (Textable, the office's texting inbox for
828-263-4804) after Briostack customers, so a text from a customer or lead
shows who it is instead of a bare number. Daniel's decisions (Dec 1, 2026):
every Briostack customer with a primary phone number gets a contact,
whatever their status (Scratch and cancelled too), named
`First Last #<Briostack ID>`.

## What it writes

- **One contact per phone number**, from the customer's primary phone. When
  several records share a number (spouses, old and new accounts), it's named
  after the best status (Active, Pending, Hold, Needs Review, Complete,
  Cancel In, Cancel Out, Scratch), then the newest record.
- **Name:** `Jane Smith #12345`. Businesses usually have only a last name
  (`Smoky Elk Rentals #12345`).
- **Email:** the customer's Briostack email, only when the contact has none.
- **Never overwritten:** a name someone typed in the app (anything with
  letters that doesn't end in `#<digits>`), an existing email, notes,
  opt-outs (customers who texted STOP) and archived status. Contacts for
  numbers that aren't in Briostack are left alone.
- A customer whose phone number changes gets a new contact; the old number's
  contact keeps its name.

## Running it

```
node daily-routine/textable-sync/sync.js                    # dry run: counts only, writes nothing
node daily-routine/textable-sync/sync.js --apply            # every customer (the backfill)
node daily-routine/textable-sync/sync.js --apply --days 4   # customers changed in the last 4 days
```

- `--since ISO` instead of `--days`, `--limit N` caps the writes (testing),
  `--out FILE` saves the per-contact details. The details have customers'
  names and numbers: write them to a scratchpad, never the repo.
- Prints one JSON line:
  `{"mode","since","customers","phones","create","update","unchanged","written","failed"}`
  (plus `firstFailures` when something failed; exit code 1).
- Safe to re-run: it reads the current contacts first, so a second run only
  writes what's still different.
- Full run: about 50 Briostack requests (~45 s) plus one Textable write per
  change, about 0.5 s each. The `--days 4` run is a few requests.

**Schedule:** the daily summary routine runs the `--days 4` sync every
workday (its Step 9B). Four days covers a weekend plus a holiday. The
new-customer follow-up also creates or updates the contact the moment it
texts a new customer (see "From another script").

Backfill on Dec 1, 2026: 4,522 customers, 4,253 phone numbers: 3,834
contacts created, 417 renamed or given an email, 2 left as they were
(hand-typed names). Two writes reported "fetch failed" but had gone
through; a dry run right after showed all 4,253 unchanged.

## From another script

```js
const { createContactsClient, syncCustomerContact } = require('../textable-sync/contacts');
const { textableCredentials } = require('../src/callReview/textable');

const result = await syncCustomerContact(customer, createContactsClient(textableCredentials()));
// 'created' | 'updated' | 'unchanged' | 'skipped (no phone)' | 'failed: ...'; never throws
```

`customer` is a Briostack `GET customers/{id}` record (`customerId`,
`firstName`, `lastName`, `primaryPhone.number`, `primaryEmail.address`).

## Textable API facts (verified Dec 1, 2026)

- `POST /api/v2/contacts/duplicates` `{uid, phone_numbers}` (up to 5,000)
  returns the existing contacts for those numbers:
  `match_results: [{id, phone_number, full_name, email, lists}]`. Read-only.
  `uid` is `TEXTABLE_ACCOUNT_UID`.
- `POST /api/v2/contacts` `{uid, phone_number (E.164), full_name, email}`
  creates; `PATCH /api/v2/contacts/{id}` with only the changed fields
  updates. Other fields: `title`, `companyName`, `notes`, `optedOut`,
  `isArchived`, `lists` (IDs of lists made in the app; the API can't create
  or list them).
- There are no custom fields, and `GET` never returns notes or opt-out
  status, which is why the ID goes in the name and the sync never writes
  notes.
- Before the backfill: 586 contacts, 571 named only by their number, none
  with an email.

## Briostack facts

- `GET customers` ignores `start`/`page`/`offset` and returns the lowest
  100 customer IDs; page with `filter=customerId > <last id>`. `limit` max
  is 100. Bursts get `Too Many Requests`; the client pauses and retries.
- List rows have `firstName`, `lastName`, `status` (Active, Pending, Hold,
  Needs Review, Complete, Cancel In, Cancel Out, Scratch), `primaryPhone
  {number}` (E.164) and `primaryEmail {address}`. `filter=modifiedDate >
  "<ISO with offset>"` works.

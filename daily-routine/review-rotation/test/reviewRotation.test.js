// Google review rotation (Apps Script relay/Code.gs), run in a sandbox with a
// fake Sheet.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function fakeSheet(rows) {
  const sh = {
    rows,
    getLastRow: () => sh.rows.length,
    appendRow: (r) => sh.rows.push(r.slice()),
    getDataRange: () => ({ getValues: () => sh.rows.map((r) => r.slice()) }),
    getRange: (a, col, nr, nc) => {
      if (typeof a === 'string') {
        return {
          createTextFinder: (key) => ({
            matchEntireCell: () => ({
              findNext: () => {
                const i = sh.rows.findIndex((r) => String(r[0]) === key);
                return i < 0 ? null : { getRow: () => i + 1 };
              },
            }),
          }),
        };
      }
      const row = a;
      return {
        getValue: () => (sh.rows[row - 1] || [])[col - 1],
        setValue: (v) => { sh.rows[row - 1][col - 1] = v; },
        setValues: (vals) => vals.forEach((vr, i) => vr.forEach((v, j) => { sh.rows[row - 1 + i][col - 1 + j] = v; })),
      };
    },
  };
  return sh;
}

function load({ today = '2026-12-14', lockOk = true } = {}) {
  const tabs = {};
  const props = {};
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    Math, JSON, Date, Number, String, Object, Array, RegExp,
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ({
        getSheetByName: (n) => tabs[n] || null,
        insertSheet: (n) => (tabs[n] = fakeSheet([])),
      }),
    },
    PropertiesService: {
      getScriptProperties: () => ({ getProperty: (k) => props[k] ?? null, setProperty: (k, v) => { props[k] = v; } }),
    },
    LockService: { getScriptLock: () => ({ tryLock: () => lockOk, releaseLock: () => {} }) },
    Utilities: { formatDate: () => sandbox.TODAY },
    ContentService: { MimeType: { TEXT: 'text', JSON: 'json' }, createTextOutput: (t) => ({ text: t, setMimeType() { return this; } }) },
    TODAY: today,
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'relay', 'Code.gs'), 'utf8'), sandbox);
  sandbox.setup();
  const pick = (params) => JSON.parse(sandbox.doGet({ parameter: { action: 'pick', ...params } }).text);
  return { sandbox, tabs, props, pick };
}

const ACTIVE5 = ['Arden', 'Asheville', 'Black Mountain', 'Hendersonville', 'Morganton'];

test('setup: six profiles, Waynesville paused; health lists the five active', () => {
  const { sandbox, tabs } = load();
  assert.deepStrictEqual(tabs.Profiles.rows.slice(1).map((r) => [r[0], r[2]]), [
    ['Arden', 'Active'], ['Asheville', 'Active'], ['Black Mountain', 'Active'],
    ['Hendersonville', 'Active'], ['Morganton', 'Active'], ['Waynesville', 'Paused'],
  ]);
  assert.match(sandbox.doGet({ parameter: {} }).text, /Active profiles: Arden, Asheville, Black Mountain, Hendersonville, Morganton$/);
});

test('spread: 100 new customers split evenly over the five active profiles, none to Waynesville', () => {
  const { pick, tabs } = load();
  const got = {};
  for (let i = 1; i <= 100; i++) {
    const r = pick({ c: String(20000 + i), s: 'gp-regular' });
    assert.ok(r.url.startsWith('https://search.google.com/local/writereview?placeid='));
    got[r.profile] = (got[r.profile] || 0) + 1;
  }
  assert.deepStrictEqual(Object.keys(got).sort(), ACTIVE5);
  for (const n of ACTIVE5) assert.strictEqual(got[n], 20);
  assert.deepStrictEqual(tabs.Profiles.rows.slice(1).map((r) => r[5]), [20, 20, 20, 20, 20, 0]);
  assert.strictEqual(tabs.Log.rows.length, 101);
});

test('same visit: text, email and a second service on the visit all go to one profile', () => {
  const { pick, tabs } = load();
  const a = pick({ c: '12025', s: 'gp-regular' });
  const b = pick({ c: '12025', s: 'critter-regular' });
  const c = pick({ c: '12025', s: 'gp-regular' });
  assert.strictEqual(b.profile, a.profile);
  assert.strictEqual(c.profile, a.profile);
  assert.strictEqual(tabs.Customers.rows.length, 2); // header + one customer, one entry
  assert.match(tabs.Log.rows[2][4], /^same visit/);
  // Repeats don't count toward the balance.
  assert.strictEqual(tabs.Profiles.rows.slice(1).reduce((s, r) => s + r[5], 0), 1);
});

test('regular customer every 10 weeks: all five profiles once before any repeat, then the oldest', () => {
  const ctx = load({ today: '2026-01-05' });
  const seen = [];
  const day = (n) => new Date(Date.UTC(2026, 0, 5) + n * 86400000).toISOString().slice(0, 10);
  for (let visit = 0; visit < 7; visit++) {
    ctx.sandbox.TODAY = day(visit * 70);
    seen.push(ctx.pick({ c: '555', s: 'gp-regular' }).profile);
  }
  assert.deepStrictEqual(seen.slice(0, 5).sort(), ACTIVE5);
  assert.strictEqual(seen[5], seen[0]);
  assert.strictEqual(seen[6], seen[1]);
  const hist = ctx.tabs.Customers.rows[1][1].split('; ');
  assert.strictEqual(hist.length, 7);
  assert.match(hist[0], new RegExp(`^${seen[6]} \\d{4}-\\d{2}-\\d{2}$`));
});

test('balance: a new customer goes to the profile with the fewest this week', () => {
  const { pick, props } = load();
  props.counts = JSON.stringify({ '2026-12-13': { Arden: 3, Asheville: 3, 'Black Mountain': 3, Hendersonville: 1, Morganton: 3 } });
  assert.strictEqual(pick({ c: '1' }).profile, 'Hendersonville');
  // Counts older than 7 days are dropped.
  props.counts = JSON.stringify({ '2026-12-01': { Arden: 50 }, '2026-12-14': { Asheville: 1, 'Black Mountain': 1, Hendersonville: 1, Morganton: 1 } });
  assert.strictEqual(pick({ c: '2' }).profile, 'Arden');
  assert.deepStrictEqual(Object.keys(JSON.parse(props.counts)), ['2026-12-14']);
});

test('pause, resume date and weight come from the Profiles tab', () => {
  const ctx = load();
  const rows = ctx.tabs.Profiles.rows;
  rows[1][2] = 'Paused'; // Arden
  rows[2][4] = 0; // Asheville weight 0 = off
  rows[6][3] = '2026-12-20'; // Waynesville resumes Dec 20
  const got = new Set();
  for (let i = 0; i < 30; i++) got.add(ctx.pick({ c: String(100 + i) }).profile);
  assert.deepStrictEqual([...got].sort(), ['Black Mountain', 'Hendersonville', 'Morganton']);
  ctx.sandbox.TODAY = '2026-12-20';
  const after = new Set();
  for (let i = 0; i < 40; i++) after.add(ctx.pick({ c: String(500 + i) }).profile);
  assert.ok(after.has('Waynesville'));
  // Half weight: half as many as the others in the week.
  const w = load();
  w.tabs.Profiles.rows[6][2] = 'Active';
  w.tabs.Profiles.rows[6][4] = 0.5;
  const n = {};
  for (let i = 0; i < 110; i++) { const p = w.pick({ c: String(900 + i) }).profile; n[p] = (n[p] || 0) + 1; }
  assert.strictEqual(n.Waynesville, 10);
  assert.strictEqual(n.Morganton, 20);
});

test('a profile paused after a customer was sent there: they go somewhere new, even within 21 days', () => {
  const ctx = load();
  const first = ctx.pick({ c: '77' }).profile;
  ctx.tabs.Profiles.rows.find((r) => r[0] === first)[2] = 'Paused';
  const second = ctx.pick({ c: '77' }).profile;
  assert.notStrictEqual(second, first);
});

test('customer key: Briostack ID first, else the device; unfilled merge field ignored', () => {
  const { sandbox, pick, tabs } = load();
  assert.strictEqual(sandbox.customerKey_('12025', 'abcdefghij12'), 'C12025');
  assert.strictEqual(sandbox.customerKey_('${customerId}', 'abcdefghij12'), 'Dabcdefghij12');
  assert.strictEqual(sandbox.customerKey_('', 'short'), '');
  const a = pick({ c: '${customerId}', d: 'PhoneDevice0001' });
  const b = pick({ d: 'PhoneDevice0001' });
  assert.strictEqual(a.profile, b.profile);
  assert.strictEqual(tabs.Customers.rows[1][0], 'DPhoneDevice0001');
  // No customer at all: still sent somewhere, nothing remembered.
  assert.ok(ACTIVE5.includes(pick({}).profile));
  assert.strictEqual(tabs.Customers.rows.length, 2);
});

test('no lock: still picks, writes nothing; no active profiles: error for the page fallback', () => {
  const ctx = load({ lockOk: false });
  assert.ok(ACTIVE5.includes(ctx.pick({ c: '1' }).profile));
  assert.strictEqual(ctx.tabs.Customers.rows.length, 1);
  assert.strictEqual(ctx.tabs.Log.rows.length, 1);
  const off = load();
  off.tabs.Profiles.rows.slice(1).forEach((r) => { r[2] = 'Paused'; });
  assert.deepStrictEqual(off.pick({ c: '1' }), { error: 'No active profiles' });
});

test('page fallback list matches the active profiles in Code.gs', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'wordpress', 'review-page.html'), 'utf8');
  const code = fs.readFileSync(path.join(__dirname, '..', 'relay', 'Code.gs'), 'utf8');
  const pagePairs = [...page.matchAll(/name: '([^']+)', placeId: '([^']+)'/g)].map((m) => `${m[1]} ${m[2]}`);
  const codePairs = [...code.matchAll(/\['([^']+)', '(ChIJ[^']+)', 'Active'/g)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepStrictEqual(pagePairs, codePairs);
});

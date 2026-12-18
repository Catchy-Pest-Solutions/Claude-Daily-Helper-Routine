// Pricing, coverage and bonuses for the inspection findings routine
// (DESIGN.md "Pricing" and Daniel's Nov 6 answers). Pure functions: no API
// calls, so they're unit-tested in ../test.
//
// Price tiers, first match wins:
//   1. other_plan  - the customer has another active recurring plan
//                    (config.otherPlanCategories, CSC_ACTIVE): 40% off the
//                    no-contract initial fee (2027), discounted monthly.
//   2. visit_credit - the customer's only services were Inspection (12501)
//                    and/or One Time Service (12504): regular initial minus
//                    everything they paid for those visits, regular monthly.
//   3. returning   - anyone else (a completed plan, nothing active): 10% off
//                    the initial fee (price rounds up), regular monthly.
// Commitment (Daniel, Nov 24): a customer who already has an active plan
// (other_plan) gets no 12-month commitment at all: no contract, cancel
// anytime. Everyone else gets the 12-month price. Since the 2027 prices
// (Dec 18) a quote shows one plan only: no no-annual-commitment option, and
// other_plan is 40% off the no-contract fee (see priceFor).
// The discount is always shown as a dollar credit good for 90 days.
const cal = require('../../src/callReview/calendar');

const ACTIVE = 'CSC_ACTIVE';
const DEAD = new Set(['CSC_SCRATCH', 'CSC_CANCELLED', 'CSC_CANCELED']);
const trimCat = (s) => String(s?.serviceCategoryId ?? '').trim();

function planOfCategory(categoryId, config) {
  for (const [key, plan] of Object.entries(config.plans)) if (plan.categories.includes(categoryId)) return key;
  return null;
}

// Street line in a comparable form: "35 Azalea Drive, Asheville, NC" and
// { address: "35 Azalea Dr." } both -> "35 azalea dr". Customers can have
// several properties on one Briostack account, so every "is this the same
// house" check goes through sameProperty.
const SUFFIX = { drive: 'dr', road: 'rd', street: 'st', lane: 'ln', avenue: 'ave', circle: 'cir', court: 'ct', place: 'pl', trail: 'trl', boulevard: 'blvd', highway: 'hwy', parkway: 'pkwy', terrace: 'ter', north: 'n', south: 's', east: 'e', west: 'w' };
function normStreet(a) {
  if (!a) return '';
  const line = typeof a === 'string' ? a.split(',')[0] : a.address || '';
  return line.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean).map((w) => SUFFIX[w] || w).join(' ');
}
// Unknown on either side counts as the same property (the old behavior).
function sameProperty(a, b) {
  if (!a || !b) return true;
  const coords = (x) => typeof x === 'object' && typeof x.latitude === 'number' && typeof x.longitude === 'number';
  if (coords(a) && coords(b) && Math.abs(a.latitude - b.latitude) < 0.0005 && Math.abs(a.longitude - b.longitude) < 0.0005) return true;
  const na = normStreet(a);
  const nb = normStreet(b);
  if (!na || !nb) return true;
  return na === nb;
}

// Where an active plan is serviced: the addresses of its appointments
// (matched by serviceId). Empty when there are none with an address.
function serviceAddresses(s, appointments) {
  return appointments
    .filter((a) => a.serviceAddress && String(a.serviceId) === String(s.serviceId) && (!s.customerId || !a.customerId || String(a.customerId) === String(s.customerId)))
    .map((a) => a.serviceAddress);
}

// Services from every Briostack record the customer has (same address or
// another property). Each service gets customerId so the summary can say where.
// A plan only covers the visited home when it's serviced there (Aaron, Nov 30:
// Allie Mariotte's Critter Control is at her other house, on the same
// record): with visitAddress and the appointments, a plan whose appointments
// are all at another address goes in `elsewhere`, not `covered`. It still
// counts as another active plan for the 50% price. A plan with no
// appointments to tell from is assumed to cover the visited home.
function analyzeServices(services, config, { todayDate, appointments = [], visitAddress = null } = {}) {
  const live = services.filter((s) => !DEAD.has(s.statusId));
  const active = live.filter((s) => s.statusId === ACTIVE);
  const atOtherProperty = (s) => {
    if (!visitAddress) return false;
    const where = serviceAddresses(s, appointments);
    return where.length > 0 && !where.some((a) => sameProperty(a, visitAddress));
  };
  const here = active.filter((s) => !atOtherProperty(s));
  const catchyClub = here.some((s) => config.catchyClubCategories.includes(trimCat(s)));
  const commercial = here.some((s) => config.commercialCategories.includes(trimCat(s)));
  const covered = {};
  const elsewhere = [];
  for (const s of active) {
    const p = planOfCategory(trimCat(s), config);
    if (!p && !config.catchyClubCategories.includes(trimCat(s))) continue;
    if (atOtherProperty(s)) {
      const addr = serviceAddresses(s, appointments)[0];
      elsewhere.push({ plan: p, name: String(s.serviceCategoryName || '').trim(), address: [addr.address, addr.city].filter(Boolean).join(', ') });
      continue;
    }
    if (p) covered[p] = String(s.serviceCategoryName || '').trim();
  }
  if (catchyClub) for (const k of Object.keys(config.plans)) covered[k] = covered[k] || 'Catchy Club';
  const otherPlans = active.filter((s) => config.otherPlanCategories.includes(trimCat(s)));

  // Inspection / one-time visits paid (not scratched).
  const inspections = live.filter((s) => config.inspectionCategories.includes(trimCat(s)));
  const nonInspection = live.filter((s) => !config.inspectionCategories.includes(trimCat(s)));
  let recentInspections = inspections;
  if (todayDate && config.visitCreditLookbackDays) {
    const cutoff = cal.addDays(todayDate, -config.visitCreditLookbackDays);
    recentInspections = inspections.filter((s) => !s.lastAppointmentDate || s.lastAppointmentDate >= cutoff);
  }
  const visitPaid = recentInspections.reduce((sum, s) => sum + (Number(s.initialAmount) || 0), 0);

  return {
    active: active.map((s) => ({ customerId: s.customerId, category: trimCat(s), name: String(s.serviceCategoryName || '').trim(), monthly: s.regularAmount })),
    catchyClub,
    commercialPlan: commercial,
    covered, // plan key -> the active service that already covers it (at the visited home)
    elsewhere, // active plans serviced at another property: { plan, name, address }
    otherPlans: otherPlans.map((s) => String(s.serviceCategoryName || '').trim()),
    inspectionOnly: inspections.length > 0 && nonInspection.length === 0,
    visitPaid,
    visitServices: recentInspections.map((s) => ({ name: String(s.serviceCategoryName || '').trim(), paid: Number(s.initialAmount) || 0, date: s.lastAppointmentDate || null, status: s.statusId })),
  };
}

// The plan's price for one variant: Critter Control's critterKind (small
// rodents or wildlife) and TermiteShield's homeSize (S, M, L), or the plan's
// standard price. variant may be missing when the plan has a default.
function variantPrice(planKey, config, variant) {
  const plan = config.plans[planKey];
  const v = plan.variants;
  if (!v) {
    if (variant) throw new Error(`${plan.name} has no variants (got "${variant}")`);
    return { key: null, label: null, price: plan.prices.standard };
  }
  const key = variant || v.default;
  if (!key) throw new Error(`${plan.name} needs ${v.field}: one of ${Object.keys(v.options).join(', ')}`);
  const opt = v.options[key];
  if (!opt) throw new Error(`${plan.name}: ${v.field} must be one of ${Object.keys(v.options).join(', ')} (got "${key}")`);
  return { key, label: opt.label, price: opt };
}

// The quote for one plan (2027 prices, Daniel Dec 18, 2026; config
// _prices2027). One plan, no second option:
//   other_plan    they already have a recurring plan: otherPlanDiscountPercent
//                 (40%) off the NO-CONTRACT initial fee, rounded to the
//                 dollar, the withOtherPlan monthly, no contract.
//   visit_credit  only an inspection / One Time Service on the account: the
//                 12-month price less what they paid for those visits.
//   returning     anyone else: returningDiscountPercent (10%) off the
//                 12-month price (rounds up).
function priceFor(planKey, analysis, config, { variant } = {}) {
  const plan = config.plans[planKey];
  if (!plan) throw new Error(`unknown plan ${planKey}`);
  const v = variantPrice(planKey, config, variant);
  const twelve = v.price.initial;
  const noContract = v.price.noContract ?? twelve;
  const regularMonthly = v.price.monthly ?? plan.prices.standard.monthly;
  let tier;
  let regularInitial = twelve;
  let initial;
  let monthly = regularMonthly;
  let reason;
  if (analysis.otherPlans.length) {
    tier = 'other_plan';
    const pct = config.otherPlanDiscountPercent ?? 40;
    regularInitial = noContract;
    initial = Math.round((noContract * (100 - pct)) / 100);
    monthly = plan.prices.withOtherPlan?.monthly ?? regularMonthly;
    reason = `${pct}% off the no-contract price because they already have ${analysis.otherPlans[0]}`;
  } else if (analysis.inspectionOnly && analysis.visitPaid > 0) {
    tier = 'visit_credit';
    initial = Math.max(0, twelve - analysis.visitPaid);
    reason = `credit for the $${analysis.visitPaid} they paid for their inspection / one-time visit`;
  } else {
    tier = 'returning';
    initial = Math.ceil((twelve * (100 - config.returningDiscountPercent)) / 100);
    reason = `${config.returningDiscountPercent}% returning-customer discount on the initial fee`;
  }
  return {
    plan: planKey,
    planName: plan.name,
    variant: v.key,
    variantLabel: v.label,
    tier,
    reason,
    regularInitial,
    regularMonthly,
    initial,
    monthly,
    credit: regularInitial - initial,
    // 'none': no contract, cancel anytime (they already have an active plan).
    commitment: tier === 'other_plan' ? 'none' : '12-month',
  };
}

// Every plan and every variant: what collect.js hands the routine
// (prices.termite is the default size, prices.termite_L the large home,
// prices.critter_small / prices.critter_wildlife).
function allPrices(analysis, config) {
  const out = {};
  for (const key of Object.keys(config.plans)) {
    const v = config.plans[key].variants;
    if (!v || (v.default && !v.required)) out[key] = priceFor(key, analysis, config);
    for (const opt of Object.keys(v?.options || {})) out[`${key}_${opt}`] = priceFor(key, analysis, config, { variant: opt });
  }
  return out;
}

// Rodent signs inside the home, crawl space or attic: exclusion unless the
// tech says it isn't needed ("no entry points" counts). Yard burrows: never.
// Since Dec 8, 2026 (Daniel) Critter Control quotes never include exclusion
// (config.plans.critter.quoteExclusion false): sealing up the home is a
// Remediation & Specialty Services job quoted at its own visit.
function exclusionFor(findingKeys, { techSaysNoExclusion = false } = {}, config) {
  const defs = findingKeys.map((k) => config.findings.find((f) => f.key === k)).filter((f) => f && f.plan === 'critter');
  if (!defs.length) return null;
  if (config.plans.critter?.quoteExclusion === false) return false;
  if (findingKeys.includes('exclusion_needed')) return true;
  if (defs.every((f) => f.exclusionDefault === false)) return false;
  return !techSaysNoExclusion;
}

// One quote per customer per plan, but every finding on it is paid (Daniel,
// Nov 10: carpenter bees + a wasp nest = $3 + $2 since Dec 9). A quote request (the
// tech relaying what the customer asked for) pays by what they asked for
// (Daniel, Dec 9: config.quoteRequestBonus, opts.requestKind; $2 flat
// before). The 1.5x on Inspection and One Time visits ended Dec 8, 2026
// (Daniel): every finding pays the same on every visit.
function quoteRequestBonus(kind, config) {
  const by = config.quoteRequestBonus?.byKind;
  if (!by) return config.findings.find((x) => x.key === 'quote_request')?.bonus ?? 0;
  return by[kind] ?? by.other;
}

function bonusFor(findingKeys, opts, config) {
  const byPlan = {};
  for (const k of new Set(findingKeys)) {
    const f = config.findings.find((x) => x.key === k);
    if (!f) throw new Error(`unknown finding ${k}`);
    const p = f.plan || 'quote_request';
    byPlan[p] = (byPlan[p] ?? 0) + (k === 'quote_request' ? quoteRequestBonus(opts?.requestKind, config) : f.bonus);
  }
  return { perPlan: byPlan, total: Object.values(byPlan).reduce((a, b) => a + b, 0) };
}

// "Feb 4" style expiry, creditDays after the quote date (YYYY-MM-DD).
function creditExpiry(quoteDate, config) {
  return cal.addDays(quoteDate, config.creditDays);
}

module.exports = { analyzeServices, sameProperty, normStreet, variantPrice, priceFor, allPrices, exclusionFor, bonusFor, quoteRequestBonus, creditExpiry, planOfCategory };

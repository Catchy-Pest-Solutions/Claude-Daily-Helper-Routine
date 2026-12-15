// What the crew and the office read in Briostack:
//   quoteSummary / soldSummary   the 12509 service's instructions (255
//                                characters at most)
//   quoteText(record)            both options in full (the Communications entry)
//   workOrder(record, o, plan)   the crew's step-by-step for the option the
//                                customer chose (work order PDF, office task)
// record: lib/record.js buildRecord.
const P = require('./pricing');

const $ = (n) => P.dollars(n);
const n = (v) => Number(v) || 0;
const fmt = (v) => n(v).toLocaleString('en-US');

// Basic exclusion supply list (Daniel, Dec 15: "come up with your own").
const EXCLUSION_SUPPLIES = [
  '1/4" galvanized hardware cloth (19 gauge) and tin snips',
  'Copper mesh and fill fabric for pipe, wire and A/C line openings',
  'Polyurethane sealant and caulk guns; low-expansion pest-block foam (only behind mesh, never alone)',
  'Aluminum flashing coil for roof-line gaps (no drilling into the roof)',
  'Foundation vent covers, dryer and exhaust vent guards, gable vent screen',
  'Garage door rodent seals, dig barrier mesh and stakes, ridge vent guard',
  'Screws, washers, staples, construction adhesive',
  'Ladders (24 ft and 32 ft), ladder stabilizer and leveler, respirator, gloves, eye protection, headlamp',
];

const ENCAPSULATION_SUPPLIES = [
  '20 mil reinforced liner (floor and walls), seam tape, sealant/adhesive, cleaner',
  'Bora-Care with Mold-Care and sprayer',
  'AprilAire dehumidifier, hanging kit, condensate pump',
  'Vent covers',
  'Respirator, Tyvek suit, knee pads, headlamps, contractor bags, shop vac',
];

function encapsulationSteps(record, optionKey) {
  const e = record.inputs.encapsulation || {};
  const m = record.metrics.encapsulation || {};
  const complete = optionKey === 'complete';
  const steps = [];
  const what = ['old plastic', e.insulation ? 'old insulation' : null, e.debris && e.debris !== 'none' ? `debris (${e.debris})` : null].filter(Boolean).join(', ');
  steps.push(`Remove ${what} and haul it off. Photos before you start.`);
  if (complete) steps.push(`Rake and level the floor${n(e.trenchFt) ? `, dig ${fmt(e.trenchFt)} ft of drain trench` : ''} and grade so every low spot runs to the sump.`);
  else steps.push('Rake and level the floor.');
  steps.push('Clean, then spray all exposed wood with Bora-Care with Mold-Care (label rates).');
  if (complete) steps.push('Install the sump pump in the lowest spot and run the discharge outside, away from the foundation.');
  if (complete && m.wallSqft) steps.push(`Insulate the foundation walls (${fmt(m.wallSqft)} sq ft).`);
  steps.push(`Liner: 20 mil over the floor and up the walls (${fmt(m.linerSqft)} sq ft with overlap). Overlap and tape every seam, seal it to the walls${complete && n(e.piers) ? `, wrap the ${fmt(e.piers)} piers` : ''}.`);
  if (n(e.vents)) steps.push(`Seal the ${fmt(e.vents)} foundation vents.`);
  if (complete && e.accessDoor === 'replace') steps.push('Install the new sealed, insulated access door.');
  steps.push(`Install the AprilAire dehumidifier (${m.floorSqft > 2200 ? 'large unit, E100D' : 'E070'}) with the hanging kit and condensate pump; drain: ${e.drain || 'see notes'}. Set it per AprilAire's instructions.`);
  steps.push('After photos of every area, then clean up.');
  return steps;
}

function exclusionSteps(record, optionKey) {
  const x = record.inputs.exclusion || {};
  const complete = optionKey === 'complete';
  const encap = (record.scopes || []).includes('encapsulation');
  const steps = ['Walk the whole house first and photograph every entry point before sealing.'];
  steps.push('Foundation up to the windows: seal foundation gaps and voids, pipe, wire and A/C line openings and siding gaps (hardware cloth or copper mesh, then sealant).');
  if (n(x.foundationVents) && !encap) steps.push(`Screen the ${fmt(x.foundationVents)} foundation vents.`);
  if (n(x.exhaustVents)) steps.push(`Guard the ${fmt(x.exhaustVents)} dryer and exhaust vents.`);
  if (n(x.garageDoors)) steps.push(`Rodent-proof seals on the ${fmt(x.garageDoors)} garage door(s).`);
  if (n(x.digDefenseFt)) steps.push(`Dig barrier along ${fmt(x.digDefenseFt)} ft of decks, porches and stoops.`);
  if (complete) {
    steps.push('Windows up to the roof: soffits, fascia, roof-line gaps and corners. Metal flashing or hardware cloth. No drilling into the roof.');
    if (n(x.gableVents)) steps.push(`Screen the ${fmt(x.gableVents)} gable vents.`);
    if (n(x.ridgeVentFt)) steps.push(`Ridge vent guard, ${fmt(x.ridgeVentFt)} ft.`);
  }
  steps.push('No one-way doors unless the office asks (they belong to Critter Control).');
  steps.push('After photos of every sealed spot.');
  return steps;
}

function findingsLines(record) {
  const out = [];
  for (const item of record.checklist || []) {
    if (item.status !== 'problem') continue;
    out.push(`- ${item.label}${item.reading ? ` (${item.reading}%)` : ''}${item.note ? `: ${item.note}` : ''}`);
  }
  return out;
}

function optionLines(option) {
  return option.lines.filter((l) => l.text).map((l) => `  - ${l.text}`);
}

function paymentLine(option, planKey) {
  const plan = option.payments.find((p) => p.key === planKey) || option.payments[0];
  return `${plan.label}: ${plan.steps.map((s) => `${s.when} ${$(s.amount)}${s.monthly ? ` (${s.monthly.map($).join(', ')})` : ''}`).join('; ')}`;
}

// When the quote goes out.
function quoteText(record) {
  const L = [
    `REMEDIATION QUOTE ${record.quoteId}: sent ${record.sentDate} by ${record.rep.name}. Good through ${record.validUntil}. The customer hasn't chosen yet.`,
    '',
  ];
  for (const [i, key] of P.OPTIONS.entries()) {
    const o = record.options[key];
    L.push(`OPTION ${i + 1}: ${o.name.toUpperCase()} ${$(o.total)} (${o.warranty.years}-year warranty${o.credit ? `, ${$(o.credit)} credit` : ''})`);
    L.push(...optionLines(o));
    L.push('');
  }
  L.push('FINDINGS:', ...findingsLines(record));
  if (record.notes) L.push('', `REP NOTES: ${record.notes}`);
  if (record.photosUrl) L.push('', `Photos and PDF: ${record.photosUrl}`);
  L.push('', 'When the customer says yes, the rep (or office) marks it sold in the quote app and this becomes the crew work order.');
  return L.join('\n');
}

// When the customer says yes.
function workOrder(record, optionKey, planKey, { soldDate, soldBy } = {}) {
  const o = record.options[optionKey];
  const L = [
    `WORK ORDER: ${o.name.toUpperCase()} (quote ${record.quoteId}), sold ${soldDate || ''}${soldBy ? ` by ${soldBy}` : ''}.`,
    `PRICE ${$(o.total)} incl. ${o.warranty.years}-year warranty${o.credit ? ` and a ${$(o.credit)} credit` : ''}. ${paymentLine(o, planKey)}.`,
    `CREW DAYS (estimate): ${Object.entries(o.crewDays).map(([s, d]) => `${s} ${d}`).join(', ')}.`,
  ];
  if (record.inputs.hazards?.length || record.inputs.ladder) L.push(`SAFETY: ${[record.inputs.ladder && record.inputs.ladder !== 'none' ? `${record.inputs.ladder} ft ladder` : null, ...(record.inputs.hazards || [])].filter(Boolean).join(', ')}.`);
  if (record.scopes.includes('encapsulation')) {
    const m = record.metrics.encapsulation;
    L.push('', `ENCAPSULATION: ${fmt(m.floorSqft)} sq ft floor, ${fmt(m.perimeterFt)} ft of wall, ${m.heightIn}" high${m.tight ? ' (tight)' : ''}.`);
    encapsulationSteps(record, optionKey).forEach((s, i) => L.push(`${i + 1}. ${s}`));
    const extra = optionKey === 'complete' ? ['wall insulation, sump pump kit, pier wrap, drain line'] : [];
    L.push(`Bring: ${[...ENCAPSULATION_SUPPLIES, ...extra].join('; ')}.`);
  }
  if (record.scopes.includes('exclusion')) {
    const m = record.metrics.exclusion;
    L.push('', `EXCLUSION: ${fmt(m.perimeterFt)} ft around the house, ${m.stories} stor${m.stories === '1' ? 'y' : 'ies'}, condition ${m.condition}${optionKey === 'essential' ? ', foundation up to the windows only' : ', foundation to the roof'}.`);
    exclusionSteps(record, optionKey).forEach((s, i) => L.push(`${i + 1}. ${s}`));
    L.push(`Bring: ${EXCLUSION_SUPPLIES.join('; ')}.`);
  }
  L.push('', 'WHAT THE CUSTOMER WAS PROMISED:', ...optionLines(o));
  L.push('', 'FINDINGS:', ...findingsLines(record));
  if (record.notes) L.push('', `REP NOTES: ${record.notes}`);
  if (record.photosUrl) L.push('', `Photos and quote PDF: ${record.photosUrl}`);
  return L.join('\n');
}

// Briostack's service instructions hold at most 255 characters (API spec,
// tested Dec 15, 2026), so they get a short summary; the full quote is the
// PDF on the Documents tab and the full work order a tech-only PDF there.
const MAX_INSTRUCTIONS = 255;
const fit = (s) => (s.length <= MAX_INSTRUCTIONS ? s : `${s.slice(0, MAX_INSTRUCTIONS - 3).trimEnd()}...`);
const mdy = (ymd) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}/${ymd.slice(2, 4)}`;

function quoteSummary(record) {
  const o = record.options;
  return fit(`QUOTE ${record.quoteId} ${mdy(record.sentDate)} by ${record.rep.name}: ${record.scopes.join(' + ')}. Complete ${$(o.complete.total)} / Essential ${$(o.essential.total)}, good thru ${mdy(record.validUntil)}. Not sold yet. Quote PDF on the Documents tab.`);
}

function soldSummary(record, optionKey, planKey, plan) {
  const o = record.options[optionKey];
  const safety = [record.inputs.ladder && record.inputs.ladder !== 'none' ? `${record.inputs.ladder} ft ladder` : null, ...(record.inputs.hazards || [])].filter(Boolean).join(', ');
  return fit(`SOLD ${o.name} ${$(o.total)} (${record.quoteId}). ${plan.deposit ? `Deposit ${$(plan.deposit)} first. ` : ''}${plan.days} crew day(s). WORK ORDER: Documents tab, "Work order ${record.quoteId}".${safety ? ` Safety: ${safety}.` : ''}`);
}

module.exports = { quoteSummary, soldSummary, MAX_INSTRUCTIONS, quoteText, workOrder, EXCLUSION_SUPPLIES, ENCAPSULATION_SUPPLIES, paymentLine };

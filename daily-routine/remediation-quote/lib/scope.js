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
  'Steel foundation vent guards (HY-Guard VentGuard style, about 11 x 18.5 in, black, pre-drilled) with masonry screws, plus screened replacement vents if any are to be replaced',
  'Dryer and exhaust vent guards, gable vent screen',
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

const ATTIC_SUPPLIES = [
  'Insulation removal vacuum, hoses and removal bags',
  'Disinfectant/deodorizer and sprayer',
  'Blown insulation and blowing machine (enough for the R-value sold)',
  'Rulers (depth markers) and an attic card for the R-value and depth',
  'Air sealing: fire-rated foam and caulk for top plates and openings, foam board',
  'Insulated hatch or attic stair cover',
  'Respirator (P100), Tyvek suit, gloves, eye protection, knee pads, headlamps, work lights, walk boards',
];

const BAT_SUPPLIES = [
  'One-way bat tubes (excluder tubes or cones), one per entry spot plus spares, with mesh and sealant to fit them',
  'Bat-proof sealant, copper mesh and screen for the gaps around the tubes',
  'HEPA vacuum, scrapers, contractor bags for the guano',
  'Disinfectant/deodorizer (enzyme cleaner) and sprayer',
  'Respirator (P100), Tyvek suit, gloves, eye protection (guano can carry histoplasmosis)',
];

// Young bats can't fly from May through July: no tubes then (they'd be
// trapped inside), so the crew seals everything but the nesting entry and
// comes back after August 1 for the tubes.
function inPupSeason(ymd, season) {
  if (!ymd || !season) return false;
  const md = ymd.slice(5);
  return md >= season.from && md <= season.to;
}

function batSteps(record, optionKey, { pupSeason } = {}) {
  const m = record.metrics.bat || {};
  const complete = optionKey === 'complete';
  const steps = [
    'Never harm, trap or kill a bat (they are protected in North Carolina). Wear the respirator and Tyvek anywhere there is guano.',
    `Find and photograph every spot the bats use (guano below it, rub stains at the opening). The rep counted ${fmt(m.tubes)}.`,
  ];
  if (pupSeason) {
    steps.push(`PUP SEASON (May through July): young bats can't fly yet, so NO tubes now. Seal everything except the nesting entry spot(s), and come back after ${pupSeason} to put up the tubes, then the return visit 2 weeks after that.`);
  } else {
    steps.push(`Install the ${fmt(m.tubes)} one-way bat tube(s) at those spots; seal around each tube so the tube is the only way out. Every other gap is sealed by the whole-home exclusion above.`);
  }
  steps.push(`Clean out the ${fmt(m.nestingSites)} nesting site(s): HEPA-vacuum and bag the guano, then spray disinfectant/deodorizer.`);
  if (complete && m.atticCleanup) {
    steps.push(`Attic: vacuum out the guano-soiled insulation (${fmt(m.atticSqft)} sq ft) and haul it off, sanitize and deodorize the whole attic floor, let it dry, then blow in new insulation to R-49, even depth (set rulers), soffit vents clear; put up the attic card.`);
  }
  steps.push(`Return visit (booked about ${m.returnAfterDays || 14} days later): take down the tubes, seal those spots with the same bat-proof materials, and check for bats and fresh guano. Photos.`);
  return steps;
}

function atticSteps(record, optionKey) {
  const a = record.inputs.attic || {};
  const m = record.metrics.attic || {};
  const complete = optionKey === 'complete';
  const r = (m.rValue || {})[optionKey] || (complete ? 49 : 38);
  const steps = ['Photos of the attic before you start. Cover the hatch area and the path through the house; walk on the joists or walk boards only.'];
  if (a.removeOld !== false) steps.push(`Vacuum out the old insulation (${fmt(m.sqft)} sq ft), droppings and nesting, and haul it off.`);
  if (a.sanitize !== false) steps.push('Spray the attic floor with disinfectant/deodorizer and let it dry.');
  if (complete) steps.push('Air seal the top plates and every wire, pipe, flue (fire-rated) and light-box opening before insulating.');
  steps.push(`Blow in new insulation to R-${r} over ${fmt(m.sqft)} sq ft, even depth (set rulers), keep soffit vents clear; put up the attic card.`);
  if (complete) steps.push('Install the insulated, sealed cover on the hatch or pull-down stairs.');
  steps.push('After photos, then clean up the path through the house.');
  return steps;
}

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
  const bats = (record.scopes || []).includes('bat');
  const wholeHome = complete || bats;
  const steps = ['Walk the whole house first and photograph every entry point before sealing.'];
  steps.push('Foundation up to the windows: seal foundation gaps and voids, pipe, wire and A/C line openings and siding gaps (hardware cloth or copper mesh, then sealant).');
  if (n(x.foundationVents) && !encap) steps.push(`Cover the ${fmt(x.foundationVents)} foundation vents with steel vent guards over the existing vent (screw them to the foundation, no gaps at the edges).`);
  if (n(x.replaceVents) && !encap) steps.push(`Replace the ${fmt(x.replaceVents)} damaged foundation vents with new screened vents, sealed in place.`);
  if (n(x.exhaustVents)) steps.push(`Guard the ${fmt(x.exhaustVents)} dryer and exhaust vents.`);
  if (n(x.garageDoors)) steps.push(`Rodent-proof seals on the ${fmt(x.garageDoors)} garage door(s).`);
  if (n(x.digDefenseFt)) steps.push(`Dig barrier along ${fmt(x.digDefenseFt)} ft of decks, porches and stoops.`);
  const hazard = roofHazard(record);
  if (wholeHome && hazard) {
    steps.push(`HAZARD: ${hazard}. Harness and roof anchor for anyone on the roof, ladder stabilizer, never alone on the roof, and stay off it when it's wet, frosty or windy.`);
  }
  if (wholeHome) {
    steps.push(`Windows up to the roof: soffits, fascia, roof-line gaps and corners. Metal flashing or hardware cloth. No drilling into the roof.${bats ? ' Bat-proof every gap of 1/4 inch or more, but leave the bat tube spots for the tubes.' : ''}`);
    if (n(x.gableVents)) steps.push(`Screen the ${fmt(x.gableVents)} gable vents.`);
    if (n(x.ridgeVentFt)) steps.push(`Ridge vent guard, ${fmt(x.ridgeVentFt)} ft.`);
  }
  if (!bats) steps.push('No one-way doors unless the office asks (they belong to Critter Control).');
  steps.push('After photos of every sealed spot.');
  return steps;
}

// "STEEP METAL roof (slick, ...)" or null for an ordinary shingle roof.
// Older records have roof "steep" (a steep shingle roof).
function roofHazard(record) {
  const m = record.metrics.exclusion || {};
  const metal = m.roof === 'metal';
  const steep = m.steepRoof === true || m.roof === 'steep';
  if (!metal && !steep) return null;
  return `${steep ? 'STEEP ' : ''}${metal ? 'METAL ' : ''}roof${metal ? ' (slick, more dangerous than shingles)' : ''}`;
}

// Ladder, hazards the rep noted, and a steep or metal roof (Complete
// exclusion only: Essential stays below the windows).
function safetyText(record, optionKey) {
  const wholeHome = optionKey === 'complete' || record.scopes?.includes('bat');
  const hazard = record.scopes?.includes('exclusion') && wholeHome ? roofHazard(record) : null;
  return [
    record.inputs.ladder && record.inputs.ladder !== 'none' ? `${record.inputs.ladder} ft ladder` : null,
    hazard ? `${hazard.replace(/ \(.*\)$/, '')}, harness` : null,
    ...(record.inputs.hazards || []),
  ].filter(Boolean).join(', ');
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

// Core plans quoted with the remediation (or the ones the customer took).
function planText(p) {
  return `${p.name}${p.variantLabel ? ` (${p.variantLabel})` : ''}: ${$(p.initial)} to start (first 3 months), then ${$(p.every4Weeks)} every 4 weeks${p.added ? ` (added-plan price, 40% off ${$(p.noContract)})` : ''}`;
}
function planLines(core, title) {
  const plans = core?.plans || [];
  return plans.length ? ['', `${title}:`, ...plans.map((p) => `- ${planText(p)}`)] : [];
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
  L.push(...planLines(record.core, 'ADD-ON PLANS QUOTED'));
  if (record.notes) L.push('', `REP NOTES: ${record.notes}`);
  if (record.photosUrl) L.push('', `Photos and PDF: ${record.photosUrl}`);
  L.push('', 'When the customer says yes, the rep (or office) marks it sold in the quote app and this becomes the crew work order.');
  return L.join('\n');
}

// When the customer says yes.
function workOrder(record, optionKey, planKey, { soldDate, soldBy, start, pupSeason } = {}) {
  const o = record.options[optionKey];
  const L = [
    `WORK ORDER: ${o.name.toUpperCase()} (quote ${record.quoteId}), sold ${soldDate || ''}${soldBy ? ` by ${soldBy}` : ''}.`,
    `PRICE ${$(o.total)} incl. ${o.warranty.years}-year warranty${o.credit ? ` and a ${$(o.credit)} credit` : ''}. ${paymentLine(o, planKey)}.`,
    `CREW DAYS (estimate): ${Object.entries(o.crewDays).map(([s, d]) => `${s} ${d}`).join(', ')}.`,
  ];
  const safety = safetyText(record, optionKey);
  if (safety) L.push(`SAFETY: ${safety}.`);
  if (record.scopes.includes('encapsulation')) {
    const m = record.metrics.encapsulation;
    L.push('', `ENCAPSULATION: ${fmt(m.floorSqft)} sq ft floor, ${fmt(m.perimeterFt)} ft of wall, ${m.heightIn}" high${m.tight ? ' (tight)' : ''}.`);
    encapsulationSteps(record, optionKey).forEach((s, i) => L.push(`${i + 1}. ${s}`));
    const extra = optionKey === 'complete' ? ['wall insulation, sump pump kit, pier wrap, drain line'] : [];
    L.push(`Bring: ${[...ENCAPSULATION_SUPPLIES, ...extra].join('; ')}.`);
  }
  if (record.scopes.includes('exclusion')) {
    const m = record.metrics.exclusion;
    const whole = optionKey === 'complete' || record.scopes.includes('bat');
    L.push('', `EXCLUSION: ${fmt(m.perimeterFt)} ft around the house, ${m.stories} stor${m.stories === '1' ? 'y' : 'ies'}, condition ${m.condition}${whole ? ', foundation to the roof' : ', foundation up to the windows only'}${record.scopes.includes('bat') ? ' (whole home: bat job)' : ''}.`);
    exclusionSteps(record, optionKey).forEach((s, i) => L.push(`${i + 1}. ${s}`));
    L.push(`Bring: ${EXCLUSION_SUPPLIES.join('; ')}.`);
  }
  if (record.scopes.includes('bat')) {
    const m = record.metrics.bat;
    const pups = pupSeason && inPupSeason(start, pupSeason) ? 'August 1' : null;
    L.push('', `BATS: ${fmt(m.tubes)} tube spot(s), ${fmt(m.nestingSites)} nesting site(s)${optionKey === 'complete' && m.atticCleanup ? `, attic cleanup ${fmt(m.atticSqft)} sq ft to R-49` : ''}.`);
    batSteps(record, optionKey, { pupSeason: pups }).forEach((s, i) => L.push(`${i + 1}. ${s}`));
    L.push(`Bring: ${[...BAT_SUPPLIES, ...(optionKey === 'complete' && m.atticCleanup ? ['Insulation removal vacuum, blown insulation and machine, rulers and attic card, walk boards'] : [])].join('; ')}.`);
  }
  if (record.scopes.includes('attic')) {
    const m = record.metrics.attic;
    L.push('', `ATTIC INSULATION: ${fmt(m.sqft)} sq ft of attic floor, R-${(m.rValue || {})[optionKey] || ''}.`);
    atticSteps(record, optionKey).forEach((s, i) => L.push(`${i + 1}. ${s}`));
    L.push(`Bring: ${ATTIC_SUPPLIES.join('; ')}.`);
  }
  L.push('', 'WHAT THE CUSTOMER WAS PROMISED:', ...optionLines(o));
  L.push(...planLines({ plans: soldPlans(record) }, 'CORE PLANS ALSO SOLD (the office sets these up, not crew work)'));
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

// Short names for each priced line, with the counts, for the 255-character
// summaries (Daniel, Dec 16: "a summary of the service and scope of work,
// more detail the better").
function shortLine(record, l) {
  const e = record.inputs.encapsulation || {};
  const x = record.inputs.exclusion || {};
  const me = record.metrics.encapsulation || {};
  const mx = record.metrics.exclusion || {};
  const names = {
    liner: () => `${fmt(me.linerSqft)}sf 20mil liner`,
    treatment: () => 'Bora-Care',
    insulation: () => 'old insul out',
    debris: () => 'debris out',
    vents: () => `seal ${fmt(e.vents)} vents`,
    dehumidifier: () => `AprilAire ${me.floorSqft > 2200 ? 'E100D' : 'E070'}`,
    wallInsulation: () => `wall insul ${fmt(me.wallSqft)}sf`,
    sump: () => `sump${n(e.trenchFt) ? `+${fmt(e.trenchFt)}ft trench` : ''}`,
    piers: () => `wrap ${fmt(e.piers)} piers`,
    accessDoor: () => 'new access door',
    ground: () => `seal to windows ${fmt(mx.perimeterFt)}ft`,
    foundationVents: () => `${fmt(x.foundationVents)} vent guards`,
    replaceVents: () => `replace ${fmt(x.replaceVents)} vents`,
    exhaustVents: () => `${fmt(x.exhaustVents)} exhaust guards`,
    garageDoors: () => `${fmt(x.garageDoors)} garage seals`,
    digDefense: () => `${fmt(x.digDefenseFt)}ft dig barrier`,
    upper: () => 'windows to roof',
    gableVents: () => `${fmt(x.gableVents)} gable screens`,
    ridgeVent: () => `${fmt(x.ridgeVentFt)}ft ridge guard`,
    roof: () => `${(roofHazard(record) || 'roof').replace(/ \(.*\)$/, '').toUpperCase()} harness`,
    removal: () => `old insul out ${fmt(record.metrics.attic?.sqft)}sf`,
    sanitize: () => 'sanitize',
    airSeal: () => 'air seal',
    blowIn: () => `blow-in ${(String(l.text).match(/R-\d+/) || ['new'])[0]}`,
    hatch: () => 'hatch cover',
    tubes: () => `${fmt(record.metrics.bat?.tubes)} bat tubes`,
    nests: () => `clean ${fmt(record.metrics.bat?.nestingSites)} nest site(s)`,
    returnVisit: () => '2-wk return',
    guanoRemoval: () => `attic insul out ${fmt(record.metrics.bat?.atticSqft)}sf`,
    atticSanitize: () => 'sanitize attic',
    batBlowIn: () => 'blow-in R-49',
  };
  return names[l.key] ? names[l.key]() : null;
}

const SCOPE_SHORT = { encapsulation: 'ENCAP', exclusion: 'EXCL', bat: 'BATS', attic: 'ATTIC' };

// "ENCAP: a, b; EXCL: c, d" for an option's lines (only: a key filter).
function scopeParts(record, option, only = () => true) {
  return record.scopes.map((sc) => ({
    tag: SCOPE_SHORT[sc] || sc,
    bits: option.lines.filter((l) => l.scope === sc && l.text && only(l)).map((l) => shortLine(record, l)).filter(Boolean),
  })).filter((p) => p.bits.length);
}
const partsText = (parts) => parts.map((p) => `${p.tag}: ${p.bits.join(', ')}${p.cut ? ' +more' : ''}`).join('; ');

// Fill the template with as much scope detail as 255 characters allow:
// drop the last details of the longest list first (marked "..."), then cut.
function fitParts(make, groups) {
  for (;;) {
    const s = make(groups.map(partsText));
    if (s.length <= MAX_INSTRUCTIONS) return s;
    let longest = null;
    for (const g of groups) for (const p of g) if (p.bits.length > 1 && (!longest || p.bits.length > longest.bits.length)) longest = p;
    if (!longest) return fit(s);
    longest.bits.pop();
    longest.cut = true;
  }
}

function quoteSummary(record) {
  const o = record.options;
  const ess = scopeParts(record, o.essential);
  const essKeys = new Set(o.essential.lines.map((l) => `${l.scope}:${l.key}:${l.text}`));
  const extra = scopeParts(record, o.complete, (l) => !essKeys.has(`${l.scope}:${l.key}:${l.text}`));
  const plans = planShort(record.core);
  return fitParts(([e, c]) => `QUOTE ${record.quoteId} ${record.rep.name} ${mdy(record.sentDate)}-${mdy(record.validUntil)}, not sold. Essential ${$(o.essential.total)} ${e}. Complete ${$(o.complete.total)} adds ${c || 'nothing'}.${plans ? ` Plans: ${plans}.` : ''} PDF in Documents.`, [ess, extra]);
}

function soldSummary(record, optionKey, planKey, plan) {
  const o = record.options[optionKey];
  const safety = safetyText(record, optionKey);
  const parts = scopeParts(record, o);
  const plans = planShort({ plans: soldPlans(record) });
  return fitParts(([work]) => `SOLD ${o.name.replace(' Protection', '')} ${$(o.total)} ${record.quoteId}${plan.deposit ? `, ${$(plan.deposit)} dep first` : ''}. ${work}. ${plan.days} crew day(s).${safety ? ` SAFETY: ${safety}.` : ''}${plans ? ` +${plans} (office sets up).` : ''} Work order: Documents + tech DM.`, [parts]);
}

// "Signature $174+$44/4wk, Critter $224+$34/4wk"
function planShort(core) {
  return (core?.plans || []).map((p) => `${p.short.replace(' Pest', '').replace(' Control', '')} ${$(p.initial)}+${$(p.every4Weeks)}/4wk`).join(', ');
}

// The core plans the customer said yes to (record.sold.plans keys, or the
// on-site acceptance), priced as quoted.
function soldPlans(record) {
  const keys = record.sold?.plans || record.accepted?.plans || [];
  return (record.core?.plans || []).filter((p) => keys.includes(p.key));
}

module.exports = { quoteSummary, soldSummary, MAX_INSTRUCTIONS, quoteText, workOrder, EXCLUSION_SUPPLIES, ENCAPSULATION_SUPPLIES, ATTIC_SUPPLIES, BAT_SUPPLIES, inPupSeason, paymentLine, planText, soldPlans };

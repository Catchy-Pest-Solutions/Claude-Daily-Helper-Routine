// Remediation quote prices: rep inputs -> two options (Essential and
// Complete Protection), each with its warranty, credit, deposit and
// payment plans. Pure, no I/O. The same file runs in Node (the routine
// recomputes every quote) and inside the rep's web page (build.js inlines
// it), so the price the rep shows the customer is the price that goes out.
//
// The page is pasted into a WordPress Custom HTML block, and WordPress
// turns an ampersand into an HTML entity there and breaks the script: this
// file must never contain one (build.js and the tests check). Use nested
// ifs and the helpers below instead of the logical and operator.
//
// Inputs (all numbers may arrive as strings from the form):
//   encapsulation: { on, sections: [{ length, width }], heightIn,
//     insulation (bool), debris ("none"|"some"|"heavy"), vents, piers,
//     trenchFt, accessDoor ("good"|"replace") }
//   exclusion: { on, length, width, stories ("1"|"1.5"|"2"|"3"),
//     condition ("light"|"standard"|"heavy"), garageDoors, digDefenseFt,
//     foundationVents (vent guards), replaceVents, exhaustVents,
//     gableVents, ridgeVentFt, roof ("shingle"|"metal"), steepRoof (bool) }
//     (roof "steep" from an older page = a steep shingle roof)
//   attic: { on, sqft (attic floor), removeOld (bool, default true),
//     sanitize (bool, default true) }
//   bat: { on, tubes, nestingSites, atticSqft (for Complete's attic
//     cleanup; not needed when attic is quoted too) }. Needs exclusion on:
//     a bat job is always the whole-home exclusion, in both options.
//   core: { signature, critter, termite (bools: core plans to add),
//     critterKind ('small' or 'wildlife'), homeSize ('S', 'M' or 'L') }
// book: config.json "pricing".
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object') {
    if (module.exports) {
      module.exports = api;
      return;
    }
  }
  root.CPSPricing = api;
})(typeof window === 'undefined' ? globalThis : window, function () {
  var OPTIONS = ['essential', 'complete'];

  function num(v) {
    var n = Number(v);
    return isFinite(n) ? (n > 0 ? n : 0) : 0;
  }
  function whole(v) {
    return Math.round(num(v));
  }
  function money(n) {
    return Math.round(n * 100) / 100;
  }
  function roundUp(n, to) {
    return Math.ceil(n / to) * to;
  }
  function fill(tpl, vars) {
    return String(tpl).replace(/\{(\w+)\}/g, function (m, k) {
      var v = vars[k];
      return typeof v === 'number' ? v.toLocaleString('en-US') : String(v == null ? '' : v);
    });
  }
  function line(scope, key, amount, text) {
    return { scope: scope, key: key, amount: money(amount), text: text || null };
  }
  function sum(lines) {
    return lines.reduce(function (t, l) {
      return t + l.amount;
    }, 0);
  }
  function both(a, b) {
    return a ? (b ? true : false) : false;
  }

  // ---------- encapsulation ----------

  function encapsulationMetrics(e, book) {
    var sections = (e.sections || []).filter(function (s) {
      return both(num(s.length) > 0, num(s.width) > 0);
    });
    var floor = 0;
    var perimeter = 0;
    sections.forEach(function (s) {
      floor += num(s.length) * num(s.width);
      perimeter += 2 * (num(s.length) + num(s.width));
    });
    var heightIn = num(e.heightIn);
    var wallFt = Math.max(1, heightIn / 12);
    var wallSqft = Math.round(perimeter * wallFt);
    var linerSqft = Math.ceil((floor + wallSqft) * (1 + book.encapsulation.linerOverlap));
    return {
      floorSqft: Math.round(floor),
      perimeterFt: Math.round(perimeter),
      heightIn: heightIn,
      wallSqft: wallSqft,
      linerSqft: linerSqft,
      tight: both(heightIn > 0, heightIn < book.encapsulation.tightUnderInches),
    };
  }

  function encapsulation(e, book) {
    var r = book.encapsulation.rates;
    var t = book.text.encapsulation;
    var m = encapsulationMetrics(e, book);
    var errors = [];
    if (!m.floorSqft) errors.push('Encapsulation: enter the crawl space length and width.');
    if (!m.heightIn) errors.push('Encapsulation: enter the crawl space height.');
    var vents = whole(e.vents);
    var piers = whole(e.piers);
    var trenchFt = whole(e.trenchFt);
    var vars = { linerSqft: m.linerSqft, wallSqft: m.wallSqft, vents: vents, piers: piers, trenchFt: trenchFt };
    var S = 'encapsulation';

    var essential = [];
    essential.push(line(S, 'liner', m.linerSqft * r.linerSystem * (m.tight ? r.tightCrawlFactor : 1), fill(t.liner, vars)));
    essential.push(line(S, 'treatment', 0, t.treatment));
    if (e.insulation) essential.push(line(S, 'insulation', m.floorSqft * r.insulationRemoval, t.insulation));
    var debrisRate = r.debris[e.debris] || 0;
    if (debrisRate) essential.push(line(S, 'debris', m.floorSqft * debrisRate, t.debris));
    if (vents) essential.push(line(S, 'vents', vents * r.vent, fill(t.vents, vars)));
    var large = m.floorSqft > r.largeOverSqft;
    essential.push(line(S, 'dehumidifier', large ? r.largeDehumidifier : r.dehumidifier, t.dehumidifier));

    var complete = essential.slice();
    if (m.wallSqft) complete.push(line(S, 'wallInsulation', m.wallSqft * r.wallInsulation, fill(t.wallInsulation, vars)));
    complete.push(line(S, 'sump', r.sumpPump + trenchFt * r.trenchPerFt, fill(trenchFt ? t.sumpTrench : t.sump, vars)));
    if (piers) complete.push(line(S, 'piers', piers * r.pierWrap, fill(t.piers, vars)));
    if (e.accessDoor === 'replace') complete.push(line(S, 'accessDoor', r.accessDoor, t.accessDoor));

    var days = Math.max(1, Math.ceil(m.linerSqft / 1200));
    return {
      errors: errors,
      metrics: m,
      essential: finishScope(essential, book.encapsulation.minimum, book.roundTo, days),
      complete: finishScope(complete, book.encapsulation.minimum, book.roundTo, days + 1),
    };
  }

  // ---------- exclusion ----------

  // wholeHome (bat jobs): both options seal from the foundation to the roof.
  function exclusion(x, book, encapsulationOn, wholeHome) {
    var r = book.exclusion.rates;
    var t = book.text.exclusion;
    var perimeter = 2 * (num(x.length) + num(x.width));
    var errors = [];
    if (!both(num(x.length) > 0, num(x.width) > 0)) errors.push('Exclusion: enter the home length and width.');
    var storyFactor = r.stories[String(x.stories || '1')] || 1;
    var condition = r.condition[x.condition || 'standard'] || 1;
    var vars = {
      foundationVents: whole(x.foundationVents),
      replaceVents: whole(x.replaceVents),
      exhaustVents: whole(x.exhaustVents),
      garageDoors: whole(x.garageDoors),
      digDefenseFt: whole(x.digDefenseFt),
      gableVents: whole(x.gableVents),
      ridgeVentFt: whole(x.ridgeVentFt),
    };
    // Foundation vents are sealed by the encapsulation when both are quoted.
    if (encapsulationOn) {
      vars.foundationVents = 0;
      vars.replaceVents = 0;
    }
    var roof = r.roof[x.roof] !== undefined ? x.roof : 'shingle';
    var steep = x.steepRoof === true || x.roof === 'steep';
    vars.roofName = (steep ? 'steep ' : '') + roof;
    var roofPay = r.roof[roof] + (steep ? r.steepRoof : 0);
    var S = 'exclusion';

    var essential = [line(S, 'ground', perimeter * r.groundPerFt * condition, t.ground)];
    if (vars.foundationVents) essential.push(line(S, 'foundationVents', vars.foundationVents * r.foundationVent, fill(t.foundationVents, vars)));
    if (vars.replaceVents) essential.push(line(S, 'replaceVents', vars.replaceVents * r.replaceVent, fill(t.replaceVents, vars)));
    if (vars.exhaustVents) essential.push(line(S, 'exhaustVents', vars.exhaustVents * r.exhaustVent, fill(t.exhaustVents, vars)));
    if (vars.garageDoors) essential.push(line(S, 'garageDoors', vars.garageDoors * r.garageDoor, fill(t.garageDoors, vars)));
    if (vars.digDefenseFt) essential.push(line(S, 'digDefense', vars.digDefenseFt * r.digDefensePerFt, fill(t.digDefense, vars)));

    var complete = essential.slice();
    complete.push(line(S, 'upper', perimeter * r.upperPerFt * storyFactor * condition, t.upper));
    if (vars.gableVents) complete.push(line(S, 'gableVents', vars.gableVents * r.gableVent, fill(t.gableVents, vars)));
    if (vars.ridgeVentFt) complete.push(line(S, 'ridgeVent', vars.ridgeVentFt * r.ridgeVentPerFt, fill(t.ridgeVent, vars)));
    if (roofPay) complete.push(line(S, 'roof', roofPay, fill(t.roof, vars)));

    var big = perimeter > 220 ? 1 : 0;
    var completeDays = 1 + big + (storyFactor > 1 ? 1 : 0);
    return {
      errors: errors,
      metrics: { perimeterFt: Math.round(perimeter), stories: String(x.stories || '1'), condition: x.condition || 'standard', roof: roof, steepRoof: steep, wholeHome: wholeHome ? true : false },
      essential: wholeHome ? finishScope(complete.slice(), book.exclusion.minimum, book.roundTo, completeDays) : finishScope(essential, book.exclusion.minimum, book.roundTo, 1 + big),
      complete: finishScope(complete, book.exclusion.minimum, book.roundTo, completeDays),
    };
  }

  // ---------- attic insulation replacement ----------

  function attic(a, book) {
    var r = book.attic.rates;
    var t = book.text.attic;
    var sqft = whole(a.sqft);
    var errors = [];
    if (!sqft) errors.push('Attic: enter the attic floor size (sq ft).');
    var removeOld = a.removeOld !== false;
    var sanitize = a.sanitize !== false;
    var S = 'attic';
    var build = function (o) {
      var rv = book.attic.rValue[o];
      var lines = [];
      if (removeOld) lines.push(line(S, 'removal', sqft * r.removal, fill(t.removal, { sqft: sqft })));
      if (sanitize) lines.push(line(S, 'sanitize', sqft * r.sanitize, t.sanitize));
      if (o === 'complete') lines.push(line(S, 'airSeal', sqft * r.airSeal, t.airSeal));
      lines.push(line(S, 'blowIn', sqft * (o === 'complete' ? r.blowInComplete : r.blowInEssential), fill(t.blowIn, { sqft: sqft, rValue: rv })));
      if (o === 'complete') lines.push(line(S, 'hatch', r.hatchCover, t.hatch));
      return lines;
    };
    var days = Math.max(1, Math.ceil(sqft / book.attic.sqftPerDay));
    return {
      errors: errors,
      metrics: { sqft: sqft, removeOld: removeOld, sanitize: sanitize, rValue: book.attic.rValue },
      essential: finishScope(build('essential'), book.attic.minimum, book.roundTo, days),
      complete: finishScope(build('complete'), book.attic.minimum, book.roundTo, Math.max(1, Math.ceil((sqft * 1.5) / book.attic.sqftPerDay))),
    };
  }

  // ---------- bat remediation ----------

  // The bat work on top of the whole-home exclusion: tubes, nesting sites
  // (always cleaned and sanitized) and the return visit; Complete also
  // cleans out the attic (unless the attic insulation scope is quoted too,
  // which does that work).
  function bat(b, book, atticOn) {
    var r = book.bat.rates;
    var ar = book.attic.rates;
    var t = book.text.bat;
    var tubes = whole(b.tubes);
    var nests = whole(b.nestingSites);
    var sqft = whole(b.atticSqft);
    var errors = [];
    if (!tubes) errors.push('Bats: enter how many one-way tubes (the spots the bats use).');
    if (!nests) errors.push('Bats: enter how many nesting sites to clean out (at least 1).');
    if (!atticOn) {
      if (!sqft) errors.push('Bats: enter the attic floor size (Complete cleans out the attic).');
    }
    var vars = { tubes: tubes, nestingSites: nests, sqft: sqft, rValue: book.bat.rValue };
    var S = 'bat';
    var essential = [
      line(S, 'tubes', tubes * r.tube, fill(t.tubes, vars)),
      line(S, 'nests', nests * r.nestingSite, fill(t.nests, vars)),
      line(S, 'returnVisit', r.returnVisit, t.returnVisit),
    ];
    var complete = essential.slice();
    var atticDays = 0;
    if (!atticOn) {
      complete.push(line(S, 'guanoRemoval', sqft * ar.removal, fill(t.guanoRemoval, vars)));
      complete.push(line(S, 'atticSanitize', sqft * ar.sanitize, t.atticSanitize));
      complete.push(line(S, 'batBlowIn', sqft * ar.blowInComplete, fill(t.batBlowIn, vars)));
      atticDays = Math.max(1, Math.ceil(sqft / book.attic.sqftPerDay));
    }
    return {
      errors: errors,
      metrics: { tubes: tubes, nestingSites: nests, atticSqft: atticOn ? 0 : sqft, atticCleanup: !atticOn, returnAfterDays: book.bat.returnAfterDays },
      essential: finishScope(essential, book.bat.minimum, book.roundTo, 1),
      complete: finishScope(complete, book.bat.minimum, book.roundTo, 1 + atticDays),
    };
  }

  // ---------- core plans (added to the quote, priced on their own) ----------

  // c: { signature, critter, termite, critterKind, homeSize }; opts: {
  // plans (the customer's active plan names) }. 2027 prices (Daniel, Dec
  // 18): initial is the 12-month price, added is 40% off the no-contract
  // price. With a plan already, every added plan gets the added price;
  // without one, the priciest picked is the 12-month price and the rest
  // added. Critter Control: small rodents or wildlife (critterKind, small
  // if not picked); TermiteShield: home size S, M or L (homeSize, needed).
  function corePlans(c, book, opts) {
    c = c || {};
    opts = opts || {};
    var cfg = book.core;
    var errors = [];
    var names = (opts.plans || []).map(function (n) {
      return String(n).toLowerCase();
    });
    var has = function (words) {
      return names.some(function (n) {
        return words.some(function (w) {
          return n.indexOf(w) >= 0;
        });
      });
    };
    var all = has(cfg.coversAll);
    var available = {};
    var rows = [];
    Object.keys(cfg.plans).forEach(function (k) {
      var p = cfg.plans[k];
      available[k] = all ? false : !has(p.match);
      if (!both(c[k] === true, available[k])) return;
      var price = p;
      var variant = null;
      if (p.kinds) {
        variant = p.kinds[c.critterKind] ? c.critterKind : 'small';
        price = p.kinds[variant];
      }
      if (p.sizes) {
        variant = p.sizes[c.homeSize] ? c.homeSize : null;
        if (!variant) errors.push(p.short + ': tap the home size (S, M or L). ' + (p.over || ''));
        price = variant ? p.sizes[variant] : { initial: 0, noContract: 0, added: 0 };
      }
      rows.push({ key: k, name: p.name, short: p.short, covers: p.covers, variant: variant, variantLabel: variant ? (p.kinds || p.sizes)[variant].label : null, fullInitial: price.initial, noContract: price.noContract || price.initial, addedInitial: price.added, fullEvery4Weeks: p.every4Weeks, addedEvery4Weeks: p.addedEvery4Weeks });
    });
    var fullKey = null;
    if (!names.length) {
      var top = null;
      rows.forEach(function (r) {
        if (!top) top = r;
        else if (r.fullInitial > top.fullInitial) top = r;
      });
      fullKey = top ? top.key : null;
    }
    rows.forEach(function (r) {
      r.added = r.key !== fullKey;
      r.initial = r.added ? r.addedInitial : r.fullInitial;
      r.every4Weeks = r.added ? r.addedEvery4Weeks : r.fullEvery4Weeks;
      // An added plan is 40% off the no-contract price: that's the saving.
      r.savings = r.added ? r.noContract - r.initial : 0;
    });
    return { available: available, plans: rows, errors: errors };
  }

  // The scope's price: its lines, at least the minimum, rounded up.
  function finishScope(lines, minimum, roundTo, crewDays) {
    var raw = sum(lines);
    var work = roundUp(Math.max(raw, minimum), roundTo);
    return { lines: lines, raw: money(raw), minimumApplied: raw < minimum, work: work, crewDays: crewDays };
  }

  // ---------- the option: warranty, credit, payments ----------

  // The renewal price: percent of the work, ending in 9 ($149, $199, ...).
  function warrantyFor(work, w) {
    var fee = Math.min(w.maxFee, Math.max(w.minFee, Math.round((work * w.percent) / 1000) * 10 - 1));
    if (work < w.minJob) return { years: w.smallJobYears, prepaid: 0, annualFee: fee, renewsAfterYears: w.smallJobYears };
    return { years: w.years, prepaid: fee * w.prepaidYears, annualFee: fee, renewsAfterYears: w.years };
  }

  function creditFor(work, beforeCredit, available, c) {
    var a = Math.floor(num(available));
    if (work < c.minJob) return 0;
    return Math.min(a, Math.floor((beforeCredit * c.maxPercent) / 100));
  }

  function paymentsFor(total, work, book) {
    var d = book.deposit;
    var m = book.monthly;
    if (work < d.minJob) {
      return [{ key: 'completion', label: 'Pay when the work is done', deposit: 0, steps: [{ when: 'When the work is done', amount: total }] }];
    }
    var deposit = Math.ceil((total * d.percent) / 100);
    var plans = [
      {
        key: 'completion',
        label: 'Pay when the work is done',
        deposit: deposit,
        steps: [
          { when: 'Deposit to get on the schedule', amount: deposit },
          { when: 'When the work is done', amount: total - deposit },
        ],
      },
    ];
    if (work >= m.minJob) {
      // Equal monthly payments (Briostack payment plans charge the same
      // amount each month); the payment at completion takes the odd dollars.
      var target = Math.round((total * m.atCompletionPercent) / 100);
      var each = Math.floor((total - deposit - target) / m.months);
      var rest = each * m.months;
      var atCompletion = total - deposit - rest;
      var monthly = [];
      for (var i = 0; i < m.months; i++) monthly.push(each);
      plans.push({
        key: 'monthly',
        label: 'Monthly plan',
        deposit: deposit,
        steps: [
          { when: 'Deposit to get on the schedule', amount: deposit },
          { when: 'When the work is done', amount: atCompletion },
          { when: m.months + ' monthly payments', amount: rest, monthly: monthly },
        ],
      });
    }
    return plans;
  }

  // inputs: { encapsulation, exclusion }; opts: { creditAvailable, scopes }
  // (scopes: the rep's allowed scopes; anything else is ignored).
  function quote(inputs, book, opts) {
    opts = opts || {};
    var allowed = opts.scopes || ['encapsulation', 'exclusion', 'bat', 'attic'];
    var on = function (s) {
      return both(inputs[s] ? inputs[s].on : false, allowed.indexOf(s) >= 0);
    };
    var parts = {};
    var errors = [];
    if (on('encapsulation')) parts.encapsulation = encapsulation(inputs.encapsulation, book);
    if (on('exclusion')) parts.exclusion = exclusion(inputs.exclusion, book, on('encapsulation'), on('bat'));
    if (on('bat')) {
      parts.bat = bat(inputs.bat, book, on('attic'));
      if (!on('exclusion')) errors.push('Bats: a bat job always includes the whole-home exclusion. Fill in Professional Exclusion too.');
    }
    if (on('attic')) parts.attic = attic(inputs.attic, book);
    var scopes = Object.keys(parts);
    scopes.forEach(function (s) {
      errors = errors.concat(parts[s].errors);
    });
    var core = corePlans(inputs.core, book, { plans: opts.plans });
    errors = errors.concat(core.errors);
    if (!scopes.length) errors.push('Pick at least one service to quote.');

    var options = {};
    OPTIONS.forEach(function (o) {
      var lines = [];
      var work = 0;
      var crewDays = {};
      var byScope = {};
      scopes.forEach(function (s) {
        var sc = parts[s][o];
        lines = lines.concat(sc.lines);
        work += sc.work;
        byScope[s] = sc.work;
        crewDays[s] = sc.crewDays;
      });
      var w = warrantyFor(work, book.warranty);
      var beforeCredit = work + w.prepaid;
      var credit = creditFor(work, beforeCredit, opts.creditAvailable, book.credit);
      var total = beforeCredit - credit;
      options[o] = {
        key: o,
        name: book.text.options[o],
        lines: lines,
        byScope: byScope,
        work: work,
        warranty: w,
        credit: credit,
        total: total,
        payments: paymentsFor(total, work, book),
        crewDays: crewDays,
      };
    });
    var metrics = {};
    scopes.forEach(function (s) {
      metrics[s] = parts[s].metrics;
    });
    return { version: book.version, ok: errors.length === 0, errors: errors, scopes: scopes, metrics: metrics, options: options, core: core };
  }

  function dollars(n) {
    var v = Math.round(n * 100) / 100;
    var s = v.toLocaleString('en-US', { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 });
    return '$' + s;
  }

  // Guard rail (Daniel, Dec 18, 2026): a rep quotes a service or a core plan
  // only when they found a problem for it in step 2 (marked Problem, with a
  // photo) or the customer asked for that quote (two boxes: "the customer
  // asked" and "I confirm they asked"). A bat job's exclusion goes with the
  // bat quote ('bat job'). answers: checklist key -> { status, photos };
  // asked: service or plan key -> { asked, confirmed }; opts.scopes: the
  // rep's services; opts.plans: the core plan keys on the quote. Returns
  // { reasons: key -> 'found', 'asked' or 'bat job', missing: [keys] }.
  function quoteReasons(inputs, answers, asked, checklist, opts) {
    inputs = inputs || {};
    answers = answers || {};
    asked = asked || {};
    opts = opts || {};
    var allowed = opts.scopes || ['encapsulation', 'exclusion', 'bat', 'attic'];
    var on = function (s) {
      return both(inputs[s] ? inputs[s].on : false, allowed.indexOf(s) >= 0);
    };
    var plans = opts.plans || [];
    var keys = ['encapsulation', 'bat', 'exclusion', 'attic'].filter(on).concat(plans);
    var reasons = {};
    var missing = [];
    keys.forEach(function (k) {
      var isPlan = plans.indexOf(k) >= 0;
      var found = (checklist || []).some(function (c) {
        var a = answers[c.key];
        if (!a) return false;
        if (a.status !== 'problem') return false;
        if (!(a.photos || []).length) return false;
        if (isPlan) return c.plan === k;
        return c.scope === k;
      });
      var a = asked[k];
      if (found) reasons[k] = 'found';
      else if (k === 'exclusion' ? both(on('bat'), reasons.bat) : false) reasons[k] = 'bat job';
      else if (a ? both(a.asked === true, a.confirmed === true) : false) reasons[k] = 'asked';
      else missing.push(k);
    });
    return { reasons: reasons, missing: missing };
  }

  return { quote: quote, encapsulation: encapsulation, exclusion: exclusion, attic: attic, bat: bat, corePlans: corePlans, quoteReasons: quoteReasons, warrantyFor: warrantyFor, creditFor: creditFor, paymentsFor: paymentsFor, dollars: dollars, OPTIONS: OPTIONS };
});

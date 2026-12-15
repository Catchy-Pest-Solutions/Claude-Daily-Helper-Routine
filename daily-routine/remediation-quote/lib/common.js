// Config, test-mode recipients and small shared helpers for the quote routine.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const LOGO = path.join(__dirname, '..', '..', 'lead-followup', 'assets', 'logo-print.png');
const LOG_PREFIX = '[REMEDIATION QUOTE]';
const TEST_LOG_PREFIX = '[REMEDIATION QUOTE TEST, not sent to customer]';

// Daniel's test phone and email stay out of the repo (same variables as the
// inspection findings routine).
function loadConfig() {
  const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  config.testPhone = process.env.INSPECTION_TEST_PHONE || null;
  config.testEmail = process.env.INSPECTION_TEST_EMAIL || null;
  return config;
}

// Briostack is only written for the test customers while testing.
const mayWriteBriostack = (config, customerId) => !config.testMode || config.testCustomerIds.includes(String(customerId));

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 1));
}

function normalizePhone(v) {
  const d = String(v || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') return d.slice(1);
  return d.length === 10 ? d : null;
}

// The routine's run message: the relay's JSON, maybe with text around it.
function parseEvent(raw) {
  const s = String(raw || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('no JSON event in the message');
  return JSON.parse(s.slice(start, end + 1));
}

module.exports = { loadConfig, mayWriteBriostack, readJson, writeJson, normalizePhone, parseEvent, CONFIG_FILE, LOGO, LOG_PREFIX, TEST_LOG_PREFIX };

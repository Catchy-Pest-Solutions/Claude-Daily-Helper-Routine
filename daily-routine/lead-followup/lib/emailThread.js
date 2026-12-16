// Emails between the office and a customer in the office@ Gmail inbox
// (Daniel, Dec 16, 2026): an existing customer often adds a plan over email
// or text with no phone call, so prepare.js reads these into the history
// alongside the Briostack Communications entries. Needs the same
// gmail.readonly token as the voicemails.
const { htmlToText, SENDER: VOICEMAIL_SENDER } = require('./voicemail');

// Gmail search for mail to or from the customer since sinceMs. Spam is left
// out; Trash is kept (the office deletes handled mail).
function emailQuery(email, sinceMs) {
  const e = String(email || '').trim().toLowerCase();
  return `{from:${e} to:${e} cc:${e}} after:${Math.floor(sinceMs / 1000)} -in:spam -from:${VOICEMAIL_SENDER}`;
}

// The address inside a From header: "Shelley at Catchy <office@x.com>".
function headerAddress(from) {
  const m = /<([^>]+)>/.exec(String(from || ''));
  return (m ? m[1] : String(from || '')).trim().toLowerCase();
}

// The display name in a From header, without quotes.
function headerName(from) {
  const s = String(from || '');
  const i = s.indexOf('<');
  return (i > 0 ? s.slice(0, i) : '').replace(/"/g, '').trim();
}

// The new part of a reply: everything before the quoted earlier message.
function stripQuoted(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  for (const line of lines) {
    if (/^\s*On .{4,200}wrote:\s*$/.test(line) || /^-{2,}\s*Original Message/i.test(line) || /^_{5,}\s*$/.test(line)) break;
    if (/^\s*From:\s.+/.test(line) && out.length) break;
    if (/^\s*>/.test(line)) continue;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// One Gmail message as a history note:
// { at, inbound, by, type: 'email', subject, text, source: 'gmail' }.
// inbound = the customer sent it. by = the From display name for office
// mail ("Shelley at Catchy Pest Solutions"), else the office address.
function parseThreadEmail({ from, subject, text, html, internalDate }, customerEmail, max = 1500) {
  const address = headerAddress(from);
  const inbound = address === String(customerEmail || '').trim().toLowerCase();
  const plain = text ? String(text) : htmlToText(html);
  return {
    at: Number(internalDate) || null,
    inbound,
    by: inbound ? 'customer' : headerName(from) || address,
    type: 'email',
    subject: String(subject || '').trim(),
    text: stripQuoted(plain).slice(0, max),
    source: 'gmail',
  };
}

module.exports = { emailQuery, parseThreadEmail, stripQuoted, headerAddress, headerName };

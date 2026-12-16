// The customer's recent account history as plain text, for the routine to
// read (never shown to the customer):
// - start.js writes it on every run (dry run too) so the routine can tell a
//   customer who only wants to pause from one who wants to cancel
//   (Daniel, Dec 16, 2026: read the recent communications to decide).
// - finish.js writes it for the back-office summary on Steve B's task.
// Sources: Briostack services, appointments and the Communications tab
// (with bodies), plus the last ATS Texting message with this customer
// (Textable's contacts list carries only the last message, not the thread;
// see TEXTABLE_API.md). Gmail is read by the routine with its connector.
const cal = require('../../src/callReview/calendar');

// Email bodies come as whole HTML pages: keep the words.
const plain = (v) =>
  String(v || '')
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#39;|&rsquo;/g, "'")
    .replace(/&amp;/g, 'and')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/-{5,}[^-]*-{5,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const digits10 = (v) => String(v || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');

// { at, text } for the customer's last ATS Texting message, or null.
async function lastText(phone10, creds) {
  if (!phone10 || !creds) return null;
  const res = await fetch('https://atscall-txb.textable.app/api/contacts', { headers: { Authorization: `Bearer ${creds.uid}:${creds.token}` } });
  const body = await res.json().catch(() => null);
  if (!res.ok || !Array.isArray(body?.contacts)) throw new Error(`Textable GET contacts failed: ${res.status}`);
  const hits = body.contacts.filter((c) => digits10(c.phoneNumber) === phone10 && c.last_message);
  hits.sort((a, b) => (Number(b.last_message_date) || 0) - (Number(a.last_message_date) || 0));
  const c = hits[0];
  return c ? { at: Number(c.last_message_date) || null, text: String(c.last_message).replace(/\s+/g, ' ').trim().slice(0, 600) } : null;
}

async function accountHistory({ brio, customerId, comms, appointments, services, nowMs, days, phone10 = null, textable = null, maxComms = 40 }) {
  const since = cal.addDays(cal.toEastern(nowMs).date, -days);
  const recent = (comms || [])
    .filter((c) => String(c.date || '').slice(0, 10) >= since)
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
    .slice(0, maxComms);
  const lines = [`Account history for customer ${customerId}, last ${days} days (internal only).`, '', 'Active services:'];
  for (const s of (services || []).filter((x) => x.statusId === 'CSC_ACTIVE' || x.statusId === 'CSC_PENDING')) {
    lines.push(`- ${s.serviceCategoryName}: ${s.invoiceScheduledAmount ? `$${s.invoiceScheduledAmount}/invoice` : ''} since ${String(s.createdDate || '').slice(0, 10)}`);
  }
  lines.push('', 'Appointments:');
  const appts = (appointments || []).filter((a) => String(a.appointmentDate || '') >= since).sort((a, b) => String(a.appointmentDate).localeCompare(String(b.appointmentDate)));
  for (const a of appts) lines.push(`- ${a.appointmentDate} ${a.appointmentTypeName || ''} (${a.statusId || ''})${a.technicianName ? `, ${a.technicianName}` : ''}`);
  if (!appts.length) lines.push('- none');
  lines.push('', 'Communications tab (newest first):');
  for (const c of recent) {
    let body = '';
    try {
      body = String((await brio.getCommunication(customerId, c.communicationId)).content || '');
    } catch {}
    body = plain(body).slice(0, 1200);
    lines.push(`- ${String(c.date || '').slice(0, 16)} ${c.communicationTypeId} by ${c.createdBy || '?'}: ${c.subject || ''}${body ? `\n  ${body}` : ''}`);
  }
  if (!recent.length) lines.push('- none');
  if (textable !== null) {
    lines.push('', 'ATS Texting, last message with this number (in or out; the full thread is not available):');
    try {
      const t = textable ? await lastText(phone10, textable) : null;
      lines.push(!textable ? '- not read (no Textable credentials)' : !phone10 ? '- no textable number' : t ? `- ${t.at ? `${cal.formatDay(t.at)} ${cal.formatTime(t.at)}` : '(no date)'}: "${t.text}"` : '- none');
    } catch (e) {
      lines.push(`- couldn't read: ${e.message}`);
    }
  }
  return lines.join('\n');
}

module.exports = { accountHistory, lastText, plain };

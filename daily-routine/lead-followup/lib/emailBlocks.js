// Email body text -> blocks for templates/email.html. Shared by send.js and
// the call review's system-task step (no proxy re-launch on require).
const { escapeHtml } = require('./template');

// Paragraphs (blank-line separated) -> HTML blocks, with the card after the second.
function emailBlocks(bodyText, withCard) {
  const linkify = (s) => s.replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)]/g, (u) => `<a href="${u}" style="color:#11960B;">${u}</a>`);
  const paras = String(bodyText).replace(/\r\n/g, '\n').trim().split(/\n\s*\n/);
  // A greeting on its own ("Hi Karen,") doesn't count as a paragraph.
  const greeting = paras.length > 2 && /^(hi|hello|hey|dear|good (morning|afternoon|evening))\b[^\n]{0,40}$/i.test(paras[0].trim()) ? 1 : 0;
  const cardAfter = Math.min(1 + greeting, paras.length - 1);
  const blocks = [];
  paras.forEach((p, i) => {
    blocks.push({ text: true, html: linkify(escapeHtml(p.trim())).replace(/\n/g, '<br>') });
    if (withCard && i === cardAfter) blocks.push({ card: true });
  });
  return blocks;
}

module.exports = { emailBlocks };

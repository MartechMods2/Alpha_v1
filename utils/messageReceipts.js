import { BoundedTtlMap } from './boundedTtlMap.js';

const normalize = (jid) => typeof jid === 'string' ? jid.replace(/:\d+@/, '@') : '';
const timestamp = (value) => {
  const n = Number(value?.toNumber?.() ?? value);
  return Number.isFinite(n) && n > 0 && n < 1e12 ? n : undefined;
};
export function createReceiptTracker({ now = Date.now, max = 200, ttl = 86400000, maxReaders = 256 } = {}) {
  const messages = new BoundedTtlMap({ max, ttl, now });
  return {
    record(updates) {
      if (!Array.isArray(updates)) return;
      for (const { key, receipt } of updates.slice(0, 512).filter(Boolean)) {
        if (key?.fromMe !== true || !/^\d[\d-]*@g\.us$/.test(key.remoteJid || '') ||
            typeof key.id !== 'string' || !key.id || key.id.length > 128) continue;
        const user = normalize(receipt?.userJid);
        if (!/^\d+@(s\.whatsapp\.net|lid)$/.test(user)) continue;
        const delivered = timestamp(receipt.receiptTimestamp);
        const read = timestamp(receipt.readTimestamp);
        const played = timestamp(receipt.playedTimestamp);
        if (!delivered && !read && !played) continue;
        const id = `${key.remoteJid}:${key.id}`;
        let item = messages.get(id);
        if (item && now() - item.createdAt >= ttl) { messages.delete(id); item = undefined; }
        item ||= { createdAt: now(), users: new Map() };
        if (!item.users.has(user) && item.users.size >= maxReaders) continue;
        const old = item.users.get(user) || {};
        const next = { ...old };
        for (const [field, value] of Object.entries({ delivered, read, played }))
          if (value) next[field] = Math.max(old[field] || 0, value);
        item.users.set(user, next);
        messages.set(id, item);
      }
    },
    get(group, id) {
      const item = messages.get(`${group}:${id}`);
      if (!item || now() - item.createdAt >= ttl) return [];
      return [...item.users].map(([jid, data]) => ({ jid, ...data }));
    },
    clear() { messages.clear(); },
  };
}
export const messageReceipts = createReceiptTracker();

export async function receiptReport(sock, msg, from, args, info, tracker = messageReceipts) {
  const reply = (text) => info.sendMessageWTyping(from, { text }, { quoted: msg });
  if (!info.isGroup) return reply('Use this command in a group, replying to a message sent by Alpha’s linked account.');
  if (!info.isOwner && !info.isGroupAdmin) return reply('Only group admins or Alpha’s owner can request receipt reports.');
  const context = info.extendedMessageOriginal;
  if (!context?.stanzaId) return reply('Reply to a message sent by Alpha’s linked account and use $readby [page].');
  if (context.remoteJid && context.remoteJid !== from) return reply('The quoted message must belong to this group.');
  const own = new Set([...(info.botJids || []), sock.user?.id, sock.user?.lid].map(normalize).filter(Boolean));
  if (!own.has(normalize(context.participant)))
    return reply('Alpha can only report receipts for messages sent by its own linked WhatsApp account. It cannot inspect messages sent by your separate account.');
  const members = new Map();
  const phone = (value) => {
    const jid = normalize(value);
    if (/^\d{7,15}@s\.whatsapp\.net$/.test(jid)) return jid;
    if (typeof value === 'string' && /^\+?\d{7,15}$/.test(value)) {
      return `${value.replace(/^\+/, '')}@s.whatsapp.net`;
    }
    return '';
  };
  for (const member of info.groupMetadata?.participants || []) {
    const pn = [member.phoneNumber, member.id, member.jid].map(phone).find(Boolean);
    for (const alias of [member.id, member.jid, member.lid, pn].map(normalize).filter(Boolean)) {
      if (pn) members.set(alias, pn);
    }
  }
  const numbers = new Set();
  const receipts = tracker.get(from, context.stanzaId).filter(receipt => receipt.read || receipt.played);
  const mapping = sock.signalRepository?.lidMapping;
  for (let index = 0; index < receipts.length; index += 8) {
    const batch = await Promise.all(receipts.slice(index, index + 8).map(async (receipt) => {
      let numberJid = members.get(receipt.jid) || phone(receipt.jid);
      if (!numberJid && receipt.jid.endsWith('@lid') && mapping?.getPNForLID) {
        try { numberJid = phone(await mapping.getPNForLID(receipt.jid)); } catch {}
      }
      return numberJid;
    }));
    for (const numberJid of batch) {
      if (numberJid) numbers.add(`+${numberJid.split('@')[0]}`);
    }
  }
  if (!numbers.size) return reply('No reader numbers available.');
  const page = Math.max(1, Number.parseInt(args?.[0], 10) || 1);
  const sorted = [...numbers].sort();
  const pages = Math.ceil(sorted.length / 20);
  if (args?.[0] && page > pages) return reply(`Use a page between 1 and ${pages}.`);
  return reply((args?.[0] ? sorted.slice((page - 1) * 20, page * 20) : sorted).join('\n'));
}

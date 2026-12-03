// Recent-message store + Baileys retry counter cache.
// Baileys needs both to re-request messages it could not decrypt
// (skmsg / sender-key payloads arrive as an empty shell otherwise).
const recent = new Map();
const retry = new Map();
const MAX = 500;

export const rememberMessage = (msg) => {
  const id = msg?.key?.id;
  if (!id) return;
  recent.set(id, msg);
  while (recent.size > MAX) recent.delete(recent.keys().next().value);
};

export const getMessage = async (key) => recent.get(key?.id);

export const msgRetryCounterCache = {
  get: (key) => retry.get(key),
  set: (key, value) => retry.set(key, value),
  del: (key) => retry.delete(key),
};

export default { rememberMessage, getMessage, msgRetryCounterCache };

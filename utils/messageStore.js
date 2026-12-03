// Recent-message store + Baileys retry counter cache.
// Baileys needs both to re-request messages it could not decrypt
// (skmsg / sender-key payloads arrive as an empty shell otherwise).
const recent = new Map();
const MAX = 500;

export const rememberMessage = (msg) => {
  const id = msg?.key?.id;
  if (!id) return;
  recent.set(id, msg);
  while (recent.size > MAX) recent.delete(recent.keys().next().value);
};

// For Baileys: returns the proto message.
export const getMessage = async (key) => recent.get(key?.id)?.message;

// For our own refetch: returns the full upsert.
export const getStored = async (key) => recent.get(key?.id);

export default { rememberMessage, getMessage, getStored };

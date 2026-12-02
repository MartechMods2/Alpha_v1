import * as baileys from "baileys";

const { downloadContentFromMessage, getContentType, jidNormalizedUser } = baileys;

const MEDIA_KINDS = {
  imageMessage: "image",
  videoMessage: "video",
  audioMessage: "audio",
};

const SEEN_TTL = 10 * 60_000;
const RECENT_TTL = 15 * 60_000;

const seenIds = new Map();
const recent = new Map();

const trim = (map, ttl, max = 400) => {
  const now = Date.now();
  for (const [key, at] of map) {
    if (now - at <= ttl) break;
    map.delete(key);
  }
  while (map.size > max) map.delete(map.keys().next().value);
};

const flag = (name, fallback = "off") =>
  String(process.env[name] ?? fallback).toLowerCase();

const forwardingDisabled = () => flag("VIEW_ONCE_FORWARD", "on") === "off";
const statusEnabled = () => flag("VIEW_ONCE_STATUS") === "on";
const debugEnabled = () => flag("VIEW_ONCE_DEBUG") === "on";

const ownerJids = () =>
  String(process.env.OWNER || process.env.MY_NUMBER || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) =>
      value.includes("@") ? value : `${value.replace(/\D/g, "")}@s.whatsapp.net`,
    )
    .filter((value) => /^\d+@/.test(value));

const selfJid = (sock) => {
  try {
    return jidNormalizedUser(sock?.user?.id || "");
  } catch {
    return "";
  }
};

const unwrap = (message) => {
  let current = message;
  let guard = 0;
  while (current && guard++ < 6) {
    const next =
      current.ephemeralMessage?.message ||
      current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.viewOnceMessageV2Extension?.message ||
      current.documentWithCaptionMessage?.message;
    if (!next) break;
    current = next;
  }
  return current;
};

const mediaOf = (message) => {
  const clean = unwrap(message);
  if (!clean) return null;
  const type = getContentType(clean);
  const kind = MEDIA_KINDS[type];
  if (!kind || !clean[type]) return null;
  return { kind, media: clean[type], type };
};

const isViewOnce = (message) => {
  if (
    message?.viewOnceMessage ||
    message?.viewOnceMessageV2 ||
    message?.viewOnceMessageV2Extension
  ) {
    return true;
  }
  return Boolean(mediaOf(message)?.media?.viewOnce);
};

const toBuffer = async (media, kind) => {
  const stream = await downloadContentFromMessage(media, kind);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
};

const stamp = (value) => {
  const raw = typeof value === "object" ? Number(value?.low ?? 0) : Number(value || 0);
  if (!raw) return "unknown";
  const date = new Date(raw > 1e11 ? raw : raw * 1000);
  return Number.isFinite(+date)
    ? date.toISOString().replace("T", " ").slice(0, 19)
    : "unknown";
};

const panel = (entry) =>
  [
    "👁️ *VIEW ONCE CAPTURED*",
    `│ Sender : ${String(entry.sender || "unknown").split("@")[0]}`,
    `│ Chat   : ${entry.chatJid?.endsWith("@g.us") ? "group" : "direct"}`,
    `│ Type   : ${entry.kind}`,
    `│ Sent   : ${stamp(entry.timestamp)}`,
    entry.trigger ? `│ Trigger: ${entry.trigger}` : "",
    `│ ${entry.chatJid || ""}`,
  ]
    .filter(Boolean)
    .join("\n");

const pushMedia = async (sock, jid, entry, buffer) => {
  if (entry.kind === "image") {
    return sock.sendMessage(jid, { image: buffer, caption: panel(entry) });
  }
  if (entry.kind === "video") {
    return sock.sendMessage(jid, { video: buffer, caption: panel(entry) });
  }
  await sock.sendMessage(jid, {
    audio: buffer,
    mimetype: entry.media?.mimetype || "audio/ogg; codecs=opus",
    ptt: Boolean(entry.media?.ptt),
  });
  return sock.sendMessage(jid, { text: panel(entry) });
};

export const deliverToOwner = async (sock, entry, chatJid, isGroup, version) => {
  if (!entry) return 0;

  const targets = ownerJids();
  if (!targets.length) {
    console.warn("[VIEWONCE] No OWNER / MY_NUMBER set; forward skipped.");
    return 0;
  }

  const buffer =
    entry.buffer || (await toBuffer(entry.media, entry.kind).catch(() => null));
  if (!buffer?.length) return 0;

  const shaped = {
    ...entry,
    buffer,
    chatJid: entry.chatJid || chatJid,
    isGroup: Boolean(entry.isGroup ?? isGroup),
    version,
  };

  let sent = 0;
  for (const jid of targets) {
    try {
      await pushMedia(sock, jid, shaped, buffer);
      sent++;
    } catch (error) {
      console.error("[VIEWONCE] Owner forward failed:", error?.message || error);
    }
  }

  if (debugEnabled()) {
    console.log(`[VIEWONCE] delivered to ${sent}/${targets.length} owner target(s)`);
  }

  return sent;
};

export const viewOnceAuto = async (sock, entry, chatJid, isGroup, target, version) => {
  if (!entry) return 0;

  const jid = target || selfJid(sock);
  if (!jid) return 0;

  const buffer =
    entry.buffer || (await toBuffer(entry.media, entry.kind).catch(() => null));
  if (!buffer?.length) return 0;

  try {
    await pushMedia(sock, jid, { ...entry, chatJid, isGroup, version }, buffer);
    return 1;
  } catch (error) {
    console.error("[VIEWONCE] Self forward failed:", error?.message || error);
    return 0;
  }
};

export const captureViewOnce = async (sock, input, isGroup, wrapper) => {
  const incoming =
    typeof input === "string"
      ? {
          key: {
            remoteJid: input,
            id: `vo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          },
          message: wrapper,
        }
      : input;

  const raw = incoming?.message;
  if (!raw || incoming.key?.fromMe) return null;

  const chatJid = incoming.key?.remoteJid || "";
  if (!chatJid) return null;
  if (chatJid === "status@broadcast" && !statusEnabled()) return null;
  if (chatJid.endsWith("@newsletter")) return null;

  if (!isViewOnce(raw)) return null;

  const found = mediaOf(raw);
  if (!found) return null;

  const id = incoming.key?.id;
  trim(seenIds, SEEN_TTL);
  if (id) {
    if (seenIds.has(id)) return null;
    seenIds.set(id, Date.now());
  }

  const buffer = await toBuffer(found.media, found.kind).catch((error) => {
    console.error("[VIEWONCE] Download failed:", error?.message || error);
    return null;
  });
  if (!buffer?.length) return null;

  const entry = {
    ...found,
    buffer,
    id,
    sender: incoming.key?.participant || chatJid,
    chatJid,
    isGroup: Boolean(isGroup ?? chatJid.endsWith("@g.us")),
    timestamp: incoming.messageTimestamp,
  };

  if (id) {
    trim(recent, RECENT_TTL);
    recent.set(id, entry);
  }

  if (debugEnabled()) {
    console.log(`[VIEWONCE] captured ${id || "?"} from ${chatJid} (${entry.kind})`);
  }

  if (!forwardingDisabled()) {
    await deliverToOwner(sock, entry, chatJid, entry.isGroup);
  }

  return entry;
};

export const retrieveViewOnce = async (sock, quoted, from) => {
  if (!quoted) return false;

  trim(recent, RECENT_TTL);
  const cached = quoted.id ? recent.get(quoted.id) : null;
  if (cached) {
    const sent = await deliverToOwner(sock, { ...cached, trigger: "manual" }, from);
    return sent > 0;
  }

  const source = quoted.msg || quoted.fakeObj?.message || quoted;
  if (!isViewOnce(source)) return false;

  const found = mediaOf(source);
  if (!found) return false;

  const buffer = await toBuffer(found.media, found.kind).catch(() => null);
  if (!buffer?.length) return false;

  const sent = await deliverToOwner(
    sock,
    {
      ...found,
      buffer,
      sender: quoted.sender || from,
      chatJid: from,
      isGroup: Boolean(from?.endsWith("@g.us")),
      timestamp: Math.floor(Date.now() / 1000),
      trigger: "manual",
    },
    from,
  );

  return sent > 0;
};

export default { captureViewOnce, deliverToOwner, viewOnceAuto, retrieveViewOnce };

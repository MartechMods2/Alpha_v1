import * as baileys from "baileys";

const { downloadContentFromMessage, getContentType, jidNormalizedUser } = baileys;

const MEDIA_KINDS = {
  imageMessage: "image",
  videoMessage: "video",
  audioMessage: "audio",
};

const SEEN_TTL = 10 * 60_000;
const RECENT_TTL = 15 * 60_000;
const REPORT_COOLDOWN = 15_000;
const REPORT_WINDOW_MAX = 8;

const seenIds = new Map();
const recent = new Map();
const lastReport = new Map();
let reportWindow = { count: 0, reset: 0 };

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
const reportingDisabled = () => flag("VIEW_ONCE_REPORT", "on") === "off";

export const ownerJids = () =>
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

const trace = (reason, extra = "") => {
  if (debugEnabled()) {
    console.log(`[VIEWONCE] skip: ${reason}${extra ? ` ${extra}` : ""}`);
  }
};

export const report = async (sock, reason, detail = "") => {
  console.error(`[VIEWONCE] ${reason}${detail ? `: ${detail}` : ""}`);

  if (reportingDisabled()) return;

  const targets = ownerJids();
  if (!targets.length) {
    console.error("[VIEWONCE] Cannot report: OWNER / MY_NUMBER not set.");
    return;
  }

  const now = Date.now();
  if (now > reportWindow.reset) {
    reportWindow = { count: 0, reset: now + 60_000 };
  }
  if (reportWindow.count >= REPORT_WINDOW_MAX) return;

  const last = lastReport.get(reason) || 0;
  if (now - last < REPORT_COOLDOWN) return;
  lastReport.set(reason, now);
  reportWindow.count++;

  const text = `⚠️ *VIEW ONCE*\n│ ${reason}${detail ? `\n│ ${detail}` : ""}`;

  for (const jid of targets) {
    try {
      await sock.sendMessage(jid, { text });
    } catch (error) {
      console.error("[VIEWONCE] Report send failed:", error?.message || error);
    }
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

const hasKeys = (media) => Boolean(media?.url || media?.directPath);

const looksStripped = (media) =>
  Boolean(
    media &&
      !hasKeys(media) &&
      (media.mediaKey || media.fileSha256 || media.fileLength || media.mimetype),
  );

const isViewOnce = (message) => {
  if (
    message?.viewOnceMessage ||
    message?.viewOnceMessageV2 ||
    message?.viewOnceMessageV2Extension
  ) {
    return true;
  }
  const found = mediaOf(message);
  if (!found) return false;
  if (found.media?.viewOnce) return true;
  // Some payloads reach us already unwrapped with the flag and keys stripped.
  return looksStripped(found.media);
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
  if (!entry) {
    await report(sock, "Delivery skipped", "no entry built");
    return 0;
  }

  const targets = ownerJids();
  if (!targets.length) {
    await report(
      sock,
      "No owner target",
      "set OWNER or MY_NUMBER: digits, country code, no +",
    );
    return 0;
  }

  const buffer =
    entry.buffer || (await toBuffer(entry.media, entry.kind).catch(() => null));
  if (!buffer?.length) {
    await report(sock, "Delivery skipped", "empty buffer");
    return 0;
  }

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
      await report(sock, "Owner forward failed", error?.message || String(error));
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
  if (!jid) {
    await report(sock, "Self forward skipped", "no self jid");
    return 0;
  }

  const buffer =
    entry.buffer || (await toBuffer(entry.media, entry.kind).catch(() => null));
  if (!buffer?.length) return 0;

  try {
    await pushMedia(sock, jid, { ...entry, chatJid, isGroup, version }, buffer);
    return 1;
  } catch (error) {
    await report(sock, "Self forward failed", error?.message || String(error));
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
  if (!raw) {
    trace("no message payload");
    return null;
  }

  const fromMe = Boolean(incoming.key?.fromMe);
  const chatJid = incoming.key?.remoteJid || "";

  if (debugEnabled()) {
    const shape = String(getContentType?.(unwrap(raw) || {}) || "unknown");
    console.log(
      `[VIEWONCE] incoming ${chatJid} type=${shape} keys=${Object.keys(raw).join(",")}`,
    );
  }

  if (!chatJid) {
    trace("no chat jid");
    return null;
  }
  if (chatJid === "status@broadcast" && !statusEnabled()) {
    trace("status broadcast");
    return null;
  }
  if (chatJid.endsWith("@newsletter")) {
    trace("newsletter");
    return null;
  }

  if (!isViewOnce(raw)) {
    trace("not view-once");
    return null;
  }

  const found = mediaOf(raw);
  if (!found) {
    trace("unsupported media kind");
    await report(sock, "Capture skipped", "view-once with unsupported media kind");
    return null;
  }

  const id = incoming.key?.id;
  trim(seenIds, SEEN_TTL);
  if (id) {
    if (seenIds.has(id)) {
      trace("duplicate", id);
      return null;
    }
    seenIds.set(id, Date.now());
  }

  if (!hasKeys(found.media)) {
    await report(
      sock,
      "Capture skipped",
      `stripped ${found.kind} payload in ${chatJid} (no url/directPath)`,
    );
    return null;
  }

  const buffer = await toBuffer(found.media, found.kind).catch((error) => {
    report(sock, "Download failed", `${found.kind} in ${chatJid} — ${error?.message || error}`);
    return null;
  });
  if (!buffer?.length) {
    await report(sock, "Download failed", `empty ${found.kind} in ${chatJid}`);
    return null;
  }

  const entry = {
    ...found,
    buffer,
    id,
    fromMe,
    sender: fromMe ? selfJid(sock) || chatJid : incoming.key?.participant || chatJid,
    chatJid,
    isGroup: Boolean(isGroup ?? chatJid.endsWith("@g.us")),
    timestamp: incoming.messageTimestamp,
  };

  if (id) {
    trim(recent, RECENT_TTL);
    recent.set(id, entry);
  }

  if (debugEnabled()) {
    console.log(
      `[VIEWONCE] captured ${id || "?"} from ${chatJid} (${entry.kind}${fromMe ? ", self" : ""})`,
    );
  }

  if (!forwardingDisabled()) {
    await deliverToOwner(sock, entry, chatJid, entry.isGroup);
  } else {
    trace("forwarding disabled");
  }

  return entry;
};

const refetch = async (sock, from, id) => {
  if (!id || typeof sock.loadMessage !== "function") return null;
  try {
    return await sock.loadMessage(from, id);
  } catch {
    return null;
  }
};

export const retrieveViewOnce = async (sock, quoted, from) => {
  if (!quoted) {
    await report(sock, "Manual pull failed", "no quoted message in context");
    return { ok: false, reason: "no quoted message in context" };
  }

  trim(recent, RECENT_TTL);
  const cached = quoted.id ? recent.get(quoted.id) : null;

  if (cached) {
    const sent = await deliverToOwner(sock, { ...cached, trigger: "manual" }, from);
    if (sent > 0) return { ok: true, reason: "sent from cache" };
    return { ok: false, reason: "cache delivery returned 0" };
  }

  let source = quoted.msg || quoted.fakeObj?.message || quoted;

  let found = mediaOf(source);
  if (found && !hasKeys(found.media)) {
    const fresh = await refetch(sock, from, quoted.id);
    const retry = fresh?.message ? mediaOf(fresh.message) : null;
    if (retry && hasKeys(retry.media)) {
      found = retry;
      source = fresh.message;
    }
  }

  if (!found) {
    if (!isViewOnce(source)) {
      await report(sock, "Manual pull failed", "quoted message is not view-once");
      return { ok: false, reason: "quoted message is not view-once" };
    }
    await report(sock, "Manual pull failed", "quoted media kind unsupported");
    return { ok: false, reason: "quoted media kind unsupported" };
  }

  if (!hasKeys(found.media)) {
    await report(
      sock,
      "Manual pull failed",
      "quote is stripped and not in cache — auto-capture missed it",
    );
    return { ok: false, reason: "quote stripped and not cached" };
  }

  const buffer = await toBuffer(found.media, found.kind).catch((error) => {
    report(sock, "Quote download failed", error?.message || String(error));
    return null;
  });
  if (!buffer?.length) {
    await report(sock, "Quote download failed", "empty buffer, media likely expired");
    return { ok: false, reason: "quote download failed" };
  }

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

  if (sent > 0) return { ok: true, reason: "sent from quote" };
  return { ok: false, reason: "quote delivery returned 0" };
};

export default {
  captureViewOnce,
  deliverToOwner,
  viewOnceAuto,
  retrieveViewOnce,
  ownerJids,
  report,
};

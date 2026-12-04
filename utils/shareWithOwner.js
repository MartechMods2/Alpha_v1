import * as baileys from "baileys";
import { getStored } from "./messageStore.js";
import { downloadResolvedMedia } from "./mediaInput.js";

const { downloadContentFromMessage, getContentType, jidNormalizedUser } = baileys;

const MEDIA_KINDS = {
  imageMessage: "image",
  videoMessage: "video",
  audioMessage: "audio",
  ptvMessage: "video",
};

const SEEN_TTL = 10 * 60_000;
const RECENT_TTL = 15 * 60_000;
const REPORT_COOLDOWN = 15_000;
const REPORT_WINDOW_MAX = 8;
const PROBE_WINDOW_MAX = 25;
const RESEND_TRIES = 8;
const RESEND_DELAY = 2000;

const seenIds = new Map();
const recent = new Map();
const lastReport = new Map();
const waiting = new Set();
let reportWindow = { count: 0, reset: 0 };
let probeWindow = { count: 0, reset: 0 };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
const traceAll = () => flag("VIEW_ONCE_TRACE", "off") === "on";
const reportingDisabled = () => flag("VIEW_ONCE_REPORT", "on") === "off";
const probeEnabled = () => flag("VIEW_ONCE_PROBE", "on") === "on";

const normalizeId = (id) => String(id || "").replace(/-\d+$/, "");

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

const sendOwnerText = async (sock, text) => {
  const targets = ownerJids();
  if (!targets.length) return;
  for (const jid of targets) {
    try {
      await sock.sendMessage(jid, { text });
    } catch (error) {
      console.error("[VIEWONCE] Report send failed:", error?.message || error);
    }
  }
};

export const report = async (sock, reason, detail = "") => {
  console.error(`[VIEWONCE] ${reason}${detail ? `: ${detail}` : ""}`);

  if (reportingDisabled()) return;
  if (!ownerJids().length) {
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

  await sendOwnerText(sock, `⚠️ *VIEW ONCE*\n│ ${reason}${detail ? `\n│ ${detail}` : ""}`);
};

const PROBE_QUIET = new Set([
  "conversation",
  "extendedTextMessage",
  "reactionMessage",
  "protocolMessage",
  "messageContextInfo",
  "senderKeyDistributionMessage",
  "pollUpdateMessage",
  "pollCreationMessage",
  "pollCreationMessageV2",
  "pollCreationMessageV3",
]);

const describe = (raw) =>
  Object.keys(raw)
    .map((key) => {
      const value = raw[key];
      if (!value || typeof value !== "object") return `${key}=${typeof value}`;
      return `${key}{${Object.keys(value).join(",")}}`;
    })
    .join(" ")
    .slice(0, 400);

const probe = async (sock, chatJid, raw) => {
  if (!probeEnabled() || !raw) return;
  const keys = Object.keys(raw);
  if (!keys.length) return;
  if (keys.every((key) => PROBE_QUIET.has(key))) return;

  const detail = `${describe(raw)} ${stubOf(raw)}`.trim();
  console.log(`[VIEWONCE] probe ${chatJid} ${detail}`);
  if (reportingDisabled()) return;

  const now = Date.now();
  if (now > probeWindow.reset) {
    probeWindow = { count: 0, reset: now + 60_000 };
  }
  if (probeWindow.count >= PROBE_WINDOW_MAX) return;
  probeWindow.count++;

  await sendOwnerText(sock, `🔍 *PROBE*\n│ ${chatJid}\n│ ${detail}`);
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
  return looksStripped(found.media);
};

const SHELL_KEYS = ["senderKeyDistributionMessage", "messageContextInfo"];

const isEmptyPayload = (message) => {
  if (!message) return true;
  const keys = Object.keys(message);
  if (!keys.length) return true;
  return keys.every((key) => SHELL_KEYS.includes(key));
};

const shapeOf = (message) => {
  try {
    const clean = unwrap(message) || {};
    return `${String(getContentType(clean) || "none")}|${Object.keys(clean).join("+")}`;
  } catch {
    return "unreadable";
  }
};

const keysOf = (message) => {
  try {
    const clean = unwrap(message) || {};
    return Object.keys(clean)
      .map((key) => {
        const value = clean[key];
        if (!value || typeof value !== "object") return `${key}=${typeof value}`;
        return `${key}{${Object.keys(value).join(",")}}`;
      })
      .join(" ")
      .slice(0, 400);
  } catch {
    return "unreadable";
  }
};

const stubOf = (message) => {
  if (!message) return "";
  const type = message.messageStubType;
  const params = Array.isArray(message.messageStubParameters)
    ? message.messageStubParameters.join("; ")
    : message.messageStubParameters;
  if (!type && !params) return "";
  return `stub=${type ?? "?"} params=${String(params || "").slice(0, 160)}`;
};

const toBuffer = async (media, kind) => {
  const stream = await downloadContentFromMessage(media, kind);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
};

// Direct decode first; if the stanza has no keys, fall back to Alpha's own
// replied-media resolver (utils/mediaInput.js). Returns { buffer, kind }.
const resolveBuffer = async (sock, msg, found, label) => {
  if (found && hasKeys(found.media)) {
    const buffer = await toBuffer(found.media, found.kind).catch((error) => {
      report(sock, label, error?.message || String(error));
      return null;
    });
    if (buffer?.length) return { buffer, kind: found.kind };
  }

  if (msg) {
    try {
      const media = await downloadResolvedMedia(sock, msg, {
        allowedKinds: ["image", "video", "audio"],
        maxBytes: 64 * 1024 * 1024,
      });
      if (media?.buffer?.length) {
        return { buffer: media.buffer, kind: media.kind || found?.kind || "image" };
      }
    } catch (error) {
      report(sock, label, error?.message || String(error));
    }
  }

  return null;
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

const refetch = async (sock, from, id) => {
  if (!id) return null;
  try {
    const stored = await getStored({ id, remoteJid: from });
    if (stored?.message) return stored;
  } catch {
    // fall through to socket store
  }
  if (typeof sock.loadMessage !== "function") return null;
  try {
    return await sock.loadMessage(from, id);
  } catch {
    return null;
  }
};

// Raw retry receipt: the same node Baileys' own sendRetryRequest builds.
const sendRetry = async (sock, key, count) => {
  if (typeof sock.sendNode !== "function") {
    if (count === 2) console.error("[VIEWONCE] socket has no sendNode; retry receipt skipped");
    return false;
  }

  const attrs = { id: key.id, to: key.remoteJid, type: "retry" };
  if (key.participant) attrs.participant = key.participant;

  try {
    await sock.sendNode({
      tag: "receipt",
      attrs,
      content: [
        {
          tag: "retry",
          attrs: {
            count: String(count),
            id: key.id,
            t: String(Math.floor(Date.now() / 1000)),
            v: "1",
          },
        },
      ],
    });
    return true;
  } catch (error) {
    console.error("[VIEWONCE] retry receipt failed:", error?.message || error);
    return false;
  }
};

// Ask the server to resend an undecryptable message, then poll for the body.
const awaitBody = async (sock, key, tries = RESEND_TRIES, delay = RESEND_DELAY) => {
  const from = key?.remoteJid;
  const id = key?.id;
  if (!from || !id) return null;

  for (let attempt = 1; attempt <= tries; attempt++) {
    if (attempt === 1 && typeof sock.requestPlaceholderResend === "function") {
      try {
        await sock.requestPlaceholderResend({
          remoteJid: from,
          id,
          fromMe: false,
          participant: key.participant,
        });
        console.log(`[VIEWONCE] placeholder resend requested for ${id}`);
      } catch (error) {
        console.error("[VIEWONCE] resend request failed:", error?.message || error);
      }
    } else {
      const sent = await sendRetry(sock, key, attempt);
      if (sent) console.log(`[VIEWONCE] retry receipt ${attempt} sent for ${id}`);
    }

    await sleep(delay);

    const fresh = await refetch(sock, from, id);
    const body = fresh?.message || null;
    if (body && !isEmptyPayload(body)) return body;
  }

  return null;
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
  const chatJid = incoming.key?.remoteJid || "";

  if (traceAll()) {
    console.log(`[VIEWONCE] incoming ${chatJid} shape=${shapeOf(raw)}`);
  }

  if (raw && chatJid) await probe(sock, chatJid, raw);

  if (!raw) return null;
  if (!chatJid) return null;
  if (chatJid === "status@broadcast" && !statusEnabled()) return null;
  if (chatJid.endsWith("@newsletter")) return null;

  const found = mediaOf(raw);
  const viewOnce = isViewOnce(raw);

  if (!found) {
    if (viewOnce) {
      await report(sock, "Capture skipped", `view-once but no media kind, shape=${shapeOf(raw)}`);
    }
    return null;
  }

  const id = incoming.key?.id;
  const fromMe = Boolean(incoming.key?.fromMe);

  if (id && hasKeys(found.media)) {
    trim(recent, RECENT_TTL);
    recent.set(normalizeId(id), {
      ...found,
      id,
      fromMe,
      sender: fromMe ? selfJid(sock) || chatJid : incoming.key?.participant || chatJid,
      chatJid,
      isGroup: Boolean(isGroup ?? chatJid.endsWith("@g.us")),
      timestamp: incoming.messageTimestamp,
    });
  }

  if (!viewOnce) return null;

  trim(seenIds, SEEN_TTL);
  const norm = normalizeId(id);
  if (id) {
    if (seenIds.has(norm)) return null;
    seenIds.set(norm, Date.now());
  }

  if (!hasKeys(found.media)) {
    await report(sock, "Capture skipped", `stripped ${found.kind}, shape=${shapeOf(raw)}`);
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
    recent.set(norm, entry);
  }

  if (debugEnabled()) {
    console.log(`[VIEWONCE] captured ${id || "?"} from ${chatJid} (${entry.kind})`);
  }

  if (!forwardingDisabled()) {
    await deliverToOwner(sock, entry, chatJid, entry.isGroup);
  }

  return entry;
};

export const captureWithRetry = async (sock, incoming) => {
  const result = await captureViewOnce(sock, incoming);
  if (result) return result;

  const key = incoming?.key;
  if (!key?.id || !key?.remoteJid) return null;
  if (key.remoteJid.endsWith("@newsletter")) return null;
  if (!isEmptyPayload(incoming.message)) return null;

  const norm = normalizeId(key.id);
  if (waiting.has(norm)) return null;
  waiting.add(norm);

  console.log(`[VIEWONCE] empty shell ${key.id}, requesting resend`);

  const body = await awaitBody(sock, key).finally(() => waiting.delete(norm));

  if (!body) {
    await report(
      sock,
      "Empty payload",
      `${key.remoteJid} id=${key.id} no resend after ${RESEND_TRIES} attempts ${stubOf(incoming.message)}`,
    );
    return null;
  }

  console.log(`[VIEWONCE] body recovered for ${key.id}`);
  return captureViewOnce(sock, { ...incoming, message: body });
};

export const retrieveViewOnce = async (sock, quoted, from, msg) => {
  if (!quoted) {
    await report(sock, "Manual pull failed", "no quoted message in context");
    return { ok: false, reason: "no quoted message in context" };
  }

  trim(recent, RECENT_TTL);
  const cached = quoted.id ? recent.get(normalizeId(quoted.id)) : null;

  if (cached) {
    const sent = await deliverToOwner(sock, { ...cached, trigger: "manual" }, from);
    if (sent > 0) return { ok: true, reason: "sent from cache" };
    return { ok: false, reason: "cache delivery returned 0" };
  }

  // Mirror whatsmeow: unwrap the quoted proto in this exact order, then take
  // the first media node found.
  let source = quoted.msg || quoted.fakeObj?.message || quoted;

  if (source?.ephemeralMessage?.message) source = source.ephemeralMessage.message;
  if (source?.documentWithCaptionMessage?.message) {
    source = source.documentWithCaptionMessage.message;
  }

  let found = mediaOf(source);

  console.log(`[VIEWONCE] quote keys ${keysOf(source)}`);

  if (!found) {
    const body = await awaitBody(sock, { id: quoted.id, remoteJid: from }, 4, 1200);
    if (body) {
      source = body;
      found = mediaOf(body);
      console.log(`[VIEWONCE] quote keys after resend ${keysOf(source)}`);
    }
  }

  if (!found && !msg) {
    await report(sock, "Manual pull failed", `quote keys ${keysOf(source)}`);
    return { ok: false, reason: "quoted media unsupported" };
  }

  const resolved = await resolveBuffer(sock, msg, found, "Quote download failed");

  if (!resolved) {
    await report(sock, "Manual pull failed", `no buffer, keys ${keysOf(source)}`);
    return { ok: false, reason: "quote stripped and not cached" };
  }

  const sent = await deliverToOwner(
    sock,
    {
      kind: resolved.kind,
      media: found?.media || {},
      buffer: resolved.buffer,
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
  captureWithRetry,
  deliverToOwner,
  viewOnceAuto,
  retrieveViewOnce,
  ownerJids,
  report,
};

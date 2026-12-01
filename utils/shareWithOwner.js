/**
 * utils/shareWithOwner.js
 *
 * Detects view-once media, downloads and decrypts it immediately,
 * then sends a regular copy to the configured owner number.
 */

import { downloadMediaMessage } from "@whiskeysockets/baileys";
import P from "pino";

const logger = P({ level: "silent" });

export const viewOnceAuto = process.env.VIEWONCE_AUTO !== "false";

const includeGroups = process.env.VIEWONCE_GROUPS === "true";
const includeStatus = process.env.VIEWONCE_STATUS === "true";

const maxBytes = 64 * 1024 * 1024;
const processedTTL = 30 * 60 * 1000;
const processed = new Map();

const ownerDigits = String(process.env.OWNER_NUMBER || "").replace(
  /\D/g,
  "",
);

const ownerJid = ownerDigits
  ? `${ownerDigits}@s.whatsapp.net`
  : null;

const wrappers = [
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "documentWithCaptionMessage",
  "editedMessage",
];

const mediaKeys = [
  "imageMessage",
  "videoMessage",
  "ptvMessage",
  "audioMessage",
  "documentMessage",
];

function unwrapMessage(message) {
  let current = message;
  let isViewOnce = false;

  for (let depth = 0; depth < 8; depth++) {
    if (!current || typeof current !== "object") break;

    const wrapper = wrappers.find(
      (key) =>
        current[key] &&
        typeof current[key] === "object",
    );

    if (!wrapper) break;

    if (wrapper.startsWith("viewOnce")) {
      isViewOnce = true;
    }

    current = current[wrapper]?.message;
  }

  return {
    inner: current,
    isViewOnce,
  };
}

function alreadyProcessed(msg) {
  const messageId = msg.key?.id;

  if (!messageId) return false;

  const id = [
    msg.key?.remoteJid || "",
    msg.key?.participant || "",
    messageId,
  ].join(":");

  const now = Date.now();

  for (const [key, timestamp] of processed) {
    if (now - timestamp > processedTTL) {
      processed.delete(key);
    }
  }

  if (processed.has(id)) {
    return true;
  }

  processed.set(id, now);

  while (processed.size > 2000) {
    processed.delete(processed.keys().next().value);
  }

  return false;
}

async function notifyOwner(sock, text) {
  if (!ownerJid) return;

  try {
    await sock.sendMessage(ownerJid, { text });
  } catch (error) {
    console.error(
      "[VIEW-ONCE] Owner notification failed:",
      error?.message || error,
    );
  }
}

/**
 * Downloads a supported view-once message.
 *
 * Returns null when the message is not capturable view-once media.
 * Otherwise returns a capture result for deliverToOwner().
 */
export async function captureViewOnce(sock, msg) {
  if (!msg?.message || msg.key?.fromMe) {
    return null;
  }

  const remoteJid = msg.key?.remoteJid;

  if (!remoteJid) {
    return null;
  }

  const isGroup = remoteJid.endsWith("@g.us");
  const isStatus = remoteJid === "status@broadcast";

  if (isGroup && !includeGroups) {
    return null;
  }

  if (isStatus && !includeStatus) {
    return null;
  }

  const { inner, isViewOnce } = unwrapMessage(msg.message);

  if (!isViewOnce || !inner) {
    return null;
  }

  if (alreadyProcessed(msg)) {
    return null;
  }

  const mediaKey = mediaKeys.find((key) => inner[key]);

  if (!mediaKey) {
    return null;
  }

  const media = inner[mediaKey];

  const sender =
    msg.key?.participant ||
    (isStatus ? null : remoteJid) ||
    "unknown";

  try {
    const declaredSize = Number(media?.fileLength || 0);

    if (declaredSize > maxBytes) {
      throw new Error(
        `Media exceeds the ${Math.floor(
          maxBytes / 1024 / 1024,
        )} MB limit`,
      );
    }

    const downloadContext = {
      logger,
    };

    if (typeof sock.updateMediaMessage === "function") {
      downloadContext.reuploadRequest =
        sock.updateMediaMessage;
    }

    const buffer = await downloadMediaMessage(
      {
        key: msg.key,
        message: inner,
      },
      "buffer",
      {},
      downloadContext,
    );

    if (!buffer?.length) {
      throw new Error(
        "Downloaded media buffer was empty",
      );
    }

    if (buffer.length > maxBytes) {
      throw new Error(
        "Downloaded media exceeded the size limit",
      );
    }

    return {
      failed: false,
      buffer,
      mediaKey,
      mimetype: media.mimetype,
      caption: media.caption,
      fileName: media.fileName,
      ptt: Boolean(media.ptt),
      sender,
      chat: remoteJid,
      isGroup,
    };
  } catch (error) {
    console.error(
      "[VIEW-ONCE] Media download failed:",
      error?.message || error,
    );

    return {
      failed: true,
      reason:
        error?.message || "Unknown media download error",
      sender,
      chat: remoteJid,
    };
  }
}

/**
 * Sends a captured result to the owner.
 * Failed captures generate a text notification instead.
 */
export async function deliverToOwner(sock, captured) {
  if (!captured) {
    return false;
  }

  if (!ownerJid) {
    console.error(
      "[VIEW-ONCE] OWNER_NUMBER is missing or malformed",
    );

    return false;
  }

  const source =
    `Sender: ${captured.sender || "unknown"}\n` +
    `Chat: ${captured.chat || "unknown"}`;

  if (captured.failed) {
    await notifyOwner(
      sock,
      `View-once capture failed.\n${source}\nReason: ${captured.reason}`,
    );

    return false;
  }

  const payload = {};

  if (captured.mimetype) {
    payload.mimetype = captured.mimetype;
  }

  if (captured.caption) {
    payload.caption = captured.caption;
  }

  switch (captured.mediaKey) {
    case "imageMessage":
      payload.image = captured.buffer;
      break;

    case "videoMessage":
    case "ptvMessage":
      payload.video = captured.buffer;
      break;

    case "audioMessage":
      payload.audio = captured.buffer;
      payload.ptt = captured.ptt;
      break;

    case "documentMessage":
      payload.document = captured.buffer;
      payload.fileName =
        captured.fileName || "view-once-media";
      break;

    default:
      console.error(
        "[VIEW-ONCE] Unsupported captured media type:",
        captured.mediaKey,
      );

      return false;
  }

  try {
    // Send a new regular media message without quoting the original.
    await sock.sendMessage(ownerJid, payload);

    await notifyOwner(
      sock,
      `View-once media captured.\n${source}`,
    );

    return true;
  } catch (error) {
    console.error(
      "[VIEW-ONCE] Delivery to owner failed:",
      error?.message || error,
    );

    await notifyOwner(
      sock,
      `View-once delivery failed.\n${source}\nReason: ${
        error?.message || "Unknown send error"
      }`,
    );

    return false;
  }
}

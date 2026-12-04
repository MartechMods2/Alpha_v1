import { retrieveViewOnce, ownerJids, report } from "../../utils/shareWithOwner.js";

const replyMode = () => String(process.env.VV_REPLY || "off").toLowerCase();
const silent = () => String(process.env.VV_SILENT || "off").toLowerCase() === "on";

const rawContext = (body) =>
  body.extendedTextMessage?.contextInfo ||
  body.imageMessage?.contextInfo ||
  body.videoMessage?.contextInfo ||
  body.audioMessage?.contextInfo ||
  body.documentMessage?.contextInfo ||
  null;

export default () => ({
  cmd: ["vv", "viewonce"],
  desc: "Forward a replied view-once photo, video or voice note to the owner's DM",
  usage: "vv (reply to a view-once message) | vv status",
  handler: async (sock, msg, from, _args, info) => {
    const body = msg.message || {};
    const text = body.conversation || body.extendedTextMessage?.text || "";

    if (/\bstatus\b/i.test(text)) {
      const lines = [
        `Owner targets: ${ownerJids().length}`,
        `Forwarding: ${String(process.env.VIEW_ONCE_FORWARD || "on")}`,
        `Reporting: ${String(process.env.VIEW_ONCE_REPORT || "on")}`,
        `Owner var: ${
          process.env.OWNER
            ? "OWNER set"
            : process.env.MY_NUMBER
              ? "MY_NUMBER only"
              : "none"
        }`,
      ];
      return info.sendMessageWTyping(from, { text: lines.join("\n") }, { quoted: msg });
    }

    // Raw proto first, like whatsmeow's GetQuotedMessage(). Alpha's
    // info.extendedMessageOriginal can be a trimmed copy.
    const ctx = rawContext(body) || info?.extendedMessageOriginal || null;

    const quoted =
      ctx?.quotedMessage
        ? { id: ctx.stanzaId, sender: ctx.participant, msg: ctx.quotedMessage }
        : info?.quoted || null;

    const result = await retrieveViewOnce(sock, quoted, from, msg);

    if (!result.ok) {
      await report(sock, "Manual pull failed", result.reason);
    }

    if (silent()) return;

    if (replyMode() === "on") {
      return info.sendMessageWTyping(
        from,
        { text: result.ok ? "✅ Forwarded." : `❌ ${result.reason}` },
        { quoted: msg },
      );
    }

    return sock
      .sendMessage(from, { react: { text: result.ok ? "✅" : "❌", key: msg.key } })
      .catch(() => {});
  },
});

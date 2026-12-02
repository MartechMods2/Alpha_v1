import { retrieveViewOnce, ownerJids, report } from "../../utils/shareWithOwner.js";

const replyMode = () => String(process.env.VV_REPLY || "off").toLowerCase();
const silent = () => String(process.env.VV_SILENT || "off").toLowerCase() === "on";

export default () => ({
  cmd: ["vv", "viewonce"],
  desc: "Forward a replied view-once photo, video or voice note to the owner's DM",
  usage: "vv (reply to a view-once message) | vv status",
  handler: async (sock, msg, from, _args, info) => {
    const body = msg.message || {};
    const ctx =
      info?.extendedMessageOriginal ||
      body.extendedTextMessage?.contextInfo ||
      body.imageMessage?.contextInfo ||
      body.videoMessage?.contextInfo ||
      body.audioMessage?.contextInfo;

    const text = body.conversation || body.extendedTextMessage?.text || "";

    if (/\bstatus\b/i.test(text)) {
      const targets = ownerJids();
      const lines = [
        `Owner targets: ${targets.length}`,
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

    const quoted =
      info?.quoted ||
      (ctx?.quotedMessage
        ? { id: ctx.stanzaId, sender: ctx.participant, msg: ctx.quotedMessage }
        : null);

    const result = await retrieveViewOnce(sock, quoted, from);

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

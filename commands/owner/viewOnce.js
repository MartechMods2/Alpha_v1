import { retrieveViewOnce } from "../../utils/shareWithOwner.js";

const replyMode = () => String(process.env.VV_REPLY || "off").toLowerCase();
const silent = () => String(process.env.VV_SILENT || "off").toLowerCase() === "on";

export default () => ({
  cmd: ["vv", "viewonce"],
  desc: "Forward a replied view-once photo, video or voice note to the owner's DM",
  usage: "vv (reply to a view-once message)",
  handler: async (sock, msg, from, _args, info) => {
    const body = msg.message || {};
    const ctx =
      body.extendedTextMessage?.contextInfo ||
      body.imageMessage?.contextInfo ||
      body.videoMessage?.contextInfo ||
      body.audioMessage?.contextInfo;

    const quoted =
      info?.quoted ||
      (ctx?.quotedMessage
        ? { id: ctx.stanzaId, sender: ctx.participant, msg: ctx.quotedMessage }
        : null);

    const ok = await retrieveViewOnce(sock, quoted, from);

    if (silent()) return;

    if (replyMode() === "on") {
      return info.sendMessageWTyping(
        from,
        { text: ok ? "✅ Forwarded." : "❌ Reply to a view-once message." },
        { quoted: msg },
      );
    }

    return sock
      .sendMessage(from, { react: { text: ok ? "✅" : "❌", key: msg.key } })
      .catch(() => {});
  },
});

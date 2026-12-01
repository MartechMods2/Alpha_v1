import { getSafeSettings, updateSafeSettings } from "../../db/safePackData.js";

export default () => ({
  cmd: ["voicemode"],
  desc: "Toggle voice replies for this chat",
  usage: "voicemode [on|off]",
  handler: async (sock, msg, from, args) => {
    const option = args[0]?.toLowerCase();
    if (option && !["on", "off"].includes(option)) {
      return sock.sendMessage(from, { text: "🎙️ Use $voicemode on or $voicemode off." }, { quoted: msg });
    }
    const enabled = option ? option === "on" : !(await getSafeSettings(from)).voiceMode;
    await updateSafeSettings(from, { voiceMode: enabled });
    return sock.sendMessage(from, { text: enabled ? "🎙️ Voice replies are on for this chat. Eligible reply text is sent to Google for speech generation." : "💬 Text replies are on for this chat." }, { quoted: msg });
  },
});

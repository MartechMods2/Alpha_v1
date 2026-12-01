import { readFile } from "node:fs/promises";

export default () => ({
  cmd: ["tagsticker"],
  desc: "Get the owner-only group announcement sticker",
  usage: "tagsticker",
  handler: async (_sock, msg, from, _args, { sendMessageWTyping }) => {
    const sticker = await readFile(new URL("../../media/tag.webp", import.meta.url));
    return sendMessageWTyping(from, { sticker }, { quoted: msg });
  },
});

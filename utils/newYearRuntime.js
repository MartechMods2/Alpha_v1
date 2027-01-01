import { getNewYearInfo, buildNewYearGreeting, claimNewYearGreeting } from "./newYearGreeting.js";

/**
 * Congratulate a chat on its first human message of the New Year.
 * Only 1–7 January, in the configured bot timezone. A persisted per-year
 * claim prevents repeats after restarts or across multiple bot instances.
 */
export const maybeSendNewYearGreeting = async ({
  sock, chatJid, groupEnabled = true, fromMe = false, sendMessage,
  now = new Date(),
} = {}) => {
  if (!sock?.user || !chatJid || fromMe || !groupEnabled || typeof sendMessage !== "function") return false;
  const info = getNewYearInfo(now);
  if (!info.active) return false;
  let claimed = false;
  try {
    claimed = await claimNewYearGreeting({ chatJid, year: info.year });
  } catch (error) {
    console.warn("[NEW_YEAR] Persistent claim unavailable:", error?.message || error);
    return false;
  }
  if (!claimed) return false;
  try {
    await sendMessage(chatJid, { text: buildNewYearGreeting(info.year) });
    return true;
  } catch (error) {
    // Release the claim so a later incoming message can retry delivery.
    // If the send succeeded before an acknowledgement failed, retries could
    // duplicate it, as with other at-least-once outbound delivery.
    await releaseNewYearGreeting({ chatJid, year: info.year }).catch(() => {});
    console.warn("[NEW_YEAR] Greeting delivery failed:", error?.message || error);
    return false;
  }
};

export const releaseNewYearGreeting = async ({ chatJid, year } = {}) => {
  const { default: mdClient } = await import("../db/client.js");
  return mdClient.db("MyBotDataDB").collection("AlphaNewYearGreetings").deleteOne({
    _id: `${year}|${chatJid}`,
  });
};

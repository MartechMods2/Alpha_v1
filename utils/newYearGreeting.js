const fallbackTimezone = "Africa/Lagos";

export const getNewYearInfo = (date = new Date(), timezone = process.env.BOT_TIMEZONE || fallbackTimezone) => {
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(date);
  } catch {
    parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: fallbackTimezone, year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(date);
  }
  const value = type => Number(parts.find(p => p.type === type)?.value || 0);
  const year = value("year");
  return { year, active: value("month") === 1 && value("day") >= 1 && value("day") <= 7 };
};

export const buildNewYearGreeting = (year) => [
  "🎆🎉 *HAPPY NEW YEAR " + year + "!* 🎉🎆",
  "",
  "Alpha wishes everyone here a wonderful new year! 🥳",
  "May " + year + " bring you good health, growth, peace, more opportunities and plenty of wins. ✨",
  "",
  "Here's to fresh beginnings and great moments together! 🚀",
  "",
  "— *Alpha 🤖*",
].join("\n");

export const claimNewYearGreeting = async ({ chatJid, year } = {}) => {
  if (typeof chatJid !== "string" || !/^[^\s|]{1,180}@(g\.us|s\.whatsapp\.net|lid)$/.test(chatJid)) return false;
  if (!Number.isInteger(year) || year < 2026) return false;
  const { default: mdClient } = await import("../db/client.js");
  try {
    await mdClient.db("MyBotDataDB").collection("AlphaNewYearGreetings").insertOne({
      _id: `${year}|${chatJid}`,
      year, chatJid, createdAt: new Date(),
    });
    return true;
  } catch (error) {
    if (error?.code === 11000) return false;
    throw error;
  }
};

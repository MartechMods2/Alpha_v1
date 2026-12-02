import { group, getGroupData } from "../../../db/groupData.js";
import { isGroupOwner, isJidGroupAdmin, isSameGroupUser, participantJids } from "../../../utils/groupParticipants.js";
import { isModeratorRootProtectedTarget } from "../../../utils/moderatorProtection.js";

async function handler(sock, msg, from, _args, info) {
  const reply = (text) => info.sendMessageWTyping(from, { text }, { quoted: msg });
  if (!info.isOwner) return reply("Only Alpha’s owner can use this command.");
  const target = info.extendedMessageOriginal?.mentionedJid?.[0] || info.extendedMessageOriginal?.participant;
  if (!target) return reply("Tag the admin or reply to their message.");
  const metadata = await sock.groupMetadata(from);
  const row = metadata?.participants?.find(participant => isSameGroupUser(metadata, target, participantJids(participant)));
  const aliases = [...new Set([target, ...participantJids(row)])];
  const matches = (jid) => isSameGroupUser(metadata, target, jid);

  if (info.command === "unmuteadmin") {
    const data = await getGroupData(from);
    if (!data || data === -1) return reply("Could not read this group’s mutes.");
    const entry = (data.ownerAdminMutes || []).find(item => matches(item.member));
    if (!entry) return reply("No owner mute for that member.");
    if (!isSameGroupUser(metadata, info.senderJid, entry.by)) return reply("Only the owner who set this mute can lift it.");
    const result = await group.updateOne({ _id: from }, { $pull: { ownerAdminMutes: { member: entry.member, by: entry.by } } });
    return reply(result.modifiedCount ? "🔊 Owner mute lifted." : "No owner mute for that member.");
  }

  if (!row || !isJidGroupAdmin(metadata, target)) return reply("Choose a current group admin.");
  if (isGroupOwner(metadata, target) || isModeratorRootProtectedTarget(metadata, target, info.botJids)) {
    return reply("The group owner, Alpha and configured bot owners are protected.");
  }
  if (!isJidGroupAdmin(metadata, info.botJids)) return reply("Make Alpha a group admin first.");
  const member = aliases.find(jid => jid.endsWith("@s.whatsapp.net")) || aliases[0];
  const result = await group.updateOne(
    { _id: from, "ownerAdminMutes.member": { $nin: aliases }, "ownerAdminMutes.99": { $exists: false } },
    { $push: { ownerAdminMutes: { member, by: info.senderJid, at: new Date() } } },
  );
  return reply(result.modifiedCount
    ? "🔇 Admin muted until you use $unmuteadmin."
    : "Mute was not saved. Check that the group is set up and the member is not already muted.");
}

export default () => ({
  cmd: ["muteadmin", "unmuteadmin"],
  desc: "Bot owner only: mute a group admin or lift an admin mute you set",
  usage: "muteadmin @admin | unmuteadmin @admin",
  handler,
});

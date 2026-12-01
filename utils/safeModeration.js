import { BoundedTtlMap } from "./boundedTtlMap.js";
import { enforceConfirmedBot, botRemovalNotice } from "./antiBotEnforcement.js";
import {isSameGroupUser} from "./groupParticipants.js";
import {containsBannedPhrase} from "./premiumReplies.js";
import { getSafeSettings, updateSafeSettings, recordSafeAudit, createSafeItem, listSafeItems, recordWordFilterStrike } from "../db/safePackData.js";
import { isProtectedGroupMember } from "./moderation.js";
import { moderationCircuitStatus } from "./moderationCircuit.js";
import { deleteModerationMessage, deletionNotice } from "./moderationDelete.js";

const lastMessages = new BoundedTtlMap();
const mediaWindows = new BoundedTtlMap({ttl: 60000});
const joinWindows = new BoundedTtlMap({max: 500, ttl: 300000});
const noticeCooldowns = new BoundedTtlMap({ttl: 3600000});

const mentionCount = (msg) => {
	const message = msg?.message || {};
	for (const value of Object.values(message)) {
		const mentions = value?.contextInfo?.mentionedJid;
		if (Array.isArray(mentions)) return mentions.length;
	}
	return 0;
};

const messageKind = (msg) => Object.keys(msg?.message || {}).find((key) => /^(image|video|audio|sticker|document)Message$/.test(key)) || "";

export const handleSafeModerationMessage = async ({ sock, msg, groupJid, senderJid, body, isCommand, isOwner, isGroupAdmin, groupMetadata, botJids, isBotAdmin, sendMessageWTyping, confirmedBotsOnly = false }) => {
	if (isOwner || isGroupAdmin || isProtectedGroupMember(groupMetadata, senderJid, botJids)) return { handled: false };
	const settings = await getSafeSettings(groupJid);
	const violation = async (action, reason) => {
		const deletion = await deleteModerationMessage({ sock, msg, groupJid, memberJid: senderJid, groupMetadata, botJids, isBotAdmin });
		if (deletion.status === "protected") return { handled: false };
		await recordSafeAudit({ groupJid, action, targetJid: senderJid, reason: `${reason} Deletion: ${deletion.status}.` });
		const noticeKey = `${groupJid}:${senderJid}:${action}`;
		if ((noticeCooldowns.get(noticeKey) || 0) < Date.now()) {
			noticeCooldowns.set(noticeKey, Date.now() + 10 * 60_000);
			await sendMessageWTyping(groupJid, { text: `🛡️ @${senderJid.split("@")[0]}: ${reason}\n${deletionNotice(deletion)}`, mentions: [senderJid] }).catch(() => {});
		}
		return { handled: true, deleted: deletion.deleted, deletionStatus: deletion.status };
	};

	if (settings.antiBotEnabled && (settings.blockedBotJids||[]).some(jid=>isSameGroupUser(groupMetadata,jid,senderJid))) {
      const removal = await enforceConfirmedBot({sock, groupJid, memberJid: senderJid, settings, botJids});
      return violation('confirmed-bot', botRemovalNotice(removal));
    }
    if (confirmedBotsOnly) return {handled:false};
    // Message IDs alone are never evidence. A native bot marker only prompts review.
    if(settings.antiBotEnabled && msg?.message?.botInvokeMessage){
      const key=`${groupJid}:${senderJid}:bot-review`;
      if((noticeCooldowns.get(key)||0)<Date.now()){
        noticeCooldowns.set(key,Date.now()+3600000);
        await recordSafeAudit({groupJid,action:'bot-review',targetJid:senderJid,reason:'Native bot invocation observed; manual review required'});
        await sendMessageWTyping(groupJid,{text:'🛡️ An automation-related message was observed. Admin review is needed; nobody was removed.'}).catch(()=>{});
      }
    }
	if (settings.slowModeSeconds > 0) {
		const key = `${groupJid}:${senderJid}`;
		const ready = (lastMessages.get(key) || 0) + settings.slowModeSeconds * 1_000;
		lastMessages.set(key, Date.now());
		if (Date.now() < ready) return violation("slowmode", `Slow mode is active. Wait ${settings.slowModeSeconds} seconds between messages.`);
	}

	if (settings.wordFilterEnabled && body) {
		const lower = body;
		const phrase = (settings.blockedPhrases || []).find((item) => containsBannedPhrase(lower,item));
		if (phrase) {
			const deletion = await deleteModerationMessage({ sock, msg, groupJid, memberJid: senderJid, groupMetadata, botJids, isBotAdmin });
			if (deletion.status === "protected") return { handled: false };
			const count = await recordWordFilterStrike(groupJid, senderJid);
			if (count) {
				const final = count === 5 ? "\nAn admin can review any further violations." : "";
				await sendMessageWTyping(groupJid, {
					text: `⚠️ @${senderJid.split("@")[0]} · Word filter warning ${count}/5. Please avoid blocked words or phrases.\n${deletionNotice(deletion)}${final}`,
					mentions: [senderJid],
				}).catch(() => {});
			}
			return { handled: true, deleted: deletion.deleted, deletionStatus: deletion.status };
		}
	}
	if (settings.mentionLimit > 0 && mentionCount(msg) > settings.mentionLimit) return violation("mention-limit", `Maximum ${settings.mentionLimit} mentions per message.`);

	const kind = messageKind(msg);
	if (settings.mediaLimit > 0 && kind) {
		const key = `${groupJid}:${senderJid}`;
		const entries = (mediaWindows.get(key) || []).filter((time) => Date.now() - time < 60_000);
		entries.push(Date.now()); mediaWindows.set(key, entries);
		if (entries.length > settings.mediaLimit) return violation("media-limit", `Maximum ${settings.mediaLimit} media messages per minute.`);
	}

	if (settings.probationHours > 0) {
		const joins = await listSafeItems(groupJid, "member-join", { memberJid: senderJid }, 1);
		const joinedAt = joins[0]?.createdAt ? new Date(joins[0].createdAt).getTime() : 0;
		if (joinedAt && Date.now() - joinedAt < settings.probationHours * 3_600_000 && (isCommand || /https?:\/\/|chat\.whatsapp\.com/i.test(body))) {
			return violation("probation", `New members cannot use commands or post links during the ${settings.probationHours}-hour probation period.`);
		}
	}
	return { handled: false };
};

export const handleSafeJoinEvent = async ({ sock, groupJid, participantJids }) => {
	for (const memberJid of participantJids) await createSafeItem({ groupJid, type: "member-join", memberJid, status: "active" });
	const settings = await getSafeSettings(groupJid);
	if (settings.antiBotEnabled && settings.blockedBotJids?.length) {
      const metadata = await sock.groupMetadata(groupJid);
      for (const memberJid of participantJids) {
        if (!(settings.blockedBotJids || []).some(jid => isSameGroupUser(metadata,jid,memberJid))) continue;
        const result = await enforceConfirmedBot({sock, groupJid, memberJid, settings});
        await recordSafeAudit({groupJid,action:'confirmed-bot-rejoin',targetJid:memberJid,reason:result.status});
      }
    }
    if (!settings.antiRaidEnabled) return { locked: false };
	const now = Date.now();
	const entries = [...(joinWindows.get(groupJid) || []), ...participantJids.map(() => now)].filter((time) => now - time < settings.antiRaidWindowSeconds * 1_000);
	joinWindows.set(groupJid, entries);
	if (entries.length < settings.antiRaidLimit) return { locked: false };
	try {
		await sock.groupSettingUpdate(groupJid, "announcement");
		await updateSafeSettings(groupJid, { lockdownUntil: new Date(Date.now() + 10 * 60_000) });
		await recordSafeAudit({ groupJid, action: "anti-raid-lock", reason: `${entries.length} joins in ${settings.antiRaidWindowSeconds}s` });
		return { locked: true, count: entries.length };
	} catch { return { locked: false }; }
};

export const safeModerationRuntimeStatus = () => ({
	slowModeMembers: lastMessages.size,
	mediaWindows: mediaWindows.size,
	...moderationCircuitStatus(),
	antiRaidGroups: joinWindows.size,
});

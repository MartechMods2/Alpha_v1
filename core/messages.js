import { createHash } from "node:crypto";
import { maybeSendNewYearGreeting } from "../utils/newYearRuntime.js";
import { BoundedTtlMap } from "../utils/boundedTtlMap.js";
import { groupTagAll } from "../commands/group/admins/tagall.js";
import { handlePassiveCommunityMessage } from "../utils/passiveCommunity.js";
import { aura, auraStore } from "../db/auraData.js";
import { auraIdentity, withAuraSenderAliases } from "../utils/aura/identity.js";
import { createGroupTextRewards } from "../utils/aura/groupTextRewards.js";
const rewardGroupText = createGroupTextRewards({ engine: aura, store: auraStore, resolveIdentity: auraIdentity,
  onError: () => console.warn("[AURA] Group text reward unavailable; normal processing continues.") });
import { boundedGroupMetadata } from "../utils/groupMetadataDefense.js";
import { validateMessage } from "../utils/ingestionDefense.js";
import { maybeContextSticker } from "../utils/contextualStickers.js";
import { voiceReply } from "../utils/voiceReply.js";
import { premiumReply } from "../utils/premiumReplies.js";
import { getSafeSettings as getPresentationSettings } from "../db/safePackData.js";
import { isInternalDiagnosticReply } from "../utils/alphaErrorReporter.js";
import { createSingleFlight } from "../utils/singleFlight.js";
const metadataFlight = createSingleFlight();
import dotenv from "dotenv";
dotenv.config();

import messageQueue from "../queue/messageQueue.js";
import notifyOwner from "../notify/owner.js";
import { escapeHtml } from "../notify/telegram.js";
import { readFileEfficiently } from "../utils/file.js";
import { getGroupMeta, setGroupMeta, checkRateLimit } from "../cache/redisCache.js";

const prefix = process.env.PREFIX || "$";
import { parseCommandSegment, parseCommandChain, messageForCommandSegment, runCommandSegments } from "../utils/multiCommand.js";
const moderatos = (process.env.MODERATORS || "")
	.split(",")
	.map((number) => number.replace(/[^0-9]/g, ""))
	.filter(Boolean);
import getGroupAdmins from "../utils/groupAdmins.js";
import { extractPhoneNumber } from "../utils/lid.js";
import {
	getBotIdentityJids,
	isJidGroupAdmin,
	isSameGroupUser,
} from "../utils/groupParticipants.js";
import { createMembersData, getMemberData, member } from "../db/members.js";
import { createGroupData, getGroupData, group } from "../db/groupData.js";
import {
	commandsPublic,
	commandsMembers,
	commandsAdmins,
	commandsOwners,
	commandsReadyPromise,
	commandsLoaded,
} from "../utils/commandLoader.js";
import { getBotData } from "../db/botData.js";
import { saveChatMessage } from "../utils/chatLogger.js";
import { getRankUp } from "../utils/ranks.js";
import { handleAutomodMessage } from "../utils/automod.js";
import {
	buildAlphaPrompt,
	canUseAlphaMention,
	isAlphaQuiet,
	normalizeAlphaSettings,
	stripBotMention,
} from "../utils/alphaMention.js";
import { getMediaRuntimeConfig } from "../utils/mediaJobs.js";
import { getAlphaGroupAiUsage } from "../utils/alphaQuota.js";
import { alphaPublicFailureMessage, notifyAlphaOwnerFailure } from "../utils/alphaErrorReporter.js";
import { isGroupStatusMentionMessage } from "../utils/groupSafety.js";
import { handleAdvancedAutomation } from "../utils/advancedAutomation.js";
import { handleSafeModerationMessage } from "../utils/safeModeration.js";
import { getSafeSettings } from "../db/safePackData.js";
import { detectSmartIntent } from "../utils/smartIntent.js";
import { runSmartIntent } from "../commands/public/smartIntent.js";
import { consumeOwnerIntentCooldown, detectOwnerIntent, isMartechOwner } from "../utils/ownerIntent.js";

// ── FOOLPROOF REWRITE FOR OWNER/BOT IDENTIFICATION ─────────────────
const cleanBotNum = (process.env.BOT_NUMBER || "").split(",")[0].replace(/[^0-9]/g, "");
const myNumber = (process.env.MY_NUMBER || "").split(",")
	.map(number => number.replace(/[^0-9]/g, "")).filter(Boolean)
	.flatMap(number => [number + "@s.whatsapp.net", number + "@lid"]);

const botNumber = [
	cleanBotNum + "@s.whatsapp.net",
	cleanBotNum + "@lid",
	cleanBotNum
];
// ─────────────────────────────────────────────────────────────────

const tagStickerCooldowns = new BoundedTtlMap({ max: 1000, ttl: 60_000 });
const ownerStickerCooldowns = new BoundedTtlMap({ max: 1000, ttl: 60_000 });
const ALPHA_MENTION_COOLDOWN_MS = 20_000;

// Cached tag sticker - loaded once at startup
let _tagStickerBuffer = null;
const getTagSticker = async () => {
	if (!_tagStickerBuffer) {
		_tagStickerBuffer = await readFileEfficiently("./media/tag.webp");
	}
	return _tagStickerBuffer;
};

const getCommand = async (sock, msg, cache) => {
    const validated = validateMessage(msg);
    if (!validated.ok) return;
    msg = validated.message;
	if (!commandsLoaded) await commandsReadyPromise;
	const startTime = process.hrtime();

	try {
		if (!sock?.user || !msg?.message || !msg?.key?.remoteJid) return;
		const messageKeys = Object.keys(msg.message);
		if (messageKeys.length === 0) return;
		if (msg.key.fromMe && !msg.key.remoteJid) return;

		// On first group send after idle, WA bundles senderKeyDistributionMessage + messageContextInfo
		// alongside the real content type. Pick the first known content type key directly.
		const _contentTypes = new Set([
			"conversation",
			"imageMessage",
			"videoMessage",
			"extendedTextMessage",
			"buttonsResponseMessage",
			"templateButtonReplyMessage",
			"listResponseMessage",
			"stickerMessage",
			"documentMessage",
			"audioMessage",
		]);

		const sendMessageWTyping = async (to, msgObj, messageOptions) => {
			try {
				if (!to || !msgObj) return;
                if (to.endsWith("@g.us") && isInternalDiagnosticReply(msgObj.text)) {
                  notifyAlphaOwnerFailure({sock,scope:"command-reply",error:new Error(msgObj.text)});
                  msgObj = {...msgObj,text:"❌ Alpha hit a temporary service problem. Please try again shortly."};
                }
				if (!sock?.user || !msg?.message || !msg?.key?.remoteJid) return;

				const mediaTypes = ["sticker", "image", "audio", "video", "document"];
				let messageType = Object.keys(msgObj)[0];
				const isGroupChat = to.endsWith("@g.us");

				if (mediaTypes.includes(messageType)) {
					if (typeof msgObj[messageType] === "string") {
						try {
							msgObj[messageType] = await readFileEfficiently(msgObj[messageType]);
						} catch (readErr) {
							console.error("❌ Error reading media file:", readErr.message);
							throw readErr;
						}
					}
				}

				if (typeof msgObj.text === "string") {
					const presentation = await getPresentationSettings(to).catch(() => null);
					const ordinaryReply = Object.keys(msgObj).every(key => key === "text");
					const audio = presentation?.voiceMode && ordinaryReply
						? await voiceReply(msgObj.text)
						: null;
					if (audio) {
						msgObj = { audio, mimetype: "audio/ogg; codecs=opus", ptt: true };
						messageType = "audio";
					} else if (presentation?.replyDesign !== "plain") {
						msgObj = { ...msgObj, text: premiumReply(msgObj.text) };
					}
				}
				const doSend = async () => {
					try {
						const sendOptions = {
							...messageOptions,
							mediaUploadTimeoutMs: isGroupChat ? 1000 * 60 * 10 : 1000 * 60 * 5,
						};

						await sock.sendMessage(to, msgObj, sendOptions);
					} catch (err) {
						console.error("❌ Error sending message:", err.message);
						throw err;
					}
				};

				if (isGroupChat) {
					const priority = mediaTypes.includes(messageType) ? 2 : 1;
					await messageQueue.enqueue(to, doSend, priority);
				} else {
					await messageQueue.enqueue(to, doSend, 0);
				}
				return;
			} catch (error) {
				console.error("❌ Error in sendMessageWTyping:", error.message);
				throw error;
			}
		};

		const from = msg.key.remoteJid;
		const content = JSON.stringify(msg.message, (_key, value) => typeof value === "bigint" ? String(value) : value);
		const type = messageKeys.find((k) => _contentTypes.has(k)) ?? messageKeys[0];

		const m = msg.message || {};

		const bodyMap = {
			conversation: m.conversation,
			imageMessage: m.imageMessage?.caption,
			videoMessage: m.videoMessage?.caption,
			extendedTextMessage: m.extendedTextMessage?.text,
			buttonsResponseMessage: m.buttonsResponseMessage?.selectedDisplayText,
			templateButtonReplyMessage: m.templateButtonReplyMessage?.selectedDisplayText,
			listResponseMessage: m.listResponseMessage?.title,
			documentMessage: m.documentMessage?.caption,
			audioMessage: m.audioMessage?.caption,
		};

		let body = bodyMap[type] ?? ""; // handles null + undefined
		body = String(body).trim();

		let types = [
			"conversation",
			"imageMessage",
			"videoMessage",
			"extendedTextMessage",
			"buttonsResponseMessage",
			"templateButtonReplyMessage",
			"listResponseMessage",
			"stickerMessage",
			"documentMessage",
			"audioMessage",
		];

		const extendedMessageOriginal =
			type === "extendedTextMessage" ? msg.message.extendedTextMessage.contextInfo : null;
		// console.log("extendedMessageOriginal:", JSON.stringify(extendedMessageOriginal, null, 2));

		if (type == "buttonsResponseMessage") {
			if (msg.message.buttonsResponseMessage.selectedButtonId == "alpha")
				body = body.startsWith(prefix) ? body : prefix + body;
		} else if (type == "templateButtonReplyMessage") {
			body = body.startsWith(prefix) ? body : prefix + body;
		} else if (type == "listResponseMessage") {
			if (msg.message.listResponseMessage.singleSelectReply.selectedRowId == "alpha")
				body = body.startsWith(prefix) ? body : prefix + body;
		}

		const parsedCommand = parseCommandSegment(body, prefix);
		const isCmd = Boolean(parsedCommand);
		const command = parsedCommand?.command || "";
        if (command.length > 64) return;
		const args = parsedCommand?.args || [];
		const evv = parsedCommand?.evv ?? body.trim();
		//-------------------------------------------------------------------------------------------------------------//
		const isGroup = from.endsWith("@g.us");
		const senderJid = msg.key.fromMe
			? String(sock.user.id || "").replace(/:\d+@/, "@")
			: isGroup
			? msg.key.participant || msg.key.participantPn || msg.key.participantAlt
			: msg.key.remoteJid;
		let isOwner = myNumber.includes(senderJid) || (!process.env.ALPHA_EXTENSION_ID && msg.key.fromMe === true);
		if (!senderJid || !senderJid.includes("@")) return;

		const updateId = senderJid;
		const updateName = msg.key.fromMe ? sock.user.name : msg.pushName;

		let groupMetadata = "";
		let groupData = "";
		if (isGroup) {
			groupMetadata = (await getGroupMeta(from)) || cache.get(from + ":groupMetadata");
			if (!groupMetadata) {
				try {
					groupMetadata = await metadataFlight(from, () => Promise.race([
						sock.groupMetadata(from),
						new Promise((_, reject) =>
							setTimeout(() => reject(new Error("Group metadata fetch timeout")), 2000),
						),
					]));
					setGroupMeta(from, groupMetadata);
					cache.set(from + ":groupMetadata", groupMetadata, 10 * 60);
					await createGroupData(from, groupMetadata);
				} catch (error) {
					console.error("Group metadata fetch failed:", error.message);
					groupMetadata = { participants: [] };
				}
			}
		}
        if (isGroup) groupMetadata = boundedGroupMetadata(groupMetadata, from);
		const senderNumber = senderJid.includes(":") ? senderJid.split(":")[0] : senderJid.split("@")[0];
		if (senderJid !== updateId) createMembersData(senderJid, msg.pushName);
		let senderData = null;
		let groupDataFetched = null;
		try {
			[senderData, groupDataFetched] = await Promise.all([
				getMemberData(senderJid),
				isGroup ? getGroupData(from) : Promise.resolve(""),
			]);
		} catch {
			senderData = null;
			groupDataFetched = null;
		}
		if (isGroup) {
			groupData = groupDataFetched;
			if (!groupData && groupMetadata?.subject) {
				await createGroupData(from, groupMetadata);
				groupData = await getGroupData(from);
			}
		}

		// Refresh group roles before administrator commands so promotions and
		// demotions take effect immediately.
		if (isCmd && isGroup && commandsAdmins[command]) {
			try {
				const freshMetadata = await sock.groupMetadata(from);
				if (freshMetadata?.participants) {
					groupMetadata = freshMetadata;
					setGroupMeta(from, freshMetadata);
					cache.set(from + ":groupMetadata", freshMetadata, 10 * 60);
				}
			} catch (error) {
				console.warn("Could not refresh group metadata for admin command:", error.message);
			}
		}
		const groupAdmins = isGroup ? getGroupAdmins(groupMetadata.participants) : [];
		const senderIdentityJids = [senderJid, msg.key.participantPn, msg.key.participantAlt].filter(Boolean);
		const isGroupAdmin = isGroup ? isJidGroupAdmin(groupMetadata, senderIdentityJids) : false;
		const botJids = isGroup ? await getBotIdentityJids(sock, groupMetadata, botNumber) : [];
		const isBotAdmin = isGroup ? isJidGroupAdmin(groupMetadata, botJids) : false;
		if (isGroup && !isOwner) {
			isOwner = myNumber.some((ownerJid) => isSameGroupUser(groupMetadata, senderJid, ownerJid));
		}
		let resolvedSenderNumber = senderNumber;
		if (senderJid.endsWith("@lid")) {
			try {
				resolvedSenderNumber = extractPhoneNumber(await auraIdentity(sock,
					withAuraSenderAliases({ senderJid, groupMetadata }, msg)));
			} catch {}
		}
		const isNaturalCommandOwner = isOwner && isMartechOwner(resolvedSenderNumber);

		if (isGroup && !msg.key.fromMe) {
			try {
				const safeResult = await handleSafeModerationMessage({
					sock, msg, groupJid: from, senderJid, body, isCommand: isCmd,
					isOwner, isGroupAdmin, groupMetadata, botJids, isBotAdmin, sendMessageWTyping, confirmedBotsOnly: true,
				});
				if (safeResult.handled) return;
			} catch (error) {
				console.error("[safe moderation error]", error.message);
			}
			try {
				const automodResult = await handleAutomodMessage({
					sock,
					msg,
					groupJid: from,
					senderJid,
					body,
					isCommand: isCmd,
					isOwner,
					isGroupAdmin,
					groupData,
					groupMetadata,
					botJids,
					isBotAdmin,
					isGroupStatusMention: isGroupStatusMentionMessage(msg),
					sendMessageWTyping,
				});
				if (automodResult.handled) return;
			} catch (error) {
				console.error("[automod error]", error.message);
			}
			try {
				const safeResult = await handleSafeModerationMessage({
					sock, msg, groupJid: from, senderJid, body, isCommand: isCmd,
					isOwner, isGroupAdmin, groupMetadata, botJids, isBotAdmin, sendMessageWTyping,
				});
				if (safeResult.handled) return;
			} catch (error) { console.error("[safe moderation error]", error.message); }
		}

		// Block commands/replies only after group safety has inspected the post.
		if (senderData?.isBlock) return;

		await rewardGroupText({ sock, msg, senderJid, groupMetadata, botJids,
			groupEnabled: groupData?.isBotOn !== false });
		if (await handlePassiveCommunityMessage(sock, msg).catch(() => false)) return;

		if (isGroup && groupData?.isBotOn !== false && !msg.key.fromMe) {
			void maybeContextSticker({ groupJid: from, body, sendMessageWTyping, isCommand: isCmd }).catch(() => {});
		}
		// Unknown service messages have now passed moderation and need no command processing.
		if (!types.includes(type)) return;
		// Seasonal greetings never bypass moderation, disabled groups or self-message guards.
		if (!msg.key.fromMe && (!isGroup || groupData?.isBotOn === true) &&
			(type === "conversation" || type === "extendedTextMessage")) {
			await maybeSendNewYearGreeting({
				sock, chatJid: from, groupEnabled: !isGroup || groupData?.isBotOn === true,
				fromMe: msg.key.fromMe, sendMessage: sendMessageWTyping,
			}).catch(() => {});
		}
		if (!isCmd && type === "stickerMessage") {
			const digest = m.stickerMessage?.fileSha256;
			if (isGroup && isOwner && groupData?.isBotOn === true && digest instanceof Uint8Array &&
				Buffer.from(digest).equals(createHash("sha256").update(await getTagSticker()).digest()) &&
				!ownerStickerCooldowns.get(from)) {
				ownerStickerCooldowns.set(from, true);
				await groupTagAll(sock, msg, from, [], { sendMessageWTyping });
			}
			return;
		}

		// Determine media type field for counting
		const mediaTypeField =
			type === "conversation" || type === "extendedTextMessage"
				? "texttotal"
				: type === "imageMessage"
					? "imagetotal"
					: type === "videoMessage"
						? "videototal"
						: type === "stickerMessage"
							? "stickertotal"
							: type === "documentMessage"
								? "pdftotal"
								: null;

		if (mediaTypeField) {
			let updatedDoc = null;
			try {
				[updatedDoc] = await Promise.all([
					member.findOneAndUpdate(
						{ _id: updateId },
						{ $inc: { totalmsg: 1, [mediaTypeField]: 1 }, $set: { username: updateName } },
						{ returnDocument: "after" },
					),
					createMembersData(updateId, updateName),
				]);
			} catch (e) {
				console.error("[member update error]", e.message);
			}

			if (isGroup) {
				setImmediate(async () => {
					try {
						const snapId = updateId;
						const updated = await group.findOneAndUpdate(
							{ _id: from, "members.id": updateId },
							{
								$inc: { "members.$.count": 1, [`members.$.${mediaTypeField}`]: 1 },
								$set: { "members.$.name": updateName, "members.$.lastMessageAt": new Date() },
							},
							{ returnDocument: "after" },
						);

						if (!updated) {
							const newMember = {
								id: updateId,
								name: updateName,
								count: 1,
								texttotal: 0,
								imagetotal: 0,
								videototal: 0,
								stickertotal: 0,
								pdftotal: 0,
								lastMessageAt: new Date(),
							};
							newMember[mediaTypeField] = 1;
							await group.updateOne({ _id: from }, { $push: { members: newMember } });
						} else {
							// Check rank-up using per-group count
							const memberEntry = updated.members?.find((m) => m.id === snapId);
							const grpCount = memberEntry?.count || 0;
							const rankUp = getRankUp(grpCount);
							if (rankUp) {
								const grpCheck = await group.findOne({ _id: from }, { projection: { isRankNotifOn: 1 } });
								if (grpCheck?.isRankNotifOn) {
									const text = rankUp.congrats
										? `🎉 @${snapId.split("@")[0]} completed *${grpCount.toLocaleString()}* messages in this group! 💎`
										: `🎉 *Rank Up!*\n${rankUp.emoji} *${rankUp.name}*\n@${snapId.split("@")[0]} just hit *${grpCount.toLocaleString()}* messages in this group! 🚀`;
									await sendMessageWTyping(from, { text, mentions: [snapId] });
								}
							}
						}
						await group.updateOne({ _id: from }, { $inc: { totalMsgCount: 1 } });
					} catch (e) {
						console.error("[group member update error]", e.message);
					}
				});
			}
		}

		// Log text messages to chat history for summarization.
		// Skip commands, direct Alpha triggers and the bot's own messages.
		const isAlphaTrigger = body.trim().split(" ")[0].toLowerCase() === "alpha";
		if (
			isGroup &&
			body &&
			!isCmd &&
			!isAlphaTrigger &&
			!msg.key.fromMe &&
			(type === "conversation" || type === "extendedTextMessage")
		) {
			setImmediate(async () => {
				try {
					let replyTo = null;
					const ctx = msg.message?.extendedTextMessage?.contextInfo;
					if (ctx?.quotedMessage) {
						const qText =
							ctx.quotedMessage.conversation || ctx.quotedMessage.extendedTextMessage?.text || "";
						const qSender = ctx.participant || "";
						let qName = "";
						if (qSender) {
							const qMember = await getMemberData(qSender).catch(() => null);
							qName = qMember?.username || "";
						}
						replyTo = { sender: qSender, senderName: qName, text: qText };
					}
					let mentions = [];
					const mentionedJids = ctx?.mentionedJid || [];
					if (mentionedJids.length > 0) {
						mentions = await Promise.all(
							mentionedJids.map(async (jid) => {
								const memberData = await getMemberData(jid).catch(() => null);
								return { jid, name: memberData?.username || jid.split("@")[0] };
							}),
						);
					}
					await saveChatMessage(from, senderJid, updateName || msg.pushName || "", body, replyTo, mentions);
				} catch (e) {
					console.error("[chatLogger error]", e.message);
				}
			});
		}

		if (isGroup && type == "imageMessage" && groupData?.isAutoStickerOn) {
			if (msg.message.imageMessage.caption == "") {
				commandsPublic["sticker"](sock, msg, from, args, {
					senderJid,
					type,
					content,
					isGroup,
					sendMessageWTyping,
					evv,
				});
			}
		}

		// Owner-only natural language commands. Only exact, allowlisted and reversible/read-only
		// intentions are eligible; ordinary members continue through the normal assistant path.
		if (!isCmd && isGroup && isNaturalCommandOwner && (type === "conversation" || type === "extendedTextMessage")) {
			const intent = detectOwnerIntent(body);
			if (intent) {
				if (!consumeOwnerIntentCooldown(resolvedSenderNumber, intent.command)) {
					await sendMessageWTyping(from, { text: "⏳ That owner action is cooling down. Please wait before repeating it." }, { quoted: msg });
					return;
				}
				const handler = commandsAdmins[intent.command] || commandsMembers[intent.command] || commandsPublic[intent.command] || commandsOwners[intent.command];
				if (handler) {
					console.log("[OWNER_INTENT] Authorized intent dispatched.");
					await handler(sock, msg, from, intent.args, {
						prefix, type, content, evv: intent.args.join(" "), command: intent.command,
						isGroup, senderJid, groupMetadata, groupAdmins, isGroupAdmin, isBotAdmin,
						botNumber, botJids, sendMessageWTyping, notifyOwner, updateName, updateId,
						isOwner: true, startTime, extendedMessageOriginal,
					});
					return;
				}
			}
		}

		//--------------------------------------------CHAT-BOT-FEATURE------------------------------------------------//
		const isChatBotOn = groupData ? groupData.isChatBotOn : false;
		const alphaContext =
			m.extendedTextMessage?.contextInfo ||
			m.imageMessage?.contextInfo ||
			m.videoMessage?.contextInfo ||
			m.documentMessage?.contextInfo ||
			m.audioMessage?.contextInfo ||
			{};
		const alphaMentioned = Array.isArray(alphaContext.mentionedJid)
			? alphaContext.mentionedJid
			: alphaContext.mentionedJid
				? [alphaContext.mentionedJid]
				: [];
		const botWasMentioned = alphaMentioned.some((jid) => isSameGroupUser(groupMetadata, jid, botJids));
		if (isGroup && isChatBotOn && !isCmd && botWasMentioned) {
			const settings = normalizeAlphaSettings(groupData);
			if (!canUseAlphaMention({
				settings,
				senderJid,
				isAdmin: isGroupAdmin,
				isOwner,
				matches: (left, right) => isSameGroupUser(groupMetadata, left, right),
			})) return;
			const cooldownKey = `${from}:${senderJid}`;
			const now = Date.now();
			if (settings.alphaMode === "off" || isAlphaQuiet(settings) || (tagStickerCooldowns.get(cooldownKey) || 0) > now) return;
			tagStickerCooldowns.set(cooldownKey, now + ALPHA_MENTION_COOLDOWN_MS);
			const cleanMentionText = stripBotMention(body, alphaMentioned);
			if (settings.alphaMode === "sticker" || (settings.alphaMode === "mixed" && !cleanMentionText)) {
				if (settings.alphaStickerOn) {
					try {
						await sendMessageWTyping(from, { sticker: await getTagSticker() }, { quoted: msg });
					} catch (error) {
						console.error("Failed to send Alpha tag sticker:", error.message);
					}
				}
				return;
			}
			try {
				const smartIntent = detectSmartIntent(cleanMentionText, { isGroup: true });
				if (smartIntent) {
					const handled = await runSmartIntent({
						intent: smartIntent, sock, msg, from,
						info: {
							prefix, type, content, isGroup, senderJid, groupMetadata, groupAdmins,
							isGroupAdmin, isBotAdmin, botNumber, botJids, sendMessageWTyping,
							updateName: updateName || senderData?.username, updateId, isOwner,
							extendedMessageOriginal: alphaContext,
						},
					});
					if (handled) return;
				}
				const pollText = cleanMentionText.replace(/^create\s+(?:a\s+)?poll\s*/i, "");
				if (/^create\s+(?:a\s+)?poll\b/i.test(cleanMentionText)) {
					const [question, ...options] = pollText.split("|").map((part) => part.trim()).filter(Boolean);
					if (question && options.length >= 2) {
						await sendMessageWTyping(from, { poll: { name: question.slice(0, 180), values: options.slice(0, 12).map((value) => value.slice(0, 100)), selectableCount: 1 } }, { quoted: msg });
						return;
					}
				}
				const reminderMatch = cleanMentionText.match(
					/^remind(?:\s+us)?(?:\s+(?:in|at))?\s+(\d+[mhdw]|\d{1,2}(?::\d{2})?(?:am|pm)|\d{1,2}:\d{2})\s+(?:to\s+)?(.+)$/i,
				);
				if (reminderMatch && commandsPublic.remind) {
					const reminderArgs = [reminderMatch[1], ...reminderMatch[2].trim().split(/\s+/)];
					await commandsPublic.remind(sock, msg, from, reminderArgs, {
						sendMessageWTyping,
						senderJid,
						isGroup,
						command: "remind",
						evv: reminderArgs.join(" "),
					});
					return;
				}
				// Check the persistent quota before media understanding. This prevents a
				// member who is already at the daily limit from consuming a Gemini
				// image/audio/document analysis call before the Alpha command rejects them.
				const alphaUsage = await getAlphaGroupAiUsage({
					groupJid: from,
					senderJid,
					groupMetadata,
					isOwner,
					candidates: [msg?.key?.participantPn, msg?.key?.participantAlt],
					limit: settings.alphaDailyQuota,
				});
				if (!alphaUsage.allowed) {
					await sendMessageWTyping(from, {
						text: `⚡Alpha⚡ daily AI limit reached (*${alphaUsage.used}/${alphaUsage.limit}*). Use *${prefix}alphaquota* to check usage.`,
					}, { quoted: msg });
					return;
				}
				const alphaPrompt = await buildAlphaPrompt({ sock, msg, body, mentionedJids: alphaMentioned, settings });
				const alphaCommand = /^summari[sz]e\b/i.test(cleanMentionText) ? "gemini" : "alpha";
				await commandsPublic["alpha"](sock, msg, from, alphaPrompt.split(/\s+/), {
					sendMessageWTyping,
					command: alphaCommand,
					updateName: updateName || senderData?.username,
					updateId,
					senderJid,
					groupMetadata,
					groupAdmins,
					isGroup,
					evv: alphaPrompt,
					isOwner,
					extendedMessageOriginal: alphaContext,
				});
			} catch (error) {
				console.error("Alpha mention failed:", error.message);
				notifyAlphaOwnerFailure({
					sock,
					scope: "group-mention",
					error,
					groupName: groupMetadata?.subject || groupData?.grpName || "",
					senderName: updateName || senderData?.username || "",
				});
				await sendMessageWTyping(from, { text: alphaPublicFailureMessage() }, { quoted: msg });
			}
			return;
		}
		if (isGroup && isChatBotOn && (type == "conversation" || type == "extendedTextMessage")) {
			let isTaggedBot = false;
			let tagMessage = null;
			if (type == "extendedTextMessage") {
				let tagMessageSenderJID = msg.message?.extendedTextMessage?.contextInfo?.participant;
				isTaggedBot = isSameGroupUser(groupMetadata, tagMessageSenderJID, botJids);
				tagMessage = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
			}
			const quotedText =
				tagMessage?.conversation ||
				tagMessage?.extendedTextMessage?.text ||
				"";
			const assistantName = getMediaRuntimeConfig().alphaName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const isAlphaReply = isTaggedBot && new RegExp(
				`^(?:(?:⚡\\s*)?${assistantName}(?:⚡)?\\b|_\\*alpha:\\*_?)`,
				"i",
			).test(quotedText.trim());
			if (body.split(" ")[0].toLowerCase() == "alpha" || isAlphaReply) {
				const settings = normalizeAlphaSettings(groupData);
				if (!canUseAlphaMention({
					settings,
					senderJid,
					isAdmin: isGroupAdmin,
					isOwner,
					matches: (left, right) => isSameGroupUser(groupMetadata, left, right),
				})) return;
				commandsPublic["alpha"](sock, msg, from, args, {
					sendMessageWTyping,
					command,
					updateName:
						updateName == "" || updateName == null || updateName == undefined
							? senderData?.username
							: updateName,
					updateId,
					senderJid,
					groupMetadata,
					groupAdmins,
					isGroup,
					evv,
					isOwner,
				});
				notifyOwner(
					sock,
					`🤖 <b>Command Used</b>\n` +
						`━━━━━━━━━━━━━━\n` +
						`📌 <b>Command:</b> <code>chat</code>\n` +
						`👤 <b>User:</b> ${escapeHtml(msg.pushName)}\n` +
						`📱 <b>ID:</b> <code>${escapeHtml(senderJid)}</code>\n` +
						`💬 <b>In:</b> ${escapeHtml(groupMetadata.subject)}`,
					msg,
				);
			}
		}
		if (!isCmd && !isAlphaTrigger && isGroup && (type === "conversation" || type === "extendedTextMessage")) {
			try {
				const automationResult = await handleAdvancedAutomation({
					msg,
					groupJid: from,
					senderJid,
					senderName: updateName || senderData?.username,
					body,
					isGroup,
					isCommand: isCmd,
					isFromBot: Boolean(msg.key.fromMe),
					sendMessageWTyping,
				});
				if (automationResult.handled) return;
			} catch (error) {
				console.error("[advanced automation error]", error.message);
			}
		}
		//---------------------------------------------------NO-CMD----------------------------------------------------//
		if (!isCmd && !isGroup && (type === "conversation" || type === "extendedTextMessage") && String(process.env.SMART_DM_INTENTS || "true").toLowerCase() !== "false") {
			const smartIntent = detectSmartIntent(body, { isGroup: false });
			if (smartIntent && await checkRateLimit(senderJid, `intent:${smartIntent.command}`, 3)) {
				try {
					const handled = await runSmartIntent({
						intent: smartIntent, sock, msg, from,
						info: { prefix, type, content, isGroup, senderJid, sendMessageWTyping, updateName, updateId, isOwner, extendedMessageOriginal },
					});
					if (handled) return;
				} catch (error) {
					console.error("Smart DM intent failed:", error.message);
					notifyAlphaOwnerFailure({
						sock,
						scope: "smart-dm-intent",
						error,
						senderName: updateName || senderData?.username || "",
					});
					await sendMessageWTyping(from, { text: alphaPublicFailureMessage() }, { quoted: msg });
					return;
				}
			}
		}
		if (!isCmd) return;
        const chain = parseCommandChain(body, prefix, 6);
        if (chain.truncated) return sendMessageWTyping(from, {
            text: `Use at most 6 commands per message. Separate them like ${prefix}ping, ${prefix}help. Nothing in this batch was executed.`,
        }, { quoted: msg });
        const originalMessage = msg;
        const originalGroupData = groupData;
        const originalGroupMetadata = groupMetadata;
        const dispatchSegment = async (segment, index = 0) => {
            const { command, args, evv } = segment;
            if (command.length > 64) return;
            const parsedCommand = segment;
            const msg = chain.commands.length > 1 ? messageForCommandSegment(originalMessage, segment, type) : originalMessage;
            const extendedMessageOriginal = type === "extendedTextMessage" ? msg.message.extendedTextMessage.contextInfo : null;
            const content = JSON.stringify(msg.message, (_key, value) => typeof value === "bigint" ? String(value) : value);
            // Each segment re-enters the normal authorization path. Refresh mutable
            // settings/roles between commands, since an earlier segment may change them.
            const groupData = isGroup && chain.commands.length > 1 ? await getGroupData(from) : originalGroupData;
            let groupMetadata = originalGroupMetadata;
            if (isGroup && chain.commands.length > 1) {
                groupMetadata = boundedGroupMetadata(await sock.groupMetadata(from), from);
            }
            const groupAdmins = isGroup ? getGroupAdmins(groupMetadata.participants) : [];
            const isGroupAdmin = isGroup ? isJidGroupAdmin(groupMetadata, senderIdentityJids) : false;
            const botJids = isGroup ? await getBotIdentityJids(sock, groupMetadata, botNumber) : [];
            const isBotAdmin = isGroup ? isJidGroupAdmin(groupMetadata, botJids) : false;
		//-------------------------------------------------------------------------------------------------------------//
		// Keep command bursts from turning into high-volume automated sends.
		// Owners are exempt so recovery/admin commands remain available.
		if (!isOwner) {
			const allowed = await checkRateLimit(senderJid, command, 3);
			if (!allowed) {
				console.log("[DEFENSE] Command quota reached.");
                if (chain.commands.length > 1) await sendMessageWTyping(from, { text: `⏳ Skipped ${prefix}${command}: command cooldown reached.` }, { quoted: originalMessage });
				return;
			}
		}
		sock.readMessages([msg.key]).catch(() => {});

		const msgInfoObj = {
            multiCommandChild: true,
            multiCommandIndex: index,
            multiCommandCount: chain.commands.length,
			prefix,
			type,
			content,
			evv,
			inputText: parsedCommand?.inputText,
			command,
			isGroup,
			senderJid,
			groupMetadata,
			groupAdmins,
			isGroupAdmin,
			botNumber,
			botJids,
			isBotAdmin,
			sendMessageWTyping,
			notifyOwner,
			updateName,
			updateId,
			isOwner,
			startTime,
			extendedMessageOriginal,
		};
		console.log("[COMMAND] Accepted authorized command dispatch.");
		if (command != "") {
			const botData = await getBotData();
			const globallyDisabled = botData?.disabledGlobally || [];
			if (globallyDisabled.includes(command)) {
				return sendMessageWTyping(from, { text: `🚫 This command is globally disabled.` }, { quoted: msg });
			}
		}
		if (isGroup) {
			let resBotOn = groupData ? await groupData.isBotOn : false;
			if (resBotOn == false && !(command.startsWith("group") || command.startsWith("dev"))) {
				return sendMessageWTyping(from, {
					text:
						(process.env.ALPHA_EXTENSION_ID ? "Alpha is OFF in this group. Ask a group admin to use " + prefix + "groupalpha on.\nHelp: " : "By default, Alpha is OFF in this group. Ask the creator to activate it.\nHelp: ") +
						prefix +
						"dev",
				});
			}
			const blockCommandsInDB = Array.isArray(groupData?.cmdBlocked) ? groupData.cmdBlocked : [];
			if (command != "") {
				if (blockCommandsInDB.includes(command)) {
					return sendMessageWTyping(from, { text: `Command blocked for this group.` }, { quoted: msg });
				}
			}
		}
		// Track command usage for admin dashboard
		const { pushActivity, cmdUsage } = await import("../notify/adminEvents.js");
		if (commandsPublic[command] || commandsMembers[command] || commandsAdmins[command] || commandsOwners[command]) {
			cmdUsage.set(command, (cmdUsage.get(command) || 0) + 1);
			pushActivity("command_used", {
				cmd: command,
				from: senderJid,
				name: msg.pushName || senderJid.split("@")[0],
				group: isGroup ? groupMetadata?.subject || "Group" : "DM",
			});
		}
		if (commandsPublic[command]) {
			const t0 = Date.now();
			const result = await commandsPublic[command](sock, msg, from, args, msgInfoObj);
			const t1 = Date.now();
			console.log(`[PROFILE] Command '${command}' (public) took ${t1 - t0}ms`);
			return result;
		} else if (commandsMembers[command]) {
			const t0 = Date.now();
			let result;
			if (isGroup || msg.key.fromMe) {
				result = await commandsMembers[command](sock, msg, from, args, msgInfoObj);
			} else {
				result = await sendMessageWTyping(
					from,
					{ text: "```❎ This command is only applicable in Groups!```" },
					{ quoted: msg },
				);
			}
			const t1 = Date.now();
			console.log(`[PROFILE] Command '${command}' (members) took ${t1 - t0}ms`);
			return result;
		} else if (commandsAdmins[command]) {
			const t0 = Date.now();
			let result;
			if (!isGroup) {
				result = await sendMessageWTyping(
					from,
					{ text: "```❎ This command is only applicable in Groups!```" },
					{ quoted: msg },
				);
			} else if (isGroupAdmin || moderatos.includes(senderNumber) || isOwner || (await getSafeSettings(from)).helperMembers?.some((jid) => isSameGroupUser(groupMetadata, senderJid, jid))) {
				result = await commandsAdmins[command](sock, msg, from, args, msgInfoObj);
			} else {
				result = await sendMessageWTyping(
					from,
					{ text: "🛡️ Only group admins can use this command." },
					{ quoted: msg },
				);
			}
			const t1 = Date.now();
			console.log(`[PROFILE] Command '${command}' (admins) took ${t1 - t0}ms`);
			return result;
		} else if (commandsOwners[command]) {
			const t0 = Date.now();
			let result;
			if (moderatos.includes(senderNumber) || isOwner) {
				result = await commandsOwners[command](sock, msg, from, args, msgInfoObj);
			} else {
				result = await sendMessageWTyping(
					from,
					{ text: "🛡️ Only the bot creator or a configured moderator can use this command." },
					{ quoted: msg },
				);
			}
			const t1 = Date.now();
			console.log(`[PROFILE] Command '${command}' (owners) took ${t1 - t0}ms`);
			return result;
		} else {
			const allCmds = [
				...Object.keys(commandsPublic),
				...Object.keys(commandsMembers),
				...Object.keys(commandsAdmins),
				...Object.keys(commandsOwners),
			];
			const lev = (a, b) => {
				const dp = Array.from({ length: a.length + 1 }, (_, i) =>
					Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
				);
				for (let i = 1; i <= a.length; i++)
					for (let j = 1; j <= b.length; j++)
						dp[i][j] =
							a[i - 1] === b[j - 1]
								? dp[i - 1][j - 1]
								: 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
				return dp[a.length][b.length];
			};
			let best = null,
				bestDist = Infinity;
			for (const c of allCmds) {
				const d = lev(command, c);
				if (d < bestDist) {
					bestDist = d;
					best = c;
				}
			}
			const threshold = Math.max(2, Math.floor(command.length / 2));
			if (best && bestDist <= threshold) {
				return sendMessageWTyping(
					from,
					{ text: `Did you mean *${prefix}${best}*?` },
					{ quoted: msg },
				);
			}
			return sendMessageWTyping(
				from,
				{ text: "```" + msg.pushName + " !!Use " + prefix + "help ```" },
				{ quoted: msg },
			);
		}
        };
        if (chain.commands.length === 1) return await dispatchSegment(chain.commands[0]);
        return await runCommandSegments(chain.commands, dispatchSegment, async (segment) => {
            console.warn("[COMMAND] Batch segment failed; payload suppressed.");
            await sendMessageWTyping(from, { text: `❌ ${prefix}${segment.command} could not finish. Later commands will still be attempted. Check the result before retrying any action.` }, { quoted: originalMessage });
        });

	} catch {
        // No automatic error reply: malformed bursts must not amplify outbound traffic.
        console.warn("[DEFENSE] Message handler failed; payload suppressed.");
	}
};
export default getCommand;

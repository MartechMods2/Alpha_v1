import { createExtensionRouter } from "./extensions.js";
import { extensions } from "../extensions/service.js";
import { botHealth } from "../utils/botHealth.js";
import { defenseHealth } from "../utils/defenseHealth.js";
import { Router } from "express";
import { group } from "../db/groupData.js";
import { member } from "../db/members.js";
import { bot, getBotData } from "../db/botData.js";
import { cmdToText, commandLoadErrors } from "../utils/commandLoader.js";
import mdClient from "../db/client.js";
import passport from "passport";
import { normalizeJID } from "../utils/lid.js";
import messageQueue from "../queue/messageQueue.js";
import { pushActivity, getLogs, getActivity, cmdUsage } from "../notify/adminEvents.js";
import { getCookieStatus, saveCookies } from "../functions/cookieManager.js";
import {
	checkFfmpegHealth,
	getMediaRuntimeStatus,
	retryMediaJob,
	setMediaRuntimeConfig,
} from "../utils/mediaJobs.js";
import { getFfmpegPath } from "../utils/mediaStudio.js";
import {
	addMemeTemplate,
	deleteMemeTemplate,
	getMediaCollectionStats,
	listMemeTemplates,
	stickerVault,
} from "../db/mediaData.js";
import { getGroupTools, groupTools } from "../db/groupTools.js";
import { safePackItems, safePackSettings, listQueueFailures, getSafeSettings, updateSafeSettings } from "../db/safePackData.js";
import { getAiRuntimeStatus } from "../utils/safeAi.js";
import { getBackupStatus } from "../utils/backupManager.js";
import { objectStorageConfigured } from "../utils/objectStorage.js";
import { safeModerationRuntimeStatus } from "../utils/safeModeration.js";
import { webhookConfigured } from "../utils/signedWebhooks.js";
import { createPairingInvite, consumePairingInvite, pairingInviteStats } from "../utils/pairingInvites.js";
import { normalizeLookupNumber } from "../utils/phoneNumber.js";
import { createAdminWebsocketTicket } from "../utils/adminWebsocket.js";
import { integrationApiConfigured } from "../utils/integrationApi.js";

import { readFile } from "node:fs/promises";
import { buildCommandGuide, GAME_GUIDE } from "../utils/commandGuide.js";
import { runCommandLab, OFFLINE_COMMANDS } from "../utils/commandLab.js";

const router = Router();
const guideSourceCache = new Map();
async function getGuide() {
  const [commands, botData] = await Promise.all([cmdToText(), getBotData()]);
  const paths = [...new Set(Object.values(commands).flat().map(entry => entry.source).filter(Boolean))];
  await Promise.all(paths.map(async path => {
    if (!guideSourceCache.has(path)) guideSourceCache.set(path, await readFile(new URL(`../${path}`, import.meta.url), "utf8").catch(() => ""));
  }));
  const prefix = process.env.PREFIX || "$";
  return { prefix, commands: buildCommandGuide({ commands, prefix, disabled: botData?.disabledGlobally || [], sourceText: Object.fromEntries(guideSourceCache) }),
    games: GAME_GUIDE.map(line => line.replace(/\b(td|game|answer) (?=[a-z<])/g, `${prefix}$1 `)),
    offlineCommands: OFFLINE_COMMANDS, loadErrors: commandLoadErrors.map(({ file }) => ({ file })), };
}

let lastSafeBroadcastAt = 0;

// ── Auth middleware ────────────────────────────────────────────────────────────
function requireAdmin(req, res, next) {
	if (req.session && req.session.isAdmin) return next();
	if (req.path.startsWith("/api/")) return res.status(401).json({ error: "Unauthorized" });
	return res.redirect("/admin/login");
}

router.use(createExtensionRouter({manager:extensions,requireAdmin,
  normalizePhone:value=>typeof value==="string" ? normalizeLookupNumber(value)?.number : null,
  primaryPhone:req=>String(req.app.locals.sock?.authState?.creds?.me?.id || req.app.locals.sock?.user?.id || process.env.BOT_NUMBER || "").replace(/:\d+@/,"@").split("@")[0].replace(/\D/g,"") }));

// ── Public bot status (no auth — used by index.ejs to poll connection state) ──
router.get("/api/status", (req, res) => {
	const sock = req.app.locals.sock;
	res.json({
		connected: !!(sock?.alphaConnected),
		registered: !!(sock?.authState?.creds?.registered),
	});
});

// Minimal probes for hosts and uptime monitors. They never expose credentials.
router.get("/healthz", (req, res) => {
  const health = botHealth(defenseHealth(), Boolean(req.app.locals.sock?.alphaConnected));
  res.set("Cache-Control", "no-store");
  res.status(health.status === "draining" ? 503 : 200).json(health);
});
router.get("/api/admin/defense-health", requireAdmin, (_req, res) => res.json(defenseHealth()));
router.get("/readyz", async (req, res) => {
	res.set("Cache-Control", "no-store");
	try {
		await mdClient.db("admin").command({ ping: 1 }, { timeoutMS: 3000 });
		const connected = Boolean(req.app.locals.sock?.alphaConnected);
		return res.status(connected ? 200 : 503).json({ status: connected ? "ready" : "degraded", database: "ready", whatsapp: connected ? "connected" : "disconnected" });
	} catch (_) {
		return res.status(503).json({ status: "not-ready", database: "unavailable", whatsapp: "unknown" });
	}
});

router.post("/api/admin/ws-ticket", requireAdmin, (_req, res) => res.json({ ok: true, ...createAdminWebsocketTicket() }));

// ── One-time public pairing endpoint ─────────────────────────────────────────
// A customer needs an expiring invitation generated by an authenticated admin.
router.post("/api/pair", async (req, res) => {
	const { phoneNumber, invite } = req.body;
	if (!phoneNumber) return res.status(400).json({ error: "Phone number required." });

	const sock = req.app.locals.sock;
	if (!sock) return res.status(503).json({ error: "Bot is not ready yet. Try again in a moment." });

	if (sock.authState?.creds?.registered) {
		return res.status(400).json({ error: "Bot is already logged in. Use the admin panel to manage the connection." });
	}

	try {
		const normalized = normalizeLookupNumber(phoneNumber);
		if (!normalized) return res.status(400).json({ error: "Invalid phone number. Nigerian local numbers and international +country-code formats are supported." });
		if (!consumePairingInvite(invite)) return res.status(403).json({ error: "This pairing invitation is missing, expired or already used. Ask Martech for a new link." });
		const code = await sock.requestPairingCode(normalized.number);
		res.json({ ok: true, code });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

router.post("/api/admin/pair-invite", requireAdmin, (req, res) => {
	const sock = req.app.locals.sock;
	if (sock?.authState?.creds?.registered) return res.status(409).json({ error: "This deployment is already paired. Create a separate deployment for each customer." });
	const created = createPairingInvite();
	const origin = String(process.env.HOST_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
	res.json({ ok: true, url: `${origin}/?pair_invite=${encodeURIComponent(created.token)}`, expiresAt: created.expiresAt, ...pairingInviteStats() });
});

// ── JSON auth endpoints (used by React app) ────────────────────────────────────

router.get("/api/admin/me", (req, res) => {
	const googleAuthEnabled = !!req.app.locals.googleAuthEnabled;
	if (req.session?.isAdmin) return res.json({ authenticated: true, googleAuthEnabled });
	res.status(401).json({ authenticated: false, googleAuthEnabled });
});

router.post("/api/admin/login", (req, res) => {
	const { password } = req.body;
	if (password === process.env.ADMIN_PASSWORD) {
		req.session.isAdmin = true;
		return res.json({ ok: true });
	}
	res.status(401).json({ error: "Incorrect password." });
});

router.post("/api/admin/logout", (req, res) => {
	req.session.destroy(() => res.json({ ok: true }));
});

// ── Legacy form login/logout (kept for QR page fallback) ─────────────────────

router.get("/admin/login", (req, res) => {
	// Serve React SPA — index.html is served by the static middleware in index.js
	// This GET is only reached when the static file isn't found; redirect to root.
	if (req.session?.isAdmin) return res.redirect("/admin");
	res.redirect("/admin/#/login");
});

router.post("/admin/login", (req, res) => {
	const { password } = req.body;
	if (password === process.env.ADMIN_PASSWORD) {
		req.session.isAdmin = true;
		return res.redirect("/admin");
	}
	res.render("login", { error: "Incorrect password." });
});

router.post("/admin/logout", (req, res) => {
	req.session.destroy(() => res.redirect("/admin/login"));
});

// ── Google OAuth (only when credentials are configured) ────────────────────────
if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
	router.get(
		"/auth/google",
		passport.authenticate("google", { scope: ["profile", "email"] })
	);

	router.get("/auth/google/callback",
		passport.authenticate("google", {
			failureRedirect: "/admin/#/login?error=google_failed",
			failureMessage: true,
		}),
		(req, res) => {
			const email = req.user?.emails?.[0]?.value || "";
			const allowed = (process.env.GOOGLE_ALLOWED_EMAILS || "").split(",").map(e => e.trim());
			if (!allowed.includes(email)) {
				req.logout(() => {});
				return res.status(401).send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>401 – Not Authorised</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{background:#080c14;color:#f1f5f9;font-family:system-ui,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center}
    .card{background:#0d1420;border:1px solid rgba(255,255,255,.07);border-radius:16px;padding:48px 40px;text-align:center;max-width:420px;width:90%}
    .code{font-size:72px;font-weight:700;color:#ef4444;line-height:1}
    h1{font-size:22px;margin:16px 0 8px}
    p{color:#94a3b8;font-size:14px;line-height:1.6}
    .email{background:#121c2c;border:1px solid rgba(239,68,68,.3);color:#ef4444;border-radius:8px;padding:8px 14px;display:inline-block;margin:14px 0;font-size:13px;word-break:break-all}
    a{display:inline-block;margin-top:24px;padding:10px 24px;background:#3b82f6;color:#fff;border-radius:8px;text-decoration:none;font-size:14px}
    a:hover{background:#2563eb}
  </style>
</head>
<body>
  <div class="card">
    <div class="code">401</div>
    <h1>Not Authorised</h1>
    <p>This Google account is not allowed to access the admin panel.</p>
    <div class="email">${email}</div>
    <p>Contact the bot owner to get access.</p>
    <a href="/auth/google">Try a different account</a>
  </div>
</body>
</html>`);
			}
			req.session.isAdmin = true;
			res.redirect("/admin/");
		}
	);
}

// ── API: Stats ─────────────────────────────────────────────────────────────────
router.get("/api/admin/stats", requireAdmin, async (req, res) => {
	try {
		const [groupCount, memberCount, botData] = await Promise.all([
			group.countDocuments(),
			member.countDocuments(),
			getBotData(),
		]);
		res.json({
			uptime: Math.floor(process.uptime()),
			groupCount,
			memberCount,
			botNumber: process.env.BOT_NUMBER?.split(",")[0] || "Unknown",
			disabledGlobally: botData?.disabledGlobally || [],
		});
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

// ── API: Analytics (new) ───────────────────────────────────────────────────────
router.get("/api/admin/analytics", requireAdmin, async (req, res) => {
	try {
		const [groups, members] = await Promise.all([
			group.find({}, { projection: { grpName: 1, totalMsgCount: 1, isBotOn: 1 } }).toArray(),
			member.find({}).toArray(),
		]);

		// Top 10 groups by messages
		const topGroups = [...groups]
			.sort((a, b) => (b.totalMsgCount || 0) - (a.totalMsgCount || 0))
			.slice(0, 10)
			.map(g => ({
				name: (g.grpName || g._id).slice(0, 22),
				messages: g.totalMsgCount || 0,
				active: g.isBotOn,
			}));

		// Top 10 members by total messages
		const topMembers = [...members]
			.sort((a, b) => (b.totalmsg || 0) - (a.totalmsg || 0))
			.slice(0, 10)
			.map(m => ({
				name: (m.username || m._id.split("@")[0]).slice(0, 22),
				messages: m.totalmsg || 0,
			}));

		// Message type aggregation
		const typeBreakdown = members.reduce(
			(acc, m) => {
				acc.text    += m.texttotal    || 0;
				acc.image   += m.imagetotal   || 0;
				acc.video   += m.videototal   || 0;
				acc.sticker += m.stickertotal || 0;
				acc.pdf     += m.pdftotal     || 0;
				return acc;
			},
			{ text: 0, image: 0, video: 0, sticker: 0, pdf: 0 }
		);

		const totalMessages  = Object.values(typeBreakdown).reduce((a, b) => a + b, 0);
		const activeGroups   = groups.filter(g => g.isBotOn).length;
		const blockedMembers = members.filter(m => m.isBlock).length;

		res.json({
			topGroups,
			topMembers,
			typeBreakdown,
			totalMessages,
			activeGroups,
			blockedMembers,
			totalGroups:  groups.length,
			totalMembers: members.length,
		});
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

// ── API: Bot Health (new) ──────────────────────────────────────────────────────
router.get("/api/admin/bot/health", requireAdmin, (req, res) => {
	try {
		const mem = process.memoryUsage();
		res.json({
			uptime:      Math.floor(process.uptime()),
			memory: {
				heapUsed:  mem.heapUsed,
				heapTotal: mem.heapTotal,
				rss:       mem.rss,
				external:  mem.external,
			},
			connected:   req.app.locals.sock?.alphaConnected === true,
			nodeVersion: process.version,
			pid:         process.pid,
			platform:    process.platform,
		});
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

// Read-only status for the safe feature pack. Secrets and message contents are
// intentionally excluded from this response.
router.get("/api/admin/safe-pack", requireAdmin, async (_req, res) => {
	try {
		const [configuredGroups, activeAutomations, failures, backup] = await Promise.all([
			safePackSettings.countDocuments(),
			safePackItems.aggregate([
				{ $match: { status: "active", type: { $in: ["scheduled-post", "scheduled-poll", "reminder", "recurring-event", "duty-rota"] } } },
				{ $group: { _id: "$type", count: { $sum: 1 } } },
			]).toArray(),
			listQueueFailures(20),
			getBackupStatus(),
		]);
		res.json({
			configuredGroups,
			automations: Object.fromEntries(activeAutomations.map((row) => [row._id, row.count])),
			ai: getAiRuntimeStatus(),
			backup,
			integrations: {
				objectStorage: objectStorageConfigured(),
				signedWebhook: webhookConfigured(),
				safeSendApi: integrationApiConfigured(),
				factCheck: Boolean(process.env.FACTCHECK_API_URL),
			},
			queue: messageQueue.getStats(),
			queueFailures: failures.map(({ _id, chatId, error, createdAt, status }) => ({ _id, chatId, error, createdAt, status })),
			moderation: safeModerationRuntimeStatus(),
		});
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

// ── API: Broadcast (new) ───────────────────────────────────────────────────────
router.post("/api/admin/broadcast", requireAdmin, async (req, res) => {
	const { message, targetJids } = req.body;
	if (!message || !message.trim()) return res.status(400).json({ error: "Message is required." });

	const sock = req.app.locals.sock;
	if (!sock) return res.status(503).json({ error: "Bot is not connected. Cannot send messages." });

	try {
		// Resolve target JIDs
		const jids = [...new Set(Array.isArray(targetJids) ? targetJids.filter((jid) => typeof jid === "string" && jid.endsWith("@g.us")) : [])];
		if (!jids.length) return res.status(400).json({ error: "Select at least one group explicitly." });
		if (jids.length > 3) return res.status(400).json({ error: "Account safety limit: maximum three selected groups per broadcast." });
		if (Date.now() - lastSafeBroadcastAt < 60 * 60_000) return res.status(429).json({ error: "Account safety cooldown: wait one hour between multi-group broadcasts." });
		lastSafeBroadcastAt = Date.now();

		let sent = 0, failed = 0;
		for (const jid of jids) {
			try {
				await messageQueue.enqueue(jid, () => sock.sendMessage(jid, { text: message.trim() }), 2);
				sent++;
			} catch (_) {
				failed++;
			}
		}

		pushActivity('broadcast_sent', { sent, failed, total: jids.length, preview: message.trim().slice(0, 60) });
		res.json({ ok: true, sent, failed, total: jids.length });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

// ── API: Reconnect — creates a fresh socket without restarting the process ────
// Use this after logout or clear-auth so the bot gets a new QR/pairing code.
router.post("/api/admin/reconnect", requireAdmin, async (req, res) => {
	try {
		const reconnect = req.app.locals.reconnect;
		if (!reconnect) return res.status(503).json({ error: "Reconnect function not available." });

		// Fire and don't await — startSock is async and the QR/connect events
		// will be broadcast via WebSocket once the new socket is ready.
		reconnect();

		res.json({ ok: true, message: "Reconnecting… watch the QR page for the new QR code or use the pairing code." });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

// ── API: Restart the Node process (full restart) ───────────────────────────────
// Only needed if reconnect alone isn't enough (e.g. memory issues).
// Spawns a new copy of this process then exits the current one.
router.post("/api/admin/restart", requireAdmin, (req, res) => {
	res.json({ ok: true, message: "Process restarting…" });
	setTimeout(async () => {
		const { spawn } = await import("child_process");
		const child = spawn(process.execPath, process.argv.slice(1), {
			cwd: process.cwd(), env: process.env, stdio: "inherit", detached: true,
		});
		child.unref();
		process.exit(0);
	}, 600);
});

// ── API: Logout bot from WhatsApp (new) ───────────────────────────────────────
router.post("/api/admin/logout-bot", requireAdmin, async (req, res) => {
	const sock = req.app.locals.sock;
	if (!sock) return res.status(503).json({ error: "Bot is not connected." });
	try {
		await sock.logout("Admin logout via dashboard");
		req.app.locals.sock = null;
		res.json({ ok: true, message: "Bot logged out of WhatsApp. Restart the bot to reconnect." });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

// ── API: Pairing code (admin dashboard - requires auth) ───────────────────────
router.post("/api/admin/request-pair", requireAdmin, async (req, res) => {
	const { phoneNumber } = req.body;
	if (!phoneNumber) return res.status(400).json({ error: "Phone number is required." });

	const sock = req.app.locals.sock;
	if (!sock) return res.status(503).json({ error: "Bot socket is not ready." });

	if (sock.authState?.creds?.registered) {
		return res.status(400).json({ error: "Bot is already logged in. Clear auth first, then restart the bot." });
	}

	try {
		// Strip everything except digits
		const normalized = normalizeLookupNumber(phoneNumber);
		if (!normalized) return res.status(400).json({ error: "Invalid phone number." });

		const code = await sock.requestPairingCode(normalized.number);
		res.json({ ok: true, code });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

// ── API: Clear auth database (new) ────────────────────────────────────────────
router.post("/api/admin/clear-auth", requireAdmin, async (req, res) => {
	try {
		const authCollection = mdClient.db("MyBotDataDB").collection("AuthState");
		const result = await authCollection.deleteMany({});
		res.json({ ok: true, deleted: result.deletedCount, message: "Auth cleared. Restart the bot to get a new QR code or pairing code." });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

router.get("/api/admin/command-guide", requireAdmin, async (_req, res) => {
  try { res.json(await getGuide()); }
  catch (error) { console.error("[COMMAND_GUIDE]", error.message); res.status(500).json({ error: "Command guide could not load. Try again." }); }
});
router.post("/api/admin/command-lab", requireAdmin, async (req, res) => {
  try {
    const data = await getGuide();
    res.json(await runCommandLab({ text: req.body?.text, context: req.body?.context, role: req.body?.role, prefix: data.prefix, guide: data.commands }));
  } catch (error) { res.status(400).json({ error: error.message }); }
});

// ── API: Commands ──────────────────────────────────────────────────────────────
router.get("/api/admin/commands", requireAdmin, async (req, res) => {
	try {
		const [cmds, botData] = await Promise.all([cmdToText(), getBotData()]);
		const disabled = botData?.disabledGlobally || [];
		const annotate = (list, type) =>
			list.map((c) => ({ ...c, type, disabledGlobally: c.cmd.some((k) => disabled.includes(k)) }));
		res.json({
			publicCommands: annotate(cmds.publicCommands, "public"),
			groupCommands:  annotate(cmds.groupCommands,  "group"),
			adminCommands:  annotate(cmds.adminCommands,  "admin"),
			ownerCommands:  annotate(cmds.ownerCommands,  "owner"),
		});
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

router.patch("/api/admin/commands/:cmd", requireAdmin, async (req, res) => {
	const { disabled, aliases = [] } = req.body;
	const primary = decodeURIComponent(req.params.cmd);
	const allKeys = [...new Set([primary, ...aliases])];
	try {
		if (disabled) {
			await bot.updateOne(
				{ _id: "bot" },
				{ $setOnInsert: { youtube_session: "" }, $addToSet: { disabledGlobally: { $each: allKeys } } },
				{ upsert: true }
			);
		} else {
			await bot.updateOne({ _id: "bot" }, { $pullAll: { disabledGlobally: allKeys } });
		}
		res.json({ ok: true });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

// ── API: Groups ────────────────────────────────────────────────────────────────
router.get("/api/admin/groups", requireAdmin, async (req, res) => {
	try {
		const groups = await group.find({}, { projection: { chatHistory: 0 } }).toArray();
		res.json(groups);
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

router.patch("/api/admin/groups/:jid", requireAdmin, async (req, res) => {
	const jid = decodeURIComponent(req.params.jid);
	const allowed = [
		"isBotOn",
		"isChatBotOn",
		"isImgOn",
		"is91Only",
		"isAutoStickerOn",
		"isRankNotifOn",
		"isWelcomeOn",
		"isGoodbyeOn",
		"isAntiLinkOn",
		"isAntiSpamOn",
		"isAntiStatusMentionOn",
		"cmdBlocked",
		"alphaMode",
		"alphaMemoryLimit",
		"alphaDailyQuota",
		"alphaImageOn",
		"alphaVoiceOn",
		"alphaDocOn",
		"alphaStickerOn",
		"alphaPersonality",
		"alphaResponseLength",
		"alphaQuietStart",
		"alphaQuietEnd",
		"alphaAccessMode",
		"alphaAllowedMembers",
		"alphaDeniedMembers",
	];
	const update = {};
	for (const key of allowed) {
		if (key in req.body) update[key] = req.body[key];
	}
	if (!Object.keys(update).length) return res.status(400).json({ error: "No valid fields" });
	try {
		await group.updateOne({ _id: jid }, { $set: update });
		res.json({ ok: true });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

router.get("/api/admin/groups/:jid/word-filter", requireAdmin, async (req, res) => {
	try {
		const settings = await getSafeSettings(req.params.jid);
		res.json({ phrases: settings.blockedPhrases, enabled: settings.wordFilterEnabled });
	} catch {
		res.status(500).json({ error: "Could not load the word filter." });
	}
});

router.patch("/api/admin/groups/:jid/word-filter", requireAdmin, async (req, res) => {
	const value = req.body?.text;
	if (typeof value !== "string" || value.length > 12_000) {
		return res.status(400).json({ error: "Enter at most 12,000 characters." });
	}
	const phrases = [...new Set(value.split(/[,\r\n]+/).map(term => term.trim().normalize("NFKC").toLowerCase()).filter(Boolean))];
	if (phrases.length > 200 || phrases.some(term => term.length > 100)) {
		return res.status(400).json({ error: "Use up to 200 entries, each at most 100 characters." });
	}
	try {
		const result = await group.findOne({ _id: req.params.jid }, { projection: { _id: 1 } });
		if (!result) return res.status(404).json({ error: "Group not found." });
		await updateSafeSettings(req.params.jid, { blockedPhrases: phrases, wordFilterEnabled: phrases.length > 0 });
		res.json({ phrases, enabled: phrases.length > 0 });
	} catch {
		res.status(500).json({ error: "Could not save the word filter." });
	}
});

router.get("/api/admin/groups/:jid/members", requireAdmin, async (req, res) => {
	const jid = decodeURIComponent(req.params.jid);
	try {
		const grp = await group.findOne({ _id: jid }, { projection: { members: 1 } });
		res.json(grp?.members || []);
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

router.get("/api/admin/groups/:jid/chat-history", requireAdmin, async (req, res) => {
	const jid = decodeURIComponent(req.params.jid);
	const hours = Math.min(Math.max(parseInt(req.query.hours || 24), 1), 24);
	try {
		const chatLogs = mdClient.db("MyBotDataDB").collection("ChatLogs");
		const since = new Date(Date.now() - hours * 60 * 60 * 1000);
		const messages = await chatLogs
			.find({ groupJid: jid, timestamp: { $gte: since } })
			.sort({ timestamp: 1 })
			.toArray();
		res.json(messages);
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

// ── API: Members ───────────────────────────────────────────────────────────────
router.get("/api/admin/members", requireAdmin, async (req, res) => {
	const { search = "", page = 1, limit = 50, sort = "totalmsg", order = "desc" } = req.query;
	const skip = (parseInt(page) - 1) * parseInt(limit);
	const query = search
		? { $or: [{ _id: { $regex: search, $options: "i" } }, { username: { $regex: search, $options: "i" } }] }
		: {};
	const allowedSort = ["totalmsg", "texttotal", "imagetotal", "videototal", "stickertotal", "pdftotal", "username"];
	const sortField = allowedSort.includes(sort) ? sort : "totalmsg";
	const sortDir = order === "asc" ? 1 : -1;
	try {
		const [members, total] = await Promise.all([
			member.find(query).sort({ [sortField]: sortDir }).skip(skip).limit(parseInt(limit)).toArray(),
			member.countDocuments(query),
		]);
		res.json({ members, total, page: parseInt(page), limit: parseInt(limit) });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

router.patch("/api/admin/members/:jid", requireAdmin, async (req, res) => {
	const jid = decodeURIComponent(req.params.jid);
	const { action } = req.body;
	try {
		if (action === "block") {
			await member.updateOne({ _id: jid }, { $set: { isBlock: true } });
			pushActivity('member_blocked', { jid });
		} else if (action === "unblock") {
			await member.updateOne({ _id: jid }, { $set: { isBlock: false } });
			pushActivity('member_unblocked', { jid });
		} else if (action === "resetWarnings") {
			await member.updateOne({ _id: jid }, { $set: { warning: [] } });
		} else if (action === "resetMsgCount") {
			await member.updateOne({ _id: jid }, {
				$set: { totalmsg: 0, texttotal: 0, imagetotal: 0, videototal: 0, stickertotal: 0, pdftotal: 0 },
			});
		} else {
			return res.status(400).json({ error: "Unknown action" });
		}
		res.json({ ok: true });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

// ── API: Logs ──────────────────────────────────────────────────────────────────
router.get("/api/admin/logs", requireAdmin, (req, res) => {
	const { limit = 200, level = "all", since = 0 } = req.query;
	res.json({ logs: getLogs(limit, level, since) });
});

// ── API: Activity feed ─────────────────────────────────────────────────────────
router.get("/api/admin/activity", requireAdmin, (_req, res) => {
	res.json({ activity: getActivity() });
});

// ── API: Command usage stats ───────────────────────────────────────────────────
router.get("/api/admin/command-stats", requireAdmin, (_req, res) => {
	res.json({ stats: Object.fromEntries(cmdUsage) });
});

// ── API: YT Cookies ────────────────────────────────────────────────────────────
router.get("/api/admin/yt-cookies", requireAdmin, async (req, res) => {
	try {
		const status = await getCookieStatus();
		res.json({
			configured: status.configured,
			valid: status.valid,
			count: status.count,
			source: status.source,
			reason: status.valid ? "" : status.reason,
		});
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

router.post("/api/admin/yt-cookies", requireAdmin, async (req, res) => {
	const { content } = req.body;
	if (typeof content !== "string") return res.status(400).json({ error: "content required" });
	try {
		await saveCookies(content);
		res.json({ ok: true });
	} catch (err) {
		res.status(err.code === "INVALID_COOKIE_FILE" ? 400 : 500).json({ error: err.message });
	}
});

// ── API: Media Studio operations, quotas, provider health and safe mode ───────
router.get("/api/admin/media-studio", requireAdmin, async (_req, res) => {
	try {
		const [ffmpeg, collections, botData] = await Promise.all([
			checkFfmpegHealth(getFfmpegPath()),
			getMediaCollectionStats(),
			getBotData(),
		]);
		if (botData?.mediaConfig) setMediaRuntimeConfig(botData.mediaConfig);
		res.json({ ...getMediaRuntimeStatus(), ffmpeg, collections });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

router.patch("/api/admin/media-studio", requireAdmin, async (req, res) => {
	try {
		const config = setMediaRuntimeConfig(req.body || {});
		await bot.updateOne({ _id: "bot" }, { $set: { mediaConfig: config } }, { upsert: true });
		pushActivity("media_settings_updated", { safeMode: config.safeMode, disabled: config.disabledFeatures.length });
		res.json({ ok: true, config });
	} catch (err) {
		res.status(400).json({ error: err.message });
	}
});

router.post("/api/admin/media-studio/jobs/:id/retry", requireAdmin, async (req, res) => {
	try {
		await retryMediaJob(req.params.id);
		res.json({ ok: true });
	} catch (err) {
		res.status(400).json({ error: err.message });
	}
});

router.get("/api/admin/media-studio/stickers", requireAdmin, async (req, res) => {
	try {
		const query = req.query.group ? { groupJid: String(req.query.group) } : {};
		const stickers = await stickerVault.find(query, { projection: { data: 0 } }).sort({ createdAt: -1 }).limit(200).toArray();
		res.json({ stickers });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

router.delete("/api/admin/media-studio/stickers/:id", requireAdmin, async (req, res) => {
	try {
		const result = await stickerVault.deleteOne({ _id: req.params.id });
		res.json({ ok: true, deleted: result.deletedCount });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

router.get("/api/admin/media-studio/templates", requireAdmin, async (_req, res) => {
	try {
		res.json({ templates: await listMemeTemplates() });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

router.post("/api/admin/media-studio/templates", requireAdmin, async (req, res) => {
	try {
		res.json({ ok: true, template: await addMemeTemplate(req.body || {}) });
	} catch (err) {
		res.status(400).json({ error: err.message });
	}
});

router.delete("/api/admin/media-studio/templates/:id", requireAdmin, async (req, res) => {
	try {
		const result = await deleteMemeTemplate(req.params.id);
		res.json({ ok: true, deleted: result.deletedCount });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

router.get("/api/admin/groups/:jid/export", requireAdmin, async (req, res) => {
	const jid = decodeURIComponent(req.params.jid);
	try {
		const [settings, tools] = await Promise.all([
			group.findOne({ _id: jid }, { projection: { chatHistory: 0, members: 0, memberWarnCount: 0, statusMentionWarnCount: 0, mutedMembers: 0 } }),
			getGroupTools(jid),
		]);
		if (!settings) return res.status(404).json({ error: "Group not found" });
		res.json({ version: 1, exportedAt: new Date().toISOString(), group: settings, tools: { events: tools.events || [], decisions: tools.decisions || [], bookmarks: tools.bookmarks || [] } });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

router.post("/api/admin/groups/:jid/import", requireAdmin, async (req, res) => {
	const jid = decodeURIComponent(req.params.jid);
	const allowedGroupFields = [
		"isChatBotOn", "isImgOn", "isAutoStickerOn", "isRankNotifOn", "isWelcomeOn", "isGoodbyeOn",
		"isAntiLinkOn", "isAntiSpamOn", "isAntiStatusMentionOn", "cmdBlocked", "alphaMode", "alphaMemoryLimit", "alphaDailyQuota",
		"alphaImageOn", "alphaVoiceOn", "alphaDocOn", "alphaStickerOn", "alphaPersonality", "alphaResponseLength",
		"alphaQuietStart", "alphaQuietEnd", "alphaAccessMode", "alphaAllowedMembers", "alphaDeniedMembers",
		"welcome", "goodbye", "rules", "allowedDomains",
	];
	try {
		const source = req.body?.group || {};
		const update = Object.fromEntries(allowedGroupFields.filter((key) => key in source).map((key) => [key, source[key]]));
		await group.updateOne({ _id: jid }, { $set: update });
		if (req.body?.tools) {
			await groupTools.updateOne({ _id: jid }, { $set: {
				events: Array.isArray(req.body.tools.events) ? req.body.tools.events.slice(-50) : [],
				decisions: Array.isArray(req.body.tools.decisions) ? req.body.tools.decisions.slice(-50) : [],
				bookmarks: Array.isArray(req.body.tools.bookmarks) ? req.body.tools.bookmarks.slice(-50) : [],
				updatedAt: new Date(),
			} }, { upsert: true });
		}
		res.json({ ok: true });
	} catch (err) {
		res.status(400).json({ error: err.message });
	}
});

// ── API: Direct message ────────────────────────────────────────────────────────
router.post("/api/admin/dm", requireAdmin, async (req, res) => {
	const { jid, message } = req.body;
	if (!jid || !message || !message.trim()) {
		return res.status(400).json({ error: "jid and message are required." });
	}
	const sock = req.app.locals.sock;
	if (!sock) return res.status(503).json({ error: "Bot is not connected." });
	try {
		const normalized = await normalizeJID(sock, jid.trim());
		await messageQueue.enqueue(normalized, () => sock.sendMessage(normalized, { text: message.trim() }), 0);
		pushActivity("dm_sent", { to: jid, preview: message.trim().slice(0, 60) });
		res.json({ ok: true });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

export default router;

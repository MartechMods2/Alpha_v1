import { messageReceipts } from "../utils/messageReceipts.js";
import { boundedGroupMetadata } from "../utils/groupMetadataDefense.js";
import { validateMessage } from "../utils/ingestionDefense.js";
import NodeCache from "node-cache";
import makeWASocket, { makeCacheableSignalKeyStore } from "baileys";
import { useMongoDBAuthState } from "./auth.js";
import { getMessage } from "../utils/messageStore.js";

const msgRetryCounterCache = new NodeCache();
import P from "pino";
import { getPollCreationMessage } from "../db/pollSessionData.js";
import { readCachedPollMessage } from "../utils/pollMessageStore.js";

const logger = P({ level: "silent" });

const messageCache = new NodeCache({
	stdTTL: 120, // Reduced to 2 minutes
	checkperiod: 30,
	maxKeys: 180,
	useClones: false,
});

let authStateCleanup = null;
let protocolVersion = [2, 3000, 1056491763];
let refreshProtocol = false;
let nextProtocolCheck = 0;

const socket = async () => {
	if (refreshProtocol && Date.now() >= nextProtocolCheck) {
		nextProtocolCheck = Date.now() + 5 * 60_000;
		try {
			const response = await fetch("https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts", {
				signal: AbortSignal.timeout(4000),
				redirect: "error",
			});
			if (!response.ok) throw new Error("Version source unavailable");
			const match = (await response.text()).match(/^const version = \[2,\s*3000,\s*(\d{1,10})\]/m);
			const revision = Number(match?.[1]);
			if (Number.isSafeInteger(revision) && revision > protocolVersion[2]) {
				protocolVersion = [2, 3000, revision];
				console.info("[CONNECTION] Applied newer WhatsApp handshake version.");
			}
		} catch {
			console.warn("[CONNECTION] Version check unavailable; retaining current handshake version.");
		}
	}

	// Cleanup previous auth state if exists (prevents memory leak on reconnect)
	if (authStateCleanup) {
		await authStateCleanup();
		authStateCleanup = null;
	}

	// Use custom MongoDB auth state instead of file-based auth
	const { state, saveCreds, cleanup } = await useMongoDBAuthState();
	authStateCleanup = cleanup;

	console.log("✅ Using MongoDB auth state");
	if (state.creds?.me) {
		console.log("✅ Stored authentication loaded");
	} else {
		console.log("⚠️ No existing credentials - QR scan required");
	}

	const socketStartTime = Date.now();

	const sock = makeWASocket({
		version: protocolVersion,
		msgRetryCounterCache,
        getMessage,
		logger,
		auth: {
			creds: state.creds,
			keys: makeCacheableSignalKeyStore(state.keys, logger),
		},

		generateHighQualityLinkPreview: false,

		getMessage,
		markOnlineOnConnect: true,
		syncFullHistory: false,
		shouldSyncHistoryMessage: () => false,

		connectTimeoutMs: 60000,
		defaultQueryTimeoutMs: 90000,
		keepAliveIntervalMs: 15000,

		browser: ["Ubuntu", "Chrome", "20.0.04"],
		emitOwnEvents: false, // IMPORTANT
		retryRequestDelayMs: 250,
		maxMsgRetryCount: 5,

		uploadTimeoutMs: 60000,

		// keep this minimal
		patchMessageBeforeSending: (msg) => msg,
	});

    const fetchGroupMetadata = sock.groupMetadata.bind(sock);
    sock.groupMetadata = async jid => boundedGroupMetadata(await fetchGroupMetadata(jid), jid);
	async function getMessage(key) {
		try {
			const pollMessage = readCachedPollMessage(key);
			if (pollMessage) return pollMessage;
			const cacheKey = `${key.remoteJid}:${key.id}`;
			if (messageCache.has(cacheKey)) {
				return messageCache.get(cacheKey);
			}
			return await getPollCreationMessage(key);
		} catch (error) {
			logger.error("Error in getMessage function:", error);
			return undefined;
		}
	}

	// Cache incoming messages for getMessage function with size limit
	sock.ev.on("message-receipt.update", (updates) => {
		try { messageReceipts.record(updates); }
		catch { logger.warn("Receipt update rejected."); }
	});

	sock.ev.on("messages.upsert", (m) => {
		try {
			for (const raw of (Array.isArray(m?.messages) ? m.messages.slice(0, 128) : [])) {
                const validated = validateMessage(raw);
                if (!validated.ok) continue;
                const msg = validated.message;
				if (msg.message) {
					const cacheKey = `${msg.key.remoteJid}:${msg.key.id}`;
					// Only cache if under limit to prevent memory overflow (must stay < maxKeys or .set() throws ECACHEFULL)
					if (messageCache.getStats().keys < 180) {
						messageCache.set(cacheKey, msg.message);
					}
				}
			}
		} catch (error) {
			logger.error("Error caching message:", error);
		}
	});

	// Enhanced session cleanup on errors
	let saveChain = Promise.resolve();
	sock.ev.on("creds.update", async () => {
		try {
			saveChain = saveChain.then(() => saveCreds());
            await saveChain;
			console.log("💾 Credentials saved to MongoDB");
		} catch (error) {
			console.error("[AUTH] Credential persistence failed.");
            process.emit("alpha:fatal", "auth-persistence");
		}
	});

	sock.flushAuth = async () => { await saveChain; await cleanup(); };

	// Clear interval and cleanup on socket close — only clear the module-level
	// ref if it's still ours, else a late close event from a stale socket would
	// wipe out the flush timer/buffer of the socket that already replaced it.
	sock.ws.on("close", async () => {
		if (authStateCleanup === cleanup) {
			await authStateCleanup().catch(() => process.emit("alpha:fatal", "auth-flush"));
			if (authStateCleanup === cleanup) authStateCleanup = null;
		} else {
			await cleanup().catch(() => process.emit("alpha:fatal", "auth-flush"));
		}
		messageCache.flushAll();
		console.log("🧹 Socket cleanup completed");
	});

	// Handle connection errors gracefully
	sock.ev.on("connection.update", (update) => {
		if (update.lastDisconnect?.error) {
			const error = update.lastDisconnect.error;
			if (error.output?.statusCode === 405) refreshProtocol = true;
			console.log("[CONNECTION] Transport error observed.");

			// Clear caches on connection issues
			if (String(error.message || "").includes("session") || String(error.message || "").includes("prekey")) {
				console.log("Clearing message caches due to session issues...");
				messageCache.flushAll();
			}
		}
	});

	// Add startup time to socket for other functions to use
	sock.ws?.on?.("error", () => console.warn("[CONNECTION] Socket error observed."));
	sock.startupTime = socketStartTime;

	return sock;
};

export default socket;

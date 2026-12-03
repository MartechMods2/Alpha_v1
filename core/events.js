import { messageQuarantine } from "../utils/ingestionQuarantine.js";
import { startIntegrationWatches } from "../utils/integrationWatches.js";
import { ingestionDefense, defenseConfig } from "../utils/ingestionDefense.js";
import { registerRuntimeCache } from "../utils/runtimeMaintenance.js";
import { rememberMessage } from "../utils/messageStore.js";
import getConnectionUpdate from "./connectionUpdate.js";
import getCommand from "./messages.js";
import getGroupEvent from "./groupEvent.js";
import getCallEvent from "./callEvents.js";
import {
  handleInteractivePollUpdate,
  handleInteractivePollMessage,
} from "../utils/pollManager.js";
import { handleOwnerMentionReaction } from "../utils/ownerMentionReaction.js";
import { handleAfkPresence } from "../utils/afkPresence.js";
import { restoreActiveTruthDareSessions } from "../utils/truthDareHost.js";
import { restoreActiveAutoGames } from "../utils/autoGameHost.js";
import { captureWithRetry } from "../utils/shareWithOwner.js";

const VERSION = "7.0.0-rc14";

let serviceId = 0;
const syncedGroups = new Map();

async function syncGroup(sock, msg) {
  const jid = msg?.key?.remoteJid;
  const model = global.db?.models?.Group || sock.store?.Group;

  if (
    typeof jid !== "string" ||
    !jid.endsWith("@g.us") ||
    !model ||
    (syncedGroups.get(jid) || 0) > Date.now()
  ) {
    return;
  }

  try {
    if (!(await model.findOne({ id: jid }))) {
      let name = "New WhatsApp Group";

      try {
        name = String((await sock.groupMetadata(jid))?.subject || name).slice(0, 256);
      } catch (error) {
        console.warn("[DEFENSE] Group metadata lookup failed:", error?.message || error);
      }

      await model.create({ id: jid, name, isBotOn: false, createdAt: new Date() });
    }

    while (syncedGroups.size >= 1000) {
      syncedGroups.delete(syncedGroups.keys().next().value);
    }

    syncedGroups.set(jid, Date.now() + 600000);
  } catch (error) {
    console.warn(
      "[DEFENSE] Group discovery failed; payload suppressed:",
      error?.message || error,
    );
  }
}

const events = async (sock, startSock, cache) => {
  await messageQuarantine.load();
  startIntegrationWatches(sock);

  const releaseCache = registerRuntimeCache(cache);

  let closed = false;
  let recovered = false;

  sock.ws?.on?.("close", () => {
    closed = true;
    releaseCache();
  });

  sock.ev.process(async (event) => {
    if (!event || typeof event !== "object") return;

    try {
      const connection = event["connection.update"];

      if (connection) {
        await getConnectionUpdate(startSock, connection);

        if (connection.connection === "open" && !recovered) {
          recovered = true;

          void Promise.allSettled([
            restoreActiveTruthDareSessions({ sock }),
            restoreActiveAutoGames({ sock }),
          ]).then((results) => {
            for (const result of results) {
              if (result.status === "rejected") {
                console.error(
                  "[STARTUP] Session recovery failed:",
                  result.reason?.message || result.reason,
                );
              }
            }
          });
        }
      }

      if (closed) return;

      // Content that was not decryptable on arrival is delivered here.
      const updates = event["messages.update"];
      if (Array.isArray(updates)) {
        for (const item of updates) {
          if (item?.key && item.update?.message) {
            rememberMessage({ key: item.key, message: item.update.message });
            void captureWithRetry(sock, {
              key: item.key,
              message: item.update.message,
              messageTimestamp: item.update.messageTimestamp,
            }).catch((error) => {
              console.error("[VIEWONCE] update capture threw:", error?.message || error);
            });
          }
        }
      }

      const tasks = [];
      const batch = defenseConfig().batch;
      const upsert = event["messages.upsert"];

      if (
        upsert &&
        Array.isArray(upsert.messages) &&
        ["notify", "append"].includes(upsert.type)
      ) {
        for (let i = 0; i < Math.min(upsert.messages.length, batch); i++) {
          const incoming = upsert.messages[i];

          if (!incoming || typeof incoming !== "object") continue;

          rememberMessage(incoming);

          // Silent in the source chat; failures are reported to the owner DM only.
          void captureWithRetry(sock, incoming).catch((error) => {
            console.error("[VIEWONCE] capture threw:", error?.message || error);
          });

          tasks.push(
            ingestionDefense.submit(incoming, async (msg) => {
              // getGroupEvent is NOT called here. It expects a group.update
              // payload, so passing a message stalls or rejects the callback
              // and getCommand never runs. Membership updates are handled
              // further down via event["group.update"].
              await syncGroup(sock, msg);

              const command = await getCommand(sock, msg, cache, VERSION);
              if (command) {
                command.message = msg;
                await command;
              }

              if (msg.message?.poll) {
                await handleInteractivePollMessage(sock, msg, cache, VERSION);
              }
              if (msg.pollUpdate) {
                await handleInteractivePollUpdate(sock, msg, cache, VERSION);
              }
              if (msg.message?.orderMessage) {
                await handleOwnerMentionReaction(sock, msg, cache, VERSION);
              }
              if (msg.message?.presence) {
                await handleAfkPresence(sock, msg, cache, VERSION);
              }
            }),
          );
        }

        await Promise.all(tasks);
      }

      const call = event["call.update"];
      if (call) {
        await getCallEvent(sock, call, cache, VERSION);
      }

      const groupUpdate = event["group.update"];
      if (groupUpdate) {
        await getGroupEvent(sock, groupUpdate, cache, VERSION);
      }
    } catch (error) {
      console.error("[EVENT] Uncaught error:", error?.message || error);
    }
  });
};

export default events;

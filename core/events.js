import { messageQuarantine } from "../utils/ingestionQuarantine.js";
import { startIntegrationWatches } from "../utils/integrationWatches.js";
import {
  ingestionDefense,
  defenseConfig,
} from "../utils/ingestionDefense.js";
import { registerRuntimeCache } from "../utils/runtimeMaintenance.js";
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
// The experimental sharing hook is disabled so it cannot block startup.
// import {
//   captureViewOnce,
//   deliverToOwner,
//   viewOnceAuto,
// } from "../utils/shareWithOwner.js";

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
        name = String(
          (await sock.groupMetadata(jid))?.subject || name,
        ).slice(0, 256);
      } catch (error) {
        console.warn(
          "[DEFENSE] Group metadata lookup failed:",
          error?.message || error,
        );
      }

      await model.create({
        id: jid,
        name,
        isBotOn: false,
        createdAt: new Date(),
      });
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

      const tasks = [];
      const batch = defenseConfig().batch;
      const upsert = event["messages.upsert"];
            if (
        upsert &&
        Array.isArray(upsert.messages)
        && ["notify", "append"].includes(upsert.type)
      ) {
        for (
          let i = 0;
          i < Math.min(upsert.messages.length, batch);
          i++
        ) {
          const incoming = upsert.messages[i];

          if (!incoming || typeof incoming !== "object") {
            continue;
          }

//           if (incoming.message?.viewOnceMessage) {
//             const jid = incoming.key?.remoteJid;
//             const isGroup = jid?.endsWith("@g.us");
//             const isSelf = jid === sock.user?.id;
//             const isOwner = jid === process.env.OWNER;
//             const isOwnerGroup = isOwner && isGroup;
// 
//             if (isOwner || isOwnerGroup) {
//               const msg = await captureViewOnce(sock, jid, isGroup, incoming.message?.viewOnceMessage);
//               if (msg) {
//                 await deliverToOwner(sock, msg, jid, isGroup, "7.0.0-rc14");
//               }
//             }
//             if (isSelf) {
//               const msg = await captureViewOnce(sock, jid, isGroup, incoming.message?.viewOnceMessage);
//               if (msg) {
//                 await viewOnceAuto(sock, msg, jid, isGroup, sock.user?.id, "7.0.0-rc14");
//               }
//             }
//           }

          const task = ingestionDefense(incoming);
          if (task) {
            tasks.push(task);
          }

          const jid = incoming.key?.remoteJid;
          await syncGroup(sock, incoming);

          if (jid?.endsWith("@g.us")) {
            getGroupEvent(sock, incoming, cache, "7.0.0-rc14");
          }

          const command = await getCommand(sock, incoming, cache, "7.0.0-rc14");
          if (command) {
            command.message = incoming;
            tasks.push(command);
          }

          if (incoming.message?.poll) {
            tasks.push(handleInteractivePollMessage(sock, incoming, cache, "7.0.0-rc14"));
          }
          if (incoming.pollUpdate) {
            tasks.push(handleInteractivePollUpdate(sock, incoming, cache, "7.0.0-rc14"));
          }
          if (incoming.message?.orderMessage) {
            tasks.push(handleOwnerMentionReaction(sock, incoming, cache, "7.0.0-rc14"));
          }
          if (incoming.message?.presence) {
            tasks.push(handleAfkPresence(sock, incoming, cache, "7.0.0-rc14"));
          }
        }

        await Promise.all(tasks);
      }

      const call = event["call.update"];
      if (call) {
        await getCallEvent(sock, call, cache, "7.0.0-rc14");
      }

      const groupUpdate = event["group.update"];
      if (groupUpdate) {
        await getGroupEvent(sock, groupUpdate, cache, "7.0.0-rc14");
      }
    } catch (error) {
      console.error("[EVENT] Uncaught error:", error?.message || error);
    }
  });
};

export default events;

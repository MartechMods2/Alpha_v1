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

  // Validate the JID before calling string methods on it.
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
        Array.isArray(upsert.messages) &&
        ["notify", "append"].includes(upsert.type)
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

          /*
           * Capture view-once media before the message enters the
           * defense queue. Download failures also produce an owner
           * notification through deliverToOwner().
           */
//           if (viewOnceAuto) {
//             let captured = null;
// 
//             try {
//               captured = await captureViewOnce(sock, incoming);
//             } catch (error) {
//               console.error(
//                 "[VIEW-ONCE] Capture boundary failed:",
//                 error?.message || error,
//               );
//             }
// 
//             if (captured) {
//               try {
//                 await deliverToOwner(sock, captured);
//               } catch (error) {
//                 // A delivery failure must not abort the remaining event batch.
//                 console.error(
//                   "[VIEW-ONCE] Delivery boundary failed:",
//                   error?.message || error,
//                 );
//               }
// 
//               continue;
//             }
//           }

          tasks.push(
            ingestionDefense.submit(incoming, async (msg) => {
              if (closed) return;

              if (await handleInteractivePollMessage(sock, msg)) {
                return;
              }

              if (upsert.type !== "notify") return;

              await syncGroup(sock, msg);

              await handleOwnerMentionReaction(sock, msg).catch(
                (error) => {
                  console.error(
                    "[OWNER-MENTION] Handler failed:",
                    error?.message || error,
                  );
                },
              );

              await handleAfkPresence(sock, msg).catch((error) => {
                console.error(
                  "[AFK] Presence handler failed:",
                  error?.message || error,
                );
              });

              await getCommand(sock, msg, cache);
            }),
          );
        }
      }

      const updates = event["messages.update"];

      if (Array.isArray(updates)) {
        for (
          let i = 0;
          i < Math.min(updates.length, batch);
          i++
        ) {
          const item = updates[i];

          if (!item?.update?.pollUpdates) continue;

          tasks.push(
            ingestionDefense.submit(
              {
                key: item.key,
                message: {
                  pollState: item.update,
                },
              },
              (msg) =>
                closed
                  ? undefined
                  : handleInteractivePollUpdate(sock, {
                      key: msg.key,
                      update: msg.message.pollState,
                    }),
              { kind: "poll-state" },
            ),
          );
        }
      }

      const groupEvent = event["group-participants.update"];

      if (
        groupEvent &&
        typeof groupEvent.id === "string" &&
        Array.isArray(groupEvent.participants) &&
        groupEvent.participants.length <= 128
      ) {
        tasks.push(
          ingestionDefense.submit(
            {
              key: {
                remoteJid: groupEvent.id,
                id: "service-" + ++serviceId,
                participant: "service@lid",
              },
              message: { groupEvent },
            },
            (msg) =>
              closed
                ? undefined
                : getGroupEvent(
                    sock,
                    msg.message.groupEvent,
                    cache,
                  ),
            { kind: "group-event" },
          ),
        );
      }

      const calls = event.call;

      if (Array.isArray(calls)) {
        for (const call of calls.slice(0, Math.min(batch, 16))) {
          if (
            typeof call?.from !== "string" ||
            typeof call?.id !== "string"
          ) {
            continue;
          }

          tasks.push(
            ingestionDefense.submit(
              {
                key: {
                  remoteJid: call.from,
                  id: call.id,
                  participant: call.from,
                },
                message: { call },
              },
              (msg) =>
                closed
                  ? undefined
                  : getCallEvent(sock, [msg.message.call]),
              { kind: "call" },
            ),
          );
        }
      }

      const results = await Promise.allSettled(tasks);

      for (const result of results) {
        if (result.status === "rejected") {
          console.error(
            "[DEFENSE] Queued event task failed:",
            result.reason?.message || result.reason,
          );
        }
      }
    } catch (error) {
      console.error(
        "[DEFENSE] Event boundary rejected an event:",
        error?.message || error,
      );
    }
  });
};

export default events;

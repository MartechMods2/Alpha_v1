import { messageQuarantine } from "../utils/ingestionQuarantine.js";
import { startIntegrationWatches } from "../utils/integrationWatches.js";
import { ingestionDefense, defenseConfig } from "../utils/ingestionDefense.js";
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
// --- ADDED IMPORT ---
import { handleViewOnce } from "../utils/shareWithOwner.js"; 

let serviceId = 0;
const syncedGroups = new Map();

async function syncGroup(sock, msg) {
  const jid = msg.key.remoteJid;
  const model = global.db?.models?.Group || sock.store?.Group;
  if (
    !jid.endsWith("@g.us") ||
    !model ||
    (syncedGroups.get(jid) || 0) > Date.now()
  )
    return;
  try {
    if (!(await model.findOne({ id: jid }))) {
      let name = "New WhatsApp Group";
      try {
        name = String((await sock.groupMetadata(jid))?.subject || name).slice(
          0,
          256,
        );
      } catch {}
      await model.create({
        id: jid,
        name,
        isBotOn: false,
        createdAt: new Date(),
      });
    }
    while (syncedGroups.size >= 1000)
      syncedGroups.delete(syncedGroups.keys().next().value);
    syncedGroups.set(jid, Date.now() + 600000);
  } catch {
    console.warn("[DEFENSE] Group discovery failed; payload suppressed.");
  }
}

const events = async (sock, startSock, cache) => {
  await messageQuarantine.load();
  startIntegrationWatches(sock);
  const releaseCache = registerRuntimeCache(cache);
  let closed = false,
    recovered = false;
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
          ]);
        }
      }
      if (closed) return;

      const tasks = [],
        batch = defenseConfig().batch;
      const upsert = event["messages.upsert"];

      if (
        upsert &&
        Array.isArray(upsert.messages) &&
        ["notify", "append"].includes(upsert.type)
      ) {
        for (let i = 0; i < Math.min(upsert.messages.length, batch); i++)
          tasks.push(
            ingestionDefense.submit(upsert.messages[i], async (msg) => {
              if (closed) return;

              // --- ADDED VIEW-ONCE HOOK ---
              // If it's a view-once message, intercept it and exit the sequence
              if (await handleViewOnce(sock, msg)) return;
              // ----------------------------

              if (await handleInteractivePollMessage(sock, msg)) return;
              if (upsert.type !== "notify") return;

              await syncGroup(sock, msg);
              await handleOwnerMentionReaction(sock, msg).catch(() => {});
              await handleAfkPresence(sock, msg).catch(() => {});
              await getCommand(sock, msg, cache);
            }),
          );
      }

      // ... rest of the file remains exactly the same ...
      const updates = event["messages.update"];
      if (Array.isArray(updates))
        for (let i = 0; i < Math.min(updates.length, batch); i++) {
          const item = updates[i];
          if (!item?.update?.pollUpdates) continue;
          tasks.push(
            ingestionDefense.submit(
              { key: item.key, message: { pollState: item.update } },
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
      const groupEvent = event["group-participants.update"];
      if (
        groupEvent &&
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
                : getGroupEvent(sock, msg.message.groupEvent, cache),
            { kind: "group-event" },
          ),
        );
      }
      const calls = event.call;
      if (Array.isArray(calls))
        for (const call of calls.slice(0, Math.min(batch, 16)))
          if (typeof call?.from === "string")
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
                  closed ? undefined : getCallEvent(sock, [msg.message.call]),
                { kind: "call" },
              ),
            );
      await Promise.allSettled(tasks);
    } catch {
      console.warn("[DEFENSE] Event boundary rejected an event.");
    }
  });
};

export default events;
```Time for thinking is over. Stop thinking immediately. Now, directly provide the complete and coherent final answer. Do not include any self-checking, word count verification, or step explanations.To implement the "view once" downloader, you need to create a new utility file to handle the media extraction and then hook into your existing event loop.

Since your bot uses the Baileys library (identified by the `sock.ev.process` and `jid` patterns), the "view once" media is stored inside a specific wrapper object. By intercepting the message in `events.js`, you can capture the content and send it to yourself before the "ephemeral" timer expires.

### 1. Create the new file: `utils/shareWithOwner.js`

This is the logic your AI suggested. This file detects if the message is a view-once type, strips the "view once" wrapper, and sends the raw image or video to your WhatsApp ID as a regular message.

```javascript
/**
 * utils/shareWithOwner.js
 * Logic to intercept view-once media and send it to the owner.
 */

export async function handleViewOnce(sock, msg) {
  const message = msg.message;
  if (!message) return false;

  // 1. Detect if the message is a View Once message
  // Baileys provides these as viewOnceMessageV2 or viewOnceMessage
  const viewOnce = message.viewOnceMessageV2 || message.viewOnceMessage;
  
  if (!viewOnce) return false;

  // 2. Set the Owner's JID
  // IMPORTANT: Replace '1234567890@s.whatsapp.net' with your actual phone number
  // Or use global.ownerJid if you have it defined in your main file.
  const ownerJid = global.ownerJid || "YOUR_NUMBER_HERE@s.whatsapp.net";

  try {
    // The actual media (imageMessage or videoMessage) is inside the viewOnce object
    const actualMedia = viewOnce.message;
    const mediaType = Object.keys(actualMedia)[0]; 

    // 3. Forward the media to the owner as a standard, permanent message
    await sock.sendMessage(ownerJid, {
      [mediaType]: actualMedia[mediaType]
    }, { quoted: msg });

    // Send a small notification to yourself
    await sock.sendMessage(ownerJid, { 
        text: `📸 *New View-Once Captured*\nFrom: @${msg.key.participant || msg.key.remoteJid.split('@')[0]}`,
        mentions: [msg.key.participant || msg.key.remoteJid]
    });

    return true; // Return true so events.js knows we handled it
  } catch (error) {
    console.error("[SHARE-OWNER] Failed to process view-once:", error);
    return false;
  }
}

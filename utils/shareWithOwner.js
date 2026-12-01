/**
 * utils/shareWithOwner.js
 * Logic to intercept view-once media and send it to the owner.
 */

export async function handleViewOnce(sock, msg) {
  const message = msg.message;
  if (!message) return false;

  // 1. Detect if the message is a View Once message
  // Baileys uses viewOnceMessageV2 or viewOnceMessage
  const viewOnce = message.viewOnceMessageV2 || message.viewOnceMessage;
  
  if (!viewOnce) return false;

  // 2. Define the Owner's JID
  // Replace '1234567890@s.whatsapp.net' with your actual WhatsApp ID
  // Or use a global variable like global.ownerJid if your bot has one
  const ownerJid = global.ownerJid || "YOUR_NUMBER_HERE@s.whatsapp.net";

  try {
    // The actual media content (imageMessage, videoMessage, etc) 
    // is nested one level deeper inside the viewOnce object
    const actualMedia = viewOnce.message;
    const mediaType = Object.keys(actualMedia)[0]; // e.g., 'imageMessage' or 'videoMessage'

    // 3. Forward the media to the owner as a standard message
    // By sending it this way, the owner gets a regular file, not a view-once one.
    await sock.sendMessage(ownerJid, {
      [mediaType]: actualMedia[mediaType]
    }, { quoted: msg });

    // Optional: Send a small text notification to yourself
    await sock.sendMessage(ownerJid, { 
        text: `📸 *New View-Once Captured*\nFrom: @${msg.key.participant || msg.key.remoteJid.split('@')[0]}`,
        mentions: [msg.key.participant || msg.key.remoteJid]
    });

    return true; // Successfully handled
  } catch (error) {
    console.error("[SHARE-OWNER] Failed to process view-once:", error);
    return false;
  }
}

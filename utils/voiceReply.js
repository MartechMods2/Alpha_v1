import * as tts from "google-tts-api";
import { resolveGoogleTtsMethod } from "./googleTtsCompat.js";
import { encodeVoiceNote } from "./audioDelivery.js";

let busy = false;
let nextRequest = 0;

export async function voiceReply(value) {
  if (busy || Date.now() < nextRequest || value.length > 200 || /https?:\/\/|\x60|\$\w|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\d(?:[ .()+-]*\d){6,}|\b(?:password|passcode|token|pairing code|secret|otp)\b/iu.test(value)) return null;
  const text = value.replace(/[\p{Extended_Pictographic}*_~]/gu, "").trim();
  const synthesize = resolveGoogleTtsMethod(tts, "getAudioBase64");
  if (!text || !synthesize) return null;
  busy = true;
  nextRequest = Date.now() + 2_000;
  try {
    const encoded = await synthesize(text, { lang: "en", timeout: 3500 });
    if (typeof encoded !== "string" || encoded.length > 350_000) return null;
    return await encodeVoiceNote(Buffer.from(encoded, "base64"));
  } catch {
    return null;
  } finally {
    busy = false;
  }
}

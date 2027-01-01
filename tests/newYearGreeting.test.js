import assert from "node:assert/strict";
import test from "node:test";
import { getNewYearInfo, buildNewYearGreeting } from "../utils/newYearGreeting.js";
import { maybeSendNewYearGreeting } from "../utils/newYearRuntime.js";

test("New Year uses Lagos midnight, not UTC midnight", () => {
  assert.equal(getNewYearInfo(new Date("2026-12-31T22:59:59Z"), "Africa/Lagos").active, false);
  assert.deepEqual(getNewYearInfo(new Date("2026-12-31T23:00:00Z"), "Africa/Lagos"), { year: 2027, active: true });
  assert.equal(getNewYearInfo(new Date("2027-01-07T22:59:59Z"), "Africa/Lagos").active, true);
  assert.equal(getNewYearInfo(new Date("2027-01-07T23:00:00Z"), "Africa/Lagos").active, false);
  assert.equal(getNewYearInfo(new Date("2027-12-31T23:00:00Z"), "Africa/Lagos").year, 2028);
});

test("New Year greeting names the year", () => {
  assert.match(buildNewYearGreeting(2027), /HAPPY NEW YEAR 2027/);
  assert.match(buildNewYearGreeting(2028), /2028/);
});

test("New Year runtime ignores self, disabled groups and dates outside the window", async () => {
  const sock = { user: { id: "bot@s.whatsapp.net" } };
  const sendMessage = () => { throw Error("Must not send"); };
  const base = { sock, chatJid: "123@g.us", sendMessage, now: new Date("2027-01-01T00:00:00Z") };
  assert.equal(await maybeSendNewYearGreeting({ ...base, fromMe: true }), false);
  assert.equal(await maybeSendNewYearGreeting({ ...base, groupEnabled: false }), false);
  assert.equal(await maybeSendNewYearGreeting({ ...base, now: new Date("2027-02-01T00:00:00Z") }), false);
});

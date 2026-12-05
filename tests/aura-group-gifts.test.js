import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { auraProfilePayload } from "../utils/aura/profile.js";
import { key } from "../utils/aura/policy.js";
import { setup } from "./helpers/auraStore.js";
import { cleanAuraName, auraDisplayName, escapeAuraSvg } from "../utils/aura/displayName.js";
import { auraGiftRoster } from "../utils/aura/groupGiftRoster.js";
const owner = "2348000000000@s.whatsapp.net";
const a = "2348111111111@s.whatsapp.net", b = "2348222222222@s.whatsapp.net";
const group = "12345@g.us";
async function enabled() {
  const ctx = setup();
  await ctx.store.put("AuraSettings", { _id: "economy", enabled: true });
  return ctx;
}
test("all members can set display-only names without gaining creator privileges", async () => {
  const { engine } = await enabled();
  await engine.setNickname(a, "Martech Fan", "name");
  const w = await engine.profile(a);
  assert.equal(w.nickname, "Martech Fan");
  assert.equal(w.balance, 0);
  assert.equal(engine.owned(a), false);
  await engine.setNickname(a, "reset", "reset");
  assert.equal((await engine.profile(a)).nickname, undefined);
  await assert.rejects(engine.setNickname(a, "*", "bad"), /2–40/);
});
test("display names preserve multilingual emoji, bound text, strip injected lines/formatting and never fall back to phone numbers", () => {
  assert.equal(cleanAuraName("  Ẹ káàrọ̀ 👨‍👩‍👧‍👦  "), "Ẹ káàrọ̀ 👨‍👩‍👧‍👦".normalize("NFC"));
  assert.equal(cleanAuraName("*Boss*\n@all<admin>"), "Boss alladmin");
  assert.equal([...cleanAuraName("a".repeat(5000))].length, 40);
  assert.equal(auraDisplayName({}, {}, {}), "Alpha member");
  assert.equal(auraDisplayName({ nickname: "Custom" }, { updateName: "WA" }), "Custom");
  assert.equal(escapeAuraSvg("A&B<"), "A&amp;B&lt;");
});
test("fresh group roster deduplicates PN/LID and excludes bot plus creator", async () => {
  const sock = { user: { id: "9999999@lid" }, groupMetadata: async () => ({ participants: [
    { id: "9999999@lid", phoneNumber: "2348333333333@s.whatsapp.net" },
    { id: owner }, { id: a, lid: "1111111@lid" }, { id: "1111111@lid", phoneNumber: a },
    { id: b }, { id: "7777777@lid" },
  ] }) };
  const r = await auraGiftRoster(sock, group, (id) => id === owner);
  assert.deepEqual(r.targets, [a, b]);
  assert.equal(r.unverified, 1);
  assert.equal(r.excluded, 2);
  await assert.rejects(auraGiftRoster({}, group, () => false), /refresh/);
  await assert.rejects(auraGiftRoster({ groupMetadata: async () => ({ participants: [] }) }, group, () => false), /Invalid/);
});
test("group preview spends nothing and confirmation credits everyone with private receipts", async () => {
  const { engine, store } = await enabled();
  const p = await engine.previewGroupGift(owner, group, [a, b, a, owner], "50000");
  assert.equal(p.count, 2);
  assert.equal(p.total, 100000);
  assert.equal((await engine.profile(a)).balance, 0);
  const r = await engine.giftGroup(owner, group, [b, a], "50000", "gift");
  assert.equal(r.total, 100000);
  assert.equal(r.remaining, null);
  assert.equal((await engine.profile(a)).balance, 50000);
  assert.equal((await engine.profile(b)).balance, 50000);
  const receipt = await store.get("AuraLedger", r.receipt);
  assert.equal(receipt.kind, "group-gift");
  for (const target of [a,b]) {
    const history = await engine.history(target);
    assert.equal(history.length, 1);
    assert.equal(history[0].kind, "group-gift-received");
    assert.equal(history[0].result.receipt, r.receipt);
  }
});
test("missing, expired, changed and already-used previews cannot pay", async () => {
  const { engine, advance } = await enabled();
  await assert.rejects(engine.giftGroup(owner, group, [a], 1, "missing"), /Preview/);
  await engine.previewGroupGift(owner, group, [a], 1);
  await assert.rejects(engine.giftGroup(owner, group, [a,b], 1, "roster"), /Preview/);
  await assert.rejects(engine.giftGroup(owner, group, [a], 2, "amount"), /Preview/);
  advance(1);
  await assert.rejects(engine.giftGroup(owner, group, [a], 1, "expired"), /Preview/);
  await engine.previewGroupGift(owner, group, [a], 1);
  await engine.giftGroup(owner, group, [a], 1, "first");
  await assert.rejects(engine.giftGroup(owner, group, [a], 1, "second"), /Preview/);
  assert.equal((await engine.profile(a)).balance, 1);
});
test("same confirmation replay and concurrent confirmations pay only once", async () => {
  const { engine } = await enabled();
  await engine.previewGroupGift(owner, group, [a,b], 50000);
  const [x,y] = await Promise.all([
    engine.giftGroup(owner, group, [a,b], 50000, "same"),
    engine.giftGroup(owner, group, [a,b], 50000, "same"),
  ]);
  assert.equal(y.duplicate, true);
  assert.equal(x.receipt, y.receipt);
  assert.equal((await engine.profile(a)).balance, 50000);
  await engine.previewGroupGift(owner, group, [a,b], 50000);
  const r = await Promise.allSettled([
    engine.giftGroup(owner, group, [a,b], 50000, "one"),
    engine.giftGroup(owner, group, [a,b], 50000, "two"),
  ]);
  assert.equal(r.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal((await engine.profile(a)).balance, 100000);
});
test("creator can repeat individual and group gifts without a daily budget", async () => {
  const { engine } = await enabled();
  await engine.gift(owner, a, 500000, "personal");
  await engine.previewGroupGift(owner, group, [a,b], 500000);
  const result = await engine.giftGroup(owner, group, [a,b], 500000, "all");
  assert.equal(result.total, 1000000);
  assert.equal(result.remaining, null);
  assert.equal((await engine.profile(a)).balance, 1000000);
  assert.equal((await engine.profile(b)).balance, 500000);
  await engine.gift(owner, b, 1, "over");
  await assert.rejects(engine.previewGroupGift(owner, group, [a,b], 500001));
});
test("recipient wallet cap includes held fees and aborts the entire group gift", async () => {
  const { engine, store } = await enabled();
  await store.put("AuraWallets", { ...(await engine.profile(b)), balance: 999999999999 });
  await store.put("AuraCharges", { _id: "hold", actor: b, status: "reserved", amount: 1 });
  await engine.previewGroupGift(owner, group, [a,b], 1);
  await assert.rejects(engine.giftGroup(owner, group, [a,b], 1, "capped"), /balance limit/);
  assert.equal((await engine.profile(a)).balance, 0);
  assert.equal((await engine.giftBudget(owner)).remaining, null);
  assert.equal((await engine.history(a)).length, 0);
});
test("owner identity, positive amount, group, bounded roster and enabled economy are required", async () => {
  const { engine, store } = await enabled();
  await assert.rejects(engine.previewGroupGift(a, group, [b], 1), /Only the configured creator/);
  await assert.rejects(engine.previewGroupGift(owner, a, [b], 1), /group chat/);
  await assert.rejects(engine.previewGroupGift(owner, group, [b], "0"));
  await assert.rejects(engine.previewGroupGift(owner, group, ["bad@lid"], 1), /verified phone/);
  await assert.rejects(engine.previewGroupGift(owner, group, Array(1025).fill(a), 1), /1,024/);
  await store.put("AuraSettings", { _id: "economy", enabled: false });
  await assert.rejects(engine.previewGroupGift(owner, group, [a], 1), /OFF/);
  assert.equal((await engine.giftBudget(owner)).remaining, null);
});
test("activation is checked on confirmation and legacy daily budgets do not restrict the owner", async () => {
  const { engine, store } = await enabled();
  await store.put("AuraLimits", { _id: key("group-gift-budget", "2026-10-20"), total: 511500000 });
  await engine.previewGroupGift(owner, group, [a], 300000);
  await store.put("AuraSettings", { _id: "economy", enabled: false });
  await assert.rejects(engine.giftGroup(owner, group, [a], 300000, "off"), /OFF/);
  await store.put("AuraSettings", { _id: "economy", enabled: true });
  await engine.previewGroupGift(owner, "99999@g.us", [b], 300000);
  const r = await Promise.allSettled([
    engine.giftGroup(owner, group, [a], 300000, "one"),
    engine.giftGroup(owner, "99999@g.us", [b], 300000, "two"),
  ]);
  assert.equal(r.filter((x) => x.status === "fulfilled").length, 2);
  assert.equal((await engine.giftBudget(owner)).remaining, null);
});

test("LID-only rosters use known mappings with bounded lookup concurrency", async () => {
  let active = 0, peak = 0;
  const participants = Array.from({ length: 12 }, (_, i) => ({ id: (10000000 + i) + "@lid" }));
  const sock = { groupMetadata: async () => ({ participants }),
    signalRepository: { lidMapping: { getPNForLID: async (jid) => {
      active++; peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      return "2348" + jid.split("@")[0] + "@s.whatsapp.net";
    } } } };
  const result = await auraGiftRoster(sock, group, () => false);
  assert.equal(result.targets.length, 12);
  assert.equal(result.unverified, 0);
  assert.ok(peak <= 4);
});
test("named profile art adds a readable label strip and preserves the accessible caption", async () => {
  const sock = { profilePictureUrl: async () => { throw Error("private photo"); } };
  const base = await auraProfilePayload(sock, a, "Member: Ana & Co");
  const named = await auraProfilePayload(sock, a, "Member: Ana & Co", undefined, "Ana & Co");
  const first = await sharp(base.image).metadata();
  const second = await sharp(named.image).metadata();
  assert.equal(second.height, first.height + 68);
  assert.equal(named.caption, "Member: Ana & Co");
});
test("database failure after batch wallet writes rolls back balances and preview consumption", async () => {
  const { engine, store } = await enabled();
  await engine.previewGroupGift(owner, group, [a,b], 1);
  const original = store.transaction.bind(store);
  store.transaction = (fn) => original((tx) => fn({
    ...tx,
    getMany: async (name, ids) => {
      const rows = [];
      for (const id of ids) {
        const row = await tx.get(name, id);
        if (row) rows.push(row);
      }
      return rows;
    },
    reservedTotals: async () => new Map(),
    putMany: async (name, rows) => {
      if (name === "AuraLedger") throw Error("simulated batch failure");
      for (const row of rows) await tx.put(name, row);
    },
  }));
  await assert.rejects(engine.giftGroup(owner, group, [a,b], 1, "failed"), /simulated/);
  assert.equal((await engine.profile(a)).balance, 0);
  assert.equal((await engine.profile(b)).balance, 0);
  assert.equal((await engine.giftBudget(owner)).remaining, null);
  store.transaction = original;
  await engine.giftGroup(owner, group, [a,b], 1, "retry");
  assert.equal((await engine.profile(a)).balance, 1);
});
test("maximum roster receives 500,000 each and owner can gift again without waiting", async () => {
  const { engine, advance } = await enabled();
  const targets = Array.from({length:1024}, (_,i) => `2349${String(i).padStart(8,"0")}@s.whatsapp.net`);
  const preview = await engine.previewGroupGift(owner, group, targets, 500000);
  assert.equal(preview.total,512000000);
  const paid = await engine.giftGroup(owner, group, targets, 500000, "maximum");
  assert.equal(paid.count,1024); assert.equal(paid.remaining, null);
  assert.equal((await engine.profile(targets[0])).balance,500000);
  assert.equal((await engine.profile(targets[1023])).balance,500000);
  const replay = await engine.giftGroup(owner, group, targets, 500000, "maximum");
  assert.equal(replay.duplicate,true);
  await engine.previewGroupGift(owner, group, [a], 1);
  await engine.giftGroup(owner, group, [a], 1, "after-maximum");
  assert.equal((await engine.profile(a)).balance, 1);
  advance(1);
  assert.equal((await engine.giftBudget(owner)).remaining, null);
});

test("only the verified owner sees unlimited budget and legacy exhausted budgets are ignored", async () => {
  const { engine, store } = await enabled();
  for (const type of ["gift-budget", "group-gift-budget"])
    await store.put("AuraLimits", { _id: key(type, "2026-10-20"), total: 512000000 });
  assert.equal((await engine.giftBudget(owner)).unlimited, true);
  await assert.rejects(engine.giftBudget(a), /creator/);
  await assert.rejects(engine.gift(a, b, 1, "member-gift"), /creator/);
  await assert.rejects(engine.createCoupon(a, 1, "member-coupon"), /creator/);
  for (let i = 0; i < 3; i++) {
    await engine.gift(owner, a, 500000, "unlimited-gift-" + i);
    await engine.createCoupon(owner, 500000, "unlimited-coupon-" + i);
  }
  assert.equal((await engine.profile(a)).balance, 1500000);
  await engine.previewGroupGift(owner, group, [a], 500000);
  await engine.giftGroup(owner, group, [a], 500000, "legacy-exhausted");
  assert.equal((await engine.profile(a)).balance, 2000000);
  assert.equal((await store.get("AuraLimits", key("gift-budget", "2026-10-20"))).total, 512000000);
});

// Opt-in real MongoDB checks for #68: atomic behaviour across application
// instances that the in-memory model cannot prove. Synthetic data, mocked mail.
const test = require("node:test");
const assert = require("node:assert/strict");
const { connectTestDb, skipReason } = require("./helpers/realDb");
const { startTestApp, silentLogger } = require("./helpers/testApp");
const { createPersistentRateLimiter } = require("../middlewares/persistentRateLimit");
const { createAccountMailBudget } = require("../services/accountMailBudget");

const startApp = async (t, models, now, sent) => {
  const ctx = await startTestApp({
    models,
    deps: {
      users: {
        now,
        logger: silentLogger,
        publicBaseUrl: "https://shop.example.test",
        transportFactory: () => ({ send: async (message) => (sent.push(message), { providerMessageId: "test" }) }),
      },
    },
  });
  t.after(ctx.close);
  return ctx;
};

const ip = (index) => ({ "x-forwarded-for": `198.18.0.${index + 1}` });
const register = (ctx, email, index) =>
  ctx.request("POST", "/api/users/register", { headers: ip(index), body: { name: "Ama", email, password: "a-secure-password", passwordConfirmation: "a-secure-password" } });

test("account protections are atomic across instances on a real MongoDB", { skip: skipReason() }, async (t) => {
  const db = await connectTestDb();
  // Registered first so it runs last, after the app servers have closed.
  const closers = [];
  t.after(async () => {
    for (const close of closers) await close();
    await db.close();
  });
  let time = new Date("2027-01-01T08:00:00.000Z");
  const now = () => new Date(time);
  const sent = [];
  const scoped = { after: (close) => closers.push(close) };
  const first = await startApp(scoped, db.models, now, sent);
  const second = await startApp(scoped, db.models, now, sent);
  const pick = (index) => (index % 2 ? first : second);

  // Production connects with autoIndex disabled, so the limiter must not depend on its indexes.
  await db.models.RateLimit.collection.dropIndexes();
  const limiter = createPersistentRateLimiter({ RateLimit: db.models.RateLimit, windowMs: 60000, max: 5 });
  const consumed = await Promise.all(Array.from({ length: 30 }, () => limiter.consume("synthetic:key")));
  assert.equal(consumed.filter((result) => result.allowed).length, 5);
  assert.equal(await db.models.RateLimit.countDocuments({ key: "synthetic:key" }), 1);

  await db.models.User.create({ name: "Ama", email: "ama@example.test", password: "a-secure-password", role: "customer" });
  const requests = await Promise.all(
    Array.from({ length: 8 }, (_, index) => pick(index).request("POST", "/api/users/forgot-password", { headers: ip(index), body: { email: "ama@example.test" } }))
  );
  assert.deepEqual(requests.map((response) => response.status), Array(8).fill(202));
  assert.equal(sent.length, 1);

  const restarted = await startApp(scoped, db.models, now, sent);
  await restarted.request("POST", "/api/users/forgot-password", { headers: ip(9), body: { email: "ama@example.test" } });
  assert.equal(sent.length, 1);
  time = new Date(time.getTime() + 5 * 60 * 1000);
  await restarted.request("POST", "/api/users/forgot-password", { headers: ip(10), body: { email: "ama@example.test" } });
  assert.equal(sent.length, 2);

  const signups = await Promise.all(Array.from({ length: 30 }, (_, index) => register(pick(index), `burst-${index}@example.test`, index + 20)));
  assert.equal(signups.filter((response) => response.status === 201).length, 20);
  assert.equal(await db.models.User.countDocuments({ verificationRequired: true }), 20);
  assert.equal(await db.models.EmailOutbox.countDocuments({ kind: "account_verification" }), 20);
});

test("a mail reservation is released once, and only in the window that granted it, on a real MongoDB", { skip: skipReason() }, async (t) => {
  const db = await connectTestDb();
  t.after(db.close);
  let time = new Date("2027-01-01T08:00:00.000Z");
  const budget = createAccountMailBudget({ RateLimit: db.models.RateLimit, now: () => new Date(time) });
  const reserve = () => budget.reserveRecipient("victim@example.test");
  const count = async () => (await db.models.RateLimit.findOne({}).lean()).count;

  const stale = await reserve();
  time = new Date(time.getTime() + 24 * 60 * 60 * 1000);
  const current = await reserve();
  await reserve();
  await reserve();
  await Promise.all([stale.release(), stale.release()]);
  assert.equal(await count(), 3);

  await Promise.all(Array.from({ length: 8 }, () => current.release()));
  assert.equal(await count(), 2);
});

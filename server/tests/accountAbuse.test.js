// Abuse protections for registration, verification mail and password recovery
// (#68). Synthetic addresses, documentation IP ranges and a recording transport
// only: no database, SMTP server or real account is involved.
const test = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");
const { createModels, startTestApp, silentLogger } = require("./helpers/testApp");
const { createMemoryModel } = require("./helpers/memoryModel");
const { createPersistentRateLimiter } = require("../middlewares/persistentRateLimit");
const { createAccountMailBudget } = require("../services/accountMailBudget");

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PASSWORD = "a-secure-password";
const VICTIM = "victim@example.test";

let addresses = 0;
// A fresh client address per call, so per-IP limits never hide the control under test.
const nextIp = () => {
  addresses += 1;
  return `198.18.${Math.floor(addresses / 250)}.${(addresses % 250) + 1}`;
};

const createClock = () => {
  const clock = { time: new Date("2027-01-01T08:00:00Z") };
  clock.now = () => new Date(clock.time);
  clock.advance = (ms) => {
    clock.time = new Date(clock.time.getTime() + ms);
  };
  return clock;
};

const start = async (t, { models = createModels(), clock = createClock(), send } = {}) => {
  const sent = [];
  const ctx = await startTestApp({
    models,
    deps: {
      users: {
        now: clock.now,
        logger: silentLogger,
        publicBaseUrl: "https://shop.example.test",
        transportFactory: () => ({
          send: async (message) => {
            if (send) await send(message);
            sent.push(message);
            return { providerMessageId: "test-message" };
          },
        }),
      },
    },
  });
  t.after(ctx.close);
  const call = (method, path, { body, ip = nextIp(), token } = {}) =>
    ctx.request(method, `/api/users${path}`, { body, token, headers: { "x-forwarded-for": ip } });
  return {
    ...ctx,
    clock,
    sent,
    call,
    forgot: (email, options) => call("POST", "/forgot-password", { body: { email }, ...options }),
    register: (email, options) => call("POST", "/register", { body: { name: "Ama Mensah", email, password: PASSWORD, passwordConfirmation: PASSWORD }, ...options }),
  };
};

const addAccount = (app, overrides = {}) => app.models.User.create({ name: "Ama", email: VICTIM, password: "hashed", role: "customer", ...overrides });
const resetToken = (message) => message.text.match(/reset-password\?token=([a-f0-9]{64})/)[1];
const reset = (app, token) => app.call("POST", "/reset-password", { body: { token, password: "a-new-secure-password" } });
const mailTo = (app, pattern) => app.models.EmailOutbox.docs.filter((message) => pattern.test(message.to));

// --- Password recovery ---------------------------------------------------------

test("concurrent reset requests across instances send one email and keep its link valid", async (t) => {
  const models = createModels();
  const clock = createClock();
  const first = await start(t, { models, clock });
  const second = await start(t, { models, clock });
  await addAccount(first);

  const responses = await Promise.all(Array.from({ length: 6 }, (_, index) => (index % 2 ? first : second).forgot(VICTIM)));

  assert.deepEqual(responses.map((response) => response.status), Array(6).fill(202));
  const emails = [...first.sent, ...second.sent];
  assert.equal(emails.length, 1);
  assert.equal((await reset(first, resetToken(emails[0]))).status, 200);
});

test("a repeated reset request inside the cooldown sends nothing; after it, only the newest link works", async (t) => {
  const app = await start(t);
  await addAccount(app);
  await app.forgot(VICTIM);
  app.clock.advance(5 * MINUTE - SECOND);
  await app.forgot("  VICTIM@Example.test ");
  assert.equal(app.sent.length, 1);

  app.clock.advance(SECOND);
  await app.forgot(VICTIM);
  assert.equal(app.sent.length, 2);
  assert.equal((await reset(app, resetToken(app.sent[0]))).status, 400);
  assert.equal((await reset(app, resetToken(app.sent[1]))).status, 200);
});

test("a third party cannot lock an account out of recovery, and unknown addresses look the same", async (t) => {
  const app = await start(t);
  await addAccount(app);
  const known = [];
  const unknown = [];
  for (let index = 0; index < 6; index += 1) {
    known.push(await app.forgot(VICTIM));
    unknown.push(await app.forgot("nobody@example.test"));
  }
  assert.deepEqual(known.map((response) => response.status), Array(6).fill(202));
  assert.deepEqual(unknown.map((response) => [response.status, response.body]), known.map((response) => [response.status, response.body]));

  app.clock.advance(5 * MINUTE);
  await app.forgot(VICTIM);
  assert.equal(app.sent.length, 2);
  assert.equal((await reset(app, resetToken(app.sent[1]))).status, 200);
});

test("sustained requests slow to one email per link lifetime and recover after a day", async (t) => {
  const app = await start(t);
  await addAccount(app);
  for (let index = 0; index < 5; index += 1) {
    await app.forgot(VICTIM);
    app.clock.advance(5 * MINUTE);
  }
  assert.equal(app.sent.length, 5);

  await app.forgot(VICTIM);
  app.clock.advance(25 * MINUTE - SECOND);
  await app.forgot(VICTIM);
  assert.equal(app.sent.length, 5);
  app.clock.advance(SECOND);
  await app.forgot(VICTIM);
  assert.equal(app.sent.length, 6, "a new link is available as soon as the last one expires");

  app.clock.advance(DAY);
  await app.forgot(VICTIM);
  app.clock.advance(5 * MINUTE);
  await app.forgot(VICTIM);
  assert.equal(app.sent.length, 8);
});

test("the reset cooldown survives an application restart", async (t) => {
  const models = createModels();
  const clock = createClock();
  const before = await start(t, { models, clock });
  await addAccount(before);
  await before.forgot(VICTIM);

  const after = await start(t, { models, clock });
  assert.equal((await after.forgot(VICTIM)).status, 202);
  assert.equal(after.sent.length, 0);
});

test("using a reset link ends the cooldown, so the owner can ask again at once", async (t) => {
  const app = await start(t);
  await addAccount(app);
  await app.forgot(VICTIM);
  assert.equal((await reset(app, resetToken(app.sent[0]))).status, 200);
  await app.forgot(VICTIM);
  assert.equal(app.sent.length, 2);
});

test("a failed delivery does not start the cooldown", async (t) => {
  let failing = true;
  const app = await start(t, { send: async () => { if (failing) throw new Error("mail server unavailable"); } });
  await addAccount(app);
  await app.forgot(VICTIM);
  failing = false;
  await app.forgot(VICTIM);
  assert.equal(app.sent.length, 1);
  assert.equal((await reset(app, resetToken(app.sent[0]))).status, 200);
});

test("accounts that cannot sign in are sent no reset email and get the generic response", async (t) => {
  const app = await start(t);
  await addAccount(app, { email: "blocked@example.test", blocked: true });
  await addAccount(app, { email: "expired@example.test", verificationRequired: true, verificationDeadline: new Date(app.clock.now().getTime() - SECOND) });
  await addAccount(app, { email: "pending@example.test", verificationRequired: true, verificationDeadline: new Date(app.clock.now().getTime() + DAY) });

  const generic = (await app.forgot("nobody@example.test")).body;
  for (const email of ["blocked@example.test", "expired@example.test", "pending@example.test"]) {
    const response = await app.forgot(email);
    assert.equal(response.status, 202);
    assert.deepEqual(response.body, generic);
  }
  assert.deepEqual(app.sent.map((message) => message.to), ["pending@example.test"]);
});

test("the recovery response does not wait for the mail server", async (t) => {
  let release;
  const app = await start(t, { send: () => new Promise((resolve) => { release = resolve; }) });
  await addAccount(app);
  let timer;
  const response = await Promise.race([
    app.forgot(VICTIM),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), 2000); }),
  ]);
  clearTimeout(timer);
  release?.();
  assert.equal(response?.status, 202);
});

test("a late failure of an older send leaves the newer link and its cooldown in place", async (t) => {
  let failFirst;
  let attempts = 0;
  const app = await start(t, { send: () => ((attempts += 1) === 1 ? new Promise((_, reject) => { failFirst = reject; }) : undefined) });
  await addAccount(app);
  await app.forgot(VICTIM);
  app.clock.advance(5 * MINUTE);
  await app.forgot(VICTIM);

  failFirst(new Error("mail server timed out"));
  await new Promise((resolve) => setImmediate(resolve));

  await app.forgot(VICTIM);
  assert.equal(attempts, 2);
  assert.equal((await reset(app, resetToken(app.sent[0]))).status, 200);
});

test("a send that never finishes blocks recovery for no longer than the cooldown", async (t) => {
  let attempts = 0;
  const app = await start(t, { send: () => ((attempts += 1) === 1 ? new Promise(() => {}) : undefined) });
  await addAccount(app);
  await app.forgot(VICTIM);
  app.clock.advance(5 * MINUTE);
  await app.forgot(VICTIM);
  assert.equal((await reset(app, resetToken(app.sent[0]))).status, 200);
});

test("a reset link works until 30 minutes after it is sent, and not after", async (t) => {
  const app = await start(t);
  await addAccount(app);
  await app.forgot(VICTIM);
  app.clock.advance(30 * MINUTE);
  assert.equal((await reset(app, resetToken(app.sent[0]))).status, 400);

  await app.forgot(VICTIM);
  app.clock.advance(30 * MINUTE - 1);
  assert.equal((await reset(app, resetToken(app.sent[1]))).status, 200);
});

// --- Verification mail ---------------------------------------------------------

test("cycling accounts through one address cannot exceed its daily verification mail", async (t) => {
  const app = await start(t);
  for (let index = 0; index < 5; index += 1) {
    const registered = await app.register(VICTIM);
    assert.equal(registered.status, 201);
    app.clock.advance(61 * SECOND);
    const moved = await app.call("PATCH", "/verification/email", { body: { email: `away-${index}@example.test` }, token: registered.body.verification.pendingToken });
    assert.equal(moved.status, 200);
  }

  const refused = await app.register(VICTIM);
  assert.equal(refused.status, 429);
  assert.equal(refused.body.code, "RATE_LIMITED");
  assert.ok(Number(refused.headers.get("retry-after")) > 0);
  assert.equal(mailTo(app, /^victim@/).length, 5);
  assert.equal(app.models.User.docs.some((user) => user.email === VICTIM), false);

  app.clock.advance(DAY);
  assert.equal((await app.register(VICTIM)).status, 201);
});

test("plus-tag aliases share one mailbox budget for registration and email correction", async (t) => {
  const app = await start(t);
  for (let index = 0; index < 5; index += 1) assert.equal((await app.register(`victim+${index}@example.test`)).status, 201);
  assert.equal((await app.register("victim+again@example.test")).status, 429);

  const other = await app.register("someone@example.test");
  app.clock.advance(61 * SECOND);
  const token = other.body.verification.pendingToken;
  const moved = await app.call("PATCH", "/verification/email", { body: { email: "victim+moved@example.test" }, token });
  assert.equal(moved.status, 429);
  assert.equal(moved.body.code, "RATE_LIMITED");
  assert.equal(mailTo(app, /^victim\+/).length, 5);

  const status = await app.call("GET", "/verification", { token });
  assert.equal(status.body.email, "someone@example.test");
  assert.equal(status.body.resendsRemaining, 3, "a refused correction costs the account nothing");
});

test("a genuine customer can register, use every resend, verify and sign in", async (t) => {
  const app = await start(t);
  const registered = await app.register(VICTIM);
  const token = registered.body.verification.pendingToken;
  for (let index = 0; index < 3; index += 1) {
    app.clock.advance(61 * SECOND);
    assert.equal((await app.call("POST", "/verification/resend", { token })).status, 200);
  }
  const link = mailTo(app, /^victim@/).at(-1).payload.text.match(/verify-email\?token=([a-f0-9]{64})/)[1];
  assert.equal((await app.call("POST", "/verify-email", { body: { token: link } })).status, 200);
  app.models.User.docs[0].password = await bcrypt.hash(PASSWORD, 4);
  assert.equal((await app.call("POST", "/login", { body: { email: VICTIM, password: PASSWORD } })).status, 200);
});

test("a distributed sign-up burst stops at the hourly ceiling without affecting existing accounts", async (t) => {
  const models = createModels();
  const clock = createClock();
  const first = await start(t, { models, clock });
  const second = await start(t, { models, clock });
  await addAccount(first, { email: "existing@example.test", password: await bcrypt.hash(PASSWORD, 4) });

  const responses = await Promise.all(Array.from({ length: 30 }, (_, index) => (index % 2 ? first : second).register(`burst-${index}@example.test`)));

  assert.equal(responses.filter((response) => response.status === 201).length, 20);
  assert.equal(responses.filter((response) => response.status === 429 && response.body.code === "RATE_LIMITED").length, 10);
  assert.equal(models.User.docs.length, 21);
  assert.equal(models.EmailOutbox.docs.length, 20);
  assert.equal((await first.call("POST", "/login", { body: { email: "existing@example.test", password: PASSWORD } })).status, 200);
  assert.equal((await first.forgot("existing@example.test")).status, 202);
  assert.equal(first.sent.length, 1);

  clock.advance(HOUR);
  assert.equal((await second.register("later@example.test")).status, 201);
});

test("invalid and duplicate sign-ups use none of the mail budgets", async (t) => {
  const app = await start(t);
  assert.equal((await app.register(VICTIM)).status, 201);
  for (let index = 0; index < 25; index += 1) {
    assert.equal((await app.register(VICTIM)).body.code, "EMAIL_IN_USE");
    assert.equal((await app.register("not-an-email")).status, 400);
  }
  for (let index = 0; index < 19; index += 1) assert.equal((await app.register(`fresh-${index}@example.test`)).status, 201);
});

test("sign-up fails closed, creating nothing, when the mail budget cannot be checked", async (t) => {
  const models = createModels();
  const store = models.RateLimit;
  const failFor = (method) => (filter, ...rest) => {
    if (String(filter.key).startsWith("mail:")) return Promise.reject(new Error("database unavailable"));
    return store[method](filter, ...rest);
  };
  models.RateLimit = { findOneAndUpdate: failFor("findOneAndUpdate"), create: failFor("create"), findOne: failFor("findOne") };
  const app = await start(t, { models });

  const response = await app.register(VICTIM);
  assert.equal(response.status, 503);
  assert.equal(response.body.code, "RATE_LIMIT_UNAVAILABLE");
  assert.equal(models.User.docs.length, 0);
  assert.equal(models.EmailOutbox.docs.length, 0);
});

// --- Mail reservations ---------------------------------------------------------

const createBudget = (RateLimit = createMemoryModel({ uniques: ["key"] })) => {
  const clock = createClock();
  return { clock, budget: createAccountMailBudget({ RateLimit, now: clock.now }) };
};
const reserveTimes = async (count, reserve) => {
  const reservations = [];
  for (let index = 0; index < count; index += 1) reservations.push(await reserve(index));
  return reservations;
};

test("releasing a reservation from an expired window frees nothing in the next one", async () => {
  const { clock, budget } = createBudget();
  const stale = await budget.reserveRecipient(VICTIM);
  clock.advance(DAY);
  await reserveTimes(5, () => budget.reserveRecipient(VICTIM));

  await stale.release();

  assert.equal((await budget.reserveRecipient(VICTIM)).allowed, false);
});

test("a late sign-up release returns only the slots whose window is still open", async () => {
  const { clock, budget } = createBudget();
  const stale = await budget.reserveSignup(VICTIM);
  clock.advance(HOUR);
  await reserveTimes(20, (index) => budget.reserveSignup(`burst-${index}@example.test`));

  await stale.release();

  assert.equal((await budget.reserveSignup("one-more@example.test")).allowed, false, "the new hourly window stays full");
  const mailbox = await reserveTimes(6, () => budget.reserveRecipient(VICTIM));
  assert.deepEqual(mailbox.map((reservation) => reservation.allowed), [true, true, true, true, true, false], "the daily mailbox slot came back");
});

test("releasing one reservation repeatedly, even at once, frees one slot", async () => {
  const { budget } = createBudget();
  const [first] = await reserveTimes(5, () => budget.reserveRecipient(VICTIM));

  await Promise.all([first.release(), first.release(), first.release()]);
  await first.release();

  const next = await reserveTimes(2, () => budget.reserveRecipient(VICTIM));
  assert.deepEqual(next.map((reservation) => reservation.allowed), [true, false]);
});

test("releasing a refused reservation frees nothing", async () => {
  const { budget } = createBudget();
  await reserveTimes(5, () => budget.reserveRecipient(VICTIM));
  const refused = await budget.reserveRecipient(VICTIM);

  await refused.release();

  assert.equal((await budget.reserveRecipient(VICTIM)).allowed, false);
});

test("a sign-up counter outage does not use up the mailbox budget", async () => {
  const store = createMemoryModel({ uniques: ["key"] });
  const guard = (method) => (filter, ...rest) =>
    filter.key === "mail:signups" ? Promise.reject(new Error("database unavailable")) : store[method](filter, ...rest);
  const { budget } = createBudget({ findOneAndUpdate: guard("findOneAndUpdate"), create: guard("create"), findOne: guard("findOne") });

  for (let index = 0; index < 5; index += 1) await assert.rejects(budget.reserveSignup(VICTIM));

  assert.equal((await budget.reserveRecipient(VICTIM)).allowed, true);
});

// --- Request limiter -------------------------------------------------------------

test("IPv6 clients are limited by their /64 network; IPv4-mapped addresses stay separate", async (t) => {
  const app = await start(t);
  const attempt = async (ip) => (await app.call("POST", "/register", { body: {}, ip })).status;

  for (let index = 1; index <= 10; index += 1) assert.equal(await attempt(`2001:db8:1:2::${index}`), 400);
  assert.equal(await attempt("2001:0db8:0001:0002:ffff:ffff:ffff:ffff"), 429);
  assert.equal(await attempt("2001:db8:1:3::1"), 400);

  for (let index = 0; index < 10; index += 1) assert.equal(await attempt("::ffff:203.0.113.5"), 400);
  assert.equal(await attempt("203.0.113.5"), 429);
  assert.equal(await attempt("::ffff:203.0.113.6"), 400);
});

test("a forged X-Forwarded-For prefix cannot rotate the client address", async (t) => {
  const app = await start(t);
  const attempt = async (index) => (await app.call("POST", "/register", { body: {}, ip: `192.0.2.${index}, 203.0.113.77` })).status;
  for (let index = 1; index <= 10; index += 1) assert.equal(await attempt(index), 400);
  assert.equal(await attempt(11), 429);
});

test("limits hold under concurrency even when the unique key index was never provisioned", async () => {
  const RateLimit = createMemoryModel();
  const limiter = createPersistentRateLimiter({ RateLimit, windowMs: MINUTE, max: 5 });

  const results = await Promise.all(Array.from({ length: 20 }, () => limiter.consume("login:ip:203.0.113.1")));

  assert.equal(results.filter((result) => result.allowed).length, 5);
  assert.equal(RateLimit.docs.length, 1);
});

test("the operator index script provisions the rate-limit indexes", () => {
  const { MODELS } = require("../scripts/ensureOrderIndexes");
  assert.ok(MODELS.includes("RateLimit"));
});

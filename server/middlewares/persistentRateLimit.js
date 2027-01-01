const crypto = require("crypto");
const net = require("net");
const { Types } = require("mongoose");

// The counter's _id is derived from its key, so MongoDB's built-in unique _id
// index keeps one counter per key even where the `key` index was never created
// (production connects with autoIndex disabled).
const counterId = (key) => new Types.ObjectId(crypto.createHash("sha256").update(key).digest("hex").slice(0, 24));

// An IPv6 customer holds a whole /64, so limiting single addresses would be free
// to get around. IPv4 (including its IPv6-mapped form) stays per address.
const clientNetwork = (ip) => {
  const address = String(ip || "").split("%")[0];
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return mapped[1];
  if (!net.isIPv6(address)) return address;
  const [head, tail] = address.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(":") : [];
    const restLength = rest.length + (tail.includes(".") ? 1 : 0);
    groups.push(...Array(8 - groups.length - restLength).fill("0"), ...rest);
  }
  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(":")}::/64`;
};

const retryAfterSeconds = (resetAt, time) => Math.max(1, Math.ceil((new Date(resetAt).getTime() - time.getTime()) / 1000));

const createPersistentRateLimiter = ({ RateLimit, windowMs, max, keyFn = (req) => clientNetwork(req.ip), message = "Too many requests, please try again later", now = () => new Date() }) => {
  if (!RateLimit) throw new Error("RateLimit model is required");

  // A slot that is granted also returns its window's resetAt, which refund needs.
  const consume = async (key) => {
    // A duplicate-key race can happen when a new window receives its first
    // concurrent requests. Retry until an atomic operation either consumes a
    // slot or the persisted counter proves the active window is full. A fixed
    // retry budget would incorrectly reject an under-limit request under load.
    for (;;) {
      const time = now();
      const expires = new Date(time.getTime() + windowMs);
      const granted = ({ resetAt }) => ({ allowed: true, retryAfterSeconds: retryAfterSeconds(resetAt, time), resetAt });
      const incremented = await RateLimit.findOneAndUpdate(
        { key, resetAt: { $gt: time }, count: { $lt: max } },
        { $inc: { count: 1 } },
        { new: true }
      );
      if (incremented) return granted(incremented);

      const renewed = await RateLimit.findOneAndUpdate(
        { key, resetAt: { $lte: time } },
        { $set: { count: 1, resetAt: expires } },
        { new: true }
      );
      if (renewed) return granted(renewed);

      try {
        const created = await RateLimit.create({ _id: counterId(key), key, count: 1, resetAt: expires });
        return granted(created);
      } catch (error) {
        if (error?.code !== 11000) throw error;
      }

      const current = await RateLimit.findOne({ key });
      if (current && new Date(current.resetAt) > time && current.count >= max) {
        return { allowed: false, retryAfterSeconds: retryAfterSeconds(current.resetAt, time) };
      }
      // The record was created, renewed, or incremented by another request
      // while this request raced it. Re-evaluate its real persisted state.
    }
  };

  // Gives a slot back when the action it was reserved for did not happen. Only
  // the window that granted it is touched: a renewed window has a later resetAt,
  // so a late release cannot free a slot that someone else is holding.
  const refund = (key, resetAt) => RateLimit.findOneAndUpdate({ key, resetAt: new Date(resetAt), count: { $gt: 0 } }, { $inc: { count: -1 } }, { new: true });

  const middleware = async (req, res, next) => {
    const rawKey = keyFn(req);
    if (rawKey === null || rawKey === undefined) return next();
    try {
      const result = await consume(String(rawKey));
      if (!result.allowed) {
        res.set("Retry-After", String(result.retryAfterSeconds));
        return res.status(429).json({ error: message, code: "RATE_LIMITED" });
      }
      return next();
    } catch {
      return res.status(503).json({ error: "Request protection is temporarily unavailable. Please try again.", code: "RATE_LIMIT_UNAVAILABLE" });
    }
  };

  middleware.consume = consume;
  middleware.refund = refund;
  return middleware;
};

module.exports = { clientNetwork, createPersistentRateLimiter, retryAfterSeconds };

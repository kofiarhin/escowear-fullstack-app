// Durable budgets for verification email (#68), kept in the shared rate-limit
// collection so they hold across instances and restarts. A reservation is taken
// before anything is created or sent and released if nothing ends up happening.
// A release counts once, and only against the window that granted the slot.
const crypto = require("crypto");
const { ACCOUNT_MAIL } = require("../config/verification");
const { createPersistentRateLimiter } = require("../middlewares/persistentRateLimit");

// The mailbox rather than its spelling: plus-tags all reach the same inbox.
// Hashed, so no address is stored in the counter.
const recipientKey = (email) => {
  const at = email.lastIndexOf("@");
  const mailbox = `${email.slice(0, at).split("+")[0]}${email.slice(at)}`;
  return `mail:recipient:${crypto.createHash("sha256").update(mailbox).digest("hex")}`;
};

const createAccountMailBudget = ({ RateLimit, now }) => {
  const limiter = (max, windowMs) => createPersistentRateLimiter({ RateLimit, now, max, windowMs });
  const recipients = limiter(ACCOUNT_MAIL.recipientMax, ACCOUNT_MAIL.recipientWindowMs);
  const signups = limiter(ACCOUNT_MAIL.signupMax, ACCOUNT_MAIL.signupWindowMs);

  const take = async (counter, key) => {
    const { allowed, retryAfterSeconds, resetAt } = await counter.consume(key);
    const giveBack = async () => {
      if (!allowed) return;
      try {
        await counter.refund(key, resetAt);
      } catch {
        // The budget just stays one slot tighter until its window expires.
      }
    };
    // Kept after the first call, so repeated or concurrent releases share it.
    let released;
    const release = () => (released ||= giveBack());
    return { allowed, retryAfterSeconds, release };
  };

  const reserveRecipient = (email) => take(recipients, recipientKey(email));

  const reserveSignup = async (email) => {
    const recipient = await reserveRecipient(email);
    if (!recipient.allowed) return recipient;
    let signup;
    try {
      signup = await take(signups, "mail:signups");
    } catch (error) {
      await recipient.release();
      throw error;
    }
    if (!signup.allowed) {
      await recipient.release();
      return signup;
    }
    return { allowed: true, release: () => Promise.all([recipient.release(), signup.release()]) };
  };

  return { reserveRecipient, reserveSignup };
};

module.exports = { createAccountMailBudget };

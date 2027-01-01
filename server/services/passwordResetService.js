const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { createTransportFromEnv, safeSmtpFailureDiagnostic } = require("../emails/transports");
const { verificationState } = require("./verificationState");

const RESET_TTL_MS = 30 * 60 * 1000;
const PASSWORD_MIN = 10;
const PASSWORD_MAX = 128;
const GENERIC_RESET_MESSAGE = "If an account matches that email address, we have sent password reset instructions.";
const INVALID_RESET_MESSAGE = "This password reset link is invalid or has expired.";
const DEVELOPMENT_PUBLIC_URL = "http://localhost:3000";

// Reset email is bounded per account, not refused per requester, so nobody can
// use up another customer's recovery (#68): a repeat inside the cooldown keeps
// the link already sent, and even under constant requests a new link is
// available as soon as the previous one has expired.
const RESET_MAIL = Object.freeze({
  cooldownMs: 5 * 60 * 1000,
  // After this many emails in the window, the cooldown grows to one link lifetime.
  burst: 5,
  windowMs: 24 * 60 * 60 * 1000,
  sustainedCooldownMs: RESET_TTL_MS,
});

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const normalizeEmail = (value) => (typeof value === "string" && value.trim() ? value.trim().toLowerCase() : null);
const passwordError = (password) =>
  typeof password !== "string" || password.length < PASSWORD_MIN || password.length > PASSWORD_MAX
    ? `Password must be ${PASSWORD_MIN}-${PASSWORD_MAX} characters`
    : null;

const resetBaseUrlFor = (env = process.env) => (env.NODE_ENV === "production" ? env.ESCOWEAR_PUBLIC_URL : DEVELOPMENT_PUBLIC_URL);

const resetLink = (baseUrl, token) => {
  const normalizedBaseUrl = String(baseUrl || "").replace(/\/+$/, "");
  const parsed = new URL(normalizedBaseUrl);
  if (!/^https?:$/.test(parsed.protocol)) throw new Error("Invalid public application URL");
  return `${normalizedBaseUrl}/reset-password?token=${encodeURIComponent(token)}`;
};

const resetEmail = (link) => ({
  subject: "Reset your EscoWear password",
  text: [
    "We received a request to reset your EscoWear password.",
    "",
    `Reset your password: ${link}`,
    "",
    "This link expires in 30 minutes and can only be used once.",
    "If you did not request a password reset, you can safely ignore this email.",
    "",
    "Thank you,",
    "EscoWear",
  ].join("\n"),
});

const createPasswordResetService = ({
  User,
  publicBaseUrl,
  env = process.env,
  transportFactory = () => createTransportFromEnv(),
  randomBytes = crypto.randomBytes,
  now = () => new Date(),
  logger = console,
} = {}) => {
  // Takes the account's next send slot and stores the new token in one atomic
  // update, so concurrent requests on any instance send at most one email.
  // Returns the earlier sends, or null while the account is cooling down.
  const claimSend = async (user, time, token) => {
    const recent = (user.passwordResetSends || []).map((sent) => new Date(sent)).filter((sent) => time - sent < RESET_MAIL.windowMs);
    const last = user.passwordResetRequestedAt ? new Date(user.passwordResetRequestedAt) : null;
    const cooldownMs = recent.length >= RESET_MAIL.burst ? RESET_MAIL.sustainedCooldownMs : RESET_MAIL.cooldownMs;
    if (last && time - last < cooldownMs) return null;
    const claimed = await User.updateOne(
      { _id: user._id, passwordResetRequestedAt: last || { $exists: false } },
      { $set: { ...token, passwordResetRequestedAt: time, passwordResetSends: [...recent, time] } }
    );
    return claimed.matchedCount ? recent : null;
  };

  const deliver = async ({ user, token, tokenHash, expiresAt, recent }) => {
    let transport;
    try {
      // Resolve the origin when handling the request so it cannot be captured
      // before dotenv loads. Local emails must never point to production.
      const link = resetLink(publicBaseUrl === undefined ? resetBaseUrlFor(env) : publicBaseUrl, token);
      transport = transportFactory();
      if (!transport) throw new Error("Email transport unavailable");
      const emailMessage = resetEmail(link);
      await transport.send({
        to: user.email,
        ...emailMessage,
        idempotencyKey: `password-reset:${user._id}:${expiresAt.getTime()}`,
      });
    } catch (error) {
      // Do not retain a credential the customer did not receive, and let them
      // try again at once. Matching the hash keeps a newer request's token.
      await User.updateOne(
        { _id: user._id, passwordResetToken: tokenHash },
        { $set: { passwordResetSends: recent }, $unset: { passwordResetToken: 1, passwordResetExpires: 1, passwordResetRequestedAt: 1 } }
      );
      // Tokens, passwords, addresses and provider responses are never logged.
      logger.warn(`Password reset email could not be sent (${safeSmtpFailureDiagnostic(error)})`);
    } finally {
      if (transport?.close) transport.close();
    }
  };

  const requestReset = async ({ email }) => {
    const accepted = { message: GENERIC_RESET_MESSAGE };
    const normalizedEmail = normalizeEmail(email);
    if (!normalizedEmail) return accepted;

    const user = await User.findOne({ email: normalizedEmail });
    const time = now();
    // Blocked and expired accounts cannot sign in, so a link would be useless.
    if (!user || user.blocked || verificationState(user, time) === "expired") return accepted;

    const token = randomBytes(32).toString("hex");
    const tokenHash = sha256(token);
    const expiresAt = new Date(time.getTime() + RESET_TTL_MS);
    const recent = await claimSend(user, time, { passwordResetToken: tokenHash, passwordResetExpires: expiresAt });
    if (!recent) return accepted;

    // Not awaited: waiting on the mail server would reveal, by response time,
    // which addresses have accounts.
    deliver({ user, token, tokenHash, expiresAt, recent }).catch((error) => logger.warn(`Password reset cleanup failed (${error.name})`));
    return accepted;
  };

  const resetPassword = async ({ token, password }) => {
    const error = passwordError(password);
    if (error) return { error };
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/i.test(token)) return { error: INVALID_RESET_MESSAGE };

    const passwordHash = await bcrypt.hash(password, 10);
    const user = await User.findOneAndUpdate(
      {
        passwordResetToken: sha256(token),
        passwordResetExpires: { $gt: now() },
      },
      {
        $set: { password: passwordHash },
        $inc: { sessionVersion: 1 },
        // Only the mailbox owner can get here, so the next request need not wait.
        $unset: { passwordResetToken: 1, passwordResetExpires: 1, passwordResetRequestedAt: 1 },
      },
      { new: true }
    );
    if (!user) return { error: INVALID_RESET_MESSAGE };
    return { message: "Your password has been reset. You can now sign in." };
  };

  return { requestReset, resetPassword };
};

module.exports = {
  GENERIC_RESET_MESSAGE,
  INVALID_RESET_MESSAGE,
  PASSWORD_MAX,
  PASSWORD_MIN,
  RESET_TTL_MS,
  createPasswordResetService,
  passwordError,
  resetBaseUrlFor,
  sha256,
};

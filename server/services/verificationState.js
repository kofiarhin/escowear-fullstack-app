// "not_required" = existing account; "expired" applies even before cleanup runs.
const verificationState = (user, now = new Date()) => {
  if (!user?.verificationRequired) return "not_required";
  if (user.emailVerifiedAt) return "verified";
  if (user.verificationExpiredAt || (user.verificationDeadline && new Date(user.verificationDeadline) <= now)) return "expired";
  return "pending";
};

module.exports = { verificationState };

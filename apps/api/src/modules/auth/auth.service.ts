import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { eq, sql, inArray } from 'drizzle-orm';
import { db } from '../../lib/db.js';
import { verifyFirebasePhoneToken } from '../../lib/firebase-auth.js';
import { redis, OTP_TTL } from '../../lib/redis.js';
import { signAccessToken, signRefreshToken, verifyRefreshToken } from '../../lib/jwt.js';
import { sendOtp as dispatchSms } from '../../lib/sms.js';
import { verifyPassword, hashPassword } from '../../lib/password.js';
import { sendEmail, passwordResetEmail } from '../../lib/mailer.js';
import { getStaffRoleIds, getStaffPermissions } from '../../lib/permissions.js';
import { logger } from '../../lib/logger.js';
import { istDay } from '../../lib/ist.js';
import { getSettings } from '../settings/settings.service.js';
import { users, refreshTokens, staffRoles } from '../../../drizzle/schema.js';

const OTP_RATE_LIMIT_TTL = 60; // 1 resend per minute
const ACCESS_TOKEN_EXPIRY_MS = 15 * 60 * 1000;

// ── Account lockout (per-email, layered on top of the IP rate limit) ──────────
const LOGIN_MAX_FAILS = 8;
const LOGIN_LOCK_TTL = 15 * 60; // seconds

async function assertNotLocked(email: string): Promise<void> {
  if (await redis.get(`lockuntil:${email}`)) {
    throw Object.assign(new Error('Too many failed attempts. Try again in a few minutes.'), {
      statusCode: 423,
      code: 'ACCOUNT_LOCKED',
    });
  }
}

async function recordLoginFail(email: string): Promise<void> {
  const key = `loginfail:${email}`;
  const n = await redis.incr(key);
  if (n === 1) await redis.expire(key, LOGIN_LOCK_TTL);
  if (n >= LOGIN_MAX_FAILS) await redis.set(`lockuntil:${email}`, '1', 'EX', LOGIN_LOCK_TTL);
}

async function clearLoginFails(email: string): Promise<void> {
  await redis.del(`loginfail:${email}`, `lockuntil:${email}`);
}
const REFRESH_TOKEN_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;

// ── Sign-in codes sent by SMS from this server ──────────────────────────────
// The app asks POST /send-otp how to verify a number. While the smsOtpEnabled
// setting is off (the default) the answer is always "firebase" and nothing
// below sends anything. Once it is on, the server sends the code through the
// SMS provider in lib/sms.ts, which costs a small fraction of a Firebase SMS,
// and still answers "firebase" whenever it cannot or should not send: a
// provider outage, an empty balance or a flood of requests must never be what
// locks a student out.
const OTP_MAX_PER_PHONE_PER_DAY = 5;
const OTP_MAX_WRONG_ATTEMPTS = 5;
const OTP_PROVIDER_TIMEOUT_MS = 10_000;
// Day counters carry their IST date in the key. The expiry only has to outlive
// that day, so Redis clears them away by itself.
const OTP_DAY_COUNTER_TTL = 2 * 24 * 60 * 60;

export type OtpDelivery = { method: 'sms'; resendAfter: number } | { method: 'firebase' };

function generateOtp(): string {
  // randomInt is uniform and unpredictable. Math.random is neither, and this
  // code is all that stands between a phone number and its account.
  return randomInt(100_000, 1_000_000).toString();
}

function otpKey(phone: string): string {
  return `otp:${phone}`;
}

function otpRateLimitKey(phone: string): string {
  return `otp_rate:${phone}`;
}

function otpWrongKey(phone: string): string {
  return `otp_wrong:${phone}`;
}

function otpPhoneDayKey(phone: string, day: string): string {
  return `otp_day:${day}:${phone}`;
}

function otpGlobalDayKey(day: string): string {
  return `otp_sent:${day}`;
}

function otpRateLimited(message: string, retryAfter: number): Error {
  return Object.assign(new Error(message), { statusCode: 429, code: 'OTP_RATE_LIMITED', retryAfter });
}

function invalidOtp(): Error {
  return Object.assign(new Error('Invalid or expired OTP'), { statusCode: 401, code: 'INVALID_OTP' });
}

/**
 * Whether the server sends codes itself today, and how many at most.
 *
 * A settings read that fails must not take sign-in down with it. The answer
 * is then "no", which is exactly how the app behaved before the switch existed.
 */
async function smsOtpPolicy(): Promise<{ enabled: boolean; dailyCap: number }> {
  try {
    const settings = await getSettings();
    return { enabled: settings.smsOtpEnabled, dailyCap: settings.smsOtpDailyCap };
  } catch (err) {
    logger.warn({ reason: err instanceof Error ? err.message : 'unknown' }, 'Could not read the SMS OTP settings, handing sign-in to Firebase');
    return { enabled: false, dailyCap: 0 };
  }
}

/** Turns a provider that never answers into an ordinary failure. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('SMS provider did not answer in time')), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

// ── Send OTP ──────────────────────────────────────────────────────────────────
/**
 * Decides how this number gets verified and, when it is by SMS, sends the code.
 *
 * Throws OTP_RATE_LIMITED (429) only for a second request inside the same
 * minute. Every other reason not to send resolves to "firebase", never to an
 * error.
 */
export async function requestPhoneOtp(phone: string): Promise<OtpDelivery> {
  const policy = await smsOtpPolicy();
  if (!policy.enabled) return { method: 'firebase' };

  const day = istDay();
  const phoneDayKey = otpPhoneDayKey(phone, day);
  const globalDayKey = otpGlobalDayKey(day);

  // One number gets a handful of our codes a day. More than that is somebody
  // guessing, or using us to pester the number's owner. It is not refused:
  // whoever asked five times need not be the owner, and refusing would let
  // anyone lock a student out for the day just by knowing their number.
  // Firebase takes over for that number instead, and sends nothing unless the
  // request comes from a genuine copy of the app.
  const sentToPhone = Number(await redis.get(phoneDayKey)) || 0;
  if (sentToPhone >= OTP_MAX_PER_PHONE_PER_DAY) {
    logger.warn({ limit: OTP_MAX_PER_PHONE_PER_DAY }, 'SMS OTP daily limit reached for one number, handing its sign-in to Firebase');
    return { method: 'firebase' };
  }

  // The whole academy has a daily ceiling too. Past it Firebase takes over:
  // its requests are tied to a genuine copy of the app, ours are only
  // rate limited, so a flood stops costing us anything.
  const sentToday = Number(await redis.get(globalDayKey)) || 0;
  if (sentToday >= policy.dailyCap) {
    logger.warn({ sentToday, dailyCap: policy.dailyCap }, 'SMS OTP daily cap reached, handing sign-in to Firebase');
    return { method: 'firebase' };
  }

  // One code a minute per number. NX makes taking the lock a single step, so
  // two requests arriving together cannot both send.
  const rateLimitKey = otpRateLimitKey(phone);
  const locked = await redis.set(rateLimitKey, '1', 'EX', OTP_RATE_LIMIT_TTL, 'NX');
  if (!locked) {
    const ttl = await redis.ttl(rateLimitKey);
    throw otpRateLimited('Please wait before requesting another OTP', ttl > 0 ? ttl : OTP_RATE_LIMIT_TTL);
  }

  // A new code starts with a clean slate of wrong guesses.
  const otp = generateOtp();
  await redis.pipeline().set(otpKey(phone), otp, 'EX', OTP_TTL).del(otpWrongKey(phone)).exec();

  try {
    await withTimeout(dispatchSms(phone, otp), OTP_PROVIDER_TIMEOUT_MS);
  } catch (err) {
    // Nothing reached the phone, so leave nothing behind: no code that can
    // never be typed, no lock that would make the user wait, nothing counted.
    // Only the message is logged; the error itself may carry request details.
    await redis.del(otpKey(phone), rateLimitKey);
    logger.error({ reason: err instanceof Error ? err.message : 'unknown' }, 'SMS OTP provider failed, handing sign-in to Firebase');
    return { method: 'firebase' };
  }

  await redis
    .pipeline()
    .incr(phoneDayKey)
    .expire(phoneDayKey, OTP_DAY_COUNTER_TTL)
    .incr(globalDayKey)
    .expire(globalDayKey, OTP_DAY_COUNTER_TTL)
    .exec();

  return { method: 'sms', resendAfter: OTP_RATE_LIMIT_TTL };
}

// ── Verify OTP & issue tokens ─────────────────────────────────────────────────
function sameCode(expected: string, given: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  // timingSafeEqual throws on unequal lengths, and the length is no secret.
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function verifyOtpAndIssueTokens(phone: string, otp: string) {
  const key = otpKey(phone);
  const stored = await redis.get(key);
  if (!stored) throw invalidOtp();

  if (!sameCode(stored, otp)) {
    // Six digits is a million possibilities, which is nothing to a script.
    // A code survives only a few wrong guesses, then it has to be requested
    // again, and requesting is rate limited.
    const wrongKey = otpWrongKey(phone);
    const wrong = await redis.incr(wrongKey);
    if (wrong === 1) await redis.expire(wrongKey, OTP_TTL);
    if (wrong >= OTP_MAX_WRONG_ATTEMPTS) {
      await redis.del(key, wrongKey);
      throw Object.assign(new Error('Too many wrong codes. Please request a new one.'), {
        statusCode: 429,
        code: 'OTP_ATTEMPTS_EXCEEDED',
      });
    }
    throw invalidOtp();
  }

  // Single use. DEL reports how many keys it removed, so of two requests
  // racing with the same correct code only one gets past this line.
  const consumed = await redis.del(key);
  await redis.del(otpWrongKey(phone));
  if (consumed === 0) throw invalidOtp();

  return signInVerifiedPhone(phone);
}

// ── Signing in a verified phone number ───────────────────────────────────────
/**
 * Finds the account behind a verified number, whichever way it was verified.
 *
 * A verified number is always E.164 (+919876543210), but users.phone was filled
 * in long before any format was enforced and production holds a mix: some
 * rows are E.164, some are bare ten digits, a couple are neither. An exact
 * match would hand a student who signed up months ago a brand-new empty
 * account and quietly strand their enrolments, progress and fee records, so
 * an exact miss falls back to comparing the last ten digits.
 *
 * The adopted row is deliberately *not* rewritten to E.164 here: leads.phone
 * is matched against users.phone verbatim (see ensureLead in
 * enrollment.service), so silently changing one without the other would break
 * the CRM link for exactly the students this is trying to protect. Aligning
 * both is a one-off data migration, not a side effect of signing in.
 */
async function findUserByVerifiedPhone(phoneE164: string) {
  // Match on the last ten digits rather than the string, so "+919526374215"
  // and "9526374215" are understood to be the same person. Note this cannot
  // use idx_users_phone, but it only runs at sign-in and the table is small.
  const last10 = phoneE164.replace(/\D/g, '').slice(-10);
  const matches = await db
    .select()
    .from(users)
    .where(sql`right(regexp_replace(${users.phone}, '[^0-9]', '', 'g'), 10) = ${last10}`)
    .limit(2);

  // More than one row claims this number. Preferring the E.164 one would look
  // tidy and be wrong: in production the E.164 row is the empty duplicate and
  // the ten-digit row is the student with the enrolments. There is no rule
  // that reliably picks the real account, and guessing signs someone into
  // somebody else's, so refuse and make a human merge them.
  if (matches.length > 1) {
    logger.error({ last10 }, 'Multiple user rows share this phone number — cannot resolve sign-in');
    throw Object.assign(new Error('There is a problem with your account. Please contact the academy.'), {
      statusCode: 409,
      code: 'AMBIGUOUS_PHONE_RECORD',
    });
  }

  return matches[0];
}

/**
 * Signs in whoever owns a number that has just been proved, by our own SMS
 * code or by Firebase. Both ways end here on purpose: first-login creation,
 * the suspension check and token issuance are identical, so app leads, lead
 * matching and admissions key on phone the same way whichever one was used.
 */
async function signInVerifiedPhone(phoneE164: string) {
  let user = await findUserByVerifiedPhone(phoneE164);

  if (!user) {
    [user] = await db
      .insert(users)
      .values({ phone: phoneE164, name: 'New User', role: 'student' })
      .returning();
  }

  if (!user!.isActive) {
    throw Object.assign(new Error('Your account has been suspended'), {
      statusCode: 403,
      code: 'ACCOUNT_SUSPENDED',
    });
  }

  return issueTokenPair(user!);
}

// ── Firebase phone sign-in ────────────────────────────────────────────────────
/**
 * Exchanges a Firebase phone-auth ID token for our own token pair. Firebase
 * replaces only the "prove this phone belongs to you" step.
 */
export async function verifyFirebasePhoneAndIssueTokens(idToken: string) {
  const { phone } = await verifyFirebasePhoneToken(idToken);
  return signInVerifiedPhone(phone);
}

// ── Email + password login ────────────────────────────────────────────────────
// Primarily for admin/instructor. Also allows students who have an explicit
// password set (e.g. test accounts) — students without one still use OTP,
// since loginWithPassword requires a non-null passwordHash below.
export async function loginWithPassword(email: string, password: string) {
  // One generic error for every failure mode — never reveal which check failed
  const invalid = () =>
    Object.assign(new Error('Invalid email or password'), {
      statusCode: 401,
      code: 'INVALID_CREDENTIALS',
    });

  await assertNotLocked(email);

  const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);

  const ok = !!user && !!user.passwordHash && (await verifyPassword(password, user.passwordHash));
  if (!ok) {
    await recordLoginFail(email);
    throw invalid();
  }

  if (!user!.isActive) {
    throw Object.assign(new Error('Your account has been suspended'), {
      statusCode: 403,
      code: 'ACCOUNT_SUSPENDED',
    });
  }

  await clearLoginFails(email);

  return issueTokenPair(user!);
}

// ── Request a password reset ─────────────────────────────────────────────────
// Always resolves without revealing whether the email exists. Only admin/
// instructor accounts (the ones that use password login) get a reset link.
const RESET_TTL = 30 * 60; // 30 minutes
const RESET_RATE_TTL = 60; // 1 request per minute per account

function resetTokenKey(token: string): string {
  return `pwreset:${token}`;
}

export async function requestPasswordReset(email: string): Promise<void> {
  const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  if (!user || (user.role !== 'admin' && user.role !== 'instructor' && user.role !== 'staff') || !user.isActive) {
    return; // silent — never disclose account existence
  }

  // Per-account throttle so the endpoint can't be used to spam an inbox
  const rateKey = `pwreset_rate:${user.id}`;
  if (await redis.get(rateKey)) return;
  await redis.set(rateKey, '1', 'EX', RESET_RATE_TTL);

  const token = randomBytes(32).toString('hex');
  await redis.set(resetTokenKey(token), user.id, 'EX', RESET_TTL);

  const adminBase = process.env['ADMIN_BASE_URL'] ?? 'https://admin.inspiroiasacademy.in';
  const resetUrl = `${adminBase}/reset-password?token=${token}`;
  const { subject, html } = passwordResetEmail(user.name, resetUrl);
  await sendEmail({ to: email, subject, html });
}

// ── Reset password using a token ─────────────────────────────────────────────
export async function resetPassword(token: string, newPassword: string): Promise<void> {
  const key = resetTokenKey(token);
  const userId = await redis.get(key);
  if (!userId) {
    throw Object.assign(new Error('This reset link is invalid or has expired'), {
      statusCode: 400,
      code: 'INVALID_RESET_TOKEN',
    });
  }

  const hash = await hashPassword(newPassword);
  const [updated] = await db
    .update(users)
    .set({ passwordHash: hash, updatedAt: new Date() })
    .where(eq(users.id, userId))
    .returning();

  if (!updated) {
    throw Object.assign(new Error('Account not found'), { statusCode: 404, code: 'USER_NOT_FOUND' });
  }

  // Single-use token, and sign out every existing session for safety.
  await redis.del(key);
  await db.delete(refreshTokens).where(eq(refreshTokens.userId, userId));
}

// ── Refresh access token ──────────────────────────────────────────────────────
export async function rotateRefreshToken(oldToken: string) {
  // Verify the refresh token signature
  const { sub: userId } = await verifyRefreshToken(oldToken).catch(() => {
    throw Object.assign(new Error('Invalid refresh token'), {
      statusCode: 401,
      code: 'INVALID_REFRESH_TOKEN',
    });
  });

  // Confirm it exists in DB (rotation check — each token is single-use)
  const [stored] = await db
    .select()
    .from(refreshTokens)
    .where(eq(refreshTokens.token, oldToken))
    .limit(1);

  if (!stored) {
    // Token reuse detected — possible theft. Invalidate ALL tokens for this user.
    await db.delete(refreshTokens).where(eq(refreshTokens.userId, userId));
    throw Object.assign(new Error('Refresh token reuse detected'), {
      statusCode: 401,
      code: 'TOKEN_REUSE',
    });
  }

  // Delete the consumed token
  await db.delete(refreshTokens).where(eq(refreshTokens.token, oldToken));

  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user || !user.isActive) {
    throw Object.assign(new Error('User not found or suspended'), {
      statusCode: 401,
      code: 'INVALID_USER',
    });
  }

  return issueTokenPair(user);
}

// ── Logout (blacklist access token + delete refresh) ─────────────────────────
export async function logout(accessToken: string, refreshToken?: string): Promise<void> {
  // Blacklist the access token for its remaining TTL
  await redis.set(`blacklist:${accessToken}`, '1', 'EX', ACCESS_TOKEN_EXPIRY_MS / 1000);

  if (refreshToken) {
    await db.delete(refreshTokens).where(eq(refreshTokens.token, refreshToken));
  }
}

type StaffRoleRef = { id: string; name: string; slug: string };

// Resolve the effective permission set + staff roles for a user. Admins
// implicitly hold every permission ('*'). Staff may hold several roles and get
// the union of their permissions; staffRole stays as the main one for screens
// that show a single role.
async function permissionPayload(user: {
  id: string;
  role: string;
  staffRoleId?: string | null;
}): Promise<{ permissions: string[]; staffRole: StaffRoleRef | null; staffRoles: StaffRoleRef[] }> {
  if (user.role === 'admin') return { permissions: ['*'], staffRole: null, staffRoles: [] };
  if (user.role === 'staff') {
    const ids = await getStaffRoleIds(user.id);
    if (ids.length) {
      const [permissions, roles] = await Promise.all([
        getStaffPermissions(user.id),
        db.select({ id: staffRoles.id, name: staffRoles.name, slug: staffRoles.slug }).from(staffRoles).where(inArray(staffRoles.id, ids)),
      ]);
      const main = roles.find((r) => r.id === user.staffRoleId) ?? roles[0] ?? null;
      return { permissions, staffRole: main, staffRoles: roles };
    }
  }
  return { permissions: [], staffRole: null, staffRoles: [] };
}

// ── Shared: issue access + refresh pair ──────────────────────────────────────
async function issueTokenPair(user: {
  id: string;
  role: 'student' | 'instructor' | 'admin' | 'staff';
  name: string;
  phone: string;
  avatarUrl: string | null;
  email?: string | null;
  staffRoleId?: string | null;
}) {
  const [accessToken, newRefreshToken, perms, mustReset] = await Promise.all([
    signAccessToken({ sub: user.id, role: user.role }),
    signRefreshToken(user.id),
    permissionPayload(user),
    redis.get(`forcereset:${user.id}`),
  ]);

  // Persist refresh token
  await db.insert(refreshTokens).values({
    userId: user.id,
    token: newRefreshToken,
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_EXPIRY_MS),
  });

  return {
    accessToken,
    refreshToken: newRefreshToken,
    user: {
      id: user.id,
      name: user.name,
      phone: user.phone,
      email: user.email ?? null,
      role: user.role,
      avatarUrl: user.avatarUrl,
      permissions: perms.permissions,
      staffRole: perms.staffRole,
      staffRoles: perms.staffRoles,
      mustChangePassword: mustReset === '1',
    },
  };
}

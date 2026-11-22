import type { FastifyInstance } from 'fastify';
import {
  sendOtpSchema,
  verifyOtpSchema,
  firebasePhoneSchema,
  loginSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
} from './auth.schema.js';
import {
  requestPhoneOtp,
  verifyOtpAndIssueTokens,
  verifyFirebasePhoneAndIssueTokens,
  loginWithPassword,
  rotateRefreshToken,
  requestPasswordReset,
  resetPassword,
  logout,
} from './auth.service.js';

const REFRESH_COOKIE = 'inspiro_refresh';
const COOKIE_OPTS = {
  httpOnly: true,
  secure: process.env['NODE_ENV'] === 'production',
  sameSite: 'strict' as const,
  path: '/api/v1/auth',
  maxAge: 30 * 24 * 60 * 60, // 30 days in seconds
};

/** One number asking for codes too often: thrown by requestPhoneOtp with the wait in seconds. */
function isOtpRateLimit(err: unknown): err is Error & { retryAfter: number } {
  return (
    err instanceof Error &&
    (err as { code?: unknown }).code === 'OTP_RATE_LIMITED' &&
    typeof (err as { retryAfter?: unknown }).retryAfter === 'number'
  );
}

export default async function authRoutes(app: FastifyInstance) {
  // ── POST /send-otp ──────────────────────────────────────────────────────────
  // The app asks here first how a number is to be verified. "sms": we have
  // sent a code, and it comes back to /verify-otp. "firebase": verify on the
  // device with Firebase and exchange the result at /phone/firebase. Which one
  // is the academy's choice (the smsOtpEnabled setting), not the app's.
  app.post('/send-otp', {
    config: {
      rateLimit: { max: 10, timeWindow: '1m' },
    },
    schema: {
      body: {
        type: 'object',
        required: ['phone'],
        properties: {
          phone: { type: 'string' },
        },
      },
    },
  }, async (req, reply) => {
    const parsed = sendOtpSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Invalid phone number', details: parsed.error.flatten() },
      });
    }

    try {
      const delivery = await requestPhoneOtp(parsed.data.phone);
      return reply.send({
        success: true,
        data:
          delivery.method === 'sms'
            ? { method: delivery.method, resendAfter: delivery.resendAfter, message: 'OTP sent' }
            : { method: delivery.method, message: 'Verify this number on the device' },
      });
    } catch (err) {
      // The shared error handler sends code and message only. A client has to
      // know how long to wait, so this one error is answered here.
      if (!isOtpRateLimit(err)) throw err;
      return reply
        .status(429)
        .header('Retry-After', String(err.retryAfter))
        .send({
          success: false,
          error: { code: 'OTP_RATE_LIMITED', message: err.message, details: { retryAfter: err.retryAfter } },
        });
    }
  });

  // ── POST /verify-otp ────────────────────────────────────────────────────────
  app.post('/verify-otp', {
    config: {
      rateLimit: { max: 10, timeWindow: '1m' },
    },
    schema: {
      body: {
        type: 'object',
        required: ['phone', 'otp'],
        properties: {
          phone: { type: 'string' },
          otp: { type: 'string' },
        },
      },
    },
  }, async (req, reply) => {
    const parsed = verifyOtpSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Invalid input', details: parsed.error.flatten() },
      });
    }

    const { phone, otp } = parsed.data;
    const tokens = await verifyOtpAndIssueTokens(phone, otp);

    // Refresh token → httpOnly cookie; access token → response body
    reply.setCookie(REFRESH_COOKIE, tokens.refreshToken, COOKIE_OPTS);

    return reply.send({
      success: true,
      data: {
        accessToken: tokens.accessToken,
        user: tokens.user,
      },
    });
  });

  // ── POST /phone/firebase ────────────────────────────────────────────────────
  // Firebase Authentication handles SMS delivery and code entry on the device;
  // the app sends us the resulting ID token and we exchange it for our own
  // tokens. Same outcome as /verify-otp, without needing DLT-approved SMS
  // templates. Builds that predate /send-otp's "method" answer use only this
  // route, and newer ones come here whenever /send-otp says "firebase".
  app.post('/phone/firebase', {
    config: {
      rateLimit: { max: 10, timeWindow: '1m' },
    },
    schema: {
      body: {
        type: 'object',
        required: ['idToken'],
        properties: {
          idToken: { type: 'string' },
        },
      },
    },
  }, async (req, reply) => {
    const parsed = firebasePhoneSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Invalid input', details: parsed.error.flatten() },
      });
    }

    const tokens = await verifyFirebasePhoneAndIssueTokens(parsed.data.idToken);

    reply.setCookie(REFRESH_COOKIE, tokens.refreshToken, COOKIE_OPTS);

    return reply.send({
      success: true,
      data: {
        accessToken: tokens.accessToken,
        user: tokens.user,
      },
    });
  });

  // ── POST /login (email + password — admin/instructor only) ────────────────
  app.post('/login', {
    config: {
      // Stricter than OTP: passwords are brute-forceable
      rateLimit: { max: 5, timeWindow: '1m' },
    },
  }, async (req, reply) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Invalid input', details: parsed.error.flatten() },
      });
    }

    const tokens = await loginWithPassword(parsed.data.email, parsed.data.password);

    reply.setCookie(REFRESH_COOKIE, tokens.refreshToken, COOKIE_OPTS);

    return reply.send({
      success: true,
      data: {
        accessToken: tokens.accessToken,
        user: tokens.user,
      },
    });
  });

  // ── POST /forgot-password ─────────────────────────────────────────────────
  app.post('/forgot-password', {
    config: { rateLimit: { max: 5, timeWindow: '1m' } },
  }, async (req, reply) => {
    const parsed = forgotPasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Enter a valid email address' },
      });
    }
    // Never reveal whether the account exists — always the same response.
    await requestPasswordReset(parsed.data.email);
    return reply.send({
      success: true,
      data: { message: 'If an account exists for that email, a reset link has been sent.' },
    });
  });

  // ── POST /reset-password ──────────────────────────────────────────────────
  app.post('/reset-password', {
    config: { rateLimit: { max: 10, timeWindow: '1m' } },
  }, async (req, reply) => {
    const parsed = resetPasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Password must be at least 8 characters', details: parsed.error.flatten() },
      });
    }
    await resetPassword(parsed.data.token, parsed.data.password);
    return reply.send({ success: true, data: { message: 'Password updated. You can now sign in.' } });
  });

  // ── POST /refresh ───────────────────────────────────────────────────────────
  app.post('/refresh', {
    config: {
      rateLimit: { max: 30, timeWindow: '1m' },
    },
  }, async (req, reply) => {
    const oldToken = req.cookies[REFRESH_COOKIE];
    if (!oldToken) {
      return reply.status(401).send({
        success: false,
        error: { code: 'MISSING_REFRESH_TOKEN', message: 'No refresh token provided' },
      });
    }

    const tokens = await rotateRefreshToken(oldToken);

    reply.setCookie(REFRESH_COOKIE, tokens.refreshToken, COOKIE_OPTS);

    return reply.send({
      success: true,
      data: {
        accessToken: tokens.accessToken,
        user: tokens.user,
      },
    });
  });

  // ── POST /logout ────────────────────────────────────────────────────────────
  app.post('/logout', async (req, reply) => {
    const authHeader = req.headers.authorization ?? '';
    const accessToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const refreshToken = req.cookies[REFRESH_COOKIE];

    if (accessToken) {
      await logout(accessToken, refreshToken);
    }

    reply.clearCookie(REFRESH_COOKIE, { path: '/api/v1/auth' });
    return reply.send({ success: true, data: { message: 'Logged out' } });
  });
}

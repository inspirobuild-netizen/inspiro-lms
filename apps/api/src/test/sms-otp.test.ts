import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { SQL } from 'drizzle-orm';
import { buildApp, inject } from './helpers.js';
import { redis } from '../lib/redis.js';

// Sign-in codes sent by the server itself: POST /send-otp decides between our
// own SMS and Firebase, POST /verify-otp checks a code we sent. Redis is the
// in-memory one every test uses; the database and the SMS provider are stood
// in for here, and the clock is ours so a minute or a day can pass on demand.

type FakeUser = {
  id: string;
  phone: string;
  name: string;
  role: 'student';
  isActive: boolean;
  email: string | null;
  avatarUrl: string | null;
  staffRoleId: string | null;
};

const fake = vi.hoisted(() => ({
  users: [] as FakeUser[],
  settings: new Map<string, boolean | number>(),
  settingsDown: false,
  refreshTokensSaved: 0,
  sendOtp: vi.fn<(phone: string, otp: string) => Promise<void>>(),
}));

vi.mock('../lib/sms.js', () => ({ sendOtp: fake.sendOtp }));

vi.mock('../lib/firebase-auth.js', async (original) => ({
  ...(await original<typeof import('../lib/firebase-auth.js')>()),
  // Stands in for Google's signature check: the token "proves" this number.
  verifyFirebasePhoneToken: vi.fn(async () => ({ phone: '+919876543210' })),
}));

vi.mock('../lib/db.js', async () => {
  const schema = await import('../../drizzle/schema.js');
  const { PgDialect } = await import('drizzle-orm/pg-core');
  const dialect = new PgDialect();

  // Answers a phone lookup the way Postgres would, by reading the condition
  // the service actually built: the last-ten-digits comparison finds a number
  // however it was stored, a plain equality finds only the identical string.
  const usersWhere = (condition: SQL): FakeUser[] => {
    const { sql: text, params } = dialect.sqlToQuery(condition);
    const value = String(params[0]);
    return text.includes('regexp_replace')
      ? fake.users.filter((u) => u.phone.replace(/\D/g, '').slice(-10) === value)
      : fake.users.filter((u) => u.phone === value);
  };

  const db = {
    select: () => ({
      from: (table: unknown) => {
        if (table === schema.appSettings) {
          return fake.settingsDown
            ? Promise.reject(new Error('connect ECONNREFUSED'))
            : Promise.resolve([...fake.settings].map(([key, value]) => ({ key, value })));
        }
        if (table === schema.users) {
          return {
            where: (condition: SQL) => ({
              limit: async (n: number) => usersWhere(condition).slice(0, n),
            }),
          };
        }
        throw new Error('The fake database has no such table');
      },
    }),
    insert: (table: unknown) => ({
      values: (row: Record<string, unknown>) => {
        if (table === schema.users) {
          const created: FakeUser = {
            id: randomUUID(),
            phone: String(row['phone']),
            name: String(row['name']),
            role: 'student',
            isActive: true,
            email: null,
            avatarUrl: null,
            staffRoleId: null,
          };
          fake.users.push(created);
          return { returning: async () => [created] };
        }
        if (table === schema.refreshTokens) {
          fake.refreshTokensSaved += 1;
          return Promise.resolve();
        }
        throw new Error('The fake database has no such table');
      },
    }),
  };
  return { db };
});

const PHONE = '+919876543210';
const SOMEONE_ELSE = '+919812345678';
const MORNING = new Date('2026-11-20T06:00:00.000Z'); // 11:30 in India
const JUST_AFTER_MIDNIGHT_IST = new Date('2026-11-20T18:31:00.000Z'); // 00:01 on the 21st

type Failure = { code: string; message: string; details?: { retryAfter?: number } };
type Envelope<T> = { success: boolean; data: T; error: Failure };
type Delivery = { method: 'sms' | 'firebase'; resendAfter?: number; message: string };
type Session = { accessToken: string; user: { id: string; phone: string; role: string } };

let app: FastifyInstance;

const send = (phone: string = PHONE) =>
  inject<Envelope<Delivery>>(app, 'POST', '/api/v1/auth/send-otp', { body: { phone } });
const verify = (otp: string, phone: string = PHONE) =>
  inject<Envelope<Session>>(app, 'POST', '/api/v1/auth/verify-otp', { body: { phone, otp } });

/** The code the "provider" was last asked to deliver. */
const codeSent = (): string => fake.sendOtp.mock.calls.at(-1)![1];
const aWrongCode = (right: string): string => (right === '000000' ? '111111' : '000000');
const turnSmsOn = (dailyCap?: number): void => {
  fake.settings.set('smsOtpEnabled', true);
  if (dailyCap !== undefined) fake.settings.set('smsOtpDailyCap', dailyCap);
};
const letPass = (seconds: number): void => {
  vi.setSystemTime(new Date(Date.now() + seconds * 1000));
};
const student = (phone: string, isActive = true): FakeUser => ({
  id: randomUUID(),
  phone,
  name: 'Asha Nair',
  role: 'student',
  isActive,
  email: null,
  avatarUrl: null,
  staffRoleId: null,
});
const otpKeys = () => redis.keys('otp*');

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(MORNING);
  app = await buildApp();
});

afterAll(async () => {
  await app.close();
  vi.useRealTimers();
});

beforeEach(async () => {
  vi.setSystemTime(MORNING);
  await redis.flushall();
  fake.users = [];
  fake.settings.clear();
  fake.settingsDown = false;
  fake.refreshTokensSaved = 0;
  fake.sendOtp.mockReset();
  fake.sendOtp.mockResolvedValue(undefined);
});

describe('POST /send-otp with the SMS switch off', () => {
  it('tells the app to use Firebase and sends nothing', async () => {
    const { status, body } = await send();
    expect(status).toBe(200);
    expect(body.data.method).toBe('firebase');
    expect(body.data.resendAfter).toBeUndefined();
    expect(fake.sendOtp).not.toHaveBeenCalled();
    expect(await otpKeys()).toEqual([]);
  });

  it('treats settings it cannot read as off, rather than failing sign-in', async () => {
    fake.settingsDown = true;
    const { status, body } = await send();
    expect(status).toBe(200);
    expect(body.data.method).toBe('firebase');
    expect(fake.sendOtp).not.toHaveBeenCalled();
  });

  it('still refuses a number that is not an Indian mobile', async () => {
    const { status, body } = await send('+14155550123');
    expect(status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('POST /send-otp with the SMS switch on', () => {
  it('sends one six-digit code by SMS and says so', async () => {
    turnSmsOn();
    const { status, body } = await send();
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ method: 'sms', resendAfter: 60 });
    expect(fake.sendOtp).toHaveBeenCalledTimes(1);
    expect(fake.sendOtp.mock.calls[0]![0]).toBe(PHONE);
    expect(codeSent()).toMatch(/^\d{6}$/);
  });

  it('allows one code a minute per number and says how long to wait', async () => {
    turnSmsOn();
    await send();
    letPass(20);

    const again = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/send-otp',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ phone: PHONE }),
    });
    const body = again.json<Envelope<Delivery>>();
    expect(again.statusCode).toBe(429);
    expect(body.error.code).toBe('OTP_RATE_LIMITED');
    expect(body.error.details?.retryAfter).toBe(40);
    expect(again.headers['retry-after']).toBe('40');
    expect(fake.sendOtp).toHaveBeenCalledTimes(1);

    // Another number is not held up by this one, and the minute does end.
    expect((await send(SOMEONE_ELSE)).body.data.method).toBe('sms');
    letPass(41);
    expect((await send()).body.data.method).toBe('sms');
  });

  it('falls back to Firebase when the provider fails, leaving no lock and counting nothing', async () => {
    turnSmsOn();
    fake.sendOtp.mockRejectedValueOnce(new Error('MSG91 send failed'));

    const failed = await send();
    expect(failed.status).toBe(200);
    expect(failed.body.data.method).toBe('firebase');
    const undelivered = codeSent();
    expect(await otpKeys()).toEqual([]);
    // The code that never arrived opens nothing.
    expect((await verify(undelivered)).status).toBe(401);

    // No minute to wait: the very next request goes out by SMS...
    expect((await send()).body.data.method).toBe('sms');
    // ...and the failure did not use up one of the day's five.
    for (let i = 0; i < 4; i++) {
      letPass(61);
      expect((await send()).body.data.method).toBe('sms');
    }
    expect(fake.sendOtp).toHaveBeenCalledTimes(6);
  });

  it('sends one number at most five codes a day, then hands it to Firebase rather than locking it out', async () => {
    turnSmsOn();
    for (let i = 0; i < 5; i++) {
      expect((await send()).body.data.method).toBe('sms');
      letPass(61);
    }

    // Whoever asked five times need not be the owner, so the sixth request is
    // not refused: the owner can still sign in, through Firebase.
    const sixth = await send();
    expect(sixth.status).toBe(200);
    expect(sixth.body.data.method).toBe('firebase');
    expect(fake.sendOtp).toHaveBeenCalledTimes(5);
    expect(await redis.exists('otp_rate:' + PHONE)).toBe(0);

    expect((await send(SOMEONE_ELSE)).body.data.method).toBe('sms');

    vi.setSystemTime(JUST_AFTER_MIDNIGHT_IST);
    expect((await send()).body.data.method).toBe('sms');
  });

  it('hands sign-in to Firebase once the academy-wide daily cap is reached', async () => {
    turnSmsOn(2);
    expect((await send('+919000000011')).body.data.method).toBe('sms');
    expect((await send('+919000000012')).body.data.method).toBe('sms');

    const third = await send('+919000000013');
    expect(third.status).toBe(200);
    expect(third.body.data.method).toBe('firebase');
    expect(fake.sendOtp).toHaveBeenCalledTimes(2);

    vi.setSystemTime(JUST_AFTER_MIDNIGHT_IST);
    expect((await send('+919000000013')).body.data.method).toBe('sms');
  });
});

describe('POST /verify-otp', () => {
  it('signs in the existing student whose number was stored as ten bare digits', async () => {
    const existing = student('9876543210');
    fake.users = [existing];
    turnSmsOn();
    await send();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-otp',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ phone: PHONE, otp: codeSent() }),
    });
    const body = res.json<Envelope<Session>>();
    expect(res.statusCode).toBe(200);
    expect(body.data.user.id).toBe(existing.id);
    expect(body.data.accessToken.split('.')).toHaveLength(3);
    expect(String(res.headers['set-cookie'])).toContain('inspiro_refresh=');
    // The same account, not a second empty one beside it.
    expect(fake.users).toHaveLength(1);
    expect(fake.refreshTokensSaved).toBe(1);
  });

  it('creates the account the first time a number signs in', async () => {
    turnSmsOn();
    await send();
    const { status, body } = await verify(codeSent());
    expect(status).toBe(200);
    expect(fake.users).toHaveLength(1);
    expect(fake.users[0]!.phone).toBe(PHONE);
    expect(body.data.user.id).toBe(fake.users[0]!.id);
  });

  it('accepts a code once only', async () => {
    turnSmsOn();
    await send();
    const code = codeSent();
    expect((await verify(code)).status).toBe(200);
    const second = await verify(code);
    expect(second.status).toBe(401);
    expect(second.body.error.code).toBe('INVALID_OTP');
  });

  it('refuses a code that has expired', async () => {
    turnSmsOn();
    await send();
    letPass(5 * 60 + 1);
    const { status, body } = await verify(codeSent());
    expect(status).toBe(401);
    expect(body.error.code).toBe('INVALID_OTP');
  });

  it('throws the code away after five wrong guesses', async () => {
    turnSmsOn();
    await send();
    const right = codeSent();
    const wrong = aWrongCode(right);

    for (let i = 0; i < 4; i++) {
      const guess = await verify(wrong);
      expect(guess.status).toBe(401);
      expect(guess.body.error.code).toBe('INVALID_OTP');
    }
    const fifth = await verify(wrong);
    expect(fifth.status).toBe(429);
    expect(fifth.body.error.code).toBe('OTP_ATTEMPTS_EXCEEDED');

    // Even the right code is useless now; a new one has to be requested.
    const late = await verify(right);
    expect(late.status).toBe(401);
    expect(late.body.error.code).toBe('INVALID_OTP');
    expect(fake.users).toHaveLength(0);
  });

  it('gives a newly requested code its own five guesses', async () => {
    turnSmsOn();
    await send();
    const first = aWrongCode(codeSent());
    for (let i = 0; i < 4; i++) await verify(first);

    letPass(61);
    await send();
    const right = codeSent();
    const wrong = aWrongCode(right);
    for (let i = 0; i < 4; i++) expect((await verify(wrong)).status).toBe(401);
    expect((await verify(right)).status).toBe(200);
  });

  it('refuses to guess between two accounts that share a number', async () => {
    fake.users = [student('9876543210'), student('+919876543210')];
    turnSmsOn();
    await send();
    const { status, body } = await verify(codeSent());
    expect(status).toBe(409);
    expect(body.error.code).toBe('AMBIGUOUS_PHONE_RECORD');
    expect(fake.users).toHaveLength(2);
    expect(fake.refreshTokensSaved).toBe(0);
  });

  it('keeps a suspended account out', async () => {
    fake.users = [student('9876543210', false)];
    turnSmsOn();
    await send();
    const { status, body } = await verify(codeSent());
    expect(status).toBe(403);
    expect(body.error.code).toBe('ACCOUNT_SUSPENDED');
  });
});

describe('POST /phone/firebase', () => {
  it('still signs in the same existing account through the shared path', async () => {
    const existing = student('9876543210');
    fake.users = [existing];
    const { status, body } = await inject<Envelope<Session>>(app, 'POST', '/api/v1/auth/phone/firebase', {
      body: { idToken: 'a-firebase-id-token-long-enough' },
    });
    expect(status).toBe(200);
    expect(body.data.user.id).toBe(existing.id);
    expect(fake.users).toHaveLength(1);
    expect(fake.sendOtp).not.toHaveBeenCalled();
  });
});

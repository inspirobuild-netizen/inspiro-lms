// The server's own SMS sign-in codes, against production, with the switch as the academy has set it.
// Sends NO SMS: codes are placed in Redis by hand for numbers nobody has. Creates two throwaway
// students and removes them. Changes no settings. With FB_KEY (the Android Firebase API key) and
// REVIEW_CODE in the environment it also signs review demo account B in through Firebase, to
// prove the sign-in path both ways share, and closes that session again. If an admin has deleted
// that account, signing in creates it again (it must exist for App Review) and the check says so.
// Run in a one-off api container (see HANDOVER.md):  node --no-warnings /app/x.mjs
import pg from 'pg';
import { requestPhoneOtp, verifyOtpAndIssueTokens, verifyFirebasePhoneAndIssueTokens, logout } from './dist/src/modules/auth/auth.service.js';
import { getSettings } from './dist/src/modules/settings/settings.service.js';
import { istDay } from './dist/src/lib/ist.js';
import { redis } from './dist/src/lib/redis.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
const q = async (sql, p = []) => (await c.query(sql, p)).rows;
let pass = 0, fail = 0;
const check = (n, ok, d = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${n}${d ? '  — ' + d : ''}`); };
const refusal = async (fn) => { try { await fn(); return 'accepted'; } catch (e) { return e.code ?? e.message; } };
const LAST10 = `right(regexp_replace(phone, '[^0-9]', '', 'g'), 10)`;

// Ten digits in the Indian mobile range that no account uses, however its number is stored.
async function unusedNumber(salt) {
  for (let i = 0; i < 25; i++) {
    const ten = '92' + String(Date.now() + salt * 104729 + i * 7919).slice(-8);
    const [r] = await q(`select count(*)::int n from users where ${LAST10} = $1`, [ten]);
    if (r.n === 0) return ten;
  }
  throw new Error('could not find an unused test number');
}

const settings = await getSettings();
check('the switch and the daily cap are readable and sane',
  typeof settings.smsOtpEnabled === 'boolean' && Number.isInteger(settings.smsOtpDailyCap) && settings.smsOtpDailyCap >= 1,
  `SMS codes ${settings.smsOtpEnabled ? 'ON' : 'off'}, daily cap ${settings.smsOtpDailyCap}`);

const made = [];                       // ids of the accounts this run created itself
const tenA = await unusedNumber(1), A = '+91' + tenA;
const tenB = await unusedNumber(2), B = '+91' + tenB;
const keysOf = (p) => [`otp:${p}`, `otp_rate:${p}`, `otp_wrong:${p}`, `otp_day:${istDay()}:${p}`];
try {
  if (!settings.smsOtpEnabled) {
    const first = await requestPhoneOtp(A), second = await requestPhoneOtp(A);
    check('switch off: the app is told to use Firebase, also when it asks twice in a row',
      first.method === 'firebase' && second.method === 'firebase', `${first.method}, ${second.method}`);
    check('switch off: nothing is stored, locked or counted', (await redis.exists(...keysOf(A))) === 0);
  } else {
    console.log('     (SMS codes are switched ON: not requesting one here, it would send a real SMS)');
  }

  check('a code that was never sent is refused', (await refusal(() => verifyOtpAndIssueTokens(A, '482913'))) === 'INVALID_OTP');

  await redis.set(`otp:${A}`, '482913', 'EX', 300);
  check('a wrong code is refused', (await refusal(() => verifyOtpAndIssueTokens(A, '000000'))) === 'INVALID_OTP');
  const first = await verifyOtpAndIssueTokens(A, '482913');
  const rowsA = await q(`select id, phone, name, role from users where ${LAST10} = $1`, [tenA]);
  if (rowsA.length === 1 && rowsA[0].id === first.user.id && rowsA[0].name === 'New User') made.push(rowsA[0].id);
  check('the right code still works after a wrong one, and creates the account once',
    rowsA.length === 1 && rowsA[0].id === first.user.id && rowsA[0].role === 'student' && rowsA[0].phone === A && !!first.accessToken && !!first.refreshToken,
    `${rowsA.length} account(s), stored in full international form: ${rowsA[0]?.phone === A}`);
  check('a code works once only', (await refusal(() => verifyOtpAndIssueTokens(A, '482913'))) === 'INVALID_OTP');
  check('and leaves nothing behind in Redis', (await redis.exists(`otp:${A}`, `otp_wrong:${A}`)) === 0);

  await redis.set(`otp:${A}`, '482913', 'EX', 300);
  const guesses = [];
  for (let i = 0; i < 5; i++) guesses.push(await refusal(() => verifyOtpAndIssueTokens(A, '000000')));
  check('the fifth wrong guess throws the code away',
    guesses.slice(0, 4).every((g) => g === 'INVALID_OTP') && guesses[4] === 'OTP_ATTEMPTS_EXCEEDED' && (await redis.exists(`otp:${A}`)) === 0, guesses.join(', '));
  check('after that even the right code is refused', (await refusal(() => verifyOtpAndIssueTokens(A, '482913'))) === 'INVALID_OTP');

  const [b] = await q(`insert into users (phone, name, role) values ($1, 'ZZ SMS OTP check', 'student') returning id`, [tenB]);
  made.push(b.id);
  await redis.set(`otp:${B}`, '715204', 'EX', 300);
  const second = await verifyOtpAndIssueTokens(B, '715204');
  const [nB] = await q(`select count(*)::int n from users where ${LAST10} = $1`, [tenB]);
  check('an account whose number is stored as ten bare digits is signed in, not duplicated',
    second.user.id === b.id && nB.n === 1, `${nB.n} account(s) with that number`);

  if (process.env.FB_KEY && process.env.REVIEW_CODE) {
    const REVIEW = '+917000000002';      // review demo account B: exists only inside Firebase, never gets an SMS
    const firebase = async (call, body) => (await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:${call}?key=${process.env.FB_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Android-Package': 'com.bizence.inspiro', 'X-Android-Cert': '0'.repeat(40) },
      body: JSON.stringify(body),
    })).json();
    const sent = await firebase('sendVerificationCode', { phoneNumber: REVIEW });
    const signed = sent.sessionInfo ? await firebase('signInWithPhoneNumber', { sessionInfo: sent.sessionInfo, code: process.env.REVIEW_CODE }) : {};
    if (!signed.idToken) {
      check('Firebase issues a token for the review demo number', false, sent.error?.message ?? signed.error?.message ?? 'no token returned');
    } else {
      const [before] = await q(`select count(*)::int n from users where ${LAST10} = $1`, [REVIEW.slice(-10)]);
      const session = await verifyFirebasePhoneAndIssueTokens(signed.idToken);
      const [u] = await q(`select role, is_active, name, ${LAST10} as last10 from users where id = $1`, [session.user.id]);
      // The account ought to exist already. Twice in November 2026 an admin had deleted it as a
      // "test student", and then this sign-in creates it afresh as "New User": say so loudly,
      // because App Review signs in with it and expects a finished profile.
      check('the Firebase route signs in the review demo account through the shared path',
        u?.last10 === REVIEW.slice(-10) && u.role === 'student' && u.is_active === true && !!session.accessToken,
        before.n === 1 ? `the account already existed, as "${u?.name}"` : 'the account did NOT exist and has just been created as "New User": complete its profile');
      await logout(session.accessToken, session.refreshToken);
      const [left] = await q(`select count(*)::int n from refresh_tokens where token = $1`, [session.refreshToken]);
      check('and that session is closed again', left.n === 0);
    }
  } else {
    console.log('     (Firebase sign-in not exercised: pass FB_KEY and REVIEW_CODE to include it)');
  }
} finally {
  if (made.length) await q(`delete from users where id = any($1::uuid[])`, [made]).catch((e) => console.log('cleanup:', e.message.slice(0, 80)));
  await redis.del(...keysOf(A), ...keysOf(B));
  const [n] = await q(`select count(*)::int n from users where ${LAST10} = any($1::text[])`, [[tenA, tenB]]);
  console.log(`cleanup: throwaway accounts left = ${n.n}, Redis keys left = ${await redis.exists(...keysOf(A), ...keysOf(B))}`);
  await c.end(); redis.disconnect();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

// Would Firebase send a sign-in SMS to a real number right now? Sends NO SMS.
// Run on a development machine from anywhere in the repository:
//   node apps/api/scripts/check-firebase-otp.mjs
//
// No app-verification token is supplied, so Firebase never sends a message. For a real number it
// answers with the first gate that is shut:
//   BILLING_NOT_ENABLED        the project has no working billing (this was the outage of 16 Nov 2026)
//   OPERATION_NOT_ALLOWED      phone sign-in is off, or the SMS region policy blocks India
//   TOO_MANY_ATTEMPTS_TRY_LATER this script's own number is rate limited: run again in ten minutes
//   MISSING_CLIENT_IDENTIFIER  every server-side gate is open: real numbers will get their code
// The review demo number answers with a session whether billing works or not, which is why the
// simulator, CI and App Review all kept passing while no real student could sign in.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dart = readFileSync(fileURLToPath(new URL('../../../mobile/lib/firebase_options.dart', import.meta.url)), 'utf8');
const block = (name) => dart.match(new RegExp(`static const FirebaseOptions ${name} = FirebaseOptions\\(([\\s\\S]*?)\\);`))?.[1] ?? '';
const field = (text, name) => text.match(new RegExp(`${name}:\\s*'([^']+)'`))?.[1];
const android = block('android'), ios = block('ios');
const apps = [
  ['Android app', field(android, 'apiKey'), { 'X-Android-Package': 'com.bizence.inspiro', 'X-Android-Cert': '0'.repeat(40) }],
  ['iPhone app', field(ios, 'apiKey'), { 'X-Ios-Bundle-Identifier': field(ios, 'iosBundleId') ?? 'com.bizence.inspiro' }],
];

// A different made-up number every ten minutes. Firebase rate-limits repeated requests for one
// number, and that answer arrives before the billing answer and hides it.
const madeUp = '+91900000' + String(200 + (Math.floor(Date.now() / 600_000) % 300)).padStart(4, '0');
const REVIEW = '+917000000001';

async function ask(key, headers, phoneNumber) {
  try {
    const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:sendVerificationCode?key=${key}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ phoneNumber }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) return body.sessionInfo ? 'SESSION' : 'OK';
    return body.error?.message ?? `HTTP ${res.status}`;
  } catch (e) {
    return `no answer (${e.name})`;
  }
}

console.log(`Firebase project ${field(android, 'projectId')}, asked ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`);
const answers = [];
for (const [label, key, headers] of apps) {
  if (!key) { console.log(`  ${label}: no API key found in firebase_options.dart`); answers.push('no key'); continue; }
  const real = await ask(key, headers, madeUp), demo = await ask(key, headers, REVIEW);
  answers.push(real);
  console.log(`  ${(label + ':').padEnd(13)} real number -> ${real.padEnd(34)} review demo number -> ${demo}`);
}
const all = (prefix) => answers.every((a) => a.startsWith(prefix));
const any = (prefix) => answers.some((a) => a.startsWith(prefix));
if (all('MISSING_CLIENT_IDENTIFIER')) { console.log('\nON: Firebase would send the SMS to a real number.'); process.exit(0); }
if (any('BILLING_NOT_ENABLED')) { console.log('\nOFF: Firebase refuses real numbers because the project has no working billing.'); process.exit(1); }
if (any('TOO_MANY_ATTEMPTS')) { console.log('\nUNKNOWN: this test number is rate limited. Run again in ten minutes.'); process.exit(3); }
console.log('\nUNEXPECTED: read the answers above.'); process.exit(2);

// Editing staff details and the staff details report, against production data. Creates one
// throwaway staff member (with the existing Mentor role) and removes it. Changes nobody else.
// Run in a one-off api container (see HANDOVER.md):  node --no-warnings /app/x.mjs
import pg from 'pg';
import { createStaff, getStaffById, updateStaff, exportStaffCsv } from './dist/src/modules/staff/staff.service.js';
import { updateStaffSchema } from './dist/src/modules/staff/staff.schema.js';
import { redis } from './dist/src/lib/redis.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
const q = async (sql, p = []) => (await c.query(sql, p)).rows;
let pass = 0, fail = 0;
const check = (n, ok, d = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${n}${d ? '  — ' + d : ''}`); };
const code = async (fn) => { try { await fn(); return 'no error'; } catch (e) { return e.code ?? e.message; } };
const LAST10 = `right(regexp_replace(phone, '[^0-9]', '', 'g'), 10)`;

async function unusedTen(salt) {
  for (let i = 0; i < 25; i++) {
    const ten = '93' + String(Date.now() + salt * 7919 + i * 104729).slice(-8);
    const [r] = await q(`select count(*)::int n from users where ${LAST10} = $1`, [ten]);
    if (r.n === 0) return ten;
  }
  throw new Error('no unused test number');
}

const tag = Date.now().toString().slice(-8);
const [mentor] = await q(`select id from staff_roles where slug = 'mentor'`);
const [other] = await q(`select email, phone from users where role in ('admin', 'staff') and email is not null and is_active order by created_at limit 1`);
let staffId = null;
try {
  const tenA = await unusedTen(1), tenB = await unusedTen(2);
  const created = await createStaff({ name: `ZZ Edit Check ${tag}`, email: `zz.edit.${tag}@example.com`, phone: `+91${tenA}`, password: `Zz-edit-${tag}`, staffRoleIds: [mentor.id] });
  staffId = created.id;

  const patch = updateStaffSchema.parse({
    name: `ZZ Edit Checked ${tag}`, email: ` ZZ.Edited.${tag}@Example.com `, phone: `+91${tenB}`,
    dob: '1991-03-15', joiningDate: '2025-06-02', designation: 'Faculty, Polity', department: 'Academics',
    address: 'Line one\nKozhikode', notes: '=SUM(A1)',
  });
  await updateStaff(staffId, patch);
  const after = await getStaffById(staffId);
  check('name, email, mobile and both dates are saved',
    after.name === `ZZ Edit Checked ${tag}` && after.email === `zz.edited.${tag}@example.com` && after.phone === `+91${tenB}`
      && String(after.dob).slice(0, 10) === '1991-03-15' && String(after.joiningDate).slice(0, 10) === '2025-06-02',
    `email ${after.email}, dob ${String(after.dob).slice(0, 10)}, joining ${String(after.joiningDate).slice(0, 10)}`);
  check('the role is untouched by a details edit', after.staffRoles.length === 1 && after.staffRoles[0].id === mentor.id);

  const cleared = await updateStaff(staffId, updateStaffSchema.parse({ dob: null }));
  check('a date can be cleared', cleared.dob === null);

  check("another account's email is refused", (await code(() => updateStaff(staffId, updateStaffSchema.parse({ email: other.email })))) === 'EMAIL_EXISTS');
  const otherTen = other.phone.replace(/\D/g, '').slice(-10);
  check("another account's mobile is refused, however it is stored", (await code(() => updateStaff(staffId, updateStaffSchema.parse({ phone: `+91${otherTen}` })))) === 'PHONE_EXISTS');
  check('its own email and mobile can be saved again unchanged',
    (await code(() => updateStaff(staffId, updateStaffSchema.parse({ email: after.email, phone: after.phone })))) === 'no error');

  const csv = await exportStaffCsv({ search: `ZZ Edit Checked ${tag}` });
  const lines = csv.replace(/^﻿/, '').trim().split('\r\n');
  const header = lines[0].split(',');
  check('the report has its header and exactly this one person when searched', lines.length === 2 && header[0] === 'Employee ID' && header.includes('Joining date'), `${lines.length - 1} row(s)`);
  const row = lines[1] ?? '';
  check('the report row carries the edited details',
    row.includes(`ZZ Edit Checked ${tag}`) && row.includes(`,${tenB.slice(0, 5)} ${tenB.slice(5)},`) && row.includes('2025-06-02') && row.includes('"Faculty, Polity"') && row.includes('Mentor'),
    row.slice(0, 160));
  check('a formula in a note is written as text', row.includes("'=SUM(A1)") && !/,=SUM/.test(row));
  check('mobile numbers carry no apostrophe', !row.includes("'9") && !row.includes("'+"));
  check('a line break in the address does not break the row', row.includes('Line one, Kozhikode'));

  const mentorsOnly = await exportStaffCsv({ staffRoleId: mentor.id, isActive: true });
  check('the role and status filters keep this mentor in', mentorsOnly.includes(`ZZ Edit Checked ${tag}`));
  const disabledOnly = await exportStaffCsv({ isActive: false });
  check('and the "disabled" filter leaves this active person out', !disabledOnly.includes(`ZZ Edit Checked ${tag}`));
  const all = await exportStaffCsv({});
  const [n] = await q(`select count(*)::int n from users where role = 'staff'`);
  check('with no filter the report lists every staff member', all.replace(/^﻿/, '').trim().split('\r\n').length - 1 === n.n, `${n.n} staff`);
} finally {
  if (staffId) await q(`delete from users where id = $1`, [staffId]).catch((e) => console.log('cleanup:', e.message.slice(0, 80)));
  const [left] = await q(`select count(*)::int n from users where name like $1`, [`ZZ Edit Check% ${tag}`]);
  console.log(`cleanup: throwaway staff left = ${left.n}`);
  await c.end(); redis.disconnect();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

import type { FastifyInstance } from 'fastify';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission } from '../../middleware/require-permission.js';
import { requireRole } from '../../middleware/require-role.js';
import { deleteStaffPermanently, staffDeletionImpact } from './staff-purge.service.js';
import {
  createStaffSchema,
  updateStaffSchema,
  staffStatusSchema,
  staffResetPasswordSchema,
} from './staff.schema.js';
import {
  listStaff,
  getStaffById,
  createStaff,
  updateStaff,
  setStaffStatus,
  resetStaffPassword,
  forceStaffReset,
  exportStaffCsv,
} from './staff.service.js';
import { logAudit } from '../../lib/audit.js';
import { sendEmail, staffWelcomeEmail } from '../../lib/mailer.js';

function loginUrl(): string {
  return process.env['ADMIN_BASE_URL'] ?? 'https://admin.inspiroiasacademy.in';
}

export default async function staffRoutes(app: FastifyInstance) {
  app.get('/admin/staff', { preHandler: [authenticate, requirePermission('staff.view')] }, async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const page = Math.max(1, Number(q.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 20));
    const { items, total } = await listStaff({
      page,
      limit,
      staffRoleId: q.staffRoleId || undefined,
      branchId: q.branchId || undefined,
      isActive: q.isActive === undefined ? undefined : q.isActive === 'true',
      search: q.search?.trim() || undefined,
    });
    return reply.send({ success: true, data: items, meta: { page, limit, total } });
  });

  // Staff details report: the list's filters, every matching row, as CSV.
  // It holds personal details, so who downloaded it and with what filters is audited.
  app.get('/admin/staff/report.csv', { preHandler: [authenticate, requirePermission('staff.view')] }, async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const uuid = /^[0-9a-f-]{36}$/i;
    const filter = {
      staffRoleId: q.staffRoleId && uuid.test(q.staffRoleId) ? q.staffRoleId : undefined,
      branchId: q.branchId && uuid.test(q.branchId) ? q.branchId : undefined,
      isActive: q.isActive === 'true' ? true : q.isActive === 'false' ? false : undefined,
      search: q.search?.trim().slice(0, 100) || undefined,
    };
    const csv = await exportStaffCsv(filter);
    await logAudit(req, { action: 'staff.report_downloaded', entityType: 'staff', meta: { ...filter, rows: csv.split('\r\n').length - 2 } });
    const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="staff-report-${today}.csv"`)
      .send(csv);
  });

  app.get('/admin/staff/:id', { preHandler: [authenticate, requirePermission('staff.view')] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    return reply.send({ success: true, data: await getStaffById(id) });
  });

  app.post('/admin/staff', { preHandler: [authenticate, requirePermission('staff.manage')] }, async (req, reply) => {
    const parsed = createStaffSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid input', details: parsed.error.flatten() } });
    }
    const staff = await createStaff(parsed.data);
    await logAudit(req, { action: 'staff.created', entityType: 'staff', entityId: staff.id, meta: { employeeId: staff.employeeId } });
    // Fire-and-forget credentials email (never blocks creation)
    const { subject, html } = staffWelcomeEmail(staff.name, parsed.data.email, parsed.data.password, loginUrl());
    void sendEmail({ to: parsed.data.email, subject, html });
    return reply.status(201).send({ success: true, data: staff });
  });

  app.patch('/admin/staff/:id', { preHandler: [authenticate, requirePermission('staff.manage')] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = updateStaffSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid input', details: parsed.error.flatten() } });
    }
    const staff = await updateStaff(id, parsed.data);
    // Which fields changed, never their values: enough to answer "who changed this email".
    await logAudit(req, { action: 'staff.updated', entityType: 'staff', entityId: id, meta: { fields: Object.keys(parsed.data) } });
    return reply.send({ success: true, data: staff });
  });

  app.patch('/admin/staff/:id/status', { preHandler: [authenticate, requirePermission('staff.manage')] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = staffStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid input' } });
    }
    const staff = await setStaffStatus(id, parsed.data.isActive);
    await logAudit(req, { action: parsed.data.isActive ? 'staff.activated' : 'staff.deactivated', entityType: 'staff', entityId: id });
    return reply.send({ success: true, data: staff });
  });

  app.post('/admin/staff/:id/reset-password', { preHandler: [authenticate, requirePermission('staff.manage')] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = staffResetPasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Password must be at least 8 characters' } });
    }
    const staff = await resetStaffPassword(id, parsed.data.password);
    await logAudit(req, { action: 'staff.password_reset', entityType: 'staff', entityId: id });
    if (staff.email) {
      const { subject, html } = staffWelcomeEmail(staff.name, staff.email, parsed.data.password, loginUrl());
      void sendEmail({ to: staff.email, subject, html });
    }
    return reply.send({ success: true, data: { reset: true } });
  });

  // ── Permanent delete (admins only) ────────────────────────────────────────
  // Read-only preview, so the confirmation can say what goes and what stays.
  app.get('/admin/staff/:id/deletion-impact', { preHandler: [authenticate, requireRole(['admin'])] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    return reply.send({ success: true, data: await staffDeletionImpact(id) });
  });

  app.delete('/admin/staff/:id', { preHandler: [authenticate, requireRole(['admin'])] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { confirm?: string };
    // A typed confirmation, checked here too so no stray request can do it.
    if (body.confirm !== 'DELETE') {
      return reply.status(400).send({
        success: false,
        error: { code: 'CONFIRMATION_REQUIRED', message: 'Type DELETE to confirm' },
      });
    }
    const impact = await deleteStaffPermanently(id, req.user.sub);
    await logAudit(req, {
      action: 'staff.deleted_permanently',
      entityType: 'staff',
      entityId: id,
      meta: {
        name: impact.name,
        employeeId: impact.employeeId,
        roles: impact.roles,
        leadsUnassigned: impact.leadsOwned,
        doubtsReturned: impact.doubtsInProgress,
      },
    });
    return reply.send({ success: true, data: impact });
  });

  app.post('/admin/staff/:id/force-reset', { preHandler: [authenticate, requirePermission('staff.manage')] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    await forceStaffReset(id);
    await logAudit(req, { action: 'staff.force_reset', entityType: 'staff', entityId: id });
    return reply.send({ success: true, data: { forced: true } });
  });
}

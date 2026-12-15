const express = require('express');
const multer = require('multer');
const prisma = require('../lib/prisma');
const { authenticateToken, authenticateRoles } = require('../middleware/authentication');
const { parsePagination, paginatedResponse } = require('../utils/pagination');
const { NotFoundError, ValidationError } = require('../utils/errors');
const planService = require('../services/planService');
const paymentReceiptService = require('../services/paymentReceiptService');
const { sortPlansByDisplayOrder } = require('../lib/planDisplayOrder');
const whatsappService = require('../services/whatsappService');
const { computePeriodEnd } = require('../lib/billingPeriod');
const r2LogosService = require('../services/r2LogosService');
const { handleLogoUpload, uploadLogoSingle } = require('./upload.routes');
const { validateEnableBookingPageIndexable, getBookingSeoAdminMeta } = require('../services/bookingSeoService');
const { hasActiveAccess } = require('../services/subscriptionService');

const router = express.Router();

router.use(authenticateToken);
router.use(authenticateRoles(['super_admin']));

// ─── Restaurants ─────────────────────────────────────────────────

router.get('/restaurants', async (req, res, next) => {
  try {
    const { search } = req.query;
    const { page, limit, skip } = parsePagination(req.query);

    const where = search
      ? {
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { slug: { contains: search, mode: 'insensitive' } },
          ],
        }
      : {};

    const [restaurants, total] = await Promise.all([
      prisma.restaurant.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          _count: { select: { reservations: true, managerAssignments: true } },
          organization: { include: { owner: true } },
        },
      }),
      prisma.restaurant.count({ where }),
    ]);

    res.json(paginatedResponse(restaurants, total, page, limit));
  } catch (error) {
    next(error);
  }
});

router.get('/restaurants/:id', async (req, res, next) => {
  try {
    const restaurant = await prisma.restaurant.findUnique({
      where: { id: req.params.id },
      include: {
        zones: { include: { tables: true } },
        organization: {
          include: {
            owner: {
              select: {
                id: true,
                email: true,
                name: true,
                lastName: true,
                lastLogin: true,
                createdAt: true,
              },
            },
            managers: {
              include: {
                user: {
                  select: {
                    id: true,
                    email: true,
                    name: true,
                    lastName: true,
                    lastLogin: true,
                    createdAt: true,
                  },
                },
              }
            },
            customPlan: true,
          },
        },
        menus: true,
      },
    });

    if (!restaurant) throw new NotFoundError('Restaurante no encontrado');

    const access = await hasActiveAccess(restaurant.organizationId);
    res.json({ ...restaurant, bookingSeo: getBookingSeoAdminMeta(restaurant, access) });
  } catch (error) {
    next(error);
  }
});

router.patch('/restaurants/:id', async (req, res, next) => {
  try {
    const { isActive, bookingPageIndexable } = req.body;

    const current = await prisma.restaurant.findUnique({
      where: { id: req.params.id },
    });
    if (!current) throw new NotFoundError('Restaurante no encontrado');

    if (bookingPageIndexable === true) {
      const check = await validateEnableBookingPageIndexable(current);
      if (!check.ok) throw new ValidationError(check.error);
    }

    const data = {};
    if (isActive !== undefined) data.isActive = Boolean(isActive);
    if (bookingPageIndexable !== undefined) {
      data.bookingPageIndexable = Boolean(bookingPageIndexable);
    }

    if (Object.keys(data).length === 0) {
      throw new ValidationError('No hay campos para actualizar');
    }

    const restaurant = await prisma.restaurant.update({
      where: { id: req.params.id },
      data,
    });

    const access = await hasActiveAccess(restaurant.organizationId);
    const bookingSeo = getBookingSeoAdminMeta(restaurant, access);
    res.json({ ...restaurant, bookingSeo });
  } catch (error) {
    next(error);
  }
});

router.post(
  '/restaurants/:id/logo',
  uploadLogoSingle,
  async (req, res, next) => {
    try {
      if (!req.file) {
        throw new ValidationError('No se subió ninguna imagen');
      }
      const restaurant = await prisma.restaurant.findUnique({ where: { id: req.params.id }, select: { id: true } });
      if (!restaurant) throw new NotFoundError('Restaurante no encontrado');

      const logoUrl = await handleLogoUpload(req.params.id, req.file);
      res.json({ message: 'Logo actualizado correctamente', logoUrl });
    } catch (error) {
      next(error);
    }
  },
);

router.delete('/restaurants/:id/logo', async (req, res, next) => {
  try {
    const current = await prisma.restaurant.findUnique({
      where: { id: req.params.id },
      select: { id: true, logoUrl: true },
    });
    if (!current) throw new NotFoundError('Restaurante no encontrado');

    if (current.logoUrl) {
      const oldKey = r2LogosService.keyFromLogoUrl(current.logoUrl);
      if (oldKey) r2LogosService.deleteLogo(oldKey).catch(() => {});
    }

    await prisma.restaurant.update({
      where: { id: req.params.id },
      data: { logoUrl: null },
    });

    res.json({ message: 'Logo eliminado correctamente' });
  } catch (error) {
    next(error);
  }
});

// ─── Organizations ───────────────────────────────────────────────

/**
 * GET /admin/organizations
 * Lista paginada de organizaciones con plan efectivo, conteos y reservas del mes.
 */
router.get('/organizations', async (req, res, next) => {
  try {
    const { search, includeDeleted, includeHidden, sortOrder } = req.query;
    const { page, limit, skip } = parsePagination(req.query);
    const createdAtOrder = sortOrder === 'asc' ? 'asc' : 'desc';

    const deletedFilter = includeDeleted === 'true' ? {} : { isDeleted: false };
    const hiddenFilter = includeHidden === 'true' ? {} : { hidden: false };

    const searchFilter = search
      ? {
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { owner: { email: { contains: search, mode: 'insensitive' } } },
            { restaurants: { some: { name: { contains: search, mode: 'insensitive' } } } },
          ],
        }
      : {};

    const where = { ...deletedFilter, ...hiddenFilter, ...searchFilter };

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const [orgs, total] = await Promise.all([
      prisma.restaurantOrganization.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: createdAtOrder },
        include: {
          owner: { select: { id: true, email: true, name: true, lastName: true } },
          plan: { select: { id: true, name: true } },
          customPlan: { select: { id: true, name: true } },
          restaurants: {
            where: { isDeleted: false },
            select: { id: true, name: true, slug: true },
            orderBy: { name: 'asc' },
          },
          _count: { select: { restaurants: true, managers: true, subscriptions: true } },
        },
      }),
      prisma.restaurantOrganization.count({ where }),
    ]);

    // Attach reservationsThisMonth for each org
    const orgIds = orgs.map(o => o.id);
    const monthlyResCounts = await Promise.all(
      orgIds.map(id =>
        prisma.reservation.count({
          where: {
            restaurant: { organizationId: id },
            dateTime: { gte: startOfMonth },
          },
        })
      )
    );

    const data = orgs.map((org, i) => ({
      ...org,
      usersCount: (org.ownerId ? 1 : 0) + org._count.managers,
      reservationsThisMonth: monthlyResCounts[i],
    }));

    res.json(paginatedResponse(data, total, page, limit));
  } catch (error) {
    next(error);
  }
});

/**
 * GET /admin/organizations/:id
 * Detalle completo de una organización: restaurantes, usuarios, plan, suscripciones,
 * comprobantes de pago y estadísticas de reservas.
 */
router.get('/organizations/:id', async (req, res, next) => {
  try {
    const { id } = req.params;

    const org = await prisma.restaurantOrganization.findUnique({
      where: { id },
      include: {
        owner: {
          select: { id: true, email: true, name: true, lastName: true, role: true, createdAt: true },
        },
        managers: {
          include: {
            user: { select: { id: true, email: true, name: true, lastName: true, role: true, createdAt: true } },
            restaurantAssignments: {
              include: { restaurant: { select: { id: true, name: true } } },
            },
          },
        },
        hosts: {
          include: {
            user: { select: { id: true, email: true, name: true, lastName: true, role: true, createdAt: true } },
          },
        },
        restaurants: {
          orderBy: { name: 'asc' },
          include: {
            _count: { select: { reservations: true } },
            zones: {
              include: { _count: { select: { tables: true } } },
            },
          },
        },
        plan: true,
        customPlan: true,
        subscriptions: {
          orderBy: { createdAt: 'desc' },
          include: { plan: { select: { id: true, name: true } } },
        },
        paymentReceipts: {
          orderBy: { createdAt: 'desc' },
          take: 20,
          include: { plan: { select: { id: true, name: true } } },
        },
        paymentRegularizationNotice: {
          include: {
            reads: {
              orderBy: { readAt: 'asc' },
              include: { user: { select: { id: true, email: true, name: true, lastName: true } } },
            },
          },
        },
      },
    });

    if (!org) throw new NotFoundError('Organización no encontrada');

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const [totalReservations, reservationsThisMonth, reservationsByStatus, avgPartySize] =
      await Promise.all([
        prisma.reservation.count({ where: { restaurant: { organizationId: id } } }),
        prisma.reservation.count({
          where: { restaurant: { organizationId: id }, dateTime: { gte: startOfMonth } },
        }),
        prisma.reservation.groupBy({
          by: ['status'],
          where: { restaurant: { organizationId: id } },
          _count: { _all: true },
        }),
        prisma.reservation.aggregate({
          where: { restaurant: { organizationId: id } },
          _avg: { partySize: true },
        }),
      ]);

    // Compute total tables per restaurant from zones + SEO admin metadata
    const orgHasAccess = await hasActiveAccess(org.id);
    const restaurantsWithTableCount = org.restaurants.map(r => ({
      ...r,
      tablesCount: r.zones.reduce((sum, z) => sum + z._count.tables, 0),
      bookingSeo: getBookingSeoAdminMeta(r, orgHasAccess),
    }));

    const { paymentRegularizationNotice, ...orgRest } = org;
    const { serializeNotice } = require('../services/billing/paymentRegularizationService');
    res.json({
      organization: {
        ...orgRest,
        restaurants: restaurantsWithTableCount,
        paymentRegularization: serializeNotice(paymentRegularizationNotice),
      },
      stats: {
        reservations: {
          total: totalReservations,
          thisMonth: reservationsThisMonth,
          byStatus: reservationsByStatus.reduce((acc, row) => {
            acc[row.status] = row._count._all;
            return acc;
          }, {}),
          avgPartySize: avgPartySize._avg.partySize ?? 0,
        },
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /admin/organizations/:id/period-summary/recipients
 * Destinatarios con correo de la organización (owner, equipo, facturación).
 */
router.get('/organizations/:id/period-summary/recipients', async (req, res, next) => {
  try {
    const { loadOrganizationEmailRecipients } = require('../services/organizationPeriodSummaryService');
    const org = await prisma.restaurantOrganization.findUnique({
      where: { id: req.params.id },
      select: { id: true },
    });
    if (!org) throw new NotFoundError('Organización no encontrada');
    const recipients = await loadOrganizationEmailRecipients(req.params.id);
    res.json({ recipients });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /admin/organizations/:id/period-summary/preview?dateFrom=&dateTo=
 * Estadísticas del periodo (prueba gratuita por defecto).
 */
router.get('/organizations/:id/period-summary/preview', async (req, res, next) => {
  try {
    const { computeOrganizationPeriodSummary } = require('../services/organizationPeriodSummaryService');
    const org = await prisma.restaurantOrganization.findUnique({
      where: { id: req.params.id },
      select: { id: true },
    });
    if (!org) throw new NotFoundError('Organización no encontrada');
    const summary = await computeOrganizationPeriodSummary(req.params.id, {
      dateFrom: req.query.dateFrom,
      dateTo: req.query.dateTo,
    });
    res.json({ summary });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /admin/organizations/:id/period-summary/email-preview
 * Vista previa HTML del correo (mismo contenido que se envía).
 * Query: dateFrom, dateTo, personalNote, previewAs (nombre del destinatario de ejemplo)
 */
router.get('/organizations/:id/period-summary/email-preview', async (req, res, next) => {
  try {
    const {
      computeOrganizationPeriodSummary,
      buildPeriodSummaryEmailPayload,
      loadOrganizationEmailRecipients,
    } = require('../services/organizationPeriodSummaryService');

    const org = await prisma.restaurantOrganization.findUnique({
      where: { id: req.params.id },
      select: { id: true },
    });
    if (!org) throw new NotFoundError('Organización no encontrada');

    const summary = await computeOrganizationPeriodSummary(req.params.id, {
      dateFrom: req.query.dateFrom,
      dateTo: req.query.dateTo,
    });

    let previewAs =
      typeof req.query.previewAs === 'string' && req.query.previewAs.trim()
        ? req.query.previewAs.trim()
        : null;

    if (!previewAs) {
      const catalog = await loadOrganizationEmailRecipients(req.params.id);
      const owner = catalog.find((r) => r.kind === 'owner' && r.name);
      previewAs = owner?.name ?? 'equipo';
    }

    const personalNote =
      typeof req.query.personalNote === 'string' ? req.query.personalNote : '';

    const email = buildPeriodSummaryEmailPayload({
      summary,
      recipientName: previewAs,
      organizationId: req.params.id,
      personalNote,
    });

    res.json({
      subject: email.subject,
      preheader: email.preheader,
      html: email.html,
      summary,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /admin/organizations/:id/period-summary/send
 * Body: { recipientKeys: string[], dateFrom?, dateTo?, personalNote? }
 */
router.post('/organizations/:id/period-summary/send', async (req, res, next) => {
  try {
    const {
      loadOrganizationEmailRecipients,
      resolveRecipientsByKeys,
      computeOrganizationPeriodSummary,
    } = require('../services/organizationPeriodSummaryService');
    const { sendOrganizationPeriodSummaryEmails } = require('../services/notificationService');

    const org = await prisma.restaurantOrganization.findUnique({
      where: { id: req.params.id },
      select: { id: true, name: true },
    });
    if (!org) throw new NotFoundError('Organización no encontrada');

    const { recipientKeys, dateFrom, dateTo, personalNote } = req.body ?? {};
    if (!Array.isArray(recipientKeys) || recipientKeys.length === 0) {
      throw new ValidationError('Selecciona al menos un destinatario');
    }

    const catalog = await loadOrganizationEmailRecipients(req.params.id);
    const targets = resolveRecipientsByKeys(catalog, recipientKeys);
    if (targets.length === 0) {
      throw new ValidationError('Ningún destinatario válido con correo');
    }

    const summary = await computeOrganizationPeriodSummary(req.params.id, { dateFrom, dateTo });

    const result = await sendOrganizationPeriodSummaryEmails({
      summary,
      recipients: targets,
      personalNote: typeof personalNote === 'string' ? personalNote : '',
    });

    res.json({
      sent: result.sent,
      failed: result.failed,
      summary: {
        period: summary.period,
        totals: summary.totals,
      },
      recipients: targets.map((t) => ({ email: t.email, name: t.name })),
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /admin/organizations/:id/billing-emails/kinds?subscriptionId=
 */
router.get('/organizations/:id/billing-emails/kinds', async (req, res, next) => {
  try {
    const org = await prisma.restaurantOrganization.findUnique({
      where: { id: req.params.id },
      select: { id: true },
    });
    if (!org) throw new NotFoundError('Organización no encontrada');

    const { listKindsForOrganization } = require('../services/billing/billingEmailAdminService');
    const kinds = await listKindsForOrganization(
      req.params.id,
      req.query.subscriptionId || undefined,
    );
    res.json({ kinds });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /admin/organizations/:id/billing-emails/preview?kind=&subscriptionId=&dryRun=1
 */
router.get('/organizations/:id/billing-emails/preview', async (req, res, next) => {
  try {
    const org = await prisma.restaurantOrganization.findUnique({
      where: { id: req.params.id },
      select: { id: true, name: true },
    });
    if (!org) throw new NotFoundError('Organización no encontrada');

    const kind = req.query.kind;
    if (!kind || typeof kind !== 'string') {
      throw new ValidationError('kind requerido');
    }

    const { previewBillingEmail } = require('../services/billing/billingEmailAdminService');
    const preview = await previewBillingEmail({
      organizationId: req.params.id,
      kind,
      subscriptionId: req.query.subscriptionId || undefined,
      dryRun: req.query.dryRun === '1' || req.query.dryRun === 'true',
    });
    res.json(preview);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /admin/organizations/:id/billing-emails/send
 * Body: { kind, toEmail?, subscriptionId? }
 */
router.post('/organizations/:id/billing-emails/send', async (req, res, next) => {
  try {
    const org = await prisma.restaurantOrganization.findUnique({
      where: { id: req.params.id },
      select: { id: true },
    });
    if (!org) throw new NotFoundError('Organización no encontrada');

    const { kind, toEmail, subscriptionId } = req.body ?? {};
    if (!kind || typeof kind !== 'string') {
      throw new ValidationError('kind requerido');
    }

    const { sendBillingEmailFromAdmin } = require('../services/billing/billingEmailAdminService');
    const result = await sendBillingEmailFromAdmin({
      organizationId: req.params.id,
      kind,
      toEmail: typeof toEmail === 'string' ? toEmail.trim() : undefined,
      subscriptionId: typeof subscriptionId === 'string' ? subscriptionId : undefined,
      adminUserId: req.user?.id,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * GET /admin/billing-ops-alerts
 */
router.get('/billing-ops-alerts', async (req, res, next) => {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const where = {};
    if (req.query.status) where.status = String(req.query.status);
    if (req.query.severity) where.severity = String(req.query.severity);
    if (req.query.organizationId) where.organizationId = String(req.query.organizationId);

    const [items, total, openCriticalCount] = await Promise.all([
      prisma.billingOpsAlert.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          organization: { select: { id: true, name: true } },
        },
      }),
      prisma.billingOpsAlert.count({ where }),
      prisma.billingOpsAlert.count({
        where: {
          status: 'open',
          severity: { in: ['warning', 'critical'] },
        },
      }),
    ]);

    res.json({
      ...paginatedResponse(items, total, page, limit),
      openCriticalCount,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * PATCH /admin/billing-ops-alerts/:id
 * Body: { status: 'resolved' | 'snoozed' }
 */
router.patch('/billing-ops-alerts/:id', async (req, res, next) => {
  try {
    const { status } = req.body ?? {};
    if (!status || !['resolved', 'snoozed', 'open'].includes(status)) {
      throw new ValidationError('status inválido');
    }

    const alert = await prisma.billingOpsAlert.findUnique({
      where: { id: req.params.id },
    });
    if (!alert) throw new NotFoundError('Alerta no encontrada');

    const updated = await prisma.billingOpsAlert.update({
      where: { id: req.params.id },
      data: {
        status,
        resolvedAt: status === 'resolved' ? new Date() : null,
        resolvedByUserId: status === 'resolved' ? req.user?.id : null,
      },
    });
    res.json(updated);
  } catch (error) {
    next(error);
  }
});

/**
 * GET /admin/organizations/:id/feedback-overview
 * Resumen de Experiencia post-visita por local de la organización.
 */
router.get('/organizations/:id/feedback-overview', async (req, res, next) => {
  try {
    const { getOrganizationFeedbackOverview } = require('../services/feedbackEngine/feedbackEnqueue');
    const org = await prisma.restaurantOrganization.findUnique({
      where: { id: req.params.id },
      select: { id: true },
    });
    if (!org) throw new NotFoundError('Organización no encontrada');
    const overview = await getOrganizationFeedbackOverview(req.params.id);
    res.json(overview);
  } catch (error) {
    next(error);
  }
});

/**
 * PATCH /admin/organizations/:id/billing
 * Actualiza los datos de facturación de una organización.
 */
router.patch('/organizations/:id/billing', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { billingType, billingTaxId, billingBusinessName, billingAddress, billingEmail } = req.body;

    const org = await prisma.restaurantOrganization.findUnique({ where: { id } });
    if (!org) throw new NotFoundError('Organización no encontrada');

    if (billingType !== undefined && !['boleta', 'factura'].includes(billingType)) {
      throw new ValidationError('billingType debe ser "boleta" o "factura"');
    }

    const data = {};
    if (billingType !== undefined) data.billingType = billingType;
    if (billingTaxId !== undefined) data.billingTaxId = billingTaxId === '' ? null : billingTaxId;
    if (billingBusinessName !== undefined) data.billingBusinessName = billingBusinessName === '' ? null : billingBusinessName;
    if (billingAddress !== undefined) data.billingAddress = billingAddress === '' ? null : billingAddress;
    if (billingEmail !== undefined) data.billingEmail = billingEmail === '' ? null : billingEmail;

    const updated = await prisma.restaurantOrganization.update({
      where: { id },
      data,
      select: {
        id: true,
        billingType: true,
        billingTaxId: true,
        billingBusinessName: true,
        billingAddress: true,
        billingEmail: true,
      },
    });

    res.json(updated);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /admin/organizations/:id/payment-provider
 * Cambia el PSP de la organización (mercadopago → flow o rollback).
 * body: { paymentProvider: 'flow' | 'mercadopago' }
 */
router.post('/organizations/:id/payment-provider', async (req, res, next) => {
  try {
    const { switchOrganizationPaymentProvider } = require('../services/billing/paymentProviderSwitchService');
    const result = await switchOrganizationPaymentProvider(req.params.id, req.body?.paymentProvider);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /admin/organizations/:id/payment-regularization
 * Enciende o apaga el aviso de regularización en el panel del restaurante.
 * body: { enabled: boolean }
 */
router.post('/organizations/:id/payment-regularization', async (req, res, next) => {
  try {
    if (typeof req.body?.enabled !== 'boolean') {
      throw new ValidationError('enabled debe ser un booleano');
    }
    const { setEnabled } = require('../services/billing/paymentRegularizationService');
    const result = await setEnabled(req.params.id, req.body.enabled, req.body.accessUntil);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * PATCH /admin/organizations/:id/hidden
 * Oculta o muestra una organización en los listados del panel admin.
 */
router.patch('/organizations/:id/hidden', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { hidden } = req.body;

    if (typeof hidden !== 'boolean') {
      throw new ValidationError('hidden debe ser un booleano');
    }

    const org = await prisma.restaurantOrganization.findUnique({ where: { id } });
    if (!org) throw new NotFoundError('Organización no encontrada');

    const updated = await prisma.restaurantOrganization.update({
      where: { id },
      data: { hidden },
      select: { id: true, hidden: true },
    });

    res.json(updated);
  } catch (error) {
    next(error);
  }
});

/**
 * DELETE /admin/organizations/:id
 * Soft-delete an organization (and its restaurants). Users are kept.
 */
router.delete('/organizations/:id', async (req, res, next) => {
  try {
    const { softDeleteOrganizationAsAdmin } = require('../services/organizationDeletionService');
    const result = await softDeleteOrganizationAsAdmin(req.params.id);
    res.json(result);
  } catch (error) {
    if (error.statusCode === 404) {
      return next(new NotFoundError(error.message));
    }
    if (error.statusCode === 400) {
      return next(new ValidationError(error.message));
    }
    next(error);
  }
});

// ─── Planes personalizados por organización ────────────────────────────────

/**
 * GET /admin/organizations/:organizationId/custom-plan
 * Devuelve el plan personalizado asignado a la organización, si existe.
 */
router.get('/organizations/:organizationId/custom-plan', async (req, res, next) => {
  try {
    const { organizationId } = req.params;
    const org = await prisma.restaurantOrganization.findUnique({
      where: { id: organizationId },
      include: { customPlan: true },
    });
    if (!org) throw new NotFoundError('Organización no encontrada');
    res.json({ customPlan: org.customPlan ?? null });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /admin/organizations/:organizationId/assign-plan
 * Asigna un plan personalizado vía CustomPlanOffer (preferido).
 * Body: { planId: string } — ID del Plan en DB.
 *       { planId: null }   — elimina ofertas personalizadas de la org.
 * @deprecated customPlanId en organización — usar PUT /admin/plans/:id/offers
 */
router.post('/organizations/:organizationId/assign-plan', async (req, res, next) => {
  try {
    const { organizationId } = req.params;
    const { planId } = req.body;

    const org = await prisma.restaurantOrganization.findUnique({ where: { id: organizationId } });
    if (!org) throw new NotFoundError('Organización no encontrada');

    if (planId !== null && planId !== undefined) {
      const plan = await prisma.plan.findUnique({ where: { id: planId } });
      if (!plan) throw new NotFoundError('Plan no encontrado');

      await prisma.customPlanOffer.upsert({
        where: {
          planId_organizationId: { planId, organizationId },
        },
        create: {
          planId,
          organizationId,
          offeredById: req.user?.id ?? null,
          selfServicePlanChanges: true,
          selfServiceBillingStrategyChanges: true,
        },
        update: {
          offeredById: req.user?.id ?? undefined,
        },
      });

      await prisma.restaurantOrganization.update({
        where: { id: organizationId },
        data: { customPlanId: null },
      });
    } else {
      await prisma.customPlanOffer.deleteMany({ where: { organizationId } });
      await prisma.restaurantOrganization.update({
        where: { id: organizationId },
        data: { customPlanId: null },
      });
    }

    const offer = planId
      ? await prisma.customPlanOffer.findFirst({
          where: { organizationId, planId },
          include: { plan: true },
        })
      : null;

    planService.invalidateCache(organizationId);
    res.json({ customPlan: offer?.plan ?? null, offer: offer ?? null });
  } catch (error) {
    next(error);
  }
});

// ─── Users ───────────────────────────────────────────────────────

router.get('/users', async (req, res, next) => {
  try {
    const { search, role, includeHidden } = req.query;
    const { page, limit, skip } = parsePagination(req.query);

    const where = {};
    if (role) where.role = role;
    if (search) {
      where.OR = [
        { email: { contains: search, mode: 'insensitive' } },
        { name: { contains: search, mode: 'insensitive' } },
      ];
    }
    if (includeHidden !== 'true') {
      where.AND = [
        { OR: [{ ownedOrganization: null }, { ownedOrganization: { hidden: false } }] },
        { managedOrganizations: { none: { organization: { hidden: true } } } },
        { hostedOrganizations: { none: { organization: { hidden: true } } } },
      ];
    }

    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        skip,
        take: limit,
        orderBy: [
          { lastLogin: { sort: 'desc', nulls: 'last' } },
          { createdAt: 'desc' },
        ],
        select: {
          id: true,
          email: true,
          name: true,
          lastName: true,
          role: true,
          ownedOrganization: {
            include: { restaurants: { select: { id: true, name: true } } }
          },
          managedOrganizations: {
            include: { 
              organization: { include: { restaurants: { select: { id: true, name: true } } } }
            }
          },
          lastLogin: true,
          createdAt: true,
        },
      }),
      prisma.user.count({ where }),
    ]);

    res.json(paginatedResponse(users, total, page, limit));
  } catch (error) {
    next(error);
  }
});

// ─── Plans (super admin) ───────────────────────────────────

router.get('/plans', async (req, res, next) => {
  try {
    const plans = sortPlansByDisplayOrder(
      await prisma.plan.findMany({ include: { _count: { select: { offers: true } } } })
    );
    res.json(plans);
  } catch (error) {
    next(error);
  }
});

router.post('/plans', async (req, res, next) => {
  try {
    const allowed = [
      'productSKU', 'name', 'description', 'type', 'isDefault', 'archived',
      'maxRestaurants', 'maxZonesPerRestaurant', 'maxTables', 'maxTeamMembers',
      'whatsappFeatures', 'googleReserveIntegration', 'multipleMenu', 'prioritySupport',
      'postVisitFeedback', 'activitiesModule',
      'priceCLP', 'priceUSD', 'priceEUR', 'billingFrequency', 'billingFrequencyType',
      'freeTrialLength', 'freeTrialLengthUnit',
      'comingSoon', 'comingSoonLabel'
    ];
    const data = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) data[key] = req.body[key];
    }
    
    if (!data.productSKU || !data.name) {
      throw new ValidationError('productSKU y name son obligatorios');
    }

    const plan = await prisma.plan.create({ data });
    planService.invalidateCache();

    const finalPlan = await prisma.plan.findUnique({ where: { id: plan.id } });
    res.status(201).json(finalPlan);
  } catch (error) {
    next(error);
  }
});

router.get('/plans/:id', async (req, res, next) => {
  try {
    const plan = await prisma.plan.findUnique({
      where: { id: req.params.id },
    });
    if (!plan) throw new NotFoundError('Plan no encontrado');
    res.json(plan);
  } catch (error) {
    next(error);
  }
});

router.patch('/plans/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    const existing = await prisma.plan.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Plan no encontrado');

    const allowed = [
      'name', 'description', 'type', 'isDefault', 'archived',
      'maxRestaurants', 'maxZonesPerRestaurant', 'maxTables', 'maxTeamMembers',
      'whatsappFeatures', 'googleReserveIntegration', 'multipleMenu', 'prioritySupport',
      'postVisitFeedback', 'activitiesModule',
      'priceCLP', 'priceUSD', 'priceEUR', 'billingFrequency', 'billingFrequencyType',
      'freeTrialLength', 'freeTrialLengthUnit',
      'comingSoon', 'comingSoonLabel'
    ];
    const data = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) data[key] = req.body[key];
    }
    const plan = await prisma.plan.update({
      where: { id },
      data,
    });
    planService.invalidateCache();

    const finalPlan = await prisma.plan.findUnique({ where: { id: plan.id } });
    res.json(finalPlan);
  } catch (error) {
    next(error);
  }
});

router.delete('/plans/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    const existing = await prisma.plan.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('Plan no encontrado');
    
    if (existing.isDefault) {
      throw new ValidationError('No se puede eliminar un plan por defecto');
    }

    await prisma.plan.delete({ where: { id } });
    planService.invalidateCache();
    res.json({ message: 'Plan eliminado' });
  } catch (error) {
    next(error);
  }
});

// ─── Plan offers (many-to-many: plan ↔ organizations) ────────────────────────

/**
 * GET /admin/plans/:id/offers
 * Lists the organizations this custom plan is currently offered to.
 */
router.get('/plans/:id/offers', async (req, res, next) => {
  try {
    const { id } = req.params;
    const plan = await prisma.plan.findUnique({ where: { id } });
    if (!plan) throw new NotFoundError('Plan no encontrado');

    const offers = await prisma.customPlanOffer.findMany({
      where: { planId: id },
      include: {
        organization: { select: { id: true, name: true, owner: { select: { id: true, email: true } } } },
        offeredBy: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json(offers);
  } catch (error) {
    next(error);
  }
});

/**
 * PUT /admin/plans/:id/offers
 * Full-sync the set of organizations this plan is offered to.
 * Body: { organizationIds: string[] }
 * Rejects with 400 if the plan is a default (public) plan.
 */
router.put('/plans/:id/offers', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { organizationIds, selfServicePlanChanges, selfServiceBillingStrategyChanges } = req.body;

    if (!Array.isArray(organizationIds)) {
      throw new ValidationError('organizationIds debe ser un array');
    }

    const planChangesFlag =
      typeof selfServicePlanChanges === 'boolean' ? selfServicePlanChanges : true;
    const strategyChangesFlag =
      typeof selfServiceBillingStrategyChanges === 'boolean'
        ? selfServiceBillingStrategyChanges
        : true;

    const plan = await prisma.plan.findUnique({ where: { id } });
    if (!plan) throw new NotFoundError('Plan no encontrado');

    if (plan.isDefault) {
      throw new ValidationError('No se pueden ofrecer planes públicos (isDefault=true) a organizaciones específicas');
    }

    const offeredById = req.user?.id ?? null;

    await prisma.$transaction(async (tx) => {
      // Remove offers not in the new set
      await tx.customPlanOffer.deleteMany({
        where: {
          planId: id,
          organizationId: { notIn: organizationIds },
        },
      });

      // Upsert new ones
      for (const organizationId of organizationIds) {
        await tx.customPlanOffer.upsert({
          where: { planId_organizationId: { planId: id, organizationId } },
          create: {
            planId: id,
            organizationId,
            offeredById,
            selfServicePlanChanges: planChangesFlag,
            selfServiceBillingStrategyChanges: strategyChangesFlag,
          },
          update: {
            offeredById,
            selfServicePlanChanges: planChangesFlag,
            selfServiceBillingStrategyChanges: strategyChangesFlag,
          },
        });
      }
    });

    const updated = await prisma.customPlanOffer.findMany({
      where: { planId: id },
      include: {
        organization: { select: { id: true, name: true, owner: { select: { id: true, email: true } } } },
        offeredBy: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json(updated);
  } catch (error) {
    next(error);
  }
});

router.get('/users/:id', async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.params.id },
      select: {
        id: true,
        email: true,
        name: true,
        lastName: true,
        role: true,
        ownedOrganization: {
          include: { restaurants: { select: { id: true, name: true } } }
        },
        managedOrganizations: {
          include: { 
            organization: { include: { restaurants: { select: { id: true, name: true } } } }
          }
        },
        lastLogin: true,
        createdAt: true,
      },
    });

    if (!user) throw new NotFoundError('Usuario no encontrado');

    res.json(user);
  } catch (error) {
    next(error);
  }
});

router.put('/users/:id', async (req, res, next) => {
  try {
    const { email, name, lastName } = req.body;
    const userId = req.params.id;

    if (email) {
      const existingUser = await prisma.user.findFirst({
        where: {
          email: { equals: email, mode: 'insensitive' },
          id: { not: userId },
        },
      });
      if (existingUser) {
        return res.status(409).json({ error: 'El email ya está en uso' });
      }
    }

    const updateData = {};
    if (email !== undefined) updateData.email = email.toLowerCase().trim();
    if (name !== undefined) updateData.name = name;
    if (lastName !== undefined) updateData.lastName = lastName;

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: updateData,
      select: {
        id: true,
        email: true,
        name: true,
        lastName: true,
        role: true,
      },
    });

    res.json(updatedUser);
  } catch (error) {
    next(error);
  }
});

router.put('/users/:id/password', async (req, res, next) => {
  try {
    const { password } = req.body;
    const { hashPassword } = require('../utils/password');

    if (!password) {
      return res.status(400).json({ error: 'La contraseña es obligatoria' });
    }

    const { getPasswordPolicyError } = require('../utils/passwordPolicy');
    const pwdErr = getPasswordPolicyError(password);
    if (pwdErr) {
      return res.status(400).json({ error: pwdErr });
    }

    const hashedPassword = await hashPassword(password);

    await prisma.user.update({
      where: { id: req.params.id },
      data: { hashedPassword },
    });

    res.json({ message: 'Contraseña actualizada correctamente' });
  } catch (error) {
    next(error);
  }
});

router.put('/users/:id/role', async (req, res, next) => {
  try {
    const { role } = req.body;
    const userId = req.params.id;

    if (!['super_admin', 'restaurant_owner', 'restaurant_manager', 'restaurant_host'].includes(role)) {
      return res.status(400).json({ error: 'Rol inválido' });
    }

    // Prevent removing the last super_admin
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (user.role === 'super_admin' && role !== 'super_admin') {
      const superAdminCount = await prisma.user.count({
        where: { role: 'super_admin' },
      });
      if (superAdminCount <= 1) {
        return res.status(400).json({ error: 'No se puede cambiar el rol del último super administrador' });
      }
    }

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: { role },
      select: { id: true, email: true, role: true },
    });

    res.json(updatedUser);
  } catch (error) {
    next(error);
  }
});

router.delete('/users/:id', async (req, res, next) => {
  try {
    const { confirmEmail } = req.body || {};
    if (typeof confirmEmail !== 'string' || !confirmEmail.trim()) {
      return res.status(400).json({ error: 'confirmEmail requerido' });
    }
    const userDeletionService = require('../services/userDeletionService');
    const result = await userDeletionService.deleteUserAsAdmin({
      userId: req.params.id,
      confirmEmail,
      actingUser: req.user,
    });
    res.json(result);
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    next(err);
  }
});

// ─── Subscriptions ───────────────────────────────────────────────

router.get('/subscriptions', async (req, res, next) => {
  try {
    const { page, limit, skip } = parsePagination(req.query);

    // Por defecto mostrar solo suscripciones vigentes (isActiveSubscription = true):
    // incluye activas, en gracia, en prueba, y canceladas-con-acceso-hasta-endDate.
    // Con ?all=true se muestran también las históricas (canceladas/expiradas antiguas).
    const showAll = req.query.all === 'true';
    const relevantWhere = showAll ? {} : { isActiveSubscription: true };

    const [subscriptions, total] = await Promise.all([
      prisma.subscription.findMany({
        where: relevantWhere,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          organization: {
            select: {
              id: true,
              name: true,
              trialEndsAt: true,
              createdAt: true,
              paymentProvider: true,
              restaurants: { select: { name: true } },
            },
          },
          plan: true,
        },
      }),
      prisma.subscription.count({ where: relevantWhere }),
    ]);

    res.json(paginatedResponse(subscriptions, total, page, limit));
  } catch (error) {
    next(error);
  }
});

/**
 * POST /admin/subscriptions/:id/cancel
 * Cancela cobros futuros en Flow/MP y mantiene acceso hasta fin del periodo pagado.
 * Mismo modelo que POST /billing/cancel del dueño (status=cancelled, acceso hasta periodEnd).
 */
router.post('/subscriptions/:id/cancel', async (req, res, next) => {
  try {
    const existing = await prisma.subscription.findUnique({
      where: { id: req.params.id },
      include: { plan: true, organization: { select: { id: true, name: true } } },
    });
    if (!existing) throw new NotFoundError('Suscripción no encontrada');

    if (!existing.isActiveSubscription) {
      return res.status(400).json({ error: 'La suscripción ya no tiene acceso activo.' });
    }
    if (existing.status !== 'active' && existing.status !== 'grace') {
      return res.status(400).json({
        error: 'Solo se pueden cancelar suscripciones activas o en periodo de gracia.',
      });
    }

    const periodEnd = existing.currentPeriodEnd ?? computePeriodEnd(existing.startDate, existing.plan);
    if (!periodEnd) {
      return res.status(500).json({ error: 'No se pudo calcular el fin del periodo.' });
    }

    const preapprovalId = existing.mercadopagoPreapprovalId;
    const flowSubscriptionId = existing.flowSubscriptionId;

    const subscription = await prisma.subscription.update({
      where: { id: existing.id },
      data: {
        status: 'cancelled',
        endDate: periodEnd,
        currentPeriodEnd: periodEnd,
        gracePeriodEndsAt: periodEnd,
        mercadopagoPreapprovalId: null,
        flowSubscriptionId: null,
        // Mantener isActiveSubscription=true hasta que gracePeriodExpiryJob / self-correct corte el acceso
      },
      include: {
        organization: {
          select: {
            id: true,
            name: true,
            trialEndsAt: true,
            createdAt: true,
            paymentProvider: true,
            restaurants: { select: { name: true } },
          },
        },
        plan: true,
      },
    });

    const providerResults = { flow: null, mercadopago: null };

    if (flowSubscriptionId) {
      try {
        const flowService = require('../services/flowService');
        await flowService.cancelFlowSubscription(flowSubscriptionId, 1);
        providerResults.flow = 'cancelled';
        console.log('[Admin] Flow subscription cancelled at period end:', flowSubscriptionId);
      } catch (err) {
        providerResults.flow = 'error';
        console.warn('[Admin] Could not cancel Flow subscription (continuing):', err?.message);
      }
    }

    if (preapprovalId) {
      try {
        const mercadopagoService = require('../services/mercadopagoService');
        await mercadopagoService.cancelSubscription(preapprovalId);
        providerResults.mercadopago = 'cancelled';
        console.log('[Admin] MP preapproval cancelled:', preapprovalId);
      } catch (err) {
        providerResults.mercadopago = 'error';
        console.warn('[Admin] Could not cancel MP preapproval (continuing):', err?.message);
      }
    }

    planService.invalidateCache(existing.organizationId);

    res.json({
      subscription,
      accessUntil: periodEnd.toISOString(),
      providerResults,
      message: 'Suscripción cancelada. El restaurante mantiene acceso hasta el final del periodo actual.',
    });
  } catch (error) {
    next(error);
  }
});

router.patch('/subscriptions/:id', async (req, res, next) => {
  try {
    const { planId, status, endDate, isActiveSubscription } = req.body;

    const existing = await prisma.subscription.findUnique({
      where: { id: req.params.id },
      select: { planId: true, organizationId: true, mercadopagoPreapprovalId: true, flowSubscriptionId: true },
    });
    if (!existing) throw new NotFoundError('Suscripción no encontrada');

    if (planId !== undefined) {
      const plan = await prisma.plan.findUnique({ where: { id: planId } });
      if (!plan) throw new NotFoundError('Plan no encontrado');
    }

    const subData = {};
    if (planId !== undefined) subData.planId = planId;
    if (status !== undefined) subData.status = status;
    if (endDate !== undefined) subData.endDate = endDate ? new Date(endDate) : null;
    if (isActiveSubscription !== undefined) subData.isActiveSubscription = Boolean(isActiveSubscription);

    // When admin activates a subscription manually, set status and compute currentPeriodEnd
    if (isActiveSubscription === true) {
      subData.status = 'active';
      const effectivePlanId = planId ?? existing.planId;
      if (effectivePlanId) {
        const plan = await prisma.plan.findUnique({ where: { id: effectivePlanId } });
        if (plan) {
          const activatedAt = new Date();
          const periodEnd = computePeriodEnd(activatedAt, plan);
          if (periodEnd) subData.currentPeriodEnd = periodEnd;
          subData.startDate = activatedAt;
        }
      }
    }

    // Revocar acceso de inmediato (emergencia). Para cancelar cobros manteniendo el periodo, usar POST /cancel.
    if (isActiveSubscription === false) {
      const now = new Date();
      subData.status = 'cancelled_by_admin';
      subData.endDate = now;
      subData.gracePeriodEndsAt = now;
      subData.isActiveSubscription = false;
      subData.mercadopagoPreapprovalId = null;
      subData.flowSubscriptionId = null;

      if (existing.flowSubscriptionId) {
        try {
          const flowService = require('../services/flowService');
          await flowService.cancelFlowSubscription(existing.flowSubscriptionId, 0);
          console.log('[Admin] Flow subscription cancelled:', existing.flowSubscriptionId);
        } catch (err) {
          console.warn('[Admin] Could not cancel Flow subscription (continuing):', err?.message);
        }
      }
      if (existing.mercadopagoPreapprovalId) {
        try {
          const mercadopagoService = require('../services/mercadopagoService');
          await mercadopagoService.cancelSubscription(existing.mercadopagoPreapprovalId);
          console.log('[Admin] MP preapproval cancelled:', existing.mercadopagoPreapprovalId);
        } catch (err) {
          // Don't block the admin action — preapproval may already be cancelled
          console.warn('[Admin] Could not cancel MP preapproval (continuing):', err?.message);
        }
      }
    }

    const isPlanChanging = planId !== undefined && planId !== existing.planId;

    const subscription = await prisma.$transaction(async (tx) => {
      const updated = await tx.subscription.update({
        where: { id: req.params.id },
        data: subData,
        include: {
          organization: { select: { name: true } },
          plan: true,
        },
      });

      const orgUpdateData = {};
      if (isPlanChanging) orgUpdateData.planId = planId;
      // Limpiar trialEndsAt al desactivar o al activar: evita que la UI muestre "Prueba gratuita"
      // cuando ya hay una suscripción paga asignada manualmente.
      if (isActiveSubscription === false || isActiveSubscription === true) orgUpdateData.trialEndsAt = null;

      if (Object.keys(orgUpdateData).length > 0) {
        await tx.restaurantOrganization.update({
          where: { id: existing.organizationId },
          data: orgUpdateData,
        });
      }

      return updated;
    });

    if (isPlanChanging || isActiveSubscription === false || isActiveSubscription === true) {
      planService.invalidateCache(existing.organizationId);
    }

    res.json(subscription);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /admin/subscriptions/:id/repair
 *
 * Repara datos faltantes o inconsistentes (ver subscriptionRepairService).
 */
router.post('/subscriptions/:id/repair', async (req, res, next) => {
  try {
    const { repairSubscription } = require('../services/subscriptionRepairService');
    let result;
    try {
      result = await repairSubscription(req.params.id, { force: Boolean(req.body?.force) });
    } catch (err) {
      if (err.statusCode === 404) throw new NotFoundError(err.message);
      throw err;
    }

    planService.invalidateCache(result.subscription.organizationId);

    res.json({
      subscription: result.subscription,
      log: result.log,
      organization: result.organization,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /admin/subscriptions/:id/mp-check
 *
 * Verifica si la organización tiene pagos/preapprovals en MercadoPago no reflejados
 * en el sistema. Útil antes de asignar un plan manualmente para evitar duplicar
 * o solapar con un pago real ya procesado.
 *
 * Retorna:
 * - checkoutSessions: sesiones recientes de checkout (pendientes/completadas)
 * - preapprovals: estado de cada preapproval en MP
 * - suggestion: 'activate' | 'manual' | 'none'
 */
router.get('/subscriptions/:id/mp-check', async (req, res, next) => {
  try {
    const sub = await prisma.subscription.findUnique({
      where: { id: req.params.id },
      select: { organizationId: true, mercadopagoPreapprovalId: true, status: true },
    });
    if (!sub) throw new NotFoundError('Suscripción no encontrada');

    const { organizationId } = sub;

    // Buscar CheckoutSessions recientes (últimos 30 días) para esta org
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const sessions = await prisma.checkoutSession.findMany({
      where: {
        organizationId,
        createdAt: { gt: since },
        mercadopagoPreapprovalId: { not: null },
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
      include: { plan: { select: { name: true, productSKU: true } } },
    });

    const { getMercadoPagoAccessToken } = require('../lib/mercadopagoEnv');
    const accessToken = getMercadoPagoAccessToken();

    const results = [];
    let suggestion = 'manual';

    if (accessToken && sessions.length > 0) {
      const { MercadoPagoConfig, PreApproval } = require('mercadopago');
      const mpClient = new MercadoPagoConfig({ accessToken });
      const preApprovalClient = new PreApproval(mpClient);

      // Deduplicar preapproval IDs (puede haber varios sessions con el mismo preapproval)
      const seen = new Set();
      for (const session of sessions) {
        if (!session.mercadopagoPreapprovalId || seen.has(session.mercadopagoPreapprovalId)) continue;
        seen.add(session.mercadopagoPreapprovalId);

        let mpStatus = null;
        let mpError = null;
        try {
          const mpSub = await preApprovalClient.get({ id: session.mercadopagoPreapprovalId });
          mpStatus = mpSub?.status ?? null;
        } catch (e) {
          mpError = e?.message ?? 'Error consultando MP';
        }

        const isAuthorized = mpStatus === 'authorized' || mpStatus === 'approved';
        if (isAuthorized && sub.status !== 'active') {
          suggestion = 'activate';
        }

        results.push({
          preapprovalId: session.mercadopagoPreapprovalId,
          sessionStatus: session.status,
          sessionCreatedAt: session.createdAt.toISOString(),
          planName: session.plan?.name ?? null,
          planSKU: session.plan?.productSKU ?? null,
          mpStatus,
          mpError,
          isAuthorized,
        });
      }
    } else if (!accessToken) {
      suggestion = 'none';
    }

    res.json({ organizationId, results, suggestion });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /admin/subscriptions/:id/flow-check
 * Consulta el estado remoto de la suscripción Flow vinculada.
 */
router.get('/subscriptions/:id/flow-check', async (req, res, next) => {
  try {
    const sub = await prisma.subscription.findUnique({
      where: { id: req.params.id },
      select: { organizationId: true, flowSubscriptionId: true, status: true, flowPlanId: true },
    });
    if (!sub) throw new NotFoundError('Suscripción no encontrada');
    if (!sub.flowSubscriptionId) {
      return res.json({ organizationId: sub.organizationId, flowSubscriptionId: null, remote: null });
    }
    const flowService = require('../services/flowService');
    const remote = await flowService.getFlowSubscription(sub.flowSubscriptionId);
    res.json({
      organizationId: sub.organizationId,
      flowSubscriptionId: sub.flowSubscriptionId,
      flowPlanId: sub.flowPlanId,
      localStatus: sub.status,
      remote,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /admin/subscriptions/:id/activate-from-preapproval
 *
 * Activa la suscripción usando un preapproval autorizado en MercadoPago.
 * Usa la misma lógica que el webhook de subscription_preapproval.
 * body: { preapprovalId: string }
 */
router.post('/subscriptions/:id/activate-from-preapproval', async (req, res, next) => {
  try {
    const { preapprovalId } = req.body;
    if (!preapprovalId) throw new ValidationError('preapprovalId requerido');

    const sub = await prisma.subscription.findUnique({
      where: { id: req.params.id },
      select: { organizationId: true },
    });
    if (!sub) throw new NotFoundError('Suscripción no encontrada');

    const mercadopagoService = require('../services/mercadopagoService');
    const result = await mercadopagoService.confirmSubscriptionFromPreapproval(
      sub.organizationId,
      preapprovalId,
    );

    planService.invalidateCache(sub.organizationId);

    res.json({ ok: true, result });
  } catch (error) {
    next(error);
  }
});

// ─── Payment Receipts ─────────────────────────────────────────────

router.get('/payment-income', async (req, res, next) => {
  try {
    const { dateFrom, dateTo, currency } = req.query;
    const result = await paymentReceiptService.getPaymentIncome({ dateFrom, dateTo, currency });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.get('/payment-receipts', async (req, res, next) => {
  try {
    const result = await paymentReceiptService.listReceipts(req.query, req.query);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.patch('/payment-receipts/:id', async (req, res, next) => {
  try {
    const { legalReceiptSent, notes } = req.body;
    const data = {};
    if (legalReceiptSent !== undefined) {
      data.legalReceiptSent = legalReceiptSent;
      if (legalReceiptSent) {
        data.legalReceiptSentAt = new Date();
        data.legalReceiptSentBy = req.user.id;
      } else {
        data.legalReceiptSentAt = null;
        data.legalReceiptSentBy = null;
      }
    }
    if (notes !== undefined) data.notes = notes;

    const receipt = await prisma.paymentReceipt.update({
      where: { id: req.params.id },
      data,
      include: {
        organization: { select: { name: true } },
        plan: { select: { name: true } },
      },
    });
    res.json(receipt);
  } catch (error) {
    next(error);
  }
});

router.post('/payment-receipts/:id/toggle-sent', async (req, res, next) => {
  try {
    const existing = await prisma.paymentReceipt.findUnique({
      where: { id: req.params.id },
    });
    if (!existing) throw new NotFoundError('Comprobante no encontrado');

    let receipt;
    if (existing.legalReceiptSent) {
      receipt = await paymentReceiptService.markLegalReceiptUnsent(req.params.id);
    } else {
      receipt = await paymentReceiptService.markLegalReceiptSent(req.params.id, req.user.id);
    }
    res.json(receipt);
  } catch (error) {
    next(error);
  }
});

// ─── Checkout Sessions ───────────────────────────────────────────

router.get('/checkout-sessions', async (req, res, next) => {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { organizationId, status } = req.query;

    const where = {};
    if (organizationId) where.organizationId = organizationId;
    if (status) where.status = status;

    const [sessions, total] = await Promise.all([
      prisma.checkoutSession.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          organization: { select: { name: true } },
          user: { select: { email: true, name: true, lastName: true } },
          plan: { select: { name: true } },
        },
      }),
      prisma.checkoutSession.count({ where }),
    ]);

    res.json(paginatedResponse(sessions, total, page, limit));
  } catch (error) {
    next(error);
  }
});

// ─── Booking Analytics ───────────────────────────────────────────

router.get('/booking-analytics', async (req, res, next) => {
  try {
    const { dateFrom, dateTo, restaurantId, organizationId, deviceType } = req.query;
    const { resolveBookingAnalyticsFilter } = require('../services/bookingAnalyticsFilter');

    const filterResult = await resolveBookingAnalyticsFilter({ organizationId, restaurantId });
    if (filterResult.error) {
      return res.status(filterResult.status || 400).json({ error: filterResult.error });
    }

    const now = new Date();
    const defaultTo = new Date(now);
    const defaultFrom = new Date(now);
    defaultFrom.setDate(defaultFrom.getDate() - 30);

    const from = dateFrom ? new Date(dateFrom) : defaultFrom;
    const to = dateTo ? new Date(dateTo) : defaultTo;

    if (isNaN(from.getTime()) || isNaN(to.getTime()) || from >= to) {
      return res.status(400).json({ error: 'Rango de fechas inválido' });
    }

    const where = {
      timestamp: { gte: from, lte: to },
      ...filterResult.restaurantFilter,
    };
    if (deviceType) where.deviceType = deviceType;

    const funnelSteps = [
      'booking.page_view',
      'booking.date_selected',
      'booking.party_selected',
      'booking.slots_loaded',
      'booking.time_selected',
      'booking.contact_view',
      'booking.contact_submitted',
      'booking.confirmed',
    ];

    const stepCounts = await Promise.all(
      funnelSteps.map(async (eventName) => {
        const sessions = await prisma.bookingEvent.findMany({
          where: { ...where, eventName },
          select: { sessionId: true },
          distinct: ['sessionId'],
        });
        return { eventName, count: sessions.length };
      })
    );

    const funnel = funnelSteps.map((name, i) => {
      const rec = stepCounts.find((r) => r.eventName === name);
      const count = rec ? rec.count : 0;
      const prevCount = i > 0 ? (stepCounts[i - 1]?.count ?? 0) : count;
      const dropOff = prevCount > 0 ? (1 - count / prevCount) * 100 : 0;
      return { step: name, count, dropOffPercent: i > 0 ? Math.round(dropOff * 10) / 10 : 0 };
    });

    const confirmedEvents = await prisma.bookingEvent.findMany({
      where: { ...where, eventName: 'booking.confirmed' },
      select: { properties: true },
    });

    const elapsedMsList = confirmedEvents
      .map((e) => {
        const p = e.properties;
        if (p && typeof p === 'object' && 'totalElapsedMs' in p) {
          const v = p.totalElapsedMs;
          return typeof v === 'number' && Number.isFinite(v) ? v : null;
        }
        return null;
      })
      .filter((v) => v != null);

    const sorted = [...elapsedMsList].sort((a, b) => a - b);
    const p50 = sorted.length > 0 ? sorted[Math.floor(sorted.length * 0.5)] : null;
    const p75 = sorted.length > 0 ? sorted[Math.floor(sorted.length * 0.75)] : null;
    const p90 = sorted.length > 0 ? sorted[Math.floor(sorted.length * 0.9)] : null;
    const sub30Count = elapsedMsList.filter((v) => v < 30000).length;

    const thirtySecondPromise = {
      p50Ms: p50,
      p75Ms: p75,
      p90Ms: p90,
      sub30Count,
      sub30Rate: confirmedEvents.length > 0 ? (sub30Count / confirmedEvents.length) * 100 : 0,
      totalConfirmed: confirmedEvents.length,
    };

    const pageViews = stepCounts.find((r) => r.eventName === 'booking.page_view')?.count ?? 0;

    const [dateChanged, partyChanged, zoneChanged, contactBack, noSlots, submitError, phoneError] = await Promise.all([
      prisma.bookingEvent.count({ where: { ...where, eventName: 'booking.date_changed' } }),
      prisma.bookingEvent.count({ where: { ...where, eventName: 'booking.party_changed' } }),
      prisma.bookingEvent.count({ where: { ...where, eventName: 'booking.zone_changed' } }),
      prisma.bookingEvent.count({ where: { ...where, eventName: 'booking.contact_back' } }),
      prisma.bookingEvent.count({ where: { ...where, eventName: 'booking.no_slots_shown' } }),
      prisma.bookingEvent.count({ where: { ...where, eventName: 'booking.submit_error' } }),
      prisma.bookingEvent.count({ where: { ...where, eventName: 'booking.phone_validation_error' } }),
    ]);

    const contactViewCount = stepCounts.find((r) => r.eventName === 'booking.contact_view')?.count ?? 0;
    const contactSubmittedCount = stepCounts.find((r) => r.eventName === 'booking.contact_submitted')?.count ?? 0;

    const friction = {
      dateChangeCount: dateChanged,
      partyChangeCount: partyChanged,
      zoneChangeCount: zoneChanged,
      contactBackCount: contactBack,
      backRatePercent: contactViewCount > 0 ? (contactBack / contactViewCount) * 100 : 0,
      noSlotsCount: noSlots,
      noSlotsRatePercent: pageViews > 0 ? (noSlots / pageViews) * 100 : 0,
      submitErrorCount: submitError,
      submitErrorRatePercent: contactSubmittedCount > 0 ? (submitError / contactSubmittedCount) * 100 : 0,
      phoneErrorCount: phoneError,
      phoneErrorRatePercent: contactSubmittedCount > 0 ? (phoneError / contactSubmittedCount) * 100 : 0,
    };

    const deviceCounts = await prisma.bookingEvent.groupBy({
      by: ['deviceType'],
      where: { ...where, eventName: 'booking.page_view' },
      _count: { sessionId: true },
    });

    const deviceBreakdown = deviceCounts.map((d) => ({
      device: d.deviceType || 'unknown',
      sessions: d._count.sessionId,
    }));

    const restaurantsWithNoSlots = await prisma.bookingEvent.groupBy({
      by: ['restaurantId'],
      where: { ...where, eventName: 'booking.no_slots_shown' },
      _count: { id: true },
    });

    const pageViewByRestaurant = await prisma.bookingEvent.groupBy({
      by: ['restaurantId'],
      where: { ...where, eventName: 'booking.page_view' },
      _count: { sessionId: true },
    });

    const restaurantIds = [...new Set(restaurantsWithNoSlots.map((r) => r.restaurantId))];
    const restaurantsMap = {};
    if (restaurantIds.length > 0) {
      const restaurants = await prisma.restaurant.findMany({
        where: { id: { in: restaurantIds } },
        select: { id: true, name: true, slug: true },
      });
      restaurants.forEach((r) => { restaurantsMap[r.id] = r; });
    }

    const zeroAvailabilityRate = restaurantsWithNoSlots.map((r) => {
      const pv = pageViewByRestaurant.find((p) => p.restaurantId === r.restaurantId)?._count?.sessionId ?? 0;
      const noSlotsCount = r._count.id;
      const rate = pv > 0 ? (noSlotsCount / pv) * 100 : 0;
      const rest = restaurantsMap[r.restaurantId];
      return {
        restaurantId: r.restaurantId,
        restaurantName: rest?.name ?? null,
        restaurantSlug: rest?.slug ?? null,
        noSlotsCount,
        pageViews: pv,
        zeroAvailabilityRatePercent: rate,
      };
    });

    const funnelCompletionRate = pageViews > 0 ? ((stepCounts.find((r) => r.eventName === 'booking.confirmed')?.count ?? 0) / pageViews) * 100 : 0;

    res.json({
      dateRange: { from: from.toISOString(), to: to.toISOString() },
      filterContext: filterResult.filterContext,
      funnel,
      funnelCompletionRate,
      thirtySecondPromise,
      friction,
      deviceBreakdown,
      zeroAvailabilityRate: zeroAvailabilityRate.sort((a, b) => b.zeroAvailabilityRatePercent - a.zeroAvailabilityRatePercent).slice(0, 20),
    });
  } catch (error) {
    next(error);
  }
});

// ─── Marketing / Landing Analytics ───────────────────────────────

router.get('/public-stats', async (req, res, next) => {
  try {
    const { getPublicStats } = require('../services/publicStatsService');
    res.json(await getPublicStats());
  } catch (error) {
    next(error);
  }
});

router.get('/marketing-analytics', async (req, res, next) => {
  try {
    const { getMarketingAnalytics } = require('../services/marketingAnalyticsService');
    const result = await getMarketingAnalytics(req.query);
    if (result.error) {
      return res.status(result.status || 400).json({ error: result.error });
    }
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// ─── Reservation Analytics ───────────────────────────────────────

/** Días YYYY-MM-DD desde/hasta (inclusive), en UTC. */
function enumerateUtcDaysInclusive(fromStr, toStr) {
  const out = [];
  const cur = new Date(`${fromStr}T00:00:00.000Z`);
  const end = new Date(`${toStr}T00:00:00.000Z`);
  if (cur > end) return out;
  while (cur <= end) {
    out.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return out;
}

router.get('/reservation-analytics', async (req, res, next) => {
  try {
    const { dateFrom, dateTo, restaurantId } = req.query;

    if (!dateFrom || !dateTo) {
      return res.status(400).json({ error: 'dateFrom y dateTo son requeridos' });
    }

    const fromStr = String(dateFrom).slice(0, 10);
    const toStr = String(dateTo).slice(0, 10);
    const fromParts = fromStr.split('-').map(Number);
    const toParts = toStr.split('-').map(Number);
    if (fromParts.length !== 3 || toParts.length !== 3 || fromParts.some(Number.isNaN) || toParts.some(Number.isNaN)) {
      return res.status(400).json({ error: 'Formato de fecha inválido (usa YYYY-MM-DD)' });
    }

    // Límites en UTC para alinear con columnas @db.Date y rangos inclusivos
    const from = new Date(Date.UTC(fromParts[0], fromParts[1] - 1, fromParts[2], 0, 0, 0, 0));
    const to = new Date(Date.UTC(toParts[0], toParts[1] - 1, toParts[2], 23, 59, 59, 999));

    if (isNaN(from.getTime()) || isNaN(to.getTime()) || from > to) {
      return res.status(400).json({ error: 'Rango de fechas inválido' });
    }

    const dateFilter = { gte: from, lte: to };

    const restaurantsPromise = prisma.restaurant.findMany({
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });

    // Serie diaria desde `Reservation` (fecha UTC del día de creación), alineada con el resumen y rankings.
    const dailyRows = restaurantId
      ? await prisma.$queryRaw`
          SELECT (("createdAt" AT TIME ZONE 'UTC')::date)::text AS day, COUNT(*)::int AS cnt
          FROM "Reservation"
          WHERE "createdAt" >= ${from}
            AND "createdAt" <= ${to}
            AND "restaurantId" = ${String(restaurantId)}
          GROUP BY 1
          ORDER BY 1
        `
      : await prisma.$queryRaw`
          SELECT (("createdAt" AT TIME ZONE 'UTC')::date)::text AS day, COUNT(*)::int AS cnt
          FROM "Reservation"
          WHERE "createdAt" >= ${from}
            AND "createdAt" <= ${to}
          GROUP BY 1
          ORDER BY 1
        `;

    const countByDay = new Map(dailyRows.map((r) => [r.day, r.cnt]));
    const dayKeys = enumerateUtcDaysInclusive(fromStr, toStr);
    const filledSeries = dayKeys.map((d) => ({
      date: d,
      reservationCount: countByDay.get(d) ?? 0,
    }));

    const reservationWhere = {
      createdAt: dateFilter,
      ...(restaurantId ? { restaurantId: String(restaurantId) } : {}),
    };

    const [byStatus, bySource, topGroups, agg, restaurants] = await Promise.all([
      prisma.reservation.groupBy({
        by: ['status'],
        where: reservationWhere,
        _count: { _all: true },
      }),
      prisma.reservation.groupBy({
        by: ['source'],
        where: reservationWhere,
        _count: { _all: true },
      }),
      restaurantId
        ? Promise.resolve([])
        : prisma.reservation.groupBy({
            by: ['restaurantId'],
            where: reservationWhere,
            _count: { _all: true },
            orderBy: { _count: { restaurantId: 'desc' } },
            take: 15,
          }),
      prisma.reservation.aggregate({
        where: reservationWhere,
        _count: { _all: true },
        _sum: { partySize: true },
        _avg: { partySize: true },
      }),
      restaurantsPromise,
    ]);

    const statusCounts = Object.fromEntries(byStatus.map((r) => [r.status, r._count._all]));
    const sourceCounts = Object.fromEntries(bySource.map((r) => [r.source, r._count._all]));

    let topRestaurants = [];
    if (topGroups.length > 0) {
      const ids = topGroups.map((g) => g.restaurantId);
      const names = await prisma.restaurant.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true },
      });
      const nameById = Object.fromEntries(names.map((n) => [n.id, n.name]));
      const totalAll = agg._count._all;
      topRestaurants = topGroups.map((g) => ({
        restaurantId: g.restaurantId,
        name: nameById[g.restaurantId] ?? g.restaurantId,
        count: g._count._all,
        sharePercent: totalAll > 0 ? Math.round((g._count._all / totalAll) * 1000) / 10 : 0,
      }));
    }

    res.json({
      data: filledSeries,
      restaurants,
      summary: {
        totalReservations: agg._count._all,
        totalCovers: agg._sum.partySize ?? 0,
        avgPartySize:
          agg._count._all > 0 && agg._avg.partySize != null
            ? Math.round(agg._avg.partySize * 10) / 10
            : null,
        byStatus: statusCounts,
        bySource: sourceCounts,
      },
      topRestaurants,
    });
  } catch (error) {
    next(error);
  }
});

// ─── Analytics ───────────────────────────────────────────────────

router.get('/analytics', async (req, res, next) => {
  try {
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const [
      totalRestaurants,
      totalActiveRestaurants,
      totalUsers,
      totalReservations,
      reservationsThisMonth,
      activeSubscriptions,
    ] = await Promise.all([
      prisma.restaurant.count({ where: { isDeleted: false } }),
      prisma.restaurant.count({ where: { isActive: true, isDeleted: false } }),
      prisma.user.count(),
      prisma.reservation.count(),
      prisma.reservation.count({ where: { createdAt: { gte: startOfMonth } } }),
      prisma.subscription.count({ where: { status: 'active' } }),
    ]);

    res.json({
      totalRestaurants,
      totalActiveRestaurants,
      totalUsers,
      totalReservations,
      reservationsThisMonth,
      activeSubscriptions,
    });
  } catch (error) {
    next(error);
  }
});

router.get('/dashboard-overview', async (req, res, next) => {
  try {
    const { getDashboardOverview } = require('../services/dashboardOverviewService');
    const result = await getDashboardOverview(req.query);
    if (result.error) {
      return res.status(result.status || 400).json({ error: result.error });
    }
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// ─── App Configuration ───────────────────────────────────────────

// ─── Email Senders ───────────────────────────────────────────────

router.get('/email-domains', async (req, res, next) => {
  try {
    const domains = await prisma.emailDomain.findMany({
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { senders: true } } },
    });
    res.json(domains);
  } catch (error) {
    next(error);
  }
});

router.post('/email-domains', async (req, res, next) => {
  try {
    const { domain } = req.body;

    if (!domain || typeof domain !== 'string' || !domain.includes('.') || domain.includes('@')) {
      throw new ValidationError('Dominio inválido');
    }

    const normalizedDomain = domain.toLowerCase().trim();

    const existing = await prisma.emailDomain.findUnique({
      where: { domain: normalizedDomain },
    });

    if (existing) {
      throw new ValidationError('Este dominio ya está registrado');
    }

    const newDomain = await prisma.emailDomain.create({
      data: { domain: normalizedDomain },
    });

    res.status(201).json(newDomain);
  } catch (error) {
    next(error);
  }
});

router.delete('/email-domains/:id', async (req, res, next) => {
  try {
    const { id } = req.params;

    // Check if any sender in this domain is in use by config
    const sendersInDomain = await prisma.emailSender.findMany({
      where: { domainId: id },
      select: { id: true },
    });

    const senderIds = sendersInDomain.map(s => s.id);
    const config = await prisma.configuration.findFirst();

    if (config && (senderIds.includes(config.recoveryEmailSenderId) || senderIds.includes(config.reservationEmailSenderId))) {
      throw new ValidationError('No se puede eliminar el dominio porque uno de sus remitentes está en uso por la configuración del sistema');
    }

    // Cascade delete is handled by Prisma (onDelete: Cascade)
    await prisma.emailDomain.delete({
      where: { id },
    });

    res.status(204).send();
  } catch (error) {
    next(error);
  }
});

router.get('/email-senders', async (req, res, next) => {
  try {
    const senders = await prisma.emailSender.findMany({
      orderBy: { createdAt: 'desc' },
    });
    res.json(senders);
  } catch (error) {
    next(error);
  }
});

router.post('/email-senders', async (req, res, next) => {
  try {
    const { email } = req.body;

    if (!email || typeof email !== 'string' || !email.includes('@')) {
      throw new ValidationError('Email inválido');
    }

    const normalizedEmail = email.toLowerCase().trim();
    const domainPart = normalizedEmail.split('@')[1];

    // Find if the domain is authorized
    const domain = await prisma.emailDomain.findUnique({
      where: { domain: domainPart },
    });

    if (!domain) {
      throw new ValidationError(`El dominio @${domainPart} no está autorizado. Agrégalo primero.`);
    }

    const existing = await prisma.emailSender.findUnique({
      where: { email: normalizedEmail },
    });

    if (existing) {
      throw new ValidationError('Este email ya está registrado como remitente');
    }

    const sender = await prisma.emailSender.create({
      data: { 
        email: normalizedEmail,
        domainId: domain.id,
      },
    });

    res.status(201).json(sender);
  } catch (error) {
    next(error);
  }
});

router.delete('/email-senders/:id', async (req, res, next) => {
  try {
    const { id } = req.params;

    const config = await prisma.configuration.findFirst();
    if (config && (config.recoveryEmailSenderId === id || config.reservationEmailSenderId === id)) {
      throw new ValidationError('No se puede eliminar un remitente que está en uso por la configuración del sistema');
    }

    await prisma.emailSender.delete({
      where: { id },
    });

    res.status(204).send();
  } catch (error) {
    next(error);
  }
});

// ─── App Configuration ───────────────────────────────────────────

router.get('/config', async (req, res, next) => {
  try {
    const config = await prisma.configuration.findFirst();
    res.json(config);
  } catch (error) {
    next(error);
  }
});

router.patch('/config', async (req, res, next) => {
  try {
    const { 
      dashboardPollingIntervalSeconds, 
      recoveryEmailSenderId, 
      reservationEmailSenderId 
    } = req.body;

    if (dashboardPollingIntervalSeconds !== undefined) {
      if (typeof dashboardPollingIntervalSeconds !== 'number' || dashboardPollingIntervalSeconds < 5 || dashboardPollingIntervalSeconds > 300) {
        throw new ValidationError('El intervalo de sondeo debe ser un número entre 5 y 300 segundos');
      }
    }

    if (recoveryEmailSenderId) {
      const sender = await prisma.emailSender.findUnique({ where: { id: recoveryEmailSenderId } });
      if (!sender) throw new ValidationError('El remitente de recuperación no existe');
    }

    if (reservationEmailSenderId) {
      const sender = await prisma.emailSender.findUnique({ where: { id: reservationEmailSenderId } });
      if (!sender) throw new ValidationError('El remitente de reservas no existe');
    }

    const currentConfig = await prisma.configuration.findFirst();
    if (!currentConfig) {
      throw new NotFoundError('Configuración no encontrada');
    }

    const updated = await prisma.configuration.update({
      where: { id: currentConfig.id },
      data: {
        ...(dashboardPollingIntervalSeconds !== undefined && { dashboardPollingIntervalSeconds }),
        ...(recoveryEmailSenderId !== undefined && { recoveryEmailSenderId }),
        ...(reservationEmailSenderId !== undefined && { reservationEmailSenderId }),
      },
    });

    res.json(updated);
  } catch (error) {
    next(error);
  }
});

// ─── WhatsApp (Meta Cloud API) ───────────────────────────────────

router.get('/whatsapp/config', async (req, res, next) => {
  try {
    const config = await prisma.configuration.findFirst();
    if (!config) {
      throw new NotFoundError('Configuración no encontrada');
    }
    res.json({
      whatsappAuthToken: whatsappService.maskToken(config.whatsappAuthToken),
      whatsappSendingPhoneNumberId: config.whatsappSendingPhoneNumberId,
      whatsappBusinessAccountId: config.whatsappBusinessAccountId,
      whatsappApiVersion: config.whatsappApiVersion || 'v21.0',
      whatsappTemplateLanguage: config.whatsappTemplateLanguage || 'es',
    });
  } catch (error) {
    next(error);
  }
});

router.patch('/whatsapp/config', async (req, res, next) => {
  try {
    const {
      whatsappAuthToken,
      whatsappSendingPhoneNumberId,
      whatsappBusinessAccountId,
      whatsappApiVersion,
      whatsappTemplateLanguage,
    } = req.body;

    const currentConfig = await prisma.configuration.findFirst();
    if (!currentConfig) {
      throw new NotFoundError('Configuración no encontrada');
    }

    const data = {};
    if (whatsappAuthToken !== undefined) {
      if (typeof whatsappAuthToken !== 'string') {
        throw new ValidationError('whatsappAuthToken debe ser texto');
      }
      data.whatsappAuthToken = whatsappAuthToken.trim() === '' ? null : whatsappAuthToken.trim();
    }
    if (whatsappSendingPhoneNumberId !== undefined) {
      if (whatsappSendingPhoneNumberId !== null && typeof whatsappSendingPhoneNumberId !== 'string') {
        throw new ValidationError('whatsappSendingPhoneNumberId debe ser texto');
      }
      data.whatsappSendingPhoneNumberId =
        whatsappSendingPhoneNumberId == null || String(whatsappSendingPhoneNumberId).trim() === ''
          ? null
          : String(whatsappSendingPhoneNumberId).trim();
    }
    if (whatsappBusinessAccountId !== undefined) {
      if (whatsappBusinessAccountId !== null && typeof whatsappBusinessAccountId !== 'string') {
        throw new ValidationError('whatsappBusinessAccountId debe ser texto');
      }
      data.whatsappBusinessAccountId =
        whatsappBusinessAccountId == null || String(whatsappBusinessAccountId).trim() === ''
          ? null
          : String(whatsappBusinessAccountId).trim();
    }
    if (whatsappApiVersion !== undefined) {
      if (typeof whatsappApiVersion !== 'string' || !/^v\d+\.\d+(\.\d+)?$/.test(whatsappApiVersion.trim())) {
        throw new ValidationError('whatsappApiVersion debe ser como v21.0');
      }
      data.whatsappApiVersion = whatsappApiVersion.trim();
    }
    if (whatsappTemplateLanguage !== undefined) {
      if (typeof whatsappTemplateLanguage !== 'string' || whatsappTemplateLanguage.trim().length < 2) {
        throw new ValidationError('whatsappTemplateLanguage inválido');
      }
      data.whatsappTemplateLanguage = whatsappTemplateLanguage.trim();
    }

    const updated = await prisma.configuration.update({
      where: { id: currentConfig.id },
      data,
    });

    res.json({
      whatsappAuthToken: whatsappService.maskToken(updated.whatsappAuthToken),
      whatsappSendingPhoneNumberId: updated.whatsappSendingPhoneNumberId,
      whatsappBusinessAccountId: updated.whatsappBusinessAccountId,
      whatsappApiVersion: updated.whatsappApiVersion || 'v21.0',
      whatsappTemplateLanguage: updated.whatsappTemplateLanguage || 'es',
    });
  } catch (error) {
    next(error);
  }
});

router.post('/whatsapp/test-connection', async (req, res, next) => {
  try {
    const result = await whatsappService.testWhatsAppConnection();
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.get('/whatsapp/templates', async (req, res, next) => {
  try {
    const rows = await prisma.whatsAppTemplate.findMany({
      orderBy: [{ name: 'asc' }, { language: 'asc' }],
      select: {
        id: true,
        metaId: true,
        name: true,
        language: true,
        category: true,
        status: true,
        bodyText: true,
        lastSyncedAt: true,
        updatedAt: true,
      },
    });
    res.json(rows);
  } catch (error) {
    next(error);
  }
});

router.post('/whatsapp/templates', async (req, res, next) => {
  try {
    const { name, category, language, bodyText, headerText, footerText } = req.body;

    if (!name || typeof name !== 'string' || !/^[a-z0-9_]+$/.test(name.trim())) {
      throw new ValidationError('El nombre debe ser snake_case (solo letras minúsculas, números y guiones bajos)');
    }
    const validCategories = ['UTILITY', 'MARKETING', 'AUTHENTICATION'];
    if (!category || !validCategories.includes(String(category).toUpperCase())) {
      throw new ValidationError(`Categoría inválida. Opciones: ${validCategories.join(', ')}`);
    }
    if (!language || typeof language !== 'string' || language.trim().length < 2) {
      throw new ValidationError('Idioma inválido (ej. es, es_LA, en_US)');
    }
    if (!bodyText || typeof bodyText !== 'string' || bodyText.trim().length === 0) {
      throw new ValidationError('El texto del cuerpo es obligatorio');
    }

    const result = await whatsappService.createTemplateOnMeta({
      name: name.trim(),
      category: String(category).toUpperCase(),
      language: language.trim(),
      bodyText: bodyText.trim(),
      headerText: headerText || null,
      footerText: footerText || null,
    });

    if (!result.ok) {
      throw new ValidationError(result.error || 'Error al crear la plantilla en Meta');
    }

    // Save to local DB immediately (status will be PENDING from Meta)
    const now = new Date();
    const saved = await prisma.whatsAppTemplate.upsert({
      where: { name_language: { name: name.trim(), language: language.trim() } },
      create: {
        metaId: result.metaId || null,
        name: name.trim(),
        language: language.trim(),
        category: String(category).toUpperCase(),
        status: result.status || 'PENDING',
        bodyText: bodyText.trim(),
        componentsJson: null,
        lastSyncedAt: now,
      },
      update: {
        metaId: result.metaId || undefined,
        category: String(category).toUpperCase(),
        status: result.status || 'PENDING',
        bodyText: bodyText.trim(),
        lastSyncedAt: now,
      },
    });

    res.status(201).json(saved);
  } catch (error) {
    next(error);
  }
});

router.post('/whatsapp/templates/sync', async (req, res, next) => {
  try {
    const result = await whatsappService.syncTemplatesFromMeta();
    if (!result.ok) {
      throw new ValidationError(result.error || 'Error al sincronizar plantillas');
    }
    const rows = await prisma.whatsAppTemplate.findMany({
      orderBy: [{ name: 'asc' }, { language: 'asc' }],
      select: {
        id: true,
        metaId: true,
        name: true,
        language: true,
        category: true,
        status: true,
        bodyText: true,
        lastSyncedAt: true,
        updatedAt: true,
      },
    });
    res.json(rows);
  } catch (error) {
    next(error);
  }
});

// ─── Promo Codes (super admin) ────────────────────────────────────────────────

const promoCodeService = require('../services/promoCodeService');

router.get('/promo-codes', async (req, res, next) => {
  try {
    const { type, isActive } = req.query;
    const where = {};
    if (type) where.type = type;
    if (isActive !== undefined) where.isActive = isActive === 'true';

    const promoCodes = await prisma.promoCode.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        plan: { select: { id: true, name: true, productSKU: true } },
        _count: { select: { redemptions: true } },
      },
    });
    res.json(promoCodes);
  } catch (error) {
    next(error);
  }
});

router.get('/promo-codes/:id', async (req, res, next) => {
  try {
    const promoCode = await prisma.promoCode.findUnique({
      where: { id: req.params.id },
      include: {
        plan: { select: { id: true, name: true, productSKU: true } },
        redemptions: {
          orderBy: { redeemedAt: 'desc' },
          take: 50,
          include: {
            // userId is a plain string ref — join via user lookup
          },
        },
        _count: { select: { redemptions: true } },
      },
    });
    if (!promoCode) throw new NotFoundError('Código promocional no encontrado');
    res.json(promoCode);
  } catch (error) {
    next(error);
  }
});

router.post('/promo-codes', async (req, res, next) => {
  try {
    const allowed = [
      'code', 'type', 'planId', 'durationValue', 'durationUnit',
      'maxRedemptions', 'lockedToEmail', 'isActive', 'expiresAt', 'notes',
    ];
    const data = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) data[key] = req.body[key];
    }

    // Generate a code if not provided
    if (!data.code) {
      data.code = await promoCodeService.generateUniqueCode(10);
    } else {
      data.code = String(data.code).trim().toUpperCase();
    }

    const type = data.type || 'signup_plan_grant';
    if (type === 'signup_plan_grant') {
      if (!data.planId) throw new ValidationError('planId es obligatorio para códigos de tipo signup_plan_grant');
      if (!data.durationValue) throw new ValidationError('durationValue es obligatorio para códigos de tipo signup_plan_grant');
      if (!['days', 'months'].includes(data.durationUnit)) throw new ValidationError('durationUnit debe ser "days" o "months"');
      const plan = await prisma.plan.findUnique({ where: { id: data.planId } });
      if (!plan) throw new ValidationError('El plan especificado no existe');
    }

    data.createdById = req.user.id;

    const promoCode = await prisma.promoCode.create({
      data,
      include: { plan: { select: { id: true, name: true, productSKU: true } } },
    });
    res.status(201).json(promoCode);
  } catch (error) {
    next(error);
  }
});

router.patch('/promo-codes/:id', async (req, res, next) => {
  try {
    const existing = await prisma.promoCode.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new NotFoundError('Código promocional no encontrado');

    const allowed = [
      'type', 'planId', 'durationValue', 'durationUnit',
      'maxRedemptions', 'lockedToEmail', 'isActive', 'expiresAt', 'notes',
    ];
    const data = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) data[key] = req.body[key];
    }

    const type = data.type || existing.type;
    if (type === 'signup_plan_grant') {
      const planId = data.planId !== undefined ? data.planId : existing.planId;
      const durationValue = data.durationValue !== undefined ? data.durationValue : existing.durationValue;
      const durationUnit = data.durationUnit !== undefined ? data.durationUnit : existing.durationUnit;
      if (!planId) throw new ValidationError('planId es obligatorio para códigos de tipo signup_plan_grant');
      if (!durationValue) throw new ValidationError('durationValue es obligatorio para códigos de tipo signup_plan_grant');
      if (!['days', 'months'].includes(durationUnit)) throw new ValidationError('durationUnit debe ser "days" o "months"');
      if (data.planId) {
        const plan = await prisma.plan.findUnique({ where: { id: planId } });
        if (!plan) throw new ValidationError('El plan especificado no existe');
      }
    }

    const updated = await prisma.promoCode.update({
      where: { id: req.params.id },
      data,
      include: { plan: { select: { id: true, name: true, productSKU: true } } },
    });
    res.json(updated);
  } catch (error) {
    next(error);
  }
});

router.delete('/promo-codes/:id', async (req, res, next) => {
  try {
    const existing = await prisma.promoCode.findUnique({
      where: { id: req.params.id },
      select: { id: true, timesRedeemed: true },
    });
    if (!existing) throw new NotFoundError('Código promocional no encontrado');
    if (existing.timesRedeemed > 0) {
      return res.status(409).json({
        error: 'No se puede eliminar un código que ya ha sido canjeado. Desactívalo en su lugar.',
      });
    }
    await prisma.promoCode.delete({ where: { id: req.params.id } });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

router.post('/promo-codes/:id/disable', async (req, res, next) => {
  try {
    const existing = await prisma.promoCode.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new NotFoundError('Código promocional no encontrado');
    const updated = await prisma.promoCode.update({
      where: { id: req.params.id },
      data: { isActive: false },
      include: { plan: { select: { id: true, name: true, productSKU: true } } },
    });
    res.json(updated);
  } catch (error) {
    next(error);
  }
});

// ─── Reservations list ───────────────────────────────────────────

const RESERVATION_SORT_ALLOWLIST = new Set([
  'dateTime', 'createdAt', 'customerName', 'partySize', 'status', 'source', 'emailSent', 'teamNotifySent',
]);

router.get('/reservations', async (req, res, next) => {
  try {
    const { page, limit, skip } = parsePagination(req.query);

    const {
      customerName,
      customerPhone,
      customerEmail,
      notes,
      status,
      source,
      restaurantId,
      emailSent,
      dateTimeFrom,
      dateTimeTo,
      partySizeMin,
      partySizeMax,
      sortField,
      sortOrder,
    } = req.query;

    const where = {};

    if (customerName) where.customerName = { contains: String(customerName), mode: 'insensitive' };
    if (customerPhone) where.customerPhone = { contains: String(customerPhone), mode: 'insensitive' };
    if (customerEmail) where.customerEmail = { contains: String(customerEmail), mode: 'insensitive' };
    if (notes) where.notes = { contains: String(notes), mode: 'insensitive' };
    if (status) where.status = String(status);
    if (source) where.source = String(source);
    if (restaurantId) where.restaurantId = String(restaurantId);

    if (emailSent === 'true') where.emailSent = true;
    else if (emailSent === 'false') where.emailSent = false;

    if (dateTimeFrom || dateTimeTo) {
      where.dateTime = {};
      if (dateTimeFrom) where.dateTime.gte = new Date(String(dateTimeFrom));
      if (dateTimeTo) where.dateTime.lte = new Date(String(dateTimeTo));
    }

    const sizeMin = partySizeMin != null ? parseInt(String(partySizeMin), 10) : NaN;
    const sizeMax = partySizeMax != null ? parseInt(String(partySizeMax), 10) : NaN;
    if (!isNaN(sizeMin) || !isNaN(sizeMax)) {
      where.partySize = {};
      if (!isNaN(sizeMin)) where.partySize.gte = sizeMin;
      if (!isNaN(sizeMax)) where.partySize.lte = sizeMax;
    }

    const resolvedSort = RESERVATION_SORT_ALLOWLIST.has(String(sortField)) ? String(sortField) : 'createdAt';
    const resolvedOrder = sortOrder === 'asc' ? 'asc' : 'desc';

    const [reservations, total] = await Promise.all([
      prisma.reservation.findMany({
        where,
        include: {
          restaurant: { select: { id: true, name: true } },
          table: { select: { id: true, label: true } },
          confirmedByUser: { select: { id: true, name: true, lastName: true, email: true } },
          updatedByUser: { select: { id: true, name: true, lastName: true, email: true } },
        },
        orderBy: { [resolvedSort]: resolvedOrder },
        skip,
        take: limit,
      }),
      prisma.reservation.count({ where }),
    ]);

    res.json(paginatedResponse(reservations, total, page, limit));
  } catch (error) {
    next(error);
  }
});

// ─── Reservation per-row actions ─────────────────────────────────

router.patch('/reservations/:id/cancel', async (req, res, next) => {
  try {
    const reservation = await prisma.reservation.findUnique({
      where: { id: req.params.id },
      select: { id: true, status: true },
    });
    if (!reservation) throw new NotFoundError('Reserva no encontrada');
    if (reservation.status === 'cancelled') {
      return res.status(409).json({ error: 'La reserva ya está cancelada' });
    }
    const updated = await prisma.reservation.update({
      where: { id: req.params.id },
      data: {
        status: 'cancelled',
        ...(req.user?.id && { updatedByUserId: req.user.id }),
      },
      include: {
        restaurant: { select: { id: true, name: true } },
        table: { select: { id: true, label: true } },
        confirmedByUser: { select: { id: true, name: true, lastName: true, email: true } },
        updatedByUser: { select: { id: true, name: true, lastName: true, email: true } },
      },
    });
    res.json(updated);
  } catch (error) {
    next(error);
  }
});

router.post('/reservations/:id/send-email', async (req, res, next) => {
  try {
    const { sendReservationConfirmationEmail } = require('../services/notificationService');
    const { canSendConfirmations } = require('../services/subscriptionService');

    const reservation = await prisma.reservation.findUnique({
      where: { id: req.params.id },
      include: { restaurant: { select: { id: true, name: true, logoUrl: true, appearanceTheme: true } } },
    });
    if (!reservation) throw new NotFoundError('Reserva no encontrada');
    if (!reservation.customerEmail) {
      return res.status(422).json({ error: 'La reserva no tiene correo electrónico' });
    }

    const canSend = await canSendConfirmations(reservation.restaurant.id);
    if (!canSend) {
      return res.status(422).json({ error: 'El plan del restaurante no permite envío de emails' });
    }

    const sent = await sendReservationConfirmationEmail({
      customerEmail: reservation.customerEmail,
      restaurantName: reservation.restaurant.name,
      customerName: reservation.customerName,
      dateTime: reservation.dateTime,
      partySize: reservation.partySize,
      secureToken: reservation.secureToken,
      timezone: null,
      restaurantLogoUrl: reservation.restaurant.logoUrl || null,
      appearanceTheme: reservation.restaurant.appearanceTheme || null,
    });

    if (sent) {
      await prisma.reservation.update({
        where: { id: req.params.id },
        data: { emailSent: true },
      });
    }

    res.json({ sent });
  } catch (error) {
    next(error);
  }
});

// ─── Reservation email bulk-send ─────────────────────────────────

router.post('/reservations/send-missing-emails', async (req, res, next) => {
  try {
    const { sendReservationConfirmationEmail } = require('../services/notificationService');
    const { canSendConfirmations } = require('../services/subscriptionService');

    const reservations = await prisma.reservation.findMany({
      where: {
        emailSent: false,
        customerEmail: { not: null },
        status: { not: 'cancelled' },
        dateTime: { gt: new Date() },
      },
      include: {
        restaurant: {
          select: {
            id: true,
            name: true,
            logoUrl: true,
            appearanceTheme: true,
            organization: { include: { owner: { select: { country: true } } } },
          },
        },
      },
    });

    const total = reservations.length;
    let sent = 0;
    let failed = 0;

    const CHUNK_SIZE = 5;
    for (let i = 0; i < reservations.length; i += CHUNK_SIZE) {
      const chunk = reservations.slice(i, i + CHUNK_SIZE);
      const results = await Promise.allSettled(
        chunk.map(async (r) => {
          const canSend = await canSendConfirmations(r.restaurant.id);
          if (!canSend) return 'skipped';

          const success = await sendReservationConfirmationEmail({
            customerEmail: r.customerEmail,
            restaurantName: r.restaurant.name,
            customerName: r.customerName,
            dateTime: r.dateTime,
            partySize: r.partySize,
            secureToken: r.secureToken,
            timezone: null,
            restaurantLogoUrl: r.restaurant.logoUrl || null,
            appearanceTheme: r.restaurant.appearanceTheme || null,
          });

          if (success) {
            await prisma.reservation.update({
              where: { id: r.id },
              data: { emailSent: true },
            });
            return 'sent';
          }
          return 'failed';
        })
      );

      for (const result of results) {
        if (result.status === 'fulfilled' && result.value === 'sent') {
          sent++;
        } else if (result.status !== 'fulfilled' || result.value === 'failed') {
          failed++;
        }
      }
    }

    res.json({ total, sent, failed, skipped: total - sent - failed });
  } catch (error) {
    next(error);
  }
});

const adminFeedbackRouter = require('./adminFeedback.routes');
router.use('/restaurants/:id/feedback', adminFeedbackRouter);

/** Inspección de sugerencias (modo observación) */
router.get('/insights/:restaurantId', async (req, res, next) => {
  try {
    const { getInsights, evaluateRestaurant } = require('../services/insightEngine');
    const { refresh } = req.query;
    if (refresh === '1' || refresh === 'true') {
      await evaluateRestaurant(req.params.restaurantId);
    }
    const data = await getInsights(req.params.restaurantId, { includeDebug: true });
    res.json(data);
  } catch (error) {
    next(error);
  }
});

router.use('/referrals', require('./adminReferral.routes'));
router.use('/migrations', require('./adminMigration.routes'));

// ─── Billing integrity (on-demand) ───────────────────────────────

router.get('/billing/integrity', async (req, res, next) => {
  try {
    const { runBillingIntegrityChecks } = require('../services/billing/billingIntegrityService');
    const results = await runBillingIntegrityChecks();
    const hasIssues = results.some((r) => !r.ok);
    res.status(hasIssues ? 200 : 200).json({
      ok: !hasIssues,
      checks: results,
      runAt: new Date().toISOString(),
    });
  } catch (error) {
    next(error);
  }
});

router.get('/ownership-transfers', async (req, res, next) => {
  try {
    const ownershipTransferService = require('../services/ownershipTransferService');
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '20'), 10) || 20));
    const status = req.query.status ? String(req.query.status) : undefined;
    const search = req.query.search ? String(req.query.search) : undefined;
    const organizationId = req.query.organizationId ? String(req.query.organizationId) : undefined;
    const result = await ownershipTransferService.listTransfersAdmin({
      page,
      limit,
      status,
      search,
      organizationId,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

module.exports = router;

'use strict';

const prisma = require('../lib/prisma');
const mercadopagoService = require('./mercadopagoService');
const { cancelPendingForOrganization } = require('./ownershipTransferService');

/**
 * Soft-delete an organization from the admin panel.
 *
 * - Cancels active Mercado Pago preapprovals (best-effort)
 * - Deactivates active subscriptions
 * - Soft-deletes all restaurants (reservations kept)
 * - Soft-deletes the organization (isDeleted=true)
 * - Does NOT delete users (owner/managers/hosts remain)
 */
async function softDeleteOrganizationAsAdmin(organizationId) {
  if (!organizationId) {
    const err = new Error('organizationId is required');
    err.statusCode = 400;
    throw err;
  }

  const org = await prisma.restaurantOrganization.findUnique({
    where: { id: organizationId },
    include: {
      subscriptions: {
        where: { isActiveSubscription: true },
      },
    },
  });

  if (!org) {
    const err = new Error('Organización no encontrada');
    err.statusCode = 404;
    throw err;
  }

  if (org.isDeleted) {
    return {
      organizationId: org.id,
      alreadyDeleted: true,
      softDeletedRestaurantIds: [],
      cancelledSubscriptionIds: [],
    };
  }

  const activeSubsWithMP = org.subscriptions.filter((s) => s.mercadopagoPreapprovalId);
  const cancelledSubscriptionIds = [];

  for (const sub of activeSubsWithMP) {
    try {
      await mercadopagoService.cancelSubscription(sub.mercadopagoPreapprovalId);
      cancelledSubscriptionIds.push(sub.id);
      console.log('[OrgDeletion] MP preapproval cancelled:', sub.mercadopagoPreapprovalId);
    } catch (err) {
      console.warn('[OrgDeletion] Could not cancel MP preapproval (continuing):', err?.message);
    }
  }

  await cancelPendingForOrganization(org.id);

  const now = new Date();

  const softDeletedRestaurantIds = await prisma.$transaction(async (tx) => {
    await tx.subscription.updateMany({
      where: { organizationId: org.id, isActiveSubscription: true },
      data: {
        isActiveSubscription: false,
        status: 'cancelled',
        endDate: now,
        currentPeriodEnd: now,
        gracePeriodEndsAt: now,
      },
    });

    const restaurants = await tx.restaurant.findMany({
      where: { organizationId: org.id },
      select: { id: true },
    });

    await tx.restaurant.updateMany({
      where: { organizationId: org.id },
      data: { isDeleted: true, isActive: false },
    });

    await tx.restaurantOrganization.update({
      where: { id: org.id },
      data: { isDeleted: true },
    });

    return restaurants.map((r) => r.id);
  });

  return {
    organizationId: org.id,
    alreadyDeleted: false,
    softDeletedRestaurantIds,
    cancelledSubscriptionIds,
  };
}

module.exports = { softDeleteOrganizationAsAdmin };

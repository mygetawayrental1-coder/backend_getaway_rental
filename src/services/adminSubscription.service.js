const { error } = require('./checkoutPolicy');
const billing = require('./billingPeriod.service');
const audit = require('./adminActionAudit.service');

const DAY = 86400000;
const LIFETIME_CUTOFF = new Date('9999-01-01T00:00:00.000Z');

function requireReason(reason) {
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 500)
    throw error(400, 'Enter a reason (up to 500 characters).');
  return reason.trim();
}
function parseEndDate(value) {
  if (typeof value !== 'string' && !(value instanceof Date)) throw error(400, 'Enter a valid end date.');
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) throw error(400, 'Enter a valid end date.');
  return d;
}
// Assign end date: explicit endDate wins; else durationDays; else plan
// period default (Monthly 30d / Yearly 365d). Custom plans require an
// explicit durationDays or endDate. A 9999/lifetime end date is only
// allowed when explicitly sent with confirmLifetime:true.
function resolveAssignEnd({ plan, durationDays, endDate, confirmLifetime }, now = new Date()) {
  let days = null;
  if (durationDays !== undefined && durationDays !== null && durationDays !== '') {
    days = Number(durationDays);
    if (!Number.isInteger(days) || days < 1 || days > 36500)
      throw error(400, 'durationDays must be a whole number between 1 and 36500.');
  }
  let end = null;
  if (endDate !== undefined && endDate !== null && endDate !== '') {
    end = parseEndDate(endDate);
    if (end >= LIFETIME_CUTOFF && confirmLifetime !== true)
      throw error(400, 'A lifetime (9999) end date requires confirmLifetime:true.');
    if (end <= now) throw error(400, 'End date must be in the future.');
  } else if (days != null) {
    end = new Date(now.getTime() + days * DAY);
  } else if (plan?.duration === 'Monthly') {
    days = 30; end = new Date(now.getTime() + days * DAY);
  } else if (plan?.duration === 'Yearly' || plan?.duration === 'Annual' || plan?.duration === 'Annually') {
    days = 365; end = new Date(now.getTime() + days * DAY);
  } else {
    throw error(400, 'Custom plans require durationDays or endDate.');
  }
  return { endDate: end, durationDays: days };
}
function intervalForPlan(plan) {
  if (plan?.duration === 'Monthly') return 'MONTH';
  if (['Yearly', 'Annual', 'Annually'].includes(plan?.duration)) return 'YEAR';
  return 'CUSTOM';
}

async function planSubscriberCounts(db, planIds) {
  const counts = new Map(planIds.map(id => [id, { subscriberCount: 0, activeSubscriberCount: 0 }]));
  if (!planIds.length) return counts;
  const [all, active] = await Promise.all([
    db.userSubscription.groupBy({ by: ['planId', 'userId'], where: { planId: { in: planIds } } }),
    db.userSubscription.groupBy({ by: ['planId', 'userId'], where: { planId: { in: planIds }, ...billing.activeWhere() } }),
  ]);
  for (const row of all) if (counts.has(row.planId)) counts.get(row.planId).subscriberCount += 1;
  for (const row of active) if (counts.has(row.planId)) counts.get(row.planId).activeSubscriberCount += 1;
  return counts;
}

const PLAN_PRICE_FIELDS = ['price', 'specialPrice', 'duration', 'priceUnit'];
const PLAN_ENTITLEMENT_FIELDS = ['maxProperties', 'maxPhotos', 'maxCalendarSyncs', 'bookingManagement', 'supportType', 'personalWebsiteLink', 'socialMediaLinks', 'cityClassifiedListing', 'virtualTourLink', 'homepageFeaturedListing'];
// Kabir decisions 2026-12-23: admin may edit a plan people are using, with
// explicit confirmation. Listing/entitlement limits may be INCREASED anytime
// (existing + new owners get the extra limit immediately) but must not be
// DECREASED while active subscribers use the plan. Price/duration apply to
// future purchases/renewals (saved checkout keeps its saved amount) and are
// blocked while non-terminal recurring PayPal agreements exist (desync).
const PLAN_LIMIT_FIELDS = ['maxProperties', 'maxPhotos', 'maxCalendarSyncs'];
const PLAN_BOOLEAN_ENTITLEMENTS = ['bookingManagement', 'personalWebsiteLink', 'socialMediaLinks', 'cityClassifiedListing', 'virtualTourLink', 'homepageFeaturedListing'];
const SUPPORT_RANK = { NONE: 0, EMAIL: 1, TICKET: 2 };
function entitlementDecreases(previous = {}, next = {}) {
  const decreases = [];
  for (const field of PLAN_LIMIT_FIELDS) {
    if (!(field in next)) continue;
    const before = previous[field] == null ? Infinity : Number(previous[field]);
    const after = next[field] == null ? Infinity : Number(next[field]);
    if (after < before) decreases.push(field);
  }
  for (const field of PLAN_BOOLEAN_ENTITLEMENTS) {
    if (field in next && previous[field] === true && next[field] !== true) decreases.push(field);
  }
  if ('supportType' in next && (SUPPORT_RANK[next.supportType] ?? 1) < (SUPPORT_RANK[previous.supportType] ?? 1))
    decreases.push('supportType');
  return decreases;
}
function assertPlanEditAllowed({ materialFields = [], previous = {}, next = {}, activeSubscriberCount = 0, pendingCount = 0, recurringCount = 0, confirmSubscriberImpact = false } = {}) {
  const priceFields = materialFields.filter(f => PLAN_PRICE_FIELDS.includes(f));
  const decreases = entitlementDecreases(previous, next);
  if (decreases.length && (activeSubscriberCount > 0 || recurringCount > 0))
    throw error(409, `Listing/entitlement limits cannot be decreased (${decreases.join(', ')}) while ${activeSubscriberCount} active subscriber(s) use this plan. You may increase limits anytime; decrease only when no active subscribers remain, or create a replacement plan for new owners.`);
  if (recurringCount > 0 && priceFields.length)
    throw error(409, `Price/duration cannot be changed while ${recurringCount} recurring PayPal agreement(s) use this plan, because PayPal would keep charging the old amount. Edit listing allowance/entitlements separately, or cancel automatic renewal for those owners first.`);
  const affected = activeSubscriberCount + pendingCount + recurringCount;
  if (materialFields.length && affected > 0 && confirmSubscriberImpact !== true)
    throw error(409, `This plan has ${activeSubscriberCount} active subscriber(s)${pendingCount ? ` and ${pendingCount} pending checkout(s)` : ''}. Confirm the subscriber impact (confirmSubscriberImpact:true) to apply entitlement increases immediately and price changes to future purchases/renewals.`);
  return { priceFields, entitlementFields: materialFields.filter(f => PLAN_ENTITLEMENT_FIELDS.includes(f)), decreases, affectedCount: activeSubscriberCount };
}
async function planAffectedOwners(db, planIds, limit = 50) {
  const map = new Map(planIds.map(id => [id, []]));
  if (!planIds.length) return map;
  const rows = await db.userSubscription.findMany({
    where: { planId: { in: planIds }, ...billing.activeWhere() },
    select: { planId: true, userId: true, user: { select: { id: true, firstName: true, lastName: true, email: true } } },
    orderBy: { createdAt: 'asc' },
  });
  const seen = new Set();
  for (const row of rows) {
    const key = row.planId + ':' + row.userId;
    if (seen.has(key) || !map.has(row.planId) || map.get(row.planId).length >= limit) continue;
    seen.add(key);
    map.get(row.planId).push({ id: row.user.id, firstName: row.user.firstName, lastName: row.user.lastName, email: row.user.email });
  }
  return map;
}

const MANAGE_ACTIONS = ['cancel_period_end', 'cancel_immediate', 'expire', 'set_end_date'];
// POST /subscriptions/admin/users/:userId/subscriptions/manage
// Audited safe transitions for paid and manual subscriptions.
async function manageSubscription(admin, userId, body = {}) {
  const { subscriptionId, action, endDate, confirmLifetime } = body;
  if (typeof subscriptionId !== 'string' || !subscriptionId) throw error(400, 'subscriptionId is required.');
  if (!MANAGE_ACTIONS.includes(action)) throw error(400, `action must be one of: ${MANAGE_ACTIONS.join(', ')}.`);
  if (body.confirm !== true) throw error(400, 'Confirm this subscription change (confirm:true).');
  const reason = requireReason(body.reason);
  let requestedEnd = null;
  if (action === 'set_end_date') {
    if (endDate === undefined || endDate === null || endDate === '') throw error(400, 'endDate is required for set_end_date.');
    requestedEnd = parseEndDate(endDate);
    if (requestedEnd >= LIFETIME_CUTOFF && confirmLifetime !== true)
      throw error(400, 'A lifetime (9999) end date requires confirmLifetime:true.');
    if (requestedEnd <= new Date()) throw error(400, 'End date must be in the future. Use expire to end access now.');
  }
  const { locked } = require('./checkoutEngine.service');
  return locked(userId, async tx => {
    const user = await tx.user.findUnique({ where: { id: userId } });
    if (!user || user.role === 'ADMIN') throw error(404, 'Customer not found.');
    const sub = await tx.userSubscription.findFirst({
      where: { id: subscriptionId, userId },
      include: { plan: true, payment: true },
    });
    if (!sub) throw error(404, 'Subscription not found for this customer.');
    const openAgreement = await tx.recurringAgreement.findFirst({
      where: { userId, OR: [{ status: { notIn: ['CANCELLED', 'EXPIRED'] } }, { reviewReason: { not: null } }] },
      select: { id: true },
    });
    if (openAgreement || sub.billingModel === 'RECURRING')
      throw error(409, 'This subscription is managed by a recurring PayPal agreement. Cancel automatic renewal first, then manage the paid period.');
    const pending = await tx.userSubscription.findFirst({
      where: { userId, OR: [{ status: 'PENDING' }, { checkoutReviewReason: { not: null } }] },
      select: { id: true },
    });
    const targetIsPending = sub.status === 'PENDING';
    if (pending && !(targetIsPending && pending.id === sub.id && ['cancel_immediate', 'expire'].includes(action) && !sub.checkoutReviewReason && !sub.checkoutCaptureStartedAt))
      throw error(409, 'Resolve the pending checkout before managing this subscription.');
    if (!['ACTIVE', 'PENDING'].includes(sub.status))
      throw error(409, `A ${sub.status.toLowerCase()} subscription cannot be changed. Assign a new plan instead.`);
    if (action === 'cancel_period_end' || action === 'set_end_date') {
      if (sub.status !== 'ACTIVE') throw error(409, 'Only an active subscription can be changed this way.');
    }
    const now = new Date();
    const previous = { status: sub.status, endDate: sub.endDate, billingModel: sub.billingModel, billingCancelAt: sub.billingCancelAt };
    let data;
    if (action === 'cancel_period_end') {
      if (!billing.dated(sub))
        throw error(409, 'This historical plan has no paid period end. Set an end date first, or cancel immediately / expire it.');
      if (sub.endDate <= now) throw error(409, 'This subscription period has already ended. Expire it instead.');
      data = { billingCancelAt: sub.endDate, billingNextPlanId: null, billingQuote: require('@prisma/client').Prisma.DbNull };
    } else if (action === 'set_end_date') {
      if (requestedEnd <= sub.startDate) throw error(400, 'End date must be after the subscription start date.');
      data = { endDate: requestedEnd, billingReminderAt: null };
      if (sub.billingCancelAt) data.billingCancelAt = requestedEnd;
      if (!sub.billingModel) {
        // Undated legacy row: make it dated so the new end date is enforced.
        const paidMinor = sub.payment ? Math.round(sub.payment.amount * 100) : (sub.checkoutAmountMinor ?? 0);
        data.billingModel = sub.payment || paidMinor > 0 ? 'PREPAID' : 'MANUAL';
        data.billingInterval = intervalForPlan(sub.plan);
        data.billingPaidMinor = paidMinor;
        data.autoRenew = false;
      }
    } else {
      const expired = action === 'expire';
      data = {
        status: expired ? 'EXPIRED' : 'CANCELLED',
        billingEndedReason: expired ? 'ADMIN_EXPIRED' : 'ADMIN_CANCELLED',
        billingCancelAt: null, billingNextPlanId: null,
        billingQuote: require('@prisma/client').Prisma.DbNull,
        ...(expired && sub.endDate > now ? { endDate: now } : {}),
      };
      if (targetIsPending) {
        if (sub.checkoutCouponReserved && sub.couponId)
          await tx.coupon.updateMany({ where: { id: sub.couponId, usedCount: { gt: 0 } }, data: { usedCount: { decrement: 1 } } });
        if (sub.payment && ['created', 'failed'].includes(sub.payment.status) && !sub.payment.paypalPaymentId)
          await tx.payment.update({ where: { id: sub.payment.id }, data: { status: 'failed' } });
        Object.assign(data, {
          checkoutCouponReserved: false, checkoutNextCheckAt: null, checkoutReviewReason: null,
          checkoutResolvedAt: now, checkoutResolution: expired ? 'ADMIN_EXPIRED_UNPAID' : 'ADMIN_CANCELLED_UNPAID',
          checkoutResolvedBy: admin.id, checkoutResolutionNote: reason,
        });
      }
    }
    const updated = await tx.userSubscription.update({ where: { id: sub.id }, data, include: { plan: true, payment: true } });
    const stillActive = await tx.userSubscription.findFirst({ where: { userId, ...billing.activeWhere() }, select: { id: true } });
    await tx.user.updateMany({ where: { id: userId, role: { in: ['OWNER', 'END_USER'] } }, data: { role: stillActive ? 'OWNER' : 'END_USER' } });
    await require('./propertyEntitlements.service').reconcileListingLimit(tx, userId).catch(() => null);
    await audit.record(tx, admin, 'ADMIN_SUBSCRIPTION_MANAGED', userId, {
      subscriptionId: sub.id, planId: sub.planId, action, reason, previous,
      next: { status: updated.status, endDate: updated.endDate, billingModel: updated.billingModel, billingCancelAt: updated.billingCancelAt },
    });
    return updated;
  });
}

module.exports = { requireReason, resolveAssignEnd, intervalForPlan, planSubscriberCounts, planAffectedOwners, assertPlanEditAllowed, PLAN_PRICE_FIELDS, PLAN_ENTITLEMENT_FIELDS, entitlementDecreases, manageSubscription, MANAGE_ACTIONS };

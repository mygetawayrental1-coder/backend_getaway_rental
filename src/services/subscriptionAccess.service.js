const prisma = require('../config/database');
const {activeWhere}=require('./billingPeriod.service');
const { normalizeSocialMediaUrls } = require('../utils/listingLinks');

/** Active paid subscription for listing properties. */
async function getActiveSubscription(userId,tx=prisma) {
    if (!userId) return null;

    return tx.userSubscription.findFirst({
        where: {
            userId,
            ...activeWhere(),
        },
        include: {
            plan: true,
        },
        orderBy: { createdAt: 'desc' },
    });
}

async function countOwnerProperties(userId,tx=prisma) {
    return tx.property.count({ where: require('./propertyEntitlements.service').publishedWhere(userId) });
}

function countIcalEntries(icalUrls) {
    if (icalUrls == null || icalUrls === '') return 0;
    let obj = icalUrls;
    if (typeof icalUrls === 'string') {
        try {
            obj = JSON.parse(icalUrls);
        } catch {
            return 0;
        }
    }
    if (!obj || typeof obj !== 'object') return 0;
    return Object.values(obj).filter((v) => v != null && String(v).trim() !== '').length;
}

function planEntitlements(plan) {
    if (!plan) {
        return {
            maxProperties: 0,
            maxPhotos: null,
            maxCalendarSyncs: null,
            bookingManagement: true,
            supportType: 'NONE',
            personalWebsiteLink: false,
            socialMediaLinks: false,
            cityClassifiedListing: false,
            virtualTourLink: false,
            homepageFeaturedListing: false,
            priceUnit: 'FLAT',
        };
    }
    return {
        maxProperties: plan.maxProperties ?? 1,
        maxPhotos: plan.maxPhotos ?? null,
        maxCalendarSyncs: plan.maxCalendarSyncs ?? null,
        bookingManagement: plan.bookingManagement !== false,
        supportType: plan.supportType || 'EMAIL',
        personalWebsiteLink: Boolean(plan.personalWebsiteLink),
        socialMediaLinks: Boolean(plan.socialMediaLinks),
        cityClassifiedListing: Boolean(plan.cityClassifiedListing),
        virtualTourLink: Boolean(plan.virtualTourLink),
        homepageFeaturedListing: Boolean(plan.homepageFeaturedListing),
        priceUnit: plan.priceUnit || 'FLAT',
    };
}

/**
 * Whether the user may create another listing under their plan.
 */
async function assertCanCreateListing(userId,tx=prisma) {
    const subscription = await getActiveSubscription(userId,tx);
    if (!subscription) {
        return {
            allowed: false,
            status: 403,
            message:
                'An active subscription is required to list properties. Choose a plan on the pricing page.',
        };
    }

    const listingCount = await countOwnerProperties(userId,tx);
    const max = subscription.plan.maxProperties ?? 1;

    if (listingCount >= max) {
        return {
            allowed: false,
            status: 403,
            message: `Your ${subscription.plan.name} plan allows up to ${max} listing(s). Upgrade your plan to add more.`,
            subscription,
            listingCount,
            maxProperties: max,
        };
    }

    return {
        allowed: true,
        subscription,
        listingCount,
        maxProperties: max,
        remaining: max - listingCount,
    };
}

/** Plans without structured entitlements yet — don't block new marketing fields. */
function isLegacyPlan(plan) {
    if (!plan) return true;
    return (
        plan.maxPhotos == null &&
        plan.maxCalendarSyncs == null &&
        !plan.personalWebsiteLink &&
        !plan.socialMediaLinks &&
        !plan.virtualTourLink &&
        !plan.cityClassifiedListing &&
        !plan.homepageFeaturedListing
    );
}

/**
 * Enforce plan entitlements on listing payload (photos, iCal, marketing links, featured).
 */
async function assertListingPayload(userId, payload = {},tx=prisma) {
    const subscription = await getActiveSubscription(userId,tx);
    if (!subscription) {
        return {
            allowed: false,
            status: 403,
            message:
                'An active subscription is required to list properties. Choose a plan on the pricing page.',
        };
    }

    if (!require('./propertyEntitlements.service').enabled() && isLegacyPlan(subscription.plan)) {
        const legacyPhotoMax=subscription.plan.maxPhotos;
        if(payload.photoCount!=null&&legacyPhotoMax!=null&&payload.photoCount>legacyPhotoMax)return{allowed:false,status:403,message:`Your ${subscription.plan.name} plan allows up to ${legacyPhotoMax} photos.`};
        const legacyEnt = planEntitlements(subscription.plan);
        if (
            (payload.isFeatured === true ||
                payload.isFeatured === 'true' ||
                payload.isFeatured === 1) &&
            !legacyEnt.homepageFeaturedListing
        ) {
            return {
                allowed: false,
                status: 403,
                message: 'Homepage featured listing is not included in your plan.',
            };
        }
        return {
            allowed: true,
            subscription,
            entitlements: legacyEnt,
            legacy: true,
        };
    }

    const ent = planEntitlements(subscription.plan);
    const planName = subscription.plan.name;

    if (payload.photoCount != null && ent.maxPhotos != null) {
        if (payload.photoCount > ent.maxPhotos) {
            return {
                allowed: false,
                status: 403,
                message: `Your ${planName} plan allows up to ${ent.maxPhotos} photos.`,
            };
        }
    }

    if (payload.icalUrls !== undefined && ent.maxCalendarSyncs != null) {
        const n = countIcalEntries(payload.icalUrls);
        if (n > ent.maxCalendarSyncs) {
            return {
                allowed: false,
                status: 403,
                message: `Your ${planName} plan allows up to ${ent.maxCalendarSyncs} calendar sync link(s).`,
            };
        }
    }

    const hasPersonal =
        payload.personalWebsiteUrl != null &&
        String(payload.personalWebsiteUrl).trim() !== '';
    if (hasPersonal && !ent.personalWebsiteLink) {
        return {
            allowed: false,
            status: 403,
            message: `Personal website link is not included in your ${planName} plan. Upgrade to use it.`,
        };
    }

    if (payload.socialMediaUrls !== undefined) {
        const social =
            typeof payload.socialMediaUrls === 'string'
                ? normalizeSocialMediaUrls(payload.socialMediaUrls)
                : normalizeSocialMediaUrls(payload.socialMediaUrls);
        if (social && Object.keys(social).length > 0 && !ent.socialMediaLinks) {
            return {
                allowed: false,
                status: 403,
                message: `Social media links are not included in your ${planName} plan. Upgrade to use them.`,
            };
        }
    }

    const hasTour =
        payload.virtualTourUrl != null && String(payload.virtualTourUrl).trim() !== '';
    if (hasTour && !ent.virtualTourLink) {
        return {
            allowed: false,
            status: 403,
            message: `Virtual tour is not included in your ${planName} plan. Upgrade to use it.`,
        };
    }

    if (
        (payload.cityClassified === true ||
            payload.cityClassified === 'true' ||
            payload.cityClassified === 1) &&
        !ent.cityClassifiedListing
    ) {
        return {
            allowed: false,
            status: 403,
            message: `City classified listing is not included in your ${planName} plan.`,
        };
    }

    if (
        (payload.isFeatured === true ||
            payload.isFeatured === 'true' ||
            payload.isFeatured === 1) &&
        !ent.homepageFeaturedListing
    ) {
        return {
            allowed: false,
            status: 403,
            message: `Homepage featured listing is not included in your ${planName} plan.`,
        };
    }

    return { allowed: true, subscription, entitlements: ent };
}

async function getSubscriptionSummary(userId) {
    const subscription = await getActiveSubscription(userId);
    const listingCount = await countOwnerProperties(userId);
    const maxProperties = subscription?.plan?.maxProperties ?? 0;
    const entitlements = planEntitlements(subscription?.plan);
    const entitlementMode=require('./propertyEntitlements.service').enabled();
    const savedListingCount=await prisma.property.count({where:{ownerId:userId,status:{not:'Deleted'}}});
    const hasBookingObligations=!!(await prisma.booking.findFirst({where:{property:{ownerId:userId},status:{in:['CONFIRMED','ONGOING','COMPLETED','CANCELLED']}},select:{id:true}}));
    const limitedOwnerAccess=!subscription&&(savedListingCount>0||await require('./ownerHistory.service').hasOwnerHistory(userId));

    const limitInfo=await require('./propertyEntitlements.service').overLimitInfo(userId);
    const paymentFailed=await require('./subscriptionLifecycle.service').paymentFailedState(userId,subscription);
    return {
        entitlementMode,savedListingCount,hasBookingObligations,limitedOwnerAccess,
        publishedListingCount:limitInfo.publishedCount,intendedPublishedCount:limitInfo.intendedPublishedCount,
        overLimit:limitInfo.overLimit,excessListingCount:limitInfo.excessCount,
        paymentFailed,payment_failed:paymentFailed.failed,
        hasActiveSubscription: Boolean(subscription),
        subscription: subscription
            ? {
                  id: subscription.id,
                  status: subscription.status,
                  endDate: subscription.endDate,
                  startDate:subscription.startDate,billingModel:subscription.billingModel,billingInterval:subscription.billingInterval,autoRenew:subscription.autoRenew,billingCancelAt:subscription.billingCancelAt,billingNextPlanId:subscription.billingNextPlanId,
                  planId: subscription.planId,
                  planName: subscription.plan.name,
                  maxProperties,
                  entitlements,
              }
            : null,
        entitlements,
        listingCount,
        canListProperties: Boolean(subscription && listingCount < maxProperties),
        remainingListings: subscription
            ? Math.max(0, maxProperties - listingCount)
            : 0,
    };
}

/**
 * OWNER = has an active paid/admin plan.
 * Fresh signups and users without a plan stay END_USER (shown as USER in admin).
 * Never changes ADMIN.
 */
async function reconcileUserRole(userId) {
    if (!userId) return null;
    // Use the same lock as checkout activation and cancellation so a stale read
    // cannot overwrite the role assigned by a just-completed payment.
    const { locked } = require('./checkoutEngine.service');
    return locked(userId, async tx => {
        const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true, role: true } });
        if (!user || user.role === 'ADMIN') return user;
        const subscription = await tx.userSubscription.findFirst({ where: { userId, ...activeWhere() }, select: { id: true } });
        const desired = subscription ? 'OWNER' : 'END_USER';
        if (user.role === desired) return user;
        return tx.user.update({ where: { id: userId }, data: { role: desired }, select: { id: true, role: true } });
    });
}

/** Bulk sync roles for admin lists (no-plan → USER, active plan → OWNER). */
async function reconcileAllNonAdminRoles() {
    await prisma.user.updateMany({
        where: {
            role: 'OWNER',
            NOT: {
                subscriptions: {
                    some: {
                        ...activeWhere(),
                    },
                },
            },
        },
        data: { role: 'END_USER' },
    });

    await prisma.user.updateMany({
        where: {
            role: 'END_USER',
            subscriptions: {
                some: {
                    ...activeWhere(),
                },
            },
        },
        data: { role: 'OWNER' },
    });
}

module.exports = {
    getActiveSubscription,
    countOwnerProperties,
    assertCanCreateListing,
    assertListingPayload,
    getSubscriptionSummary,
    reconcileUserRole,
    reconcileAllNonAdminRoles,
    planEntitlements,
    countIcalEntries,
};

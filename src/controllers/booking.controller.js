const { Prisma } = require('@prisma/client');
const prisma = require('../config/database');
const entitlement=require('../services/propertyEntitlements.service');
const { getPagination, formatPaginatedResponse, parseJsonField } = require('../utils/helpers');
const { verifyCaptcha } = require('./captcha.controller');
const { isValidEmail } = require('../utils/emailValidation');
const { createTypedNotification, NOTIFICATION_TYPES } = require('../services/notification.service');
const { sendPaymentPendingEmail, sendBookingRequestNotification, sendBookingRequestConfirmationToGuest } = require('../services/email.service');
const icalService = require('../services/ical.service');
const {
    utcStartOfDay,
    calculateNights,
    calculateStayQuote,
    validateDateRange,
    findStayConflicts,
    hasConflicts,
    conflictMessage,
    BLOCKING_BOOKING_STATUSES,
} = require('../utils/stayAvailability');

const BLOCKING_STATUSES = BLOCKING_BOOKING_STATUSES;
const audit=require('../services/adminActionAudit.service');
const {stayDates,party,capacity,publicConflicts,stayLimits}=require('../services/guestBookingValidation.service');

function parseDates(checkin, checkout) {
    return {
        checkinDate: utcStartOfDay(checkin),
        checkoutDate: utcStartOfDay(checkout),
    };
}

function bookingOverlapFilter(propertyId, checkinDate, checkoutDate, statuses = BLOCKING_STATUSES) {
    return {
        propertyId,
        status: { in: statuses },
        checkin: { lt: checkoutDate },
        checkout: { gt: checkinDate },
    };
}

async function resolveProperty(propertyId) {
    return prisma.property.findFirst({
        where: entitlement.publicWhere({OR:[{id:propertyId},{propertyId}]},'bookingManagement'),
        include: {
            owner: {
                select: { id: true, email: true, firstName: true, lastName: true },
            },
            seasonalPrices: {
                where: { isActive: true },
                orderBy: { startDate: 'asc' },
            },
        },
    });
}

async function findBookingByParam(id) {
    return prisma.booking.findFirst({
        where: { OR: [{ id }, { bookingId: id }] },
        include: {
            property: {
                select: {
                    id: true,
                    propertyId: true,
                    propertyName: true,
                    location: true,
                    state: true,
                    country: true,
                    images: true,
                    slug: true,
                    ownerId: true,
                    owner: {
                        select: {
                            id: true,
                            firstName: true,
                            lastName: true,
                            email: true,
                            phoneNumber: true,
                        },
                    },
                },
            },
            payments: true,
        },
    });
}


function formatPayment(payment) {
    if (!payment) return null;
    return {
        ...payment,
        gatewayData: parseJsonField(payment.gatewayData),
    };
}

function formatPayments(payments) {
    if (!Array.isArray(payments)) return [];
    return payments.map(formatPayment);
}

// A stay cannot be ONGOING before check-in or COMPLETED before checkout.
// Legacy rows written before the transition guards are shown at their true stage.
function effectiveBookingStatus(booking, now = new Date()) {
    const checkin = booking?.checkin ? new Date(booking.checkin).getTime() : NaN;
    const checkout = booking?.checkout ? new Date(booking.checkout).getTime() : NaN;
    const t = now.getTime();
    if (booking?.status === 'ONGOING' && Number.isFinite(checkin) && checkin > t) return 'CONFIRMED';
    if (booking?.status === 'COMPLETED' && Number.isFinite(checkout) && checkout > t) {
        return Number.isFinite(checkin) && checkin > t ? 'CONFIRMED' : 'ONGOING';
    }
    return booking?.status;
}

function formatBookingRow(booking, { includeOwnerNotes = false } = {}) {
    const { property, payments, payment, ...rest } = booking;
    if (!includeOwnerNotes) {
        delete rest.ownerNotes;
    }
    const images = parseJsonField(property?.images);
    const paymentList = formatPayments(payments ?? (payment ? [payment] : [])).map(p=>{
        if(includeOwnerNotes)return p;
        const {gatewayData,transactionId,...safe}=p;
        return safe;
    });
    const latestPayment = paymentList.length > 0 ? paymentList[paymentList.length - 1] : null;
    return {
        ...rest,
        status: effectiveBookingStatus(booking),
        storedStatus: booking.status,
        estimateBreakdown: rest.estimateBreakdown ?? null,
        estimateTotal: rest.estimatedTotal ?? rest.totalAmount,
        estimatedTotal: rest.estimatedTotal ?? rest.totalAmount,
        property: property
            ? {
                  id: property.id,
                  propertyId: property.propertyId,
                  propertyName: property.propertyName,
                  location: property.location,
                  state: property.state,
                  country: property.country,
                  image: Array.isArray(images) ? images[0] || null : null,
                  slug: property.slug,
                  owner: property.owner,
              }
            : undefined,
        payments: paymentList,
        // Keep singular `payment` as latest record for older clients
        payment: latestPayment,
    };
}

async function estimateFor(property, quote) {
    const [charges, definitions] = await Promise.all([
        prisma.bookingCharge.findMany({ where: { isActive: true } }),
        prisma.dynamicField.findMany({ where: { isActive: true, section: 'pricing' } }),
    ]);
    const fees = require('../services/guestQuote.service').estimateFees(quote.subtotal, charges, property.customFields, definitions);
    return {
        nights: quote.nights,
        nightlyBreakdown: quote.nightlyBreakdown,
        subtotal: quote.subtotal,
        serviceFee: fees.serviceFee,
        dynamicFees: fees.dynamicFees,
        total: fees.total,
        currency: 'USD',
        note: 'This is a temporary estimate and can change after discussions with the owner.',
    };
}
function isPropertyOwner(booking, user) {
    return booking.property.ownerId === user.id;
}

function isBookingGuest(booking, user) {
    if (booking.guestClerkId) return booking.guestClerkId === user.id;
    if (
        booking.guestEmail &&
        user.email &&
        booking.guestEmail.trim().toLowerCase() === user.email.trim().toLowerCase()
    ) {
        return true;
    }
    return false;
}

async function notifyOwner(ownerId, booking, property, type) {
    await createTypedNotification({
        userId: ownerId,
        type,
        data: {
            bookingId: booking.id,
            propertyId: property.id,
            propertyName: property.propertyName,
        },
        vars: { propertyName: property.propertyName },
    });
}

/**
 * POST /bookings/check-availability
 */
const checkAvailability = async (req, res) => {
    try {
        const { propertyId, checkin, checkout } = req.body;

        if (!propertyId || !checkin || !checkout) {
            return res.status(400).json({
                success: false,
                message: 'Property ID, check-in, and check-out dates are required.',
            });
        }

        const { checkinDate, checkoutDate } = stayDates(checkin, checkout);
        const dateError = validateDateRange(checkinDate, checkoutDate);
        if (dateError) {
            return res.status(400).json({ success: false, message: dateError });
        }

        const property = await resolveProperty(propertyId);
        if (!property) {
            return res.status(404).json({ success: false, message: 'Property not found.' });
        }

        stayLimits(checkinDate,checkoutDate,property);
        if(req.body.guests!=null)capacity(party(req.body).guests,property.guests);
        const stay = await findStayConflicts(property.id, checkinDate, checkoutDate);
        const safe=publicConflicts(stay);
        const available = !hasConflicts(stay);
        const nightlyRate = property.nightlyRate || property.minRate || 0;
        const weekendRate = property.weekendRate || null;
        const quote = calculateStayQuote({
            checkin: checkinDate,
            checkout: checkoutDate,
            nightlyRate,
            weekendRate,
            seasons: property.seasonalPrices || [],
        });
        const estimate = await estimateFor(property, quote);

        res.json({
            success: true,
            available,
            message: available
                ? 'Property is available for booking.'
                : conflictMessage(stay),
            blockedDates: safe.blockedDates,
            conflicts: safe.bookings,
            icalConflicts: safe.icalEvents,
            acceptedRequestConflicts: safe.acceptedRequests,
            data: {
                propertyId: property.id,
                propertyName: property.propertyName,
                checkin: checkinDate,
                checkout: checkoutDate,
                nights: quote.nights,
                nightlyRate,
                weekendRate,
                totalAmount: estimate.total,
                subtotal: quote.subtotal,
                serviceFee: estimate.serviceFee,
                dynamicFees: estimate.dynamicFees,
                estimate,
                estimateBreakdown: estimate,
                nightlyBreakdown: quote.nightlyBreakdown,
            },
        });
    } catch (error) {
        if(error.status)return res.status(error.status).json({success:false,message:error.message});
        console.error('Check availability error:', error);
        res.status(500).json({ success: false, message: 'Failed to check availability.' });
    }
};

/**
 * POST /bookings/create
 */
const createBooking = async (req, res) => {
    try {
        const {
            propertyId,
            guestName,
            guestEmail,
            guestPhone,
            checkin,
            checkout,
            guests,
            notes,
            captchaId,
            captchaCode,
        } = req.body;

        if (!(await verifyCaptcha(captchaId, captchaCode))) {
            return res.status(400).json({ success: false, message: 'Invalid or expired security code.' });
        }

        if (guestEmail && !isValidEmail(guestEmail)) {
            return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
        }
        if (!propertyId || !guestName || !guestEmail || !checkin || !checkout) {
            return res.status(400).json({
                success: false,
                message: 'Property ID, guest name, email, check-in, and check-out are required.',
            });
        }

        const { checkinDate, checkoutDate } = stayDates(checkin, checkout);
        const dateError = validateDateRange(checkinDate, checkoutDate);
        if (dateError) {
            return res.status(400).json({ success: false, message: dateError });
        }

        const property = await resolveProperty(propertyId);
        if (!property) {
            return res.status(404).json({ success: false, message: 'Property not found.' });
        }

        if (property.status !== 'Active') {
            return res.status(400).json({
                success: false,
                message: 'This listing is not available for booking.',
            });
        }

        const nightlyRate = property.nightlyRate || property.minRate || 0;
        const weekendRate = property.weekendRate || null;
        const quote = calculateStayQuote({
            checkin: checkinDate,
            checkout: checkoutDate,
            nightlyRate,
            weekendRate,
            seasons: property.seasonalPrices || [],
        });
        const nights = quote.nights;
        const estimate = await estimateFor(property, quote);
        const totalAmount = estimate.total;

        const guestParty=party({guests});
        capacity(guestParty.guests,property.guests);
        stayLimits(checkinDate,checkoutDate,property);
        const guestClerkId = req.user?.id || null;

        let booking;
        try {
            booking = await prisma.$transaction(async (tx) => {
                await entitlement.assertNewBooking(property.id,tx);
                const current=await tx.property.findUnique({where:{id:property.id},select:{guests:true,status:true,minNights:true,maxNights:true}});
                if(!current||current.status!=='Active')throw Object.assign(Error('Property is no longer available.'),{status:409});
                capacity(guestParty.guests,current.guests);
                stayLimits(checkinDate,checkoutDate,current);
                const stay = await findStayConflicts(
                    property.id,
                    checkinDate,
                    checkoutDate,
                    { tx },
                );
                if (hasConflicts(stay)) return { conflict: stay };

                const duplicate=await tx.booking.findFirst({where:{propertyId:property.id,guestEmail:{equals:guestEmail,mode:'insensitive'},checkin:checkinDate,checkout:checkoutDate,status:'PENDING'},select:{id:true}});
                if(duplicate)throw Object.assign(Error('A booking request for these dates is already pending.'),{status:409});
                const created = await tx.booking.create({
                    data: {
                        propertyId: property.id,
                        guestName,
                        guestEmail,
                        guestPhone: guestPhone || null,
                        guestClerkId,
                        checkin: checkinDate,
                        checkout: checkoutDate,
                        guests: guestParty.guests,
                        nights,
                        nightlyRate,
                        weekendRate,
                        totalAmount,
                        estimatedSubtotal: estimate.subtotal,
                        estimatedServiceFee: estimate.serviceFee,
                        estimatedDynamicFees: estimate.dynamicFees,
                        estimatedTotal: estimate.total,
                        estimateBreakdown: estimate,
                        notes: notes || null,
                        status: 'PENDING',
                    },
                    include: {
                        property: {
                            select: {
                                id: true,
                                propertyName: true,
                                location: true,
                                ownerId: true,
                            },
                        },
                    },
                });
                return { created };
            }, {
                isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
                maxWait: 5000,
                timeout: 10000,
            });
        } catch (error) {
            if (error.code === 'P2034') {
                return res.status(409).json({
                    success: false,
                    message: 'Could not create booking due to a conflict. Please try again.',
                });
            }
            throw error;
        }

        if (booking?.conflict) {
            return res.status(409).json({
                success: false,
                message: conflictMessage(booking.conflict),
                conflicts: publicConflicts(booking.conflict),
            });
        }
        booking = booking?.created;
        if (!booking) {
            return res.status(409).json({
                success: false,
                message: 'Property is no longer available for the selected dates.',
            });
        }

        try {
            await notifyOwner(
                property.ownerId,
                booking,
                property,
                NOTIFICATION_TYPES.BOOKING_PENDING,
            );
        } catch (notifyErr) {
            console.error('Booking pending notification error:', notifyErr);
        }

        // Owner lead email + guest confirmation, queued in the email
        // outbox (persisted, retried with backoff, never silently lost).
        const bookingMail = { ...booking, propertyName: property.propertyName };
        const [ownerMail, guestMail] = await Promise.allSettled([
            property.owner?.email
                ? sendBookingRequestNotification(property.owner.email, bookingMail, {
                      dedupeKey: `booking:${booking.id}:owner`,
                  })
                : Promise.reject(new Error('Owner has no email on file.')),
            sendBookingRequestConfirmationToGuest(guestEmail, bookingMail, {
                dedupeKey: `booking:${booking.id}:guest`,
            }),
        ]);
        if (ownerMail.status === 'rejected') {
            console.error('Booking owner email queue failed:', ownerMail.reason?.message || ownerMail.reason);
        }
        if (guestMail.status === 'rejected') {
            console.error('Booking guest confirmation queue failed:', guestMail.reason?.message || guestMail.reason);
        }

        res.status(201).json({
            success: true,
            message: 'Booking request submitted. The owner will confirm shortly.',
            data: formatBookingRow({ ...booking, payments: [] }),
        });
    } catch (error) {
        if(error.status)return res.status(error.status).json({success:false,message:error.message});
        console.error('Create booking error:', error);
        res.status(500).json({ success: false, message: 'Failed to create booking.' });
    }
};

/**
 * GET /bookings/owner/orders
 */
const getOwnerBookings = async (req, res) => {
    try {
        const { status, page, limit, sort } = req.query;
        const pagination = getPagination(page, limit);

        const where = {
            property: { ownerId: req.user.id },
        };
        if (status) where.status = String(status).toUpperCase();
        if(req.user.role!=='ADMIN'){
            const ent=await entitlement.getEntitlements(req.user.id);
            if(!ent?.bookingManagement)where.AND=[{status:{in:['CONFIRMED','ONGOING','COMPLETED','CANCELLED']}}];
        }

        const orderBy =
            sort === 'checkin_asc'
                ? { checkin: 'asc' }
                : { createdAt: 'desc' };

        const [rows, total] = await Promise.all([
            prisma.booking.findMany({
                where,
                skip: pagination.skip,
                take: pagination.take,
                orderBy,
                include: {
                    property: {
                        select: {
                            propertyName: true,
                            location: true,
                            images: true,
                        },
                    },
                    payments: true,
                },
            }),
            prisma.booking.count({ where }),
        ]);

        res.json({
            success: true,
            ...formatPaginatedResponse(
                rows.map((b) => formatBookingRow(b, { includeOwnerNotes: true })),
                total,
                pagination.page,
                pagination.limit,
            ),
        });
    } catch (error) {
        console.error('Get owner bookings error:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch bookings.' });
    }
};

/**
 * GET /bookings/my
 */
const getGuestBookings = async (req, res) => {
    try {
        const { status, page, limit } = req.query;
        const pagination = getPagination(page, limit);

        const where = { guestClerkId: req.user.id };
        if (status) where.status = String(status).toUpperCase();

        const [rows, total] = await Promise.all([
            prisma.booking.findMany({
                where,
                skip: pagination.skip,
                take: pagination.take,
                orderBy: { checkin: 'desc' },
                include: {
                    property: {
                        select: {
                            propertyName: true,
                            location: true,
                            images: true,
                            slug: true,
                        },
                    },
                    payments: true,
                },
            }),
            prisma.booking.count({ where }),
        ]);

        res.json({
            success: true,
            ...formatPaginatedResponse(
                rows.map((b) => formatBookingRow(b)),
                total,
                pagination.page,
                pagination.limit,
            ),
        });
    } catch (error) {
        console.error('Get guest bookings error:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch your bookings.' });
    }
};

/**
 * GET /bookings/:id
 */
const getBookingById = async (req, res) => {
    try {
        const booking = await findBookingByParam(req.params.id);

        if (!booking) {
            return res.status(404).json({ success: false, message: 'Booking not found.' });
        }

        const user = req.user;
        const allowed =
            user.role === 'ADMIN' ||
            isPropertyOwner(booking, user) ||
            isBookingGuest(booking, user);

        if (!allowed) {
            return res.status(403).json({ success: false, message: 'Access denied.' });
        }

        res.json({
            success: true,
            data: formatBookingRow(booking, {
                includeOwnerNotes: isPropertyOwner(booking, user) || user.role === 'ADMIN',
            }),
        });
    } catch (error) {
        console.error('Get booking error:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch booking.' });
    }
};

async function loadBookingForOwnerAction(id, user) {
    const booking = await findBookingByParam(id);
    if (!booking) {
        return { error: { status: 404, message: 'Booking not found.' } };
    }
    if(user.role==='END_USER'&&!['CONFIRMED','ONGOING','COMPLETED','CANCELLED'].includes(booking.status))return {error:{status:403,message:'Only existing confirmed booking obligations are available.'}};
    if (user.role !== 'ADMIN' && !isPropertyOwner(booking, user)) {
        return { error: { status: 403, message: 'Only the property owner can perform this action.' } };
    }
    return { booking };
}

/**
 * PATCH /bookings/:id/confirm
 */
const confirmBooking = async (req, res) => {
    try {
        const { booking, error } = await loadBookingForOwnerAction(req.params.id, req.user);
        if (error) return res.status(error.status).json({ success: false, message: error.message });

        if (booking.status !== 'PENDING') {
            return res.status(400).json({
                success: false,
                message: `Cannot confirm a booking with status ${booking.status}.`,
            });
        }

        let updated;
        try {
            updated = await prisma.$transaction(async (tx) => {
                if(req.user.role!=='ADMIN')await entitlement.assertNewBooking(booking.propertyId,tx);
                const stay = await findStayConflicts(
                    booking.propertyId,
                    booking.checkin,
                    booking.checkout,
                    { excludeBookingId: booking.id, tx },
                );
                if (hasConflicts(stay)) {
                    return { conflict: stay };
                }

                const current=await tx.property.findUnique({where:{id:booking.propertyId},select:{guests:true,status:true,minNights:true,maxNights:true}});
                if(!current||current.status!=='Active')throw Object.assign(Error('Property is no longer available.'),{status:409});
                capacity(booking.guests,current.guests);
                stayLimits(booking.checkin,booking.checkout,current);
                const invalid=validateDateRange(booking.checkin,booking.checkout);if(invalid)throw Object.assign(Error(invalid),{status:400});
                const row = await tx.booking.update({
                    where: { id: booking.id,status:'PENDING' },
                    data: { status: 'CONFIRMED', confirmedAt: new Date() },
                    include: { property: true, payments: true },
                });
                await icalService.createEventForInternalBooking(row,tx);
                await audit.record(tx,req.user,'BOOKING_CONFIRMED',row.id,{from:'PENDING',to:'CONFIRMED'});
                return { row };
            }, {
                isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
                maxWait: 5000,
                timeout: 10000,
            });
        } catch (error) {
            if (error.code === 'P2034') {
                return res.status(409).json({
                    success: false,
                    message: 'Could not confirm booking due to a conflict. Please try again.',
                });
            }
            throw error;
        }

        if (updated?.conflict) {
            return res.status(409).json({
                success: false,
                message: conflictMessage(updated.conflict),
                conflicts: updated.conflict,
            });
        }
        updated = updated?.row;

        try {

            const owner = await prisma.user.findUnique({ where: { id: updated.property.ownerId } });
            if (updated.guestEmail && owner) {
                await sendPaymentPendingEmail(updated.guestEmail, updated, owner);
            }
        } catch (notifyErr) {
            console.error('Booking confirmed notification error:', notifyErr);
        }

        res.json({
            success: true,
            message: 'Booking confirmed.',
            data: formatBookingRow(updated, { includeOwnerNotes: true }),
        });
    } catch (error) {
        if(error.status)return res.status(error.status).json({success:false,message:error.message});
        if(['P2025','P2034'].includes(error.code))return res.status(409).json({success:false,message:'Booking changed. Refresh and retry.'});
        console.error('Confirm booking error:', error);
        res.status(500).json({ success: false, message: 'Failed to confirm booking.' });
    }
};

/**
 * PATCH /bookings/:id/ongoing
 */
const markOngoing = async (req, res) => {
    try {
        const { booking, error } = await loadBookingForOwnerAction(req.params.id, req.user);
        if (error) return res.status(error.status).json({ success: false, message: error.message });

        if (booking.status !== 'CONFIRMED') {
            return res.status(400).json({
                success: false,
                message: 'Only confirmed bookings can be marked as ongoing.',
            });
        }
        if (new Date(booking.checkin).getTime() > Date.now()) {
            return res.status(409).json({ success:false, message:'This stay has not started yet. It cannot be marked ongoing before check-in.' });
        }

        const updated=await prisma.$transaction(async tx=>{const row=await tx.booking.update({where:{id:booking.id,status:'CONFIRMED'},data:{status:'ONGOING',checkedInAt:new Date()},include:{property:true,payments:true}});await audit.record(tx,req.user,'BOOKING_CHECKED_IN',row.id,{from:'CONFIRMED',to:'ONGOING'});return row;});

        try {
        } catch (notifyErr) {
            console.error('Booking ongoing notification error:', notifyErr);
        }

        res.json({
            success: true,
            message: 'Guest checked in.',
            data: formatBookingRow(updated, { includeOwnerNotes: true }),
        });
    } catch (error) {
        if(['P2025','P2034'].includes(error.code))return res.status(409).json({success:false,message:'Booking changed. Refresh and retry.'});
        console.error('Mark ongoing error:', error);
        res.status(500).json({ success: false, message: 'Failed to update booking.' });
    }
};

/**
 * PATCH /bookings/:id/complete
 */
const completeBooking = async (req, res) => {
    try {
        const { booking, error } = await loadBookingForOwnerAction(req.params.id, req.user);
        if (error) return res.status(error.status).json({ success: false, message: error.message });

        if (booking.status !== 'ONGOING') {
            return res.status(400).json({
                success: false,
                message: 'Only ongoing bookings can be marked complete.',
            });
        }
        if (new Date(booking.checkout).getTime() > Date.now()) {
            return res.status(409).json({ success:false, message:'This stay has not ended yet. It cannot be marked completed before checkout.' });
        }

        const updated=await prisma.$transaction(async tx=>{const row=await tx.booking.update({where:{id:booking.id,status:'ONGOING'},data:{status:'COMPLETED',completedAt:new Date()},include:{property:true,payments:true}});await audit.record(tx,req.user,'BOOKING_COMPLETED',row.id,{from:'ONGOING',to:'COMPLETED'});return row;});

        try {
        } catch (notifyErr) {
            console.error('Booking completed notification error:', notifyErr);
        }
        // Verified-review invite (deduped; worker also covers checkout-date completion).
        require('../services/reviewInvite.service').sendReviewInviteForBooking(updated)
            .catch((err) => console.error('Review invite error:', err.message));

        res.json({
            success: true,
            message: 'Booking marked complete.',
            data: formatBookingRow(updated, { includeOwnerNotes: true }),
        });
    } catch (error) {
        if(['P2025','P2034'].includes(error.code))return res.status(409).json({success:false,message:'Booking changed. Refresh and retry.'});
        console.error('Complete booking error:', error);
        res.status(500).json({ success: false, message: 'Failed to complete booking.' });
    }
};

/**
 * PATCH /bookings/:id/cancel
 */
const cancelBooking = async (req, res) => {
    try {
        const { reason } = req.body || {};
        const booking = await findBookingByParam(req.params.id);

        if (!booking) {
            return res.status(404).json({ success: false, message: 'Booking not found.' });
        }

        if (booking.status === 'CANCELLED') {
            return res.status(400).json({ success: false, message: 'Booking is already cancelled.' });
        }
        if (booking.status === 'COMPLETED') {
            return res.status(400).json({ success: false, message: 'Completed bookings cannot be cancelled.' });
        }

        const user = req.user;
        const isOwner = isPropertyOwner(booking, user);
        const isGuest = isBookingGuest(booking, user);
        const isAdmin = user.role === 'ADMIN';

        if (!isOwner && !isGuest && !isAdmin) {
            return res.status(403).json({
                success: false,
                message: 'Access denied.',
            });
        }

        let cancelledBy = 'guest';
        if (isAdmin) cancelledBy = 'admin';
        else if (isOwner && !isGuest) cancelledBy = 'owner';
        else if (isOwner && isGuest) cancelledBy = 'owner';

        if(reason!=null&&(typeof reason!=='string'||reason.length>1000))return res.status(400).json({success:false,message:'Enter a valid cancellation reason.'});
        const updated=await prisma.$transaction(async tx=>{
            const row=await tx.booking.update({where:{id:booking.id,status:booking.status},data:{status:'CANCELLED',cancelledAt:new Date(),cancelledBy,cancelReason:reason||null},include:{property:true,payments:true}});
            await tx.icalEvent.deleteMany({where:{propertyId:row.propertyId,inquiryId:row.id,source:'mygatewayrental'}});
            if(row.guestRequestId)await tx.guestRequest.updateMany({where:{id:row.guestRequestId,status:'ACCEPTED'},data:{status:'CLOSED'}});
            await audit.record(tx,req.user,'BOOKING_CANCELLED',row.id,{from:booking.status,to:'CANCELLED'});
            return row;
        },{isolationLevel:'Serializable'});

        try {
            if (cancelledBy === 'guest' || cancelledBy === 'admin') {
                await notifyOwner(
                    booking.property.ownerId,
                    updated,
                    updated.property,
                    NOTIFICATION_TYPES.BOOKING_CANCELLED,
                );
            }
            if ((cancelledBy === 'owner' || cancelledBy === 'admin') && updated.guestClerkId) {
            }
        } catch (notifyErr) {
            console.error('Booking cancelled notification error:', notifyErr);
        }

        res.json({
            success: true,
            message: 'Booking cancelled.',
            data: formatBookingRow(updated, { includeOwnerNotes: isOwner || isAdmin }),
        });
    } catch (error) {
        if(['P2025','P2034'].includes(error.code))return res.status(409).json({success:false,message:'Booking changed. Refresh and retry.'});
        console.error('Cancel booking error:', error);
        res.status(500).json({ success: false, message: 'Failed to cancel booking.' });
    }
};

/**
 * PATCH /bookings/:id/notes
 */
const updateOwnerNotes = async (req, res) => {
    try {
        const { ownerNotes } = req.body;
        const { booking, error } = await loadBookingForOwnerAction(req.params.id, req.user);
        if (error) return res.status(error.status).json({ success: false, message: error.message });

        const updated = await prisma.booking.update({
            where: { id: booking.id },
            data: { ownerNotes: ownerNotes != null ? String(ownerNotes) : null },
            include: { property: true, payments: true },
        });

        res.json({
            success: true,
            message: 'Owner notes updated.',
            data: formatBookingRow(updated, { includeOwnerNotes: true }),
        });
    } catch (error) {
        console.error('Update owner notes error:', error);
        res.status(500).json({ success: false, message: 'Failed to update notes.' });
    }
};

module.exports = {
    checkAvailability,
    createBooking,
    getOwnerBookings,
    getGuestBookings,
    getBookingById,
    confirmBooking,
    markOngoing,
    completeBooking,
    cancelBooking,
    updateOwnerNotes,
};

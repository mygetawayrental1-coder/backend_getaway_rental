const prisma = require('../config/database');
const { hashToken } = require('../services/reviewInvite.service');
const { getPagination, formatPaginatedResponse } = require('../utils/helpers');
const { verifyCaptcha } = require('./captcha.controller');
const {
    createTypedNotification,
    NOTIFICATION_TYPES,
} = require('../services/notification.service');

const reviewInclude = {
    property: {
        select: {
            id: true,
            propertyId: true,
            propertyName: true,
            ownerId: true,
        },
    },
    author: {
        select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
        },
    },
};

async function findReviewById(id) {
    return prisma.review.findUnique({
        where: { id },
        include: reviewInclude,
    });
}

function assertPropertyOwner(review, userId) {
    return review?.property?.ownerId === userId;
}

/**
 * PATCH|POST /reviews/:id/reply — property owner only. Body: { reply }
 */
const replyToReview = async (req, res) => {
    try {
        const { id } = req.params;
        const { reply, captchaId, captchaCode } = req.body;

        // Website contract: PATCH /reviews/:id/reply { reply } with owner
        // auth, no captcha. Verify captcha only when a client sends one.
        if ((captchaId || captchaCode) && !(await verifyCaptcha(captchaId, captchaCode))) {
            return res.status(400).json({ success: false, message: 'Invalid or expired security code.' });
        }

        if (!reply || !String(reply).trim()) {
            return res.status(400).json({
                success: false,
                message: 'reply is required.',
            });
        }

        const review = await findReviewById(id);
        if (!review) {
            return res.status(404).json({ success: false, message: 'Review not found.' });
        }

        if (!assertPropertyOwner(review, req.user.id)) {
            return res.status(403).json({ success: false, message: 'Access denied.' });
        }

        const updated = await prisma.review.update({
            where: { id: review.id },
            data: {
                ownerReply: String(reply).trim(),
                ownerRepliedAt: new Date(),
            },
            include: reviewInclude,
        });

        if (review.authorId) {
            try {
                await createTypedNotification({
                    userId: review.authorId,
                    type: NOTIFICATION_TYPES.REVIEW_REPLY,
                    data: {
                        reviewId: review.id,
                        propertyId: review.propertyId,
                    },
                    vars: { propertyName: review.property.propertyName },
                });
            } catch (notifyErr) {
                console.error('Review reply notification error:', notifyErr);
            }
        }

        res.json({ success: true, review: updated });
    } catch (error) {
        console.error('Reply to review error:', error);
        res.status(500).json({ success: false, message: 'Failed to reply to review.' });
    }
};

/**
 * PATCH /reviews/:id/visibility
 * Body: { published: true | false }
 * Owner publishes (shows on property page) or hides the review.
 */
const setReviewVisibility = async (req, res) => {
    try {
        const { id } = req.params;
        const published = req.body?.published;

        if (typeof published !== 'boolean') {
            return res.status(400).json({
                success: false,
                message: 'published (boolean) is required.',
            });
        }

        const review = await findReviewById(id);
        if (!review) {
            return res.status(404).json({ success: false, message: 'Review not found.' });
        }

        if (!assertPropertyOwner(review, req.user.id)) {
            return res.status(403).json({ success: false, message: 'Access denied.' });
        }

        const updated = await prisma.review.update({
            where: { id: review.id },
            data: { isApproved: published },
            include: reviewInclude,
        });

        res.json({
            success: true,
            message: published
                ? 'Review is now visible on the property page.'
                : 'Review hidden from the property page.',
            review: updated,
        });
    } catch (error) {
        console.error('Set review visibility error:', error);
        res.status(500).json({ success: false, message: 'Failed to update review visibility.' });
    }
};

/**
 * DELETE /reviews/:id — property owner only
 */
const deleteReview = async (req, res) => {
    try {
        const { id } = req.params;

        const review = await findReviewById(id);
        if (!review) {
            return res.status(404).json({ success: false, message: 'Review not found.' });
        }

        if (!assertPropertyOwner(review, req.user.id)) {
            return res.status(403).json({ success: false, message: 'Access denied.' });
        }

        await prisma.review.delete({ where: { id: review.id } });

        res.json({ success: true, message: 'Review deleted.' });
    } catch (error) {
        console.error('Delete review error:', error);
        res.status(500).json({ success: false, message: 'Failed to delete review.' });
    }
};

/**
 * GET /reviews/my-properties
 * All reviews for the owner's properties (pending + published).
 * Query: status=published | hidden | all (default all)
 */
const getMyPropertyReviews = async (req, res) => {
    try {
        const { propertyId, status } = req.query;
        const { page, limit, skip } = getPagination(req.query.page, req.query.limit);

        const where = {
            property: {
                ownerId: req.user.id,
                ...(propertyId ? { OR: [{ id: propertyId }, { propertyId }] } : {}),
            },
        };

        if (status === 'published') where.isApproved = true;
        else if (status === 'hidden') where.isApproved = false;

        const [reviews, total] = await Promise.all([
            prisma.review.findMany({
                where,
                include: reviewInclude,
                orderBy: { createdAt: 'desc' },
                skip,
                take: limit,
            }),
            prisma.review.count({ where }),
        ]);

        res.json({
            success: true,
            ...formatPaginatedResponse(reviews, total, page, limit),
        });
    } catch (error) {
        console.error('Get my property reviews error:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch reviews.' });
    }
};

async function findValidInvite(token) {
    if (!token || typeof token !== 'string') return null;
    const invite = await prisma.reviewInvite.findUnique({
        where: { tokenHash: hashToken(token) },
        include: { booking: { include: { property: { select: { id: true, propertyName: true, ownerId: true } } } } },
    });
    if (!invite || invite.usedAt || invite.expiresAt.getTime() < Date.now()) return null;
    return invite;
}

/**
 * POST /reviews/verified/validate — check a one-time review link.
 * Body: { token }. No login: the emailed token is the proof of stay.
 */
const validateReviewInvite = async (req, res) => {
    try {
        const invite = await findValidInvite(req.body?.token);
        if (!invite) {
            return res.status(410).json({ success: false, message: 'This review link is invalid, expired, or already used.' });
        }
        res.json({
            success: true,
            data: {
                propertyName: invite.booking.property.propertyName,
                guestName: invite.booking.guestName,
                checkout: invite.booking.checkout,
            },
        });
    } catch (error) {
        console.error('Validate review invite error:', error);
        res.status(500).json({ success: false, message: 'Failed to validate review link.' });
    }
};

/**
 * POST /reviews/by-token (website contract) and POST /reviews/verified
 * (alias) — submit the verified-stay review.
 * Website payload: { token, rating, comment, authorName?,
 *   sleepRating, locationRating, serviceRating, clearnessRating,
 *   roomsRating }. Category ratings fall back to `rating`; `comment`
 *   is accepted as alias of `text`.
 * Recorded hidden (isApproved=false); owner decides public visibility
 * from the dashboard Reviews tab. One review per booking.
 */
const submitVerifiedReview = async (req, res) => {
    try {
        const { token, rating, comment, authorName, sleepRating, locationRating, serviceRating, clearnessRating, roomsRating } = req.body || {};
        const text = req.body?.text ?? comment;
        const invite = await findValidInvite(token);
        if (!invite) {
            return res.status(410).json({ success: false, message: 'This review link is invalid, expired, or already used.' });
        }
        const nums = [sleepRating, locationRating, serviceRating, clearnessRating, roomsRating].map((n) => parseInt(n ?? rating, 10));
        if (nums.some((n) => Number.isNaN(n) || n < 1 || n > 5)) {
            return res.status(400).json({ success: false, message: 'Each rating must be between 1 and 5.' });
        }
        if (!text || !String(text).trim()) {
            return res.status(400).json({ success: false, message: 'Review text is required.' });
        }
        const booking = invite.booking;
        let review;
        try {
            review = await prisma.$transaction(async (tx) => {
                const claimed = await tx.reviewInvite.updateMany({
                    where: { id: invite.id, usedAt: null },
                    data: { usedAt: new Date() },
                });
                if (claimed.count !== 1) throw Object.assign(new Error('already used'), { status: 410 });
                return tx.review.create({
                    data: {
                        bookingId: booking.id,
                        propertyId: booking.propertyId,
                        authorName: (authorName && String(authorName).trim()) || booking.guestName,
                        authorEmail: booking.guestEmail,
                        sleepRating: nums[0],
                        locationRating: nums[1],
                        serviceRating: nums[2],
                        clearnessRating: nums[3],
                        roomsRating: nums[4],
                        overallRating: nums.reduce((a, b) => a + b, 0) / nums.length,
                        text: String(text).trim(),
                        isApproved: false,
                    },
                });
            });
        } catch (err) {
            if (err.status === 410 || err.code === 'P2002') {
                return res.status(410).json({ success: false, message: 'A review has already been submitted for this booking.' });
            }
            throw err;
        }
        try {
            await createTypedNotification({
                userId: booking.property.ownerId,
                type: NOTIFICATION_TYPES.REVIEW_NEW,
                data: { reviewId: review.id, propertyId: booking.propertyId, propertyName: booking.property.propertyName },
                vars: { propertyName: booking.property.propertyName, guestName: review.authorName },
            });
        } catch (notifyErr) {
            console.error('Owner new-review notification error:', notifyErr.message);
        }
        res.status(201).json({ success: true, message: 'Thanks — your review was sent to the property owner.' });
    } catch (error) {
        console.error('Submit verified review error:', error);
        res.status(500).json({ success: false, message: 'Failed to submit review.' });
    }
};

module.exports = {
    validateReviewInvite,
    submitVerifiedReview,
    replyToReview,
    setReviewVisibility,
    deleteReview,
    getMyPropertyReviews,
};

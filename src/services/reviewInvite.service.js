const crypto = require('crypto');
const prisma = require('../config/database');
const { sendEmail } = require('./email.service');

// Verified-review invites (Problem 7): when a confirmed booking's period
// completes, the guest is emailed a one-time review link. No guest login.
// Only the SHA-256 hash of the token is stored; the plaintext exists only
// in the email. One invite per booking (unique bookingId) = dedupe, so the
// link is sent once. Send goes through the email outbox (PR #13) with
// dedupeKey `review-invite:<bookingId>`, so a Brevo failure retries with
// backoff instead of losing the invite.

const INVITE_TTL_DAYS = 30;

function hashToken(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function reviewLink(token) {
    const base = (process.env.WEBSITE_URL || process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '');
    return `${base}/review?token=${encodeURIComponent(token)}`;
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
}

/**
 * Create + email the invite for a booking whose stay has completed.
 * Returns { sent } — sent:false when an invite/review already exists or the
 * booking is not eligible. The email is queued in the outbox (immediate
 * attempt + retry), so sent:true means queued/sent, never silently lost.
 * Only if queueing itself fails is the invite row removed for a later retry.
 */
async function sendReviewInviteForBooking(booking, db = prisma) {
    if (!booking?.id || !booking.guestEmail) return { sent: false, reason: 'no-booking-or-email' };
    if (!['CONFIRMED', 'ONGOING', 'COMPLETED'].includes(booking.status)) return { sent: false, reason: 'not-confirmed' };
    if (new Date(booking.checkout).getTime() > Date.now()) return { sent: false, reason: 'stay-not-completed' };

    const [existingInvite, existingReview] = await Promise.all([
        db.reviewInvite.findUnique({ where: { bookingId: booking.id } }),
        db.review.findUnique({ where: { bookingId: booking.id } }),
    ]);
    if (existingInvite || existingReview) return { sent: false, reason: 'already-invited-or-reviewed' };

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);
    let invite;
    try {
        invite = await db.reviewInvite.create({
            data: { bookingId: booking.id, tokenHash: hashToken(token), expiresAt },
        });
    } catch (err) {
        if (err.code === 'P2002') return { sent: false, reason: 'already-invited-or-reviewed' };
        throw err;
    }

    const propertyName = booking.property?.propertyName || 'your stay';
    const link = reviewLink(token);
    try {
        await sendEmail({
            to: booking.guestEmail,
            subject: `How was your stay at ${propertyName}?`,
            html: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
                <h2>How was your stay?</h2>
                <p>Hi ${escapeHtml(booking.guestName)},</p>
                <p>Thanks for staying at <strong>${escapeHtml(propertyName)}</strong>. We would love to hear how it went.</p>
                <p><a href="${link}" style="display:inline-block;padding:12px 24px;background:#10B981;color:#fff;text-decoration:none;border-radius:6px;">Write a review</a></p>
                <p>This link is personal to your booking, works once, and expires in ${INVITE_TTL_DAYS} days. No account or login needed.</p>
            </div>`,
            text: `Hi ${booking.guestName}, thanks for staying at ${propertyName}. Write a review: ${link} (one-time link, expires in ${INVITE_TTL_DAYS} days, no login needed).`,
        }, { dedupeKey: `review-invite:${booking.id}` });
    } catch (err) {
        await db.reviewInvite.delete({ where: { id: invite.id } }).catch(() => {});
        throw err;
    }

    await db.reviewInvite.update({ where: { id: invite.id }, data: { sentAt: new Date() } });
    return { sent: true };
}

/** Worker pass: invite every confirmed booking whose checkout has passed. */
async function sendDueReviewInvites(db = prisma, limit = 100) {
    const bookings = await db.booking.findMany({
        where: {
            status: { in: ['CONFIRMED', 'ONGOING', 'COMPLETED'] },
            checkout: { lte: new Date() },
            reviewInvite: null,
            review: null,
        },
        include: { property: { select: { propertyName: true } } },
        orderBy: { checkout: 'asc' },
        take: limit,
    });
    let sent = 0;
    for (const booking of bookings) {
        try {
            const result = await sendReviewInviteForBooking(booking, db);
            if (result.sent) sent += 1;
        } catch (err) {
            console.error('Review invite email failed for booking', booking.id, err.message);
        }
    }
    return sent;
}

let workerTimer = null;
function startReviewInviteWorker(intervalMs = 15 * 60 * 1000) {
    if (workerTimer || process.env.NODE_ENV === 'test') return null;
    const run = () => sendDueReviewInvites().catch((err) => console.error('Review invite worker error:', err.message));
    workerTimer = setInterval(run, intervalMs);
    if (workerTimer.unref) workerTimer.unref();
    return workerTimer;
}

module.exports = {
    hashToken,
    reviewLink,
    sendReviewInviteForBooking,
    sendDueReviewInvites,
    startReviewInviteWorker,
    INVITE_TTL_DAYS,
};

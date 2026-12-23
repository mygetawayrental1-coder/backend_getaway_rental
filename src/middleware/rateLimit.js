const rateLimit = require('express-rate-limit');

/**
 * Build a rate limiter with a consistent JSON error shape.
 */
function makeLimiter({ windowMs, max, message, skip, keyGenerator }) {
    return rateLimit({
        windowMs,
        max,
        ...(keyGenerator ? { keyGenerator, validate: { keyGeneratorIpFallback: false } } : {}),
        standardHeaders: true,  // Return rate limit info in `RateLimit-*` headers
        legacyHeaders: false,   // Disable `X-RateLimit-*` headers
        skip,
        handler: (req, res) => {
            res.status(429).json({
                success: false,
                message,
            });
        },
    });
}

/**
 * Public read paths used heavily by Next.js SSR and shared NAT IPs.
 * These receive a separate, higher read budget; they are not unlimited.
 */
function isPublicReadGet(req) {
    if (!['GET','HEAD'].includes(req.method)) return false;
    const path = req.path || '';
    return (
        path === '/' ||
        (path === '/api/web' || path.startsWith('/api/web/')) ||
        (path === '/uploads' || path.startsWith('/uploads/')) ||
        path === '/health' ||
        path === '/healthz'
    );
}

/**
 * Global limiter — applied to every request.
 * 2000 requests per IP per 15 minutes (public GETs skipped).
 */
const publicReadLimiter=makeLimiter({windowMs:15*60*1000,max:6000,skip:req=>!isPublicReadGet(req),message:'Too many public requests. Please try again shortly.'});
const publicFormLimiter=makeLimiter({windowMs:15*60*1000,max:40,skip:req=>['GET','HEAD','OPTIONS'].includes(req.method),message:'Too many form submissions. Please wait before trying again.'});
const captchaLimiter=makeLimiter({windowMs:15*60*1000,max:100,message:'Too many security-code requests. Please wait before trying again.'});
const globalLimiter = makeLimiter({
    windowMs: 15 * 60 * 1000,
    max: 2000,
    message: 'Too many requests from this IP, please try again after 15 minutes.',
    skip: isPublicReadGet,
});

/**
 * Auth limiter — applied to /auth/* routes.
 * 30 requests per IP per 15 minutes — blocks brute-force login attempts.
 */
const authLimiter = makeLimiter({
    windowMs: 15 * 60 * 1000,
    max: 30,
    skip: (req) => req.method === 'GET' && req.path === '/me',
    message: 'Too many authentication attempts. Please try again after 15 minutes.',
});

/**
 * Booking limiter — applied to /bookings/* routes.
 * 60 requests per IP per 10 minutes.
 */
const bookingLimiter = makeLimiter({
    windowMs: 10 * 60 * 1000,
    max: 60,
    message: 'Too many booking requests. Please slow down and try again shortly.',
});

/**
 * Upload limiter — applied to /uploads/* routes.
 * 40 uploads per IP per 10 minutes — prevents storage flooding.
 */
const uploadLimiter = makeLimiter({
    windowMs: 10 * 60 * 1000,
    max: 40,
    message: 'Too many file uploads. Please wait before uploading more files.',
});

/**
 * Guest request / contact form limiter.
 * 20 submissions per IP per 15 minutes — prevents form spam.
 */
const guestRequestLimiter = makeLimiter({
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: 'Too many form submissions. Please wait before submitting again.',
});

/**
 * Payment limiter — applied to /payments/* routes.
 * 20 payment writes per IP per 15 minutes. Authenticated read requests use the global limiter.
 */
const paymentLimiter = makeLimiter({
    windowMs: 15 * 60 * 1000,
    max: 20,
    skip: req => req.method === 'GET' || req.method === 'OPTIONS',
    message: 'Too many payment requests. Please wait before trying again.',
});

/**
 * Per-email limiter for guest submit/message endpoints.
 * Complements the per-IP limiters: one email address cannot flood
 * owners even from rotating IPs. Requests without an email field
 * are left to the per-IP limiters.
 */
const GUEST_EMAIL_FIELDS = ['email', 'guestEmail', 'senderEmail', 'authorEmail'];
function guestEmailKey(req) {
    const body = req.body || {};
    for (const field of GUEST_EMAIL_FIELDS) {
        const value = body[field];
        if (typeof value === 'string' && value.trim()) {
            return `email:${value.trim().toLowerCase()}`;
        }
    }
    return null;
}
const guestEmailLimiter = makeLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    skip: (req) => !guestEmailKey(req),
    keyGenerator: guestEmailKey,
    message: 'Too many submissions for this email address. Please wait before trying again.',
});

module.exports = {
    globalLimiter,
    authLimiter,
    bookingLimiter,
    uploadLimiter,
    guestRequestLimiter,
    paymentLimiter,publicReadLimiter,publicFormLimiter,captchaLimiter,guestEmailLimiter,
};

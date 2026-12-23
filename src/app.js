const express = require('express');
const cors = require('cors');
const {corsPolicy}=require('./config/corsPolicy');
const morgan = require('morgan');
const path = require('path');
const {
    globalLimiter,
    authLimiter,
    bookingLimiter,
    uploadLimiter,
    guestRequestLimiter,
    paymentLimiter,publicReadLimiter,publicFormLimiter,captchaLimiter,guestEmailLimiter,
} = require('./middleware/rateLimit');

// Import routes
const authRoutes = require('./routes/auth.routes');
const propertyRoutes = require('./routes/property.routes');
const userRoutes = require('./routes/user.routes');
const ownerRoutes = require('./routes/owner.routes');
const subscriptionRoutes = require('./routes/subscription.routes');
const paymentRoutes = require('./routes/payment.routes');
const uploadRoutes = require('./routes/upload.routes');
const dashboardRoutes = require('./routes/dashboard.routes');
const captchaRoutes = require('./routes/captcha.routes');
const guestRequestRoutes = require('./routes/guestRequest.routes');
const bookingRoutes = require('./routes/booking.routes');
const notificationRoutes = require('./routes/notification.routes');
const payoutRoutes = require('./routes/payout.routes');
const messageRoutes = require('./routes/message.routes');
const supportRoutes = require('./routes/supportTicket.routes');
const couponRoutes = require('./routes/coupon.routes');
const reviewRoutes = require('./routes/review.routes');
const ownerRequestRoutes = require('./routes/ownerRequest.routes');
const icalRoutes = require('./routes/ical.routes');
const webhookRoutes = require('./routes/webhook.routes');
const dynamicFieldRoutes = require('./routes/dynamicField.routes');
const bookingChargeRoutes = require('./routes/bookingCharge.routes');
const checkoutFieldRoutes = require('./routes/checkoutField.routes');
const webPropertiesRoutes = require('./routes/web/properties.routes');
const webBlogRoutes = require('./routes/web/blog.routes');
const webLocationsRoutes = require('./routes/web/locations.routes');
const webNewsletterRoutes = require('./routes/web/newsletter.routes');
const webContactRoutes = require('./routes/web/contact.routes');
const webPricingRoutes = require('./routes/web/pricing.routes');
const webHostsRoutes = require('./routes/web/hosts.routes');
const webPageHeroRoutes = require('./routes/web/pageHero.routes');
const siteSettingsRoutes = require('./routes/siteSettings.routes');
const { startIcalScheduler } = require('./utils/ical.scheduler');

const app = express();

// Behind reverse proxies (Render, etc.) so rate limiting and secure cookies work correctly
app.set('trust proxy', 1);

// Start background cron jobs
startIcalScheduler();
require('./services/paymentRecovery.service').startPaymentRecovery();
require('./services/emailOutbox.service').startEmailRetryWorker();
require('./services/reviewInvite.service').startReviewInviteWorker();
require('./services/subscriptionLifecycle.service').startExpiryWorker();
require('./services/recurringBilling.service').startRecovery();

// Middleware
app.use(morgan('tiny'));
app.disable('x-powered-by');
app.use((req,res,next)=>{res.set('X-Content-Type-Options','nosniff');if(req.headers.authorization)res.set('Cache-Control','private, no-store');next();});
app.use(cors(corsPolicy()));

// General and higher-volume public-read budgets are mutually exclusive.
app.use(globalLimiter);
app.use(publicReadLimiter);

// Clerk webhooks require raw body for signature verification (must be before express.json)
app.use('/webhooks', webhookRoutes);

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Serve static files from uploads directory
const uploadDir = process.env.UPLOAD_DIR || './uploads';
app.use('/uploads', express.static(path.resolve(uploadDir),{dotfiles:'deny',index:false,redirect:false}));

// Health check
app.get('/health', (req, res) => {
    const featureFlags = require('./services/featureFlags.service').featureFlags();
    res.json({ success: true, status: 'ok', featureFlags, warnings: featureFlags.warnings });
});
app.get('/', (req, res) => {
    const featureFlags = require('./services/featureFlags.service').featureFlags();
    res.json({
        success: true,
        message: 'MyGatewayRental API is running',
        version: '1.0.0',
        featureFlags,
        warnings: featureFlags.warnings,
        endpoints: {
            auth: '/auth',
            properties: '/properties',
            users: '/users',
            owners: '/owners',
            subscriptions: '/subscriptions',
            payments: '/payments',
            uploads: '/uploads',
            dashboard: '/dashboard',
            bookings: '/bookings',
            notifications: '/notifications',
            payouts: '/payouts',
            messages: '/messages',
            support: '/support',
            coupons: '/coupons',
            reviews: '/reviews',
            ical: '/ical',
            dynamicFields: '/dynamic-fields',
            bookingCharges: '/booking-charges',
            checkoutFields: '/checkout-fields',
            web: '/api/web',
            webHosts: '/api/web/hosts',
            webLocationsProperties: '/api/web/locations/:slug/properties',
            webhooks: '/webhooks',
        },
    });
});

// API Routes (mobile + admin)
// Route-specific rate limiters are applied before each sensitive router.
app.use('/auth', authLimiter, authRoutes);
app.post('/properties/create-property',uploadLimiter);
app.put('/properties/:id',uploadLimiter);
app.use('/properties', propertyRoutes);
// Legacy Inquiries system removed (Problem 6): Guest Requests is the only
// guest-contact inbox. Inquiry table/data retained, no endpoints.
app.use('/users', userRoutes);
app.use('/user', userRoutes); // Alias for mobile app compatibility
app.use('/owners', ownerRoutes);
app.use('/subscriptions', subscriptionRoutes);
app.use('/payments', paymentLimiter, paymentRoutes);
app.use('/uploads', uploadLimiter, uploadRoutes);
app.use('/dashboard', dashboardRoutes);
app.use('/captcha',captchaLimiter, captchaRoutes);
app.post('/guest-requests',guestEmailLimiter);
app.use('/guest-requests', guestRequestLimiter, guestRequestRoutes);
app.post('/bookings/create',guestEmailLimiter);
app.use('/bookings', bookingLimiter, bookingRoutes);
app.use('/notifications', notificationRoutes);
app.use('/payouts', payoutRoutes);
app.post('/messages/conversations',publicFormLimiter,guestEmailLimiter);
app.use('/messages', messageRoutes);
app.use('/support', supportRoutes);
app.use('/coupons', couponRoutes);
app.post('/reviews/verified',publicFormLimiter);
app.post('/reviews/by-token',publicFormLimiter);
app.post('/reviews/verified/validate',publicFormLimiter);
app.use('/reviews', reviewRoutes);
app.post('/owner-requests/custom-pricing/guest',publicFormLimiter,guestEmailLimiter);
app.use('/owner-requests', ownerRequestRoutes);
app.use('/ical', icalRoutes);
app.use('/dynamic-fields', dynamicFieldRoutes);
app.use('/booking-charges', bookingChargeRoutes);
app.use('/checkout-fields', checkoutFieldRoutes);

// Web app (Next.js) — after mobile/admin routes
app.use('/api/web/properties',webPropertiesRoutes);
app.use('/api/web/blog', webBlogRoutes);
app.use('/api/web/locations', webLocationsRoutes);
app.use('/api/web/newsletter',publicFormLimiter,guestEmailLimiter,webNewsletterRoutes);
app.post('/api/web/contact',publicFormLimiter,guestEmailLimiter);
app.use('/api/web/contact',webContactRoutes);
app.use('/api/web/pricing', webPricingRoutes);
app.use('/api/web/hosts', webHostsRoutes);
app.use('/api/web/page-heroes', webPageHeroRoutes);
app.use('/api/web/site-settings', siteSettingsRoutes); // Public read (contact)
app.use('/site-settings', siteSettingsRoutes);         // Admin write

// 404 Handler
app.use((req, res) => {
    res.status(404).json({
        success: false,
        message: `Route ${req.method} ${req.url} not found`,
    });
});

// Error Handler
app.use((err, req, res, next) => {
    console.error('Error:', err.status && err.status < 500 ? err.message : err.name);
    res.status(err.status || 500).json({
        success: false,
        message: (err.status||500)<500 ? (err.message||'Invalid request.') : 'Internal server error',
        ...(process.env.NODE_ENV === 'development' && { stack: err.stack }),
    });
});

module.exports = app;

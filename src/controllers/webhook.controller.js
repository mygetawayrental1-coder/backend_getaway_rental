const { Webhook } = require('svix');
const { syncUser, deactivateUserByClerkId } = require('./auth.controller');

async function handleClerk(req, res) {
    const webhookSecret = process.env.CLERK_WEBHOOK_SECRET;
    if (!webhookSecret) {
        console.warn('[webhook] CLERK_WEBHOOK_SECRET is not set');
        return res.status(503).json({ error: 'Webhook not configured' });
    }

    const headers = {
        'svix-id': req.headers['svix-id'],
        'svix-timestamp': req.headers['svix-timestamp'],
        'svix-signature': req.headers['svix-signature'],
    };

    let event;
    try {
        const wh = new Webhook(webhookSecret);
        event = wh.verify(req.body, headers);
    } catch (e) {
        console.warn('[webhook] Invalid signature', e.message);
        return res.status(400).json({ error: 'Invalid webhook signature' });
    }

    const { type, data } = event;

    try {
        if (type === 'user.created' || type === 'user.updated') {
            await syncUser(data);
        }

        if (type === 'user.deleted') {
            await deactivateUserByClerkId(data.id);
        }
    } catch (err) {
        console.error('[webhook] handler error', err);
        return res.status(500).json({ error: 'Webhook processing failed' });
    }

    return res.json({ received: true });
}

async function handlePayPal(req, res) {
    try {
        const { verifyPayPalWebhook } = require('../services/paypalWebhook.service');
        if (!(await verifyPayPalWebhook(req))) return res.status(401).json({ error: 'Invalid PayPal webhook signature' });
        const event = req.body || {};
        const type = event.event_type || event.eventType;
        const recurring=require('../services/recurringBilling.service');
        const recurringEvent=recurring.isRecurringEvent(type);
        if (!recurringEvent&&!['CHECKOUT.ORDER.APPROVED', 'PAYMENT.CAPTURE.COMPLETED'].includes(type)) return res.json({ received: true, ignored: true });
        const resource = event.resource || {};
        const relatedOrder = resource.supplementary_data?.related_ids?.order_id;
        const saleId=recurringEvent&&type.startsWith('PAYMENT.SALE.')?(type==='PAYMENT.SALE.COMPLETED'?resource.id:resource.sale_id||resource.id):null;
        const knownSale=typeof saleId==='string'?await require('../config/database').recurringSale.findUnique({where:{id:saleId},include:{agreement:true}}):null;
        const resolvedId = recurringEvent ? (type.startsWith('BILLING.SUBSCRIPTION.')?resource.id:resource.billing_agreement_id||knownSale?.agreement.providerId) : relatedOrder || (type && String(type).includes('CHECKOUT.ORDER') ? resource.id : null);
        if (!resolvedId) {
            return res.json({ received: true, ignored: true });
        }

        const prisma = require('../config/database');
        const { getPayPalMode } = require('../config/paypal');
        if (typeof event.id !== 'string' || !event.id) return res.status(400).json({ error: 'Event ID required' });
        const record = await prisma.payPalWebhookEvent.upsert({ where: { id: event.id }, update: {}, create: { id: event.id, mode: getPayPalMode(), orderId: resolvedId, eventType: type, recurringSaleId:typeof saleId==='string'?saleId:null } });
        if (record.processedAt) return res.json({ received: true, duplicate: true });
        if (record.mode !== getPayPalMode() || record.orderId !== resolvedId) return res.status(409).json({ error: 'Event conflict' });
        // Durable inbox; the worker retries if activation or provider lookup is unavailable.
        const { finalizePayPalOrder } = require('./payment.controller');
        try { if(recurringEvent)await recurring.reconcileEvent(resolvedId,record.recurringSaleId,type);else await finalizePayPalOrder(resolvedId); await prisma.payPalWebhookEvent.update({ where: { id: event.id }, data: { processedAt: new Date() } }); }
        catch (err) { console.warn('[webhook] queued for recovery', event.id, err.status || err.code || 'retry'); }
        return res.json({ received: true });
    } catch (err) {
        console.error('[webhook] PayPal handler error', err.message);
        return res.status(500).json({ error: 'PayPal webhook processing failed' });
    }
}

module.exports = {
    handleClerk,
    handlePayPal,
};

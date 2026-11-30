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
        const result=await require('../services/paymentEventInbox.service').ingest(req.body||{});
        // Acknowledge only after durable persistence. The recovery worker processes the event.
        return res.json({received:true,...result});
    } catch (err) {
        if(err.status===400||err.status===409)return res.status(err.status).json({error:err.message});
        console.error('[webhook] PayPal handler error',err.code||err.name);
        return res.status(500).json({ error: 'PayPal webhook processing failed' });
    }
}

module.exports = {
    handleClerk,
    handlePayPal,
};

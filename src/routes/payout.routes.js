const express = require('express');
const router = express.Router();
const {requireExistingHost}=require('../services/ownerHistory.service');
const payoutController = require('../controllers/payout.controller');
const { authenticate } = require('../middleware/auth');
const { requireOwner } = require('../middleware/roles');

router.get('/earnings', authenticate, requireExistingHost(), payoutController.getEarningsSummary);
router.get('/history', authenticate, requireExistingHost(), payoutController.getPayoutHistory); // returns bookings
router.post('/:bookingId/payment', authenticate, requireExistingHost(), payoutController.logPayment);
router.post('/payment/:paymentId/refund', authenticate, requireExistingHost(), payoutController.logRefund);
router.delete('/payment/:paymentId', authenticate, requireExistingHost(), payoutController.deletePayment);

// No admin payout endpoints: guest payments are owner-recorded notebook
// entries only; the old admin stubs returned empty success.

module.exports = router;


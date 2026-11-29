const express = require('express');
const router = express.Router();
const paymentController = require('../controllers/payment.controller');
const { authenticate } = require('../middleware/auth');
const { isAdmin } = require('../middleware/roles');

router.get('/status', authenticate, isAdmin, paymentController.getPayPalStatus);
router.post('/create-order', authenticate, paymentController.createOrder);
router.post('/verify', authenticate, paymentController.verifyPayment);
router.get('/history', authenticate, paymentController.getPaymentHistory);
router.get('/checkout', authenticate, paymentController.getCheckout);
router.post('/checkout/:id/cancel', authenticate, paymentController.cancelCheckout);
router.get('/admin/financial-reviews',authenticate,isAdmin,paymentController.financialReviews);
router.post('/admin/financial-reviews/:kind/:id/resolve',authenticate,isAdmin,paymentController.resolveFinancialReview);
router.get('/admin/events',authenticate,isAdmin,paymentController.adminPaymentEvents);
router.get('/admin/checkouts', authenticate, isAdmin, paymentController.adminCheckouts);
router.post('/admin/checkouts/:id/resolve-unpaid', authenticate, isAdmin, paymentController.adminResolveCheckout);
router.get('/:id', authenticate, paymentController.getPaymentById);

module.exports = router;

const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const subscriptionController = require('../controllers/subscription.controller');
const couponController = require('../controllers/coupon.controller');
const { authenticate, optionalAuth } = require('../middleware/auth');
const { isAdmin, requireRole, ROLES } = require('../middleware/roles');

const couponLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 40,
    standardHeaders: true,
    legacyHeaders: false,
});

// Public routes
router.get('/billing-config',subscriptionController.billingConfig);
router.get('/plans', optionalAuth, subscriptionController.getAllPlans);
router.get('/plans/:id', optionalAuth, subscriptionController.getPlanById);
router.post('/validate-coupon', couponLimiter, optionalAuth, couponController.validateCoupon);

// Admin only - plan management
router.get('/admin/audit',authenticate,isAdmin,async(req,res)=>{try{res.set('Cache-Control','private, no-store');res.json({success:true,data:await require('../services/adminActionAudit.service').list(require('../config/database'),req.query)});}catch(e){res.status(e.status||500).json({success:false,message:e.status?e.message:'Audit history unavailable.'});}});
router.get('/admin/overview',authenticate,isAdmin,async(req,res)=>{try{res.set('Cache-Control','private, no-store');const userId=req.query.userId;if(userId!==undefined&&(typeof userId!=='string'||!userId.trim()))return res.status(400).json({success:false,message:'Invalid customer ID.'});res.json({success:true,data:await require('../services/adminSubscriptionOverview.service').overview(userId)});}catch(e){res.status(e.status||500).json({success:false,message:e.status?e.message:'Subscription overview unavailable.'});}});
router.post('/plans', authenticate, isAdmin, subscriptionController.createPlan);
router.put('/plans/:id', authenticate, isAdmin, subscriptionController.updatePlan);
router.delete('/plans/:id', authenticate, isAdmin, subscriptionController.deletePlan);
router.post('/admin/users/:userId/subscriptions', authenticate, isAdmin, subscriptionController.adminAssignSubscription);
router.post('/admin/users/:userId/subscriptions/revoke',authenticate,isAdmin,subscriptionController.adminRevokeManual);
router.post('/admin/users/:userId/subscriptions/manage',authenticate,isAdmin,subscriptionController.adminManageSubscription);
router.get('/admin/payments',authenticate,isAdmin,require('../controllers/payment.controller').getPaymentHistory);

// Users without a plan can purchase; owners can renew.
router.post('/', authenticate, requireRole(ROLES.END_USER, ROLES.OWNER, ROLES.ADMIN), subscriptionController.subscribe);
router.post('/subscribe', authenticate, requireRole(ROLES.END_USER, ROLES.OWNER, ROLES.ADMIN), subscriptionController.subscribe);
router.get('/my', authenticate, requireRole(ROLES.END_USER, ROLES.OWNER, ROLES.ADMIN), subscriptionController.getMySubscription);
router.get('/my-subscription', authenticate, requireRole(ROLES.END_USER, ROLES.OWNER, ROLES.ADMIN), subscriptionController.getMySubscription);
const recurring=require('../controllers/recurringBilling.controller');
router.post('/recurring',authenticate,requireRole(ROLES.END_USER,ROLES.OWNER),recurring.start);
router.get('/recurring/current',authenticate,requireRole(ROLES.END_USER,ROLES.OWNER),recurring.current);
router.post('/recurring/:id/verify',authenticate,requireRole(ROLES.END_USER,ROLES.OWNER),recurring.verify);
router.post('/recurring/:id/cancel',authenticate,requireRole(ROLES.END_USER,ROLES.OWNER),recurring.cancel);
router.get('/history',authenticate,requireRole(ROLES.END_USER,ROLES.OWNER),subscriptionController.billingHistory);
router.get('/billing', authenticate, requireRole(ROLES.END_USER,ROLES.OWNER),subscriptionController.billingOverview);
router.post('/schedule-change', authenticate, requireRole(ROLES.OWNER),subscriptionController.scheduleDowngrade);
router.post('/clear-schedule', authenticate, requireRole(ROLES.OWNER),subscriptionController.clearSchedule);
router.post('/change-preview', authenticate, requireRole(ROLES.OWNER), subscriptionController.previewPlanChange);
router.post('/cancel', authenticate, requireRole(ROLES.OWNER, ROLES.ADMIN), subscriptionController.cancelSubscription);

module.exports = router;

const express = require('express');
const router = express.Router();
const {requireExistingHost}=require('../services/ownerHistory.service');
const inquiryController = require('../controllers/inquiry.controller');
const { authenticate, optionalAuth } = require('../middleware/auth');
const { requireRole, isAdmin, isAdminOrOwner, ROLES } = require('../middleware/roles');

// Create inquiry (public with optional auth)
router.post('/create', optionalAuth, inquiryController.createInquiry);

// Admin only — inquiry moderation removed intentionally.
// Guest booking requests are scoped to property owners only.

// Owner routes
router.get('/fetch-inquiry-emailId/:email', authenticate, requireExistingHost({allowAdmin:true}), inquiryController.getInquiriesByEmail);
router.get('/:id', authenticate, requireExistingHost({allowAdmin:true}), inquiryController.getInquiryById);
router.patch('/:id/accept', authenticate, requireRole(ROLES.OWNER, ROLES.ADMIN), inquiryController.acceptInquiry);
router.patch('/:id/reject', authenticate, requireExistingHost({allowAdmin:true}), inquiryController.rejectInquiry);

module.exports = router;

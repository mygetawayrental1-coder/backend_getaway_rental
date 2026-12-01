const express = require('express');
const router = express.Router();
const supportTicketController = require('../controllers/supportTicket.controller');
const { authenticate } = require('../middleware/auth');
const { requireAdmin } = require('../middleware/roles');
const {requireExistingHost}=require('../services/ownerHistory.service');

// Host support remains available after subscription expiry.
router.post(
    '/tickets',
    authenticate,
    requireExistingHost(),
    supportTicketController.createTicket,
);
router.get('/tickets', authenticate, requireExistingHost({allowAdmin:true}), supportTicketController.getMyTickets);
router.get(
    '/admin/tickets',
    authenticate,
    requireAdmin,
    supportTicketController.getAllTickets,
);
router.get('/tickets/:id', authenticate, requireExistingHost({allowAdmin:true}), supportTicketController.getTicketById);
router.post('/tickets/:id/reply', authenticate, requireExistingHost({allowAdmin:true}), supportTicketController.replyToTicket);
router.patch(
    '/tickets/:id/status',
    authenticate,
    requireAdmin,
    supportTicketController.updateTicketStatus,
);
router.patch(
    '/tickets/:id',
    authenticate,
    requireAdmin,
    supportTicketController.updateTicket,
);
router.delete(
    '/tickets/:id',
    authenticate,
    requireAdmin,
    supportTicketController.deleteTicket,
);

module.exports = router;

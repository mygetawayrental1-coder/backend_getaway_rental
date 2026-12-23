const express = require('express');
const router = express.Router();
const {requireExistingHost}=require('../services/ownerHistory.service');
const bookingController = require('../controllers/booking.controller');
const { authenticate, optionalAuth } = require('../middleware/auth');
const { requireRole, ROLES } = require('../middleware/roles');

router.post('/check-availability', optionalAuth, bookingController.checkAvailability);
router.post('/create', optionalAuth, bookingController.createBooking);

// No admin bookings endpoint: dead admin Bookings screen removed (Problem 8).
router.get('/owner/orders', authenticate, requireExistingHost({allowAdmin:true}), bookingController.getOwnerBookings);
router.get('/my', authenticate, bookingController.getGuestBookings);

router.patch('/:id/confirm', authenticate, requireRole(ROLES.OWNER, ROLES.ADMIN), bookingController.confirmBooking);
router.patch('/:id/ongoing', authenticate, requireExistingHost({allowAdmin:true}), bookingController.markOngoing);
router.patch('/:id/complete', authenticate, requireExistingHost({allowAdmin:true}), bookingController.completeBooking);
router.patch('/:id/cancel', authenticate, bookingController.cancelBooking);
router.patch('/:id/notes', authenticate, requireExistingHost({allowAdmin:true}), bookingController.updateOwnerNotes);

router.get('/:id', authenticate, bookingController.getBookingById);

module.exports = router;

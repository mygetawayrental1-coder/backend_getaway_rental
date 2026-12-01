const express = require('express');
const router = express.Router();
const {requireExistingHost}=require('../services/ownerHistory.service');
const guestRequestController = require('../controllers/guestRequest.controller');
const { authenticate } = require('../middleware/auth');
const { requireRole, ROLES } = require('../middleware/roles');

// PUBLIC route - guests can submit requests without auth
router.post('/', (req,res,next)=>req.headers.authorization?authenticate(req,res,next):next(), guestRequestController.createGuestRequest);
router.get('/guest/my', authenticate, guestRequestController.getMyGuestRequests);

// OWNER-only — guest booking requests for property hosts with a plan.
router.get('/my', authenticate, requireExistingHost(), guestRequestController.getOwnerGuestRequests);
router.get('/:id', authenticate, requireExistingHost(), guestRequestController.getGuestRequestById);
router.patch('/:id/status', authenticate, requireExistingHost(), (req,res,next)=>req.user.role==='END_USER'&&req.body.status!=='REJECTED'?res.status(403).json({success:false,message:'Renew hosting before accepting a new stay.'}):next(), guestRequestController.updateGuestRequestStatus);
router.delete('/:id', authenticate, requireRole(ROLES.OWNER), guestRequestController.deleteGuestRequest);

module.exports = router;

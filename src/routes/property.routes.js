const express = require('express');
const router = express.Router();
const {requireExistingHost}=require('../services/ownerHistory.service');
const propertyController = require('../controllers/property.controller');
const { authenticate, optionalAuth } = require('../middleware/auth');
const { uploadPropertyImages, handleUploadError } = require('../middleware/upload');
const { requireRole, isAdminOrOwner, ROLES } = require('../middleware/roles');

// ——— Static paths first (never use /:id before these) ———

// Public
router.get('/fetch-all', optionalAuth, propertyController.getAllProperties);
router.get('/location-suggestions', propertyController.getLocationSuggestions);
router.all('/fetch-property-by-location', propertyController.getPropertiesByLocation);

// Owner dashboard — OWNER only (plan purchase upgrades END_USER → OWNER)
router.post('/publication-selection',authenticate,requireRole(ROLES.OWNER),propertyController.selectListings);
router.get('/mine', authenticate, requireExistingHost({allowAdmin:true}), propertyController.getMyProperties);
router.post('/create-property', authenticate, requireRole(ROLES.OWNER, ROLES.ADMIN), uploadPropertyImages, handleUploadError, propertyController.createProperty);
router.post('/fetch-property-by-email', authenticate, requireRole(ROLES.OWNER, ROLES.ADMIN), propertyController.getPropertiesByEmail);
router.get('/fetch-property-by-email/:email', authenticate, requireRole(ROLES.OWNER, ROLES.ADMIN), propertyController.getPropertiesByEmail);

// ——— Parameterized routes ———
router.patch('/:id/publication',authenticate,requireRole(ROLES.OWNER),propertyController.setPublication);
router.patch('/:id/toggle-featured', authenticate, requireRole(ROLES.ADMIN), propertyController.toggleFeatured);
router.get('/:id/availability', propertyController.getAvailability);
router.get('/:id', optionalAuth, propertyController.getPropertyById);
router.put('/:id', authenticate, requireRole(ROLES.OWNER, ROLES.ADMIN), uploadPropertyImages, handleUploadError, propertyController.updateProperty);
router.post('/:id/availability', authenticate, requireRole(ROLES.OWNER, ROLES.ADMIN), propertyController.setAvailability);
router.delete('/:id/availability', authenticate, requireRole(ROLES.OWNER, ROLES.ADMIN), propertyController.clearAvailability);
router.delete('/:id', authenticate, isAdminOrOwner, propertyController.deleteProperty);

module.exports = router;

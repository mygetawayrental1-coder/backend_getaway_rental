const express = require('express');
const router = express.Router();
const ctrl = require('../../controllers/web/locations.web.controller');
const { authenticate } = require('../../middleware/auth');
const { isAdmin } = require('../../middleware/roles');

router.get('/admin/all', authenticate, isAdmin, ctrl.listAllAdmin);
router.post('/', authenticate, isAdmin, ctrl.createLocation);
router.put('/:slug', authenticate, isAdmin, ctrl.updateLocation);
router.delete('/:slug', authenticate, isAdmin, ctrl.deleteLocation);
router.get('/counties', ctrl.listCounties);
router.get('/counties/:geoid/properties', ctrl.getCountyProperties);
router.put('/counties/:geoid/cities', authenticate, isAdmin, ctrl.setCountyCities);
router.get('/', ctrl.listLocations);
router.get('/:slug/properties', ctrl.getLocationProperties);
router.get('/:slug', ctrl.getBySlug);

module.exports = router;


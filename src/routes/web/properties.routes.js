const express = require('express');
const router = express.Router();
const ctrl = require('../../controllers/web/properties.web.controller');

router.get('/featured', ctrl.getFeatured);
router.get('/slug/:slug', ctrl.getBySlug);
router.get('/', ctrl.searchProperties);
router.get('/:id/reviews', ctrl.getReviews);
// No public review submission: reviews come only from the verified-stay
// one-time email link (POST /reviews/verified). Public GET shows
// owner-visible reviews only.
router.get('/:id/bookings', ctrl.getPropertyBookings);

module.exports = router;

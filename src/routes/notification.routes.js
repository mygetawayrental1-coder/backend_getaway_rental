const express = require('express');
const router = express.Router();
const notificationController = require('../controllers/notification.controller');
const { authenticate } = require('../middleware/auth');
const { requireRole } = require('../middleware/roles');

router.post('/broadcast', authenticate, requireRole('ADMIN'), notificationController.broadcastNotification);
router.get('/', authenticate, requireRole('ADMIN', 'OWNER'), notificationController.getNotifications);
router.get('/unread-count', authenticate, requireRole('ADMIN', 'OWNER'), notificationController.getUnreadCount);
router.patch('/read-all', authenticate, requireRole('ADMIN', 'OWNER'), notificationController.markAllRead);
router.patch('/:id/read', authenticate, requireRole('ADMIN', 'OWNER'), notificationController.markRead);

module.exports = router;

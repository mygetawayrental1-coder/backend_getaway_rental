const express = require('express');
const router = express.Router();
// Authentication rate budget is applied once in app.js.

const authController = require('../controllers/auth.controller');
const { authenticate } = require('../middleware/auth');
const {uploadProfileImage,handleUploadError}=require('../middleware/upload');

router.post('/sync', authenticate, authController.syncMe);
router.get('/me', authenticate, authController.getMe);
router.put('/edit-profile', authenticate, uploadProfileImage,handleUploadError, authController.editProfile);

module.exports = router;

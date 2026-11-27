const express = require('express');
const router = express.Router();
const NotificationController = require('../Controller/Notification.controller');

router.get('/', NotificationController.getNotifications);
router.put('/:id/read', NotificationController.markAsRead);
router.put('/:id/dismiss', NotificationController.dismiss);

module.exports = router;

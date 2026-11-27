const express = require('express');
const router = express.Router();
const AnalyticsController = require('../Controller/Analytics.controller');

router.get('/', AnalyticsController.getAnalytics);

module.exports = router;

const express = require('express');
const router = express.Router();
const TargetController = require('../Controller/Target.controller');

router.get('/', TargetController.getDailyTarget);
router.put('/', TargetController.upsertDailyTarget);

module.exports = router;

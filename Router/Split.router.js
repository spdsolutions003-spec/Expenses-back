const express = require('express');
const router = express.Router();
const SplitController = require('../Controller/Split.controller');

router.get('/', SplitController.getSplitBills);
router.post('/', SplitController.createSplitBill);
router.post('/pay', SplitController.updateParticipantPayment);

module.exports = router;

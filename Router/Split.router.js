const express = require('express');
const router = express.Router();
const SplitController = require('../Controller/Split.controller');

router.get('/', SplitController.getSplitBills);
router.post('/', SplitController.createSplitBill);
router.post('/pay', SplitController.updateParticipantPayment);
router.post('/pay-my-share', SplitController.payMyShare);
router.post('/settle-friend', SplitController.settleFriendBalance);

module.exports = router;

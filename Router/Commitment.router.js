const express = require('express');
const router = express.Router();
const CommitmentController = require('../Controller/Commitment.controller');

router.get('/', CommitmentController.getCommitments);
router.post('/', CommitmentController.createCommitment);
router.post('/:id/pay', CommitmentController.payInstallment);
router.delete('/:id', CommitmentController.deleteCommitment);

module.exports = router;

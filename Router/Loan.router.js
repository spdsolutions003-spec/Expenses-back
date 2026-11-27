const express = require('express');
const router = express.Router();
const LoanController = require('../Controller/Loan.controller');

router.get('/', LoanController.getLoans);
router.post('/', LoanController.createLoan);
router.post('/repay', LoanController.recordRepayment);

module.exports = router;

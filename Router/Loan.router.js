const express = require('express');
const router = express.Router();
const LoanController = require('../Controller/Loan.controller');

router.get('/', LoanController.getLoans);
router.post('/', LoanController.createLoan);
router.post('/repay', LoanController.recordRepayment);
router.delete('/repayments/:repaymentId', LoanController.deleteRepayment);
router.post('/sync', LoanController.syncLoansWithBank);
router.put('/:id', LoanController.updateLoan);
router.delete('/:id', LoanController.deleteLoan);

module.exports = router;

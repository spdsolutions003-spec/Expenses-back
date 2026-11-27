const express = require('express');
const router = express.Router();
const TransactionController = require('../Controller/Transaction.controller');

router.get('/categories', TransactionController.getCategories);
router.get('/', TransactionController.getTransactions);
router.post('/income', TransactionController.addIncome);
router.post('/expense', TransactionController.addExpense);
router.post('/transfer', TransactionController.transfer);
router.post('/cleanup-duplicates', TransactionController.cleanupDuplicates);
router.delete('/:id', TransactionController.deleteTransaction);

module.exports = router;

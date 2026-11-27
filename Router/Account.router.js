const express = require('express');
const router = express.Router();
const AccountController = require('../Controller/Account.controller');

router.get('/', AccountController.getAccounts);
router.post('/', AccountController.createAccount);
router.put('/:id', AccountController.updateAccount);
router.delete('/:id', AccountController.deleteAccount);
router.post('/setup', AccountController.setupInitialAccounts);

module.exports = router;

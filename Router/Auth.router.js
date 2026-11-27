const express = require('express');
const router = express.Router();
const AuthController = require('../Controller/Auth.controller');

router.get('/verify', AuthController.verifyUser);
router.post('/login', AuthController.login);
router.post('/register', AuthController.register);
router.get('/users', AuthController.listUsers);

module.exports = router;

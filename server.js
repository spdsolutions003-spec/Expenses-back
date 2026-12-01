const express = require('express');
const cors = require('cors');
require('dotenv').config();

const app = express();

// Middlewares
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Health Check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'Expense Calculator API', time: new Date().toISOString() });
});

// Expense Calculator Routes
app.use('/api/auth', require('./Router/Auth.router'));
app.use('/api/accounts', require('./Router/Account.router'));
app.use('/api/transactions', require('./Router/Transaction.router'));
app.use('/api/loans', require('./Router/Loan.router'));
app.use('/api/split', require('./Router/Split.router'));
app.use('/api/commitments', require('./Router/Commitment.router'));
app.use('/api/notifications', require('./Router/Notification.router'));
app.use('/api/analytics', require('./Router/Analytics.router'));
app.use('/api/target', require('./Router/Target.router'));

// Global error handler
app.use((err, req, res, next) => {
  console.error('🔥 Server Error:', err.stack || err);
  res.status(500).json({
    success: false,
    error: err.message || 'Internal Server Error',
  });
});

const PORT = process.env.PORT || 5000;
if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Expense Calculator backend running on http://localhost:${PORT}`);
  });
}

module.exports = app;

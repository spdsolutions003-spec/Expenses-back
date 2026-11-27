const db = require('../db');

// Get all loans / money sent for help
exports.getLoans = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  try {
    const result = await db.query(
      `SELECT l.*,
              a.account_name, a.currency,
              (l.original_amount - l.amount_repaid) AS remaining_amount,
              CASE 
                WHEN l.due_date < CURRENT_DATE AND l.status != 'settled' THEN true 
                ELSE false 
              END AS is_overdue
       FROM public.loans_helped l
       LEFT JOIN public.accounts a ON l.account_id = a.id
       WHERE l.user_id = $1
       ORDER BY 
         CASE WHEN l.status != 'settled' THEN 0 ELSE 1 END,
         l.due_date ASC NULLS LAST,
         l.id DESC`,
      [userId]
    );

    // Summary metrics
    let totalLent = 0;
    let totalRecovered = 0;
    let totalPending = 0;

    result.rows.forEach((loan) => {
      if (loan.direction === 'lent') {
        totalLent += parseFloat(loan.original_amount) || 0;
        totalRecovered += parseFloat(loan.amount_repaid) || 0;
        if (loan.status !== 'settled') {
          totalPending += parseFloat(loan.remaining_amount) || 0;
        }
      }
    });

    res.status(200).json({
      success: true,
      summary: {
        totalLent,
        totalRecovered,
        totalPending,
        activeCount: result.rows.filter((l) => l.status !== 'settled').length,
      },
      loans: result.rows,
    });
  } catch (error) {
    console.error('Get loans error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// Create a new loan (Money sent for help)
exports.createLoan = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { account_id, person_name, person_phone, direction = 'lent', amount, due_date, reason_notes, notify_enabled = true } = req.body;

  if (!userId || !account_id || !person_name || !amount) {
    return res.status(400).json({ success: false, error: 'User ID, Wallet Account, Person Name, and Amount are required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const numAmount = parseFloat(amount);
    if (numAmount <= 0) throw new Error('Amount must be positive');

    // 1. Insert loan record
    const loanRes = await client.query(
      `INSERT INTO public.loans_helped 
       (user_id, account_id, person_name, person_phone, direction, original_amount, amount_repaid, due_date, status, reason_notes, notify_enabled)
       VALUES ($1, $2, $3, $4, $5, $6, 0.00, $7, 'pending', $8, $9)
       RETURNING *`,
      [userId, account_id, person_name.trim(), person_phone || null, direction, numAmount, due_date || null, reason_notes || null, notify_enabled]
    );

    const newLoan = loanRes.rows[0];

    // 2. If 'lent', debit the selected account and record transaction
    if (direction === 'lent') {
      await client.query(
        `UPDATE public.accounts SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
        [numAmount, account_id, userId]
      );

      await client.query(
        `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
         VALUES ($1, $2, 'expense', $3, CURRENT_DATE, $4, $5, 'Helping Hand, Loan')`,
        [userId, account_id, numAmount, `Sent for help to ${person_name}`, reason_notes || 'Money lent for emergency support']
      );
    }

    // 3. Create reminder notification if notify_enabled and due_date exists
    if (notify_enabled && due_date) {
      await client.query(
        `INSERT INTO public.reminders_notifications (user_id, title, message, type, reference_type, reference_id, reminder_date)
         VALUES ($1, $2, $3, 'loan_reminder', 'loan', $4, $5)`,
        [
          userId,
          `Repayment Due: ${person_name}`,
          `${person_name} owes ₹${numAmount.toLocaleString('en-IN')} for emergency help. Due on ${due_date}.`,
          newLoan.id,
          due_date,
        ]
      );
    }

    await client.query('COMMIT');
    res.status(201).json({ success: true, message: 'Help/Loan recorded successfully', loan: newLoan });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Create loan error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

// Record a repayment (receiving money back)
exports.recordRepayment = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { loan_id, account_id, amount, payment_date, notes } = req.body;

  if (!userId || !loan_id || !account_id || !amount) {
    return res.status(400).json({ success: false, error: 'User ID, Loan ID, Receiving Wallet, and Amount are required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const numAmount = parseFloat(amount);
    if (numAmount <= 0) throw new Error('Repayment amount must be positive');

    // Fetch loan
    const loanRes = await client.query(
      `SELECT * FROM public.loans_helped WHERE id = $1 AND user_id = $2`,
      [loan_id, userId]
    );

    if (loanRes.rows.length === 0) {
      throw new Error('Loan record not found');
    }

    const loan = loanRes.rows[0];
    const newRepaid = parseFloat(loan.amount_repaid) + numAmount;
    const original = parseFloat(loan.original_amount);
    const newStatus = newRepaid >= original ? 'settled' : 'partial';

    // 1. Log repayment
    await client.query(
      `INSERT INTO public.loan_repayments (loan_id, account_id, amount, payment_date, notes)
       VALUES ($1, $2, $3, COALESCE($4, CURRENT_DATE), $5)`,
      [loan_id, account_id, numAmount, payment_date || null, notes || 'Received back via helping hand repayment']
    );

    // 2. Update loan status & amount_repaid
    await client.query(
      `UPDATE public.loans_helped
       SET amount_repaid = $1, status = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [newRepaid, newStatus, loan_id]
    );

    // 3. Credit the receiving wallet
    await client.query(
      `UPDATE public.accounts SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
      [numAmount, account_id, userId]
    );

    // 4. Record as income transaction
    await client.query(
      `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
       VALUES ($1, $2, 'income', $3, COALESCE($4, CURRENT_DATE), $5, $6, 'Loan Repayment, Helping Hand')`,
      [userId, account_id, numAmount, payment_date || null, `Loan Repaid by ${loan.person_name}`, notes || 'Received back lent money']
    );

    await client.query('COMMIT');
    res.status(200).json({
      success: true,
      message: newStatus === 'settled' ? 'Loan fully settled!' : 'Partial repayment recorded',
      remaining: Math.max(0, original - newRepaid),
      status: newStatus,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Record repayment error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

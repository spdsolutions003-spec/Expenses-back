const db = require('../db');
const { encrypt, decrypt, encryptNumber, decryptNumber, decryptRow, decryptRows } = require('../utils/crypto');
const { adjustAccountBalance } = require('../utils/accountHelper');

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

    let totalBorrowed = 0;
    let totalBorrowRepaid = 0;
    let totalBorrowPending = 0;

    const loans = result.rows.map((row) => {
      const orig = decryptNumber(row.original_amount, 0);
      const repaid = decryptNumber(row.amount_repaid, 0);
      const remaining = Math.max(0, orig - repaid);

      if (row.direction === 'lent') {
        totalLent += orig;
        totalRecovered += repaid;
        if (row.status !== 'settled') {
          totalPending += remaining;
        }
      } else if (row.direction === 'borrowed') {
        totalBorrowed += orig;
        totalBorrowRepaid += repaid;
        if (row.status !== 'settled') {
          totalBorrowPending += remaining;
        }
      }

      return {
        ...row,
        original_amount: orig,
        amount_repaid: repaid,
        remaining_amount: remaining,
        person_name: decrypt(row.person_name),
        person_phone: decrypt(row.person_phone),
        reason_notes: decrypt(row.reason_notes),
        account_name: decrypt(row.account_name),
      };
    });

    res.status(200).json({
      success: true,
      summary: {
        totalLent: Math.round(totalLent * 100) / 100,
        totalRecovered: Math.round(totalRecovered * 100) / 100,
        totalPending: Math.round(totalPending * 100) / 100,
        totalBorrowed: Math.round(totalBorrowed * 100) / 100,
        totalBorrowRepaid: Math.round(totalBorrowRepaid * 100) / 100,
        totalBorrowPending: Math.round(totalBorrowPending * 100) / 100,
        activeCount: loans.filter((l) => l.status !== 'settled').length,
      },
      loans,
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

    const encPersonName = encrypt(person_name.trim());
    const encPhone = encrypt(person_phone || null);
    const encReason = encrypt(reason_notes || null);
    const encOriginal = encryptNumber(numAmount);
    const encRepaid = encryptNumber(0);

    // 1. Insert loan record with encrypted fields
    const loanRes = await client.query(
      `INSERT INTO public.loans_helped 
       (user_id, account_id, person_name, person_phone, direction, original_amount, amount_repaid, due_date, status, reason_notes, notify_enabled)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $10)
       RETURNING *`,
      [userId, account_id, encPersonName, encPhone, direction, encOriginal, encRepaid, due_date || null, encReason, notify_enabled]
    );

    const newLoan = loanRes.rows[0];

    // 2. Adjust account balance atomically and record financial transaction based on direction
    if (direction === 'lent') {
      await adjustAccountBalance(client, account_id, -numAmount, userId);

      const encTxNotes = encrypt(reason_notes || 'Money lent for emergency support');
      const encTxTitle = encrypt(`Sent for help to ${person_name.trim()}`);
      await client.query(
        `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
         VALUES ($1, $2, 'expense', $3, CURRENT_DATE, $4, $5, 'Helping Hand, Loan Lent')`,
        [userId, account_id, encOriginal, encTxTitle, encTxNotes]
      );
    } else if (direction === 'borrowed') {
      await adjustAccountBalance(client, account_id, numAmount, userId);

      const encTxNotes = encrypt(reason_notes || 'Money borrowed for support');
      const encTxTitle = encrypt(`Borrowed from ${person_name.trim()}`);
      await client.query(
        `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
         VALUES ($1, $2, 'income', $3, CURRENT_DATE, $4, $5, 'Helping Hand, Loan Borrowed')`,
        [userId, account_id, encOriginal, encTxTitle, encTxNotes]
      );
    }

    // 3. Create reminder notification if notify_enabled and due_date exists
    if (notify_enabled && due_date) {
      const notifTitle = direction === 'lent' ? `Repayment Due: ${person_name}` : `Return Money Due: ${person_name}`;
      const notifMsg = direction === 'lent'
        ? `${person_name} owes ₹${numAmount.toLocaleString('en-IN')} for emergency help. Due on ${due_date}.`
        : `You need to return ₹${numAmount.toLocaleString('en-IN')} to ${person_name}. Due on ${due_date}.`;

      await client.query(
        `INSERT INTO public.reminders_notifications (user_id, title, message, type, reference_type, reference_id, reminder_date)
         VALUES ($1, $2, $3, 'loan_reminder', 'loan', $4, $5)`,
        [userId, notifTitle, notifMsg, newLoan.id, due_date]
      );
    }

    await client.query('COMMIT');
    const decryptedNewLoan = {
      ...newLoan,
      original_amount: numAmount,
      amount_repaid: 0,
      person_name: person_name.trim(),
      person_phone: person_phone,
      reason_notes: reason_notes,
    };
    res.status(201).json({ success: true, message: 'Help/Loan recorded successfully', loan: decryptedNewLoan });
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
      `SELECT * FROM public.loans_helped WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [loan_id, userId]
    );

    if (loanRes.rows.length === 0) {
      throw new Error('Loan record not found');
    }

    const loan = loanRes.rows[0];
    const currentRepaid = decryptNumber(loan.amount_repaid, 0);
    const original = decryptNumber(loan.original_amount, 0);
    const newRepaid = currentRepaid + numAmount;
    const newStatus = newRepaid >= original ? 'settled' : 'partial';
    const encNewRepaid = encryptNumber(newRepaid);
    const personName = decrypt(loan.person_name);

    // 1. Log repayment
    const encRepayNotes = encrypt(notes || 'Received back via helping hand repayment');
    const encRepayAmount = encryptNumber(numAmount);
    await client.query(
      `INSERT INTO public.loan_repayments (loan_id, account_id, amount, payment_date, notes)
       VALUES ($1, $2, $3, COALESCE($4, CURRENT_DATE), $5)`,
      [loan_id, account_id, encRepayAmount, payment_date || null, encRepayNotes]
    );

    // 2. Update loan status & amount_repaid
    await client.query(
      `UPDATE public.loans_helped
       SET amount_repaid = $1, status = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [encNewRepaid, newStatus, loan_id]
    );

    // 3. Update account balance atomically:
    // If borrowed: user returns borrowed money -> debit account
    // If lent: user receives money back -> credit account
    if (loan.direction === 'borrowed') {
      await adjustAccountBalance(client, account_id, -numAmount, userId);

      const encTxTitle = encrypt(`Repaid borrowed money to ${personName}`);
      const encTxNotes = encrypt(notes || 'Returned borrowed money');
      await client.query(
        `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
         VALUES ($1, $2, 'expense', $3, COALESCE($4, CURRENT_DATE), $5, $6, 'Loan Repayment, Helping Hand')`,
        [userId, account_id, encRepayAmount, payment_date || null, encTxTitle, encTxNotes]
      );
    } else {
      await adjustAccountBalance(client, account_id, numAmount, userId);

      const encTxTitle = encrypt(`Loan Repaid by ${personName}`);
      const encTxNotes = encrypt(notes || 'Received back lent money');
      await client.query(
        `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
         VALUES ($1, $2, 'income', $3, COALESCE($4, CURRENT_DATE), $5, $6, 'Loan Repayment, Helping Hand')`,
        [userId, account_id, encRepayAmount, payment_date || null, encTxTitle, encTxNotes]
      );
    }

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

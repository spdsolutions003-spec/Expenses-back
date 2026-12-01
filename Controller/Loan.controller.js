const db = require('../db');
const { encrypt, decrypt, encryptNumber, decryptNumber, decryptRow, decryptRows } = require('../utils/crypto');
const { adjustAccountBalance, reconcileAccountBalances } = require('../utils/accountHelper');
const { resolveLoanCategoryId } = require('../utils/categoryHelper');

let loanColsEnsured = false;
async function ensureLoanColumns() {
  if (loanColsEnsured) return;
  try {
    await db.query(`
      ALTER TABLE public.loans_helped
      ADD COLUMN IF NOT EXISTS category_id INTEGER REFERENCES public.categories(id) ON DELETE SET NULL;
    `);
    loanColsEnsured = true;
  } catch (err) {
    console.warn('Ensure loan columns notice:', err.message);
  }
}

// Get all loans / safekeeping / money sent for help
exports.getLoans = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  await ensureLoanColumns();

  try {
    const result = await db.query(
      `SELECT l.*,
              a.account_name, a.currency,
              cat.name AS category_name, cat.color_hex AS category_color,
              CASE 
                WHEN l.due_date < CURRENT_DATE AND l.status != 'settled' THEN true 
                ELSE false 
              END AS is_overdue
       FROM public.loans_helped l
       LEFT JOIN public.accounts a ON l.account_id = a.id
       LEFT JOIN public.categories cat ON l.category_id = cat.id
       WHERE l.user_id = $1
       ORDER BY 
         CASE WHEN l.status != 'settled' THEN 0 ELSE 1 END,
         l.due_date ASC NULLS LAST,
         l.id DESC`,
      [userId]
    );

    // Fetch repayment / return checklist history for all returned loans
    const loanIds = result.rows.map((r) => r.id);
    const repaymentsByLoan = {};
    if (loanIds.length > 0) {
      const repRes = await db.query(
        `SELECT lr.*, a.account_name
         FROM public.loan_repayments lr
         LEFT JOIN public.accounts a ON lr.account_id = a.id
         WHERE lr.loan_id = ANY($1::int[])
         ORDER BY lr.payment_date DESC, lr.id DESC`,
        [loanIds]
      );
      for (const rep of repRes.rows) {
        if (!repaymentsByLoan[rep.loan_id]) repaymentsByLoan[rep.loan_id] = [];
        repaymentsByLoan[rep.loan_id].push({
          ...rep,
          amount: decryptNumber(rep.amount, 0),
          notes: decrypt(rep.notes),
          account_name: decrypt(rep.account_name),
        });
      }
    }

    // Summary metrics
    let totalLent = 0;
    let totalRecovered = 0;
    let totalPending = 0;

    let totalBorrowed = 0;
    let totalBorrowRepaid = 0;
    let totalBorrowPending = 0;

    let totalSafekeeping = 0;
    let totalSafekeepingReturned = 0;
    let totalSafekeepingPending = 0;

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
      } else if (row.direction === 'safekeeping') {
        totalSafekeeping += orig;
        totalSafekeepingReturned += repaid;
        if (row.status !== 'settled') {
          totalSafekeepingPending += remaining;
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
        repayments: repaymentsByLoan[row.id] || [],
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
        totalSafekeeping: Math.round(totalSafekeeping * 100) / 100,
        totalSafekeepingReturned: Math.round(totalSafekeepingReturned * 100) / 100,
        totalSafekeepingPending: Math.round(totalSafekeepingPending * 100) / 100,
        activeCount: loans.filter((l) => l.status !== 'settled').length,
      },
      loans,
    });
  } catch (error) {
    console.error('Get loans error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// Create a new loan, borrowed help, or friend safekeeping vault deposit
exports.createLoan = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { account_id, category_id, person_name, person_phone, direction = 'lent', amount, due_date, reason_notes, notify_enabled = true } = req.body;

  if (!userId || !account_id || !person_name || !amount) {
    return res.status(400).json({ success: false, error: 'User ID, Bank Account, Person Name, and Amount are required' });
  }

  await ensureLoanColumns();

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const numAmount = parseFloat(amount);
    if (numAmount <= 0) throw new Error('Amount must be positive');

    const resolvedCategoryId = await resolveLoanCategoryId(client, direction, 'create', category_id, userId);

    const encPersonName = encrypt(person_name.trim());
    const encPhone = encrypt(person_phone || null);
    const encReason = encrypt(reason_notes || null);
    const encOriginal = encryptNumber(numAmount);
    const encRepaid = encryptNumber(0);

    // 1. Insert loan record with encrypted fields
    const loanRes = await client.query(
      `INSERT INTO public.loans_helped 
       (user_id, account_id, category_id, person_name, person_phone, direction, original_amount, amount_repaid, due_date, status, reason_notes, notify_enabled)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10, $11)
       RETURNING *`,
      [userId, account_id, resolvedCategoryId, encPersonName, encPhone, direction, encOriginal, encRepaid, due_date || null, encReason, notify_enabled]
    );

    const newLoan = loanRes.rows[0];

    // 2. Adjust account balance atomically & record categorized financial bank transaction with unique LoanId tag
    const encTag = encrypt(
      direction === 'safekeeping'
        ? `Helping Hand, Safekeeping Vault, LoanId:${newLoan.id}`
        : direction === 'lent'
        ? `Helping Hand, Loan Lent, LoanId:${newLoan.id}`
        : `Helping Hand, Loan Borrowed, LoanId:${newLoan.id}`
    );

    if (direction === 'lent') {
      // User sent money to friend -> Debit Bank (-₹Amount)
      await adjustAccountBalance(client, account_id, -numAmount, userId);

      const encTxNotes = encrypt(reason_notes || 'Money lent for emergency support');
      const encTxTitle = encrypt(`Sent for help to ${person_name.trim()}`);
      await client.query(
        `INSERT INTO public.transactions (user_id, account_id, category_id, type, amount, transaction_date, title, notes, tags)
         VALUES ($1, $2, $3, 'expense', $4, CURRENT_DATE, $5, $6, $7)`,
        [userId, account_id, resolvedCategoryId, encOriginal, encTxTitle, encTxNotes, encTag]
      );
    } else if (direction === 'safekeeping') {
      // Friend sent money for safekeeping in vault -> Credit Bank (+₹Amount)
      await adjustAccountBalance(client, account_id, numAmount, userId);

      const encTxNotes = encrypt(reason_notes || `Safekeeping money held in safe vault for ${person_name.trim()}`);
      const encTxTitle = encrypt(`Safekeeping Deposit: From ${person_name.trim()}`);
      await client.query(
        `INSERT INTO public.transactions (user_id, account_id, category_id, type, amount, transaction_date, title, notes, tags)
         VALUES ($1, $2, $3, 'income', $4, CURRENT_DATE, $5, $6, $7)`,
        [userId, account_id, resolvedCategoryId, encOriginal, encTxTitle, encTxNotes, encTag]
      );
    } else if (direction === 'borrowed') {
      // User borrowed money from friend -> Credit Bank (+₹Amount)
      await adjustAccountBalance(client, account_id, numAmount, userId);

      const encTxNotes = encrypt(reason_notes || 'Money borrowed for emergency support');
      const encTxTitle = encrypt(`Borrowed from ${person_name.trim()}`);
      await client.query(
        `INSERT INTO public.transactions (user_id, account_id, category_id, type, amount, transaction_date, title, notes, tags)
         VALUES ($1, $2, $3, 'income', $4, CURRENT_DATE, $5, $6, $7)`,
        [userId, account_id, resolvedCategoryId, encOriginal, encTxTitle, encTxNotes, encTag]
      );
    }

    // 3. Create reminder notification if notify_enabled and due_date exists
    if (notify_enabled && due_date) {
      let notifTitle = '';
      let notifMsg = '';

      if (direction === 'lent') {
        notifTitle = `Repayment Due: ${person_name}`;
        notifMsg = `${person_name} owes ₹${numAmount.toLocaleString('en-IN')} for emergency help. Due on ${due_date}.`;
      } else if (direction === 'safekeeping') {
        notifTitle = `Return Safekeeping: ${person_name}`;
        notifMsg = `Reminder to return ₹${numAmount.toLocaleString('en-IN')} held in safekeeping for ${person_name}. Due on ${due_date}.`;
      } else {
        notifTitle = `Return Money Due: ${person_name}`;
        notifMsg = `You need to return ₹${numAmount.toLocaleString('en-IN')} to ${person_name}. Due on ${due_date}.`;
      }

      await client.query(
        `INSERT INTO public.reminders_notifications (user_id, title, message, type, reference_type, reference_id, reminder_date)
         VALUES ($1, $2, $3, 'loan_reminder', 'loan', $4, $5)`,
        [userId, notifTitle, notifMsg, newLoan.id, due_date]
      );
    }

    // Reconcile and auto-heal bank balances with clean ledger
    await reconcileAccountBalances(client, userId);

    await client.query('COMMIT');
    const decryptedNewLoan = {
      ...newLoan,
      original_amount: numAmount,
      amount_repaid: 0,
      remaining_amount: numAmount,
      person_name: person_name.trim(),
      person_phone: person_phone,
      reason_notes: reason_notes,
    };
    res.status(201).json({ success: true, message: 'Help record created and bank account synchronized successfully!', loan: decryptedNewLoan });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Create loan error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

// Record a repayment (receiving money back or returning safekeeping / borrowed money)
exports.recordRepayment = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { loan_id, account_id, category_id, amount, payment_date, notes } = req.body;

  if (!userId || !loan_id || !account_id || !amount) {
    return res.status(400).json({ success: false, error: 'User ID, Loan ID, Bank Account, and Amount are required' });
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
    const resolvedCategoryId = await resolveLoanCategoryId(client, loan.direction, 'repay', category_id, userId);

    // 1. Log repayment & get ID for checklist tracking
    const encRepayNotes = encrypt(notes || 'Helping hand repayment / return');
    const encRepayAmount = encryptNumber(numAmount);
    const repInsertRes = await client.query(
      `INSERT INTO public.loan_repayments (loan_id, account_id, amount, payment_date, notes)
       VALUES ($1, $2, $3, COALESCE($4, CURRENT_DATE), $5)
       RETURNING id`,
      [loan_id, account_id, encRepayAmount, payment_date || null, encRepayNotes]
    );
    const repaymentId = repInsertRes.rows[0].id;

    // 2. Update loan status & amount_repaid
    await client.query(
      `UPDATE public.loans_helped
       SET amount_repaid = $1, status = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [encNewRepaid, newStatus, loan_id]
    );

    // 3. Update account balance atomically & record categorized transaction:
    // If borrowed or safekeeping: user returns money -> DEBIT account (-₹Amount)
    // If lent: friend returns money to user -> CREDIT account (+₹Amount)
    if (loan.direction === 'borrowed' || loan.direction === 'safekeeping') {
      await adjustAccountBalance(client, account_id, -numAmount, userId);

      const isSafekeeping = loan.direction === 'safekeeping';
      const encTxTitle = encrypt(
        isSafekeeping
          ? `Returned Safekeeping Money to ${personName}`
          : `Repaid borrowed money to ${personName}`
      );
      const encTxNotes = encrypt(
        notes || (isSafekeeping ? 'Returned safekeeping vault funds' : 'Returned borrowed money')
      );
      const encTag = encrypt(
        isSafekeeping
          ? `Safekeeping Return, Helping Hand, LoanId:${loan_id}, RepayId:${repaymentId}`
          : `Loan Repayment, Helping Hand, LoanId:${loan_id}, RepayId:${repaymentId}`
      );

      await client.query(
        `INSERT INTO public.transactions (user_id, account_id, category_id, type, amount, transaction_date, title, notes, tags)
         VALUES ($1, $2, $3, 'expense', $4, COALESCE($5, CURRENT_DATE), $6, $7, $8)`,
        [userId, account_id, resolvedCategoryId, encRepayAmount, payment_date || null, encTxTitle, encTxNotes, encTag]
      );
    } else {
      await adjustAccountBalance(client, account_id, numAmount, userId);

      const encTxTitle = encrypt(`Loan Repaid by ${personName}`);
      const encTxNotes = encrypt(notes || 'Received back lent money');
      const encTag = encrypt(`Loan Repayment, Helping Hand, LoanId:${loan_id}, RepayId:${repaymentId}`);
      await client.query(
        `INSERT INTO public.transactions (user_id, account_id, category_id, type, amount, transaction_date, title, notes, tags)
         VALUES ($1, $2, $3, 'income', $4, COALESCE($5, CURRENT_DATE), $6, $7, $8)`,
        [userId, account_id, resolvedCategoryId, encRepayAmount, payment_date || null, encTxTitle, encTxNotes, encTag]
      );
    }

    // Keep bank balances synchronized with the clean transaction ledger
    await reconcileAccountBalances(client, userId);

    await client.query('COMMIT');
    res.status(200).json({
      success: true,
      message: newStatus === 'settled' ? 'Record fully settled!' : 'Partial repayment recorded',
      remaining: Math.max(0, original - newRepaid),
      status: newStatus,
      repaymentId,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Record repayment error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

// Reconcile and synchronize all existing loans with bank accounts and transactions
exports.syncLoansWithBank = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    // Fetch all user loans
    const loanRes = await client.query(
      `SELECT * FROM public.loans_helped WHERE user_id = $1`,
      [userId]
    );

    // Fetch all user transactions to check in memory with AES decryption
    const txRes = await client.query(
      `SELECT id, account_id, category_id, type, amount, title, tags FROM public.transactions WHERE user_id = $1`,
      [userId]
    );

    const decryptedTxs = txRes.rows.map((t) => ({
      id: t.id,
      account_id: t.account_id,
      category_id: t.category_id,
      type: t.type,
      amount: decryptNumber(t.amount, 0),
      title: (decrypt(t.title) || '').toLowerCase(),
      tags: (decrypt(t.tags) || '').toLowerCase(),
    }));

    let syncedCount = 0;

    for (const loan of loanRes.rows) {
      const orig = decryptNumber(loan.original_amount, 0);
      const personName = (decrypt(loan.person_name) || '').trim().toLowerCase();
      const isLent = loan.direction === 'lent';
      const isSafekeeping = loan.direction === 'safekeeping';
      const expectedType = isLent ? 'expense' : 'income';

      // Check if transaction already exists for this specific loan
      const existingTx = decryptedTxs.find(
        (t) =>
          t.account_id === loan.account_id &&
          t.type === expectedType &&
          (t.tags.includes(`loanid:${loan.id}`) ||
            (t.tags.includes('helping hand') && personName && t.title.includes(personName) && Math.abs(t.amount - orig) < 0.01))
      );

      if (existingTx && !existingTx.category_id) {
        const resolvedCatId = await resolveLoanCategoryId(client, loan.direction, 'create', loan.category_id, userId);
        if (resolvedCatId) {
          await client.query(`UPDATE public.transactions SET category_id = $1 WHERE id = $2 AND user_id = $3`, [resolvedCatId, existingTx.id, userId]);
        }
      }

      // If missing initial transaction, inject it with unique LoanId tag and category
      if (!existingTx && orig > 0) {
        const encOrig = encryptNumber(orig);
        const resolvedCatId = await resolveLoanCategoryId(client, loan.direction, 'create', loan.category_id, userId);

        if (isLent) {
          await adjustAccountBalance(client, loan.account_id, -orig, userId);
          const encTitle = encrypt(`Sent for help to ${decrypt(loan.person_name)}`);
          const encNotes = encrypt(`Money lent to ${decrypt(loan.person_name)}`);
          const encTag = encrypt(`Helping Hand, Loan Lent, LoanId:${loan.id}`);
          await client.query(
            `INSERT INTO public.transactions (user_id, account_id, category_id, type, amount, transaction_date, title, notes, tags)
             VALUES ($1, $2, $3, 'expense', $4, $5, $6, $7, $8)`,
            [userId, loan.account_id, resolvedCatId, encOrig, loan.created_at, encTitle, encNotes, encTag]
          );
        } else {
          await adjustAccountBalance(client, loan.account_id, orig, userId);
          const titleText = isSafekeeping
            ? `Safekeeping Deposit: From ${decrypt(loan.person_name)}`
            : `Borrowed from ${decrypt(loan.person_name)}`;
          const encTitle = encrypt(titleText);
          const encNotes = encrypt(isSafekeeping ? 'Safekeeping vault deposit' : 'Borrowed support');
          const encTag = encrypt(
            isSafekeeping
              ? `Helping Hand, Safekeeping Vault, LoanId:${loan.id}`
              : `Helping Hand, Loan Borrowed, LoanId:${loan.id}`
          );
          await client.query(
            `INSERT INTO public.transactions (user_id, account_id, category_id, type, amount, transaction_date, title, notes, tags)
             VALUES ($1, $2, $3, 'income', $4, $5, $6, $7, $8)`,
            [userId, loan.account_id, resolvedCatId, encOrig, loan.created_at, encTitle, encNotes, encTag]
          );
        }
        syncedCount++;
      }
    }

    // Always re-reconcile account balances directly against the clean ledger
    await reconcileAccountBalances(client, userId);

    await client.query('COMMIT');
    res.status(200).json({
      success: true,
      message: `Bank synchronization complete! Reconciled ${syncedCount} help records with your bank accounts.`,
      syncedCount,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Sync loans error:', err);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
};

// Delete a loan and reverse its bank impact safely (only the 1 transaction for this loan)
exports.deleteLoan = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;
  const { id } = req.params;

  if (!userId || !id) {
    return res.status(400).json({ success: false, error: 'User ID and Loan ID are required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const loanRes = await client.query(
      `SELECT * FROM public.loans_helped WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [id, userId]
    );

    if (loanRes.rows.length === 0) {
      throw new Error('Loan not found');
    }

    const loan = loanRes.rows[0];
    const personName = (decrypt(loan.person_name) || '').trim().toLowerCase();
    const orig = decryptNumber(loan.original_amount, 0);
    const expectedType = loan.direction === 'lent' ? 'expense' : 'income';

    // Look for transactions in public.transactions for this account
    const txRes = await client.query(
      `SELECT id, title, tags, type, amount FROM public.transactions WHERE user_id = $1 AND account_id = $2`,
      [userId, loan.account_id]
    );

    let matchedTxId = null;

    // 1. Try matching by unique LoanId tag first
    for (const t of txRes.rows) {
      const dTags = (decrypt(t.tags) || '').toLowerCase();
      if (dTags.includes(`loanid:${id}`)) {
        matchedTxId = t.id;
        break;
      }
    }

    // 2. Fallback: match EXACTLY ONE transaction by title, type, and amount
    if (!matchedTxId) {
      for (const t of txRes.rows) {
        const dTitle = (decrypt(t.title) || '').toLowerCase();
        const dTags = (decrypt(t.tags) || '').toLowerCase();
        const dAmt = decryptNumber(t.amount, 0);
        if (
          dTags.includes('helping hand') &&
          t.type === expectedType &&
          personName &&
          dTitle.includes(personName) &&
          Math.abs(dAmt - orig) < 0.01
        ) {
          matchedTxId = t.id;
          break; // Stop at first match! Never delete multiple transactions!
        }
      }
    }

    if (matchedTxId) {
      await client.query(
        `DELETE FROM public.transactions WHERE id = $1 AND user_id = $2`,
        [matchedTxId, userId]
      );
    }

    // Delete repayments
    await client.query(`DELETE FROM public.loan_repayments WHERE loan_id = $1`, [id]);

    // Delete loan
    await client.query(`DELETE FROM public.loans_helped WHERE id = $1 AND user_id = $2`, [id, userId]);

    // Reconcile account balances directly from the verified transaction ledger
    await reconcileAccountBalances(client, userId);

    await client.query('COMMIT');
    res.status(200).json({ success: true, message: 'Help record removed and bank account balances synchronized with transactions.' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Delete loan error:', err);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
};

// Update a loan / safekeeping record
exports.updateLoan = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { id } = req.params;
  const {
    person_name,
    person_phone,
    due_date,
    reason_notes,
    notify_enabled,
    amount,
    account_id,
  } = req.body;

  if (!userId || !id) {
    return res.status(400).json({ success: false, error: 'User ID and Loan ID are required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const loanRes = await client.query(
      `SELECT * FROM public.loans_helped WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [id, userId]
    );

    if (loanRes.rows.length === 0) {
      throw new Error('Loan record not found');
    }

    const loan = loanRes.rows[0];
    const oldOrig = decryptNumber(loan.original_amount, 0);
    const repaid = decryptNumber(loan.amount_repaid, 0);
    const oldAccountId = loan.account_id;

    let newOrig = oldOrig;
    if (amount !== undefined && amount !== null && !isNaN(parseFloat(amount))) {
      newOrig = parseFloat(amount);
    }
    const targetAccountId = account_id ? parseInt(account_id, 10) : oldAccountId;

    // Handle account change and amount delta balance adjustments
    if (targetAccountId && targetAccountId !== oldAccountId) {
      // Revert from old account
      const oldNet = oldOrig - repaid;
      if (loan.direction === 'lent') {
        await adjustAccountBalance(client, oldAccountId, oldNet, userId);
      } else {
        await adjustAccountBalance(client, oldAccountId, -oldNet, userId);
      }
      // Apply to new account
      const newNet = newOrig - repaid;
      if (loan.direction === 'lent') {
        await adjustAccountBalance(client, targetAccountId, -newNet, userId);
      } else {
        await adjustAccountBalance(client, targetAccountId, newNet, userId);
      }
    } else if (newOrig !== oldOrig) {
      const delta = newOrig - oldOrig;
      if (loan.direction === 'lent') {
        // More lent = more deducted from bank
        await adjustAccountBalance(client, oldAccountId, -delta, userId);
      } else {
        // More borrowed/safekeeping = more added to bank
        await adjustAccountBalance(client, oldAccountId, delta, userId);
      }
    }

    const encPersonName = person_name !== undefined ? encrypt(person_name.trim()) : loan.person_name;
    const encPhone = person_phone !== undefined ? encrypt(person_phone ? person_phone.trim() : '') : loan.person_phone;
    const encNotes = reason_notes !== undefined ? encrypt(reason_notes ? reason_notes.trim() : '') : loan.reason_notes;
    const encOrig = encryptNumber(newOrig);
    const newDueDate = due_date !== undefined ? (due_date || null) : loan.due_date;
    const newNotify = notify_enabled !== undefined ? notify_enabled : loan.notify_enabled;

    // Recalculate status
    let newStatus = loan.status;
    if (repaid >= newOrig) {
      newStatus = 'settled';
    } else if (repaid > 0) {
      newStatus = 'partial';
    } else {
      newStatus = 'active';
    }

    await client.query(
      `UPDATE public.loans_helped
       SET person_name = $1,
           person_phone = $2,
           reason_notes = $3,
           original_amount = $4,
           account_id = $5,
           due_date = $6,
           notify_enabled = $7,
           status = $8,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $9 AND user_id = $10`,
      [
        encPersonName,
        encPhone,
        encNotes,
        encOrig,
        targetAccountId,
        newDueDate,
        newNotify,
        newStatus,
        id,
        userId,
      ]
    );

    await client.query('COMMIT');
    res.status(200).json({ success: true, message: 'Help record updated successfully' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Update loan error:', err);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
};

// Undo / delete a single repayment checklist item and remove its bank transaction safely
exports.deleteRepayment = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;
  const { repaymentId } = req.params;

  if (!userId || !repaymentId) {
    return res.status(400).json({ success: false, error: 'User ID and Repayment ID are required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const repRes = await client.query(
      `SELECT lr.*, l.user_id, l.direction, l.person_name, l.original_amount, l.amount_repaid
       FROM public.loan_repayments lr
       JOIN public.loans_helped l ON lr.loan_id = l.id
       WHERE lr.id = $1 AND l.user_id = $2 FOR UPDATE`,
      [repaymentId, userId]
    );

    if (repRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: 'Repayment record not found' });
    }

    const rep = repRes.rows[0];
    const repayAmt = decryptNumber(rep.amount, 0);
    const orig = decryptNumber(rep.original_amount, 0);
    const currentRepaid = decryptNumber(rep.amount_repaid, 0);
    const newRepaid = Math.max(0, Math.round((currentRepaid - repayAmt) * 100) / 100);
    const newStatus = newRepaid >= orig ? 'settled' : newRepaid > 0 ? 'partial' : 'pending';
    const personName = (decrypt(rep.person_name) || '').trim().toLowerCase();
    const expectedType = rep.direction === 'lent' ? 'income' : 'expense';

    // 1. Find the linked transaction by RepayId tag first, fallback to single matching amount/type/person
    const txRes = await client.query(
      `SELECT id, title, tags, type, amount FROM public.transactions WHERE user_id = $1 AND account_id = $2`,
      [userId, rep.account_id]
    );

    let matchedTxId = null;
    for (const t of txRes.rows) {
      const dTags = (decrypt(t.tags) || '').toLowerCase();
      if (dTags.includes(`repayid:${repaymentId}`)) {
        matchedTxId = t.id;
        break;
      }
    }

    if (!matchedTxId) {
      for (const t of txRes.rows) {
        const dTitle = (decrypt(t.title) || '').toLowerCase();
        const dTags = (decrypt(t.tags) || '').toLowerCase();
        const dAmt = decryptNumber(t.amount, 0);
        if (
          t.type === expectedType &&
          (dTags.includes('helping hand') || dTags.includes('repayment') || dTags.includes('safekeeping')) &&
          personName &&
          dTitle.includes(personName) &&
          Math.abs(dAmt - repayAmt) < 0.01
        ) {
          matchedTxId = t.id;
          break;
        }
      }
    }

    if (matchedTxId) {
      await client.query(`DELETE FROM public.transactions WHERE id = $1 AND user_id = $2`, [matchedTxId, userId]);
    }

    // 2. Delete repayment row and update loan status
    await client.query(`DELETE FROM public.loan_repayments WHERE id = $1`, [repaymentId]);
    await client.query(
      `UPDATE public.loans_helped
       SET amount_repaid = $1, status = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $3 AND user_id = $4`,
      [encryptNumber(newRepaid), newStatus, rep.loan_id, userId]
    );

    // 3. Reconcile balances directly from ledger
    await reconcileAccountBalances(client, userId);

    await client.query('COMMIT');
    res.status(200).json({
      success: true,
      message: 'Checklist item unchecked and transaction reversed.',
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Delete repayment error:', err);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
};

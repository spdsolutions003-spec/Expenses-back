const db = require('../db');
const { encrypt, decrypt, encryptNumber, decryptNumber, decryptRow, decryptRows } = require('../utils/crypto');
const { reconcileAccountBalances } = require('../utils/accountHelper');
const { ensureDefaultCategories } = require('../utils/categoryHelper');

// Safely adjust encrypted account balance atomically
async function adjustAccountBalance(client, accountId, deltaAmount, userId) {
  if (!accountId || deltaAmount === 0) return;
  const accRes = await client.query(
    `SELECT id, balance FROM public.accounts WHERE id = $1 AND user_id = $2 FOR UPDATE`,
    [accountId, userId]
  );
  if (accRes.rows.length === 0) return;
  const currentBal = decryptNumber(accRes.rows[0].balance, 0);
  const newBal = currentBal + deltaAmount;
  const encNewBal = encryptNumber(newBal);
  await client.query(
    `UPDATE public.accounts SET balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
    [encNewBal, accountId, userId]
  );
}

// Get categories
exports.getCategories = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;

  try {
    await ensureDefaultCategories(db);
    const result = await db.query(
      `SELECT id, name, type, icon, color_hex
       FROM public.categories
       WHERE user_id IS NULL OR user_id = $1
       ORDER BY name ASC`,
      [userId || null]
    );

    res.status(200).json({ success: true, categories: result.rows });
  } catch (error) {
    console.error('Get categories error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// Get transactions with optional filters
exports.getTransactions = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;
  const { account_id, type, month, year, search, limit = 100 } = req.query;

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  try {
    let query = `
      SELECT t.id, t.user_id, t.account_id, t.to_account_id, t.category_id, t.type, t.amount,
             TO_CHAR(t.transaction_date, 'YYYY-MM-DD') AS transaction_date,
             t.title, t.notes, t.tags, t.receipt_url, t.created_at, t.updated_at,
             a.account_name, a.account_type, a.currency,
             to_acc.account_name as to_account_name,
             c.name as category_name, c.icon as category_icon, c.color_hex as category_color
      FROM public.transactions t
      LEFT JOIN public.accounts a ON t.account_id = a.id
      LEFT JOIN public.accounts to_acc ON t.to_account_id = to_acc.id
      LEFT JOIN public.categories c ON t.category_id = c.id
      WHERE t.user_id = $1
    `;
    const params = [userId];
    let pIndex = 2;

    if (account_id) {
      query += ` AND (t.account_id = $${pIndex} OR t.to_account_id = $${pIndex})`;
      params.push(account_id);
      pIndex++;
    }

    if (type) {
      query += ` AND t.type = $${pIndex}`;
      params.push(type);
      pIndex++;
    }

    if (month && year) {
      query += ` AND EXTRACT(MONTH FROM t.transaction_date) = $${pIndex} AND EXTRACT(YEAR FROM t.transaction_date) = $${pIndex + 1}`;
      params.push(month, year);
      pIndex += 2;
    } else if (year) {
      query += ` AND EXTRACT(YEAR FROM t.transaction_date) = $${pIndex}`;
      params.push(year);
      pIndex++;
    }

    if (search) {
      query += ` AND (t.title ILIKE $${pIndex} OR t.notes ILIKE $${pIndex} OR t.tags ILIKE $${pIndex})`;
      params.push(`%${search}%`);
      pIndex++;
    }

    query += ` ORDER BY t.transaction_date DESC, t.id DESC LIMIT $${pIndex}`;
    params.push(parseInt(limit, 10));

    const result = await db.query(query, params);
    const decryptedRows = decryptRows(result.rows, ['title', 'notes', 'tags', 'account_name', 'to_account_name', 'amount']);
    res.status(200).json({ success: true, count: decryptedRows.length, transactions: decryptedRows });
  } catch (error) {
    console.error('Get transactions error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// Add Credit / Income (Salary, freelance, bonus, etc.)
exports.addIncome = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { account_id, category_id, amount, transaction_date, date, title, notes, tags } = req.body;
  const effectiveDate = transaction_date || date || null;

  if (!userId || !account_id || !amount || !title) {
    return res.status(400).json({ success: false, error: 'User ID, Account, Amount, and Title are required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const numAmount = parseFloat(amount);
    if (numAmount <= 0) {
      throw new Error('Amount must be greater than zero');
    }

    const encTitle = encrypt(title.trim());
    const encAmount = encryptNumber(numAmount);
    const encNotes = encrypt(notes || null);
    const encTags = encrypt(tags || null);

    // Insert transaction with encrypted numbers and text
    const transResult = await client.query(
      `INSERT INTO public.transactions (user_id, account_id, category_id, type, amount, transaction_date, title, notes, tags)
       VALUES ($1, $2, $3, 'income', $4, COALESCE($5, CURRENT_DATE), $6, $7, $8)
       RETURNING *`,
      [userId, account_id, category_id || null, encAmount, effectiveDate, encTitle, encNotes, encTags]
    );

    // Update account balance (credit) using encrypted atomic adjuster
    await adjustAccountBalance(client, account_id, numAmount, userId);

    await client.query('COMMIT');
    const decryptedTx = decryptRow(transResult.rows[0], ['title', 'notes', 'tags', 'amount']);
    res.status(201).json({ success: true, message: 'Income credited successfully', transaction: decryptedTx });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Add income error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

// Add Debit / Expense (Outflow with detailed notes)
exports.addExpense = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { account_id, category_id, amount, transaction_date, date, title, notes, tags } = req.body;
  const effectiveDate = transaction_date || date || null;

  if (!userId || !account_id || !amount || !title) {
    return res.status(400).json({ success: false, error: 'User ID, Account, Amount, and Title are required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const numAmount = parseFloat(amount);
    if (numAmount <= 0) {
      throw new Error('Amount must be greater than zero');
    }

    const encTitle = encrypt(title.trim());
    const encAmount = encryptNumber(numAmount);
    const encNotes = encrypt(notes || null);
    const encTags = encrypt(tags || null);

    // Insert debit transaction with encrypted amount and text
    const transResult = await client.query(
      `INSERT INTO public.transactions (user_id, account_id, category_id, type, amount, transaction_date, title, notes, tags)
       VALUES ($1, $2, $3, 'expense', $4, COALESCE($5, CURRENT_DATE), $6, $7, $8)
       RETURNING *`,
      [userId, account_id, category_id || null, encAmount, effectiveDate, encTitle, encNotes, encTags]
    );

    // Update account balance (debit) atomically
    await adjustAccountBalance(client, account_id, -numAmount, userId);

    await client.query('COMMIT');
    const decryptedTx = decryptRow(transResult.rows[0], ['title', 'notes', 'tags', 'amount']);
    res.status(201).json({ success: true, message: 'Expense debited successfully', transaction: decryptedTx });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Add expense error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

// Transfer between accounts (e.g. Move money from Main Account to Savings Vault)
exports.transfer = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { from_account_id, to_account_id, amount, transaction_date, date, title, notes } = req.body;
  const effectiveDate = transaction_date || date || null;

  if (!userId || !from_account_id || !to_account_id || !amount) {
    return res.status(400).json({ success: false, error: 'User ID, Source Account, Destination Account, and Amount are required' });
  }

  if (from_account_id === to_account_id) {
    return res.status(400).json({ success: false, error: 'Source and destination accounts must be different' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const numAmount = parseFloat(amount);
    if (numAmount <= 0) {
      throw new Error('Amount must be greater than zero');
    }

    const encTitle = encrypt(title || 'Transfer to Savings Vault');
    const encAmount = encryptNumber(numAmount);
    const encNotes = encrypt(notes || 'Safety reserve allocation');

    // Insert transfer record
    const transResult = await client.query(
      `INSERT INTO public.transactions (user_id, account_id, to_account_id, type, amount, transaction_date, title, notes)
       VALUES ($1, $2, $3, 'transfer', $4, COALESCE($5, CURRENT_DATE), $6, $7)
       RETURNING *`,
      [userId, from_account_id, to_account_id, encAmount, effectiveDate, encTitle, encNotes]
    );

    // Debit source account, credit destination account
    await adjustAccountBalance(client, from_account_id, -numAmount, userId);
    await adjustAccountBalance(client, to_account_id, numAmount, userId);

    await client.query('COMMIT');
    const decryptedTx = decryptRow(transResult.rows[0], ['title', 'notes', 'amount']);
    res.status(201).json({ success: true, message: 'Transferred successfully', transaction: decryptedTx });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Transfer error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

// Delete transaction and revert balance effect
exports.deleteTransaction = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;
  const { id } = req.params;

  if (!userId || !id) {
    return res.status(400).json({ success: false, error: 'User ID and Transaction ID are required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const tRes = await client.query(
      `SELECT * FROM public.transactions WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [id, userId]
    );

    if (tRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: 'Transaction not found' });
    }

    const t = tRes.rows[0];
    const amount = decryptNumber(t.amount, 0);

    if (t.type === 'income') {
      // Revert income: deduct balance
      await adjustAccountBalance(client, t.account_id, -amount, userId);
    } else if (t.type === 'expense') {
      // Revert expense: refund balance
      await adjustAccountBalance(client, t.account_id, amount, userId);
    } else if (t.type === 'transfer') {
      // Revert transfer: refund source, deduct destination
      await adjustAccountBalance(client, t.account_id, amount, userId);
      if (t.to_account_id) {
        await adjustAccountBalance(client, t.to_account_id, -amount, userId);
      }
    }

    // Delete transaction row
    await client.query(`DELETE FROM public.transactions WHERE id = $1 AND user_id = $2`, [id, userId]);

    await client.query('COMMIT');
    res.status(200).json({ success: true, message: 'Transaction deleted and balance adjusted' });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Delete transaction error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

// Cleanup duplicate transactions (e.g. repeated clicks/splits) and re-synchronize balances
exports.cleanupDuplicates = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    // Fetch all transactions for this user to inspect decrypted values
    const txRes = await client.query(
      `SELECT id, account_id, to_account_id, type, amount, transaction_date, title, notes, tags
       FROM public.transactions
       WHERE user_id = $1
       ORDER BY id ASC`,
      [userId]
    );

    const seen = new Map();
    const duplicateIds = [];

    for (const tx of txRes.rows) {
      const amt = decryptNumber(tx.amount, 0).toFixed(2);
      const title = (decrypt(tx.title) || '').trim().toLowerCase();
      const date = tx.transaction_date ? new Date(tx.transaction_date).toISOString().slice(0, 10) : '';
      const key = `${tx.account_id}_${tx.type}_${amt}_${date}_${title}`;

      if (seen.has(key)) {
        duplicateIds.push(tx.id);
      } else {
        seen.set(key, tx.id);
      }
    }

    if (duplicateIds.length > 0) {
      await client.query(
        `DELETE FROM public.transactions WHERE id = ANY($1::int[]) AND user_id = $2`,
        [duplicateIds, userId]
      );
    }

    // Re-synchronize account balances directly from the clean transaction ledger
    await reconcileAccountBalances(client, userId);

    await client.query('COMMIT');
    res.status(200).json({
      success: true,
      message: `Cleaned up ${duplicateIds.length} duplicate transaction(s) and synchronized balances with ledger.`,
      cleanedCount: duplicateIds.length,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Cleanup duplicates error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

// Update transaction (title, notes, category_id, amount, account_id, transaction_date)
exports.updateTransaction = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { id } = req.params;
  const { title, notes, category_id, amount, account_id, transaction_date, tags } = req.body;

  if (!userId || !id) {
    return res.status(400).json({ success: false, error: 'User ID and Transaction ID are required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const tRes = await client.query(
      `SELECT * FROM public.transactions WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [id, userId]
    );

    if (tRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: 'Transaction not found' });
    }

    const oldT = tRes.rows[0];
    const oldAmount = decryptNumber(oldT.amount, 0);
    const newAmount = amount !== undefined && !isNaN(parseFloat(amount)) ? parseFloat(amount) : oldAmount;
    const newAccountId = account_id !== undefined ? parseInt(account_id, 10) : oldT.account_id;
    const newCategoryId = category_id !== undefined ? (category_id ? parseInt(category_id, 10) : null) : oldT.category_id;
    const newTitle = title !== undefined ? encrypt(title.trim()) : oldT.title;
    const newNotes = notes !== undefined ? encrypt(notes) : oldT.notes;
    const newTags = tags !== undefined ? encrypt(tags) : oldT.tags;
    const newAmountEnc = encryptNumber(newAmount);
    const newDate = transaction_date || oldT.transaction_date;

    // If amount or account changed, adjust bank balances atomically
    if (newAmount !== oldAmount || newAccountId !== oldT.account_id) {
      // 1. Revert old balance effect
      if (oldT.type === 'income') {
        await adjustAccountBalance(client, oldT.account_id, -oldAmount, userId);
      } else if (oldT.type === 'expense') {
        await adjustAccountBalance(client, oldT.account_id, oldAmount, userId);
      }

      // 2. Apply new balance effect
      if (oldT.type === 'income') {
        await adjustAccountBalance(client, newAccountId, newAmount, userId);
      } else if (oldT.type === 'expense') {
        await adjustAccountBalance(client, newAccountId, -newAmount, userId);
      }
    }

    // 3. Update transaction row
    const updatedRes = await client.query(
      `UPDATE public.transactions
       SET title = $1, notes = $2, category_id = $3, amount = $4, account_id = $5,
           transaction_date = $6, tags = $7, updated_at = CURRENT_TIMESTAMP
       WHERE id = $8 AND user_id = $9
       RETURNING *`,
      [newTitle, newNotes, newCategoryId, newAmountEnc, newAccountId, newDate, newTags, id, userId]
    );

    await client.query('COMMIT');
    const decryptedTx = decryptRow(updatedRes.rows[0], ['title', 'notes', 'tags', 'amount']);
    res.status(200).json({
      success: true,
      message: 'Transaction updated successfully',
      transaction: decryptedTx,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Update transaction error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

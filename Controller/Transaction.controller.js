const db = require('../db');

// Get categories
exports.getCategories = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;

  try {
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
      SELECT t.*,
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
    res.status(200).json({ success: true, count: result.rows.length, transactions: result.rows });
  } catch (error) {
    console.error('Get transactions error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// Add Credit / Income (Salary, freelance, bonus, etc.)
exports.addIncome = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { account_id, category_id, amount, transaction_date, title, notes, tags } = req.body;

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

    // Insert transaction
    const transResult = await client.query(
      `INSERT INTO public.transactions (user_id, account_id, category_id, type, amount, transaction_date, title, notes, tags)
       VALUES ($1, $2, $3, 'income', $4, COALESCE($5, CURRENT_DATE), $6, $7, $8)
       RETURNING *`,
      [userId, account_id, category_id || null, numAmount, transaction_date || null, title.trim(), notes || null, tags || null]
    );

    // Update account balance (credit)
    await client.query(
      `UPDATE public.accounts SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
      [numAmount, account_id, userId]
    );

    await client.query('COMMIT');
    res.status(201).json({ success: true, message: 'Income credited successfully', transaction: transResult.rows[0] });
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
  const { account_id, category_id, amount, transaction_date, title, notes, tags } = req.body;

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

    // Insert debit transaction
    const transResult = await client.query(
      `INSERT INTO public.transactions (user_id, account_id, category_id, type, amount, transaction_date, title, notes, tags)
       VALUES ($1, $2, $3, 'expense', $4, COALESCE($5, CURRENT_DATE), $6, $7, $8)
       RETURNING *`,
      [userId, account_id, category_id || null, numAmount, transaction_date || null, title.trim(), notes || null, tags || null]
    );

    // Update account balance (debit)
    await client.query(
      `UPDATE public.accounts SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
      [numAmount, account_id, userId]
    );

    await client.query('COMMIT');
    res.status(201).json({ success: true, message: 'Expense debited successfully', transaction: transResult.rows[0] });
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
  const { from_account_id, to_account_id, amount, transaction_date, title, notes } = req.body;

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

    // Insert transfer record
    const transResult = await client.query(
      `INSERT INTO public.transactions (user_id, account_id, to_account_id, type, amount, transaction_date, title, notes)
       VALUES ($1, $2, $3, 'transfer', $4, COALESCE($5, CURRENT_DATE), $6, $7)
       RETURNING *`,
      [userId, from_account_id, to_account_id, numAmount, transaction_date || null, title || 'Transfer to Savings Vault', notes || 'Safety reserve allocation']
    );

    // Debit source account
    await client.query(
      `UPDATE public.accounts SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
      [numAmount, from_account_id, userId]
    );

    // Credit destination account
    await client.query(
      `UPDATE public.accounts SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
      [numAmount, to_account_id, userId]
    );

    await client.query('COMMIT');
    res.status(201).json({ success: true, message: 'Transferred successfully', transaction: transResult.rows[0] });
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
    const amount = parseFloat(t.amount);

    if (t.type === 'income') {
      // Revert income (credit): deduct balance
      await client.query(
        `UPDATE public.accounts SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
        [amount, t.account_id, userId]
      );
    } else if (t.type === 'expense') {
      // Revert expense (debit): refund balance
      await client.query(
        `UPDATE public.accounts SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
        [amount, t.account_id, userId]
      );
    } else if (t.type === 'transfer') {
      // Revert transfer: refund source, deduct destination
      await client.query(
        `UPDATE public.accounts SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
        [amount, t.account_id, userId]
      );
      if (t.to_account_id) {
        await client.query(
          `UPDATE public.accounts SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
          [amount, t.to_account_id, userId]
        );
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

// Cleanup duplicate transactions (e.g. repeated split clicks) and adjust balances
exports.cleanupDuplicates = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    // Find duplicates partitioned by user, account, type, amount, date, and title
    const dupRes = await client.query(
      `WITH ranked AS (
         SELECT id, account_id, amount, type, title,
                ROW_NUMBER() OVER (
                  PARTITION BY user_id, account_id, type, amount, transaction_date, title
                  ORDER BY id ASC
                ) as rn
         FROM public.transactions
         WHERE user_id = $1
       )
       SELECT * FROM ranked WHERE rn > 1`,
      [userId]
    );

    const duplicates = dupRes.rows;
    for (const dup of duplicates) {
      const amount = parseFloat(dup.amount);
      if (dup.type === 'income') {
        await client.query(
          `UPDATE public.accounts SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
          [amount, dup.account_id, userId]
        );
      } else if (dup.type === 'expense') {
        await client.query(
          `UPDATE public.accounts SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
          [amount, dup.account_id, userId]
        );
      }
      await client.query(`DELETE FROM public.transactions WHERE id = $1 AND user_id = $2`, [dup.id, userId]);
    }

    await client.query('COMMIT');
    res.status(200).json({
      success: true,
      message: `Cleaned up ${duplicates.length} duplicate transaction(s) and synchronized balances`,
      cleanedCount: duplicates.length,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Cleanup duplicates error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

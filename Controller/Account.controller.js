const db = require('../db');

// Get all accounts and wallet summary for a user
exports.getAccounts = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  try {
    const result = await db.query(
      `SELECT id, user_id, account_name, account_type, balance, currency, color_hex, icon_name, is_primary, notes, updated_at
       FROM public.accounts
       WHERE user_id = $1
       ORDER BY is_primary DESC, id ASC`,
      [userId]
    );

    const accounts = result.rows;
    let netWorth = 0;
    let mainBalance = 0;
    let savingsBalance = 0;

    accounts.forEach((acc) => {
      const b = parseFloat(acc.balance) || 0;
      netWorth += b;
      if (acc.account_type === 'main') mainBalance += b;
      if (acc.account_type === 'savings') savingsBalance += b;
    });

    res.status(200).json({
      success: true,
      summary: {
        totalNetWorth: netWorth,
        mainBalance,
        savingsBalance,
        accountCount: accounts.length,
      },
      accounts,
    });
  } catch (error) {
    console.error('Get accounts error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// Create a new bank account or wallet
exports.createAccount = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const {
    account_name,
    account_type = 'main',
    balance = 0,
    currency = '₹',
    color_hex,
    is_primary = false,
    notes,
  } = req.body;

  if (!userId || !account_name) {
    return res.status(400).json({ success: false, error: 'User ID and Bank/Account Name are required' });
  }

  try {
    const numBalance = parseFloat(balance) || 0.00;

    const result = await db.query(
      `INSERT INTO public.accounts (user_id, account_name, account_type, balance, currency, color_hex, is_primary, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        userId,
        account_name.trim(),
        account_type,
        numBalance,
        currency || '₹',
        color_hex || (account_type === 'savings' ? '#10b981' : '#6366f1'),
        is_primary,
        notes || '',
      ]
    );

    // If initial balance > 0, record initial deposit transaction
    if (numBalance > 0) {
      await db.query(
        `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
         VALUES ($1, $2, 'income', $3, CURRENT_DATE, $4, 'Initial opening balance', 'Opening Balance')`,
        [userId, result.rows[0].id, numBalance, `Opening Balance: ${account_name.trim()}`]
      );
    }

    res.status(201).json({ success: true, message: 'Bank account added successfully', account: result.rows[0] });
  } catch (error) {
    console.error('Create account error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// Update an existing bank account name, type, or notes
exports.updateAccount = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { id } = req.params;
  const { account_name, account_type, notes, color_hex, is_primary } = req.body;

  if (!userId || !account_name) {
    return res.status(400).json({ success: false, error: 'User ID and Bank Account Name are required' });
  }

  try {
    const result = await db.query(
      `UPDATE public.accounts
       SET account_name = $1,
           account_type = COALESCE($2, account_type),
           notes = COALESCE($3, notes),
           color_hex = COALESCE($4, color_hex),
           is_primary = COALESCE($5, is_primary),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $6 AND user_id = $7
       RETURNING *`,
      [account_name.trim(), account_type || null, notes !== undefined ? notes : null, color_hex || null, is_primary !== undefined ? is_primary : null, id, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Bank account not found or access denied' });
    }

    res.status(200).json({
      success: true,
      message: 'Bank account updated successfully',
      account: result.rows[0],
    });
  } catch (error) {
    console.error('Update account error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// Delete an account (e.g. remove Safety Savings Vault)
exports.deleteAccount = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;
  const { id } = req.params;

  if (!userId || !id) {
    return res.status(400).json({ success: false, error: 'User ID and Account ID are required' });
  }

  try {
    const result = await db.query(
      `DELETE FROM public.accounts WHERE id = $1 AND user_id = $2 RETURNING *`,
      [id, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Bank account not found or access denied' });
    }

    res.status(200).json({ success: true, message: 'Bank account deleted successfully' });
  } catch (error) {
    console.error('Delete account error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// Initial Onboarding Setup: Create Primary Bank Account
exports.setupInitialAccounts = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { mainAccount, savingsAccount } = req.body;

  if (!userId || !mainAccount?.name) {
    return res.status(400).json({ success: false, error: 'User ID and Primary Bank Account name are required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Create Primary Salary / Checking Account
    const mainBal = parseFloat(mainAccount.balance) || 0.00;
    const mainRes = await client.query(
      `INSERT INTO public.accounts (user_id, account_name, account_type, balance, currency, color_hex, icon_name, is_primary, notes)
       VALUES ($1, $2, 'main', $3, $4, '#6366f1', 'credit-card', TRUE, $5)
       RETURNING *`,
      [
        userId,
        mainAccount.name.trim(),
        mainBal,
        mainAccount.currency || '₹',
        mainAccount.notes || 'Primary salary & daily account',
      ]
    );

    if (mainBal > 0) {
      await client.query(
        `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
         VALUES ($1, $2, 'income', $3, CURRENT_DATE, 'Opening Balance', 'Initial account balance', 'Opening Balance')`,
        [userId, mainRes.rows[0].id, mainBal]
      );
    }

    // 2. Only create secondary account if user explicitly provided one (no default safety vault)
    let savingsRow = null;
    if (savingsAccount && savingsAccount.name && savingsAccount.name.trim()) {
      const savBal = parseFloat(savingsAccount.balance) || 0.00;
      const savRes = await client.query(
        `INSERT INTO public.accounts (user_id, account_name, account_type, balance, currency, color_hex, icon_name, is_primary, notes)
         VALUES ($1, $2, 'savings', $3, $4, '#10b981', 'lock', FALSE, $5)
         RETURNING *`,
        [
          userId,
          savingsAccount.name.trim(),
          savBal,
          savingsAccount.currency || '₹',
          savingsAccount.notes || 'Savings buffer',
        ]
      );
      savingsRow = savRes.rows[0];

      if (savBal > 0) {
        await client.query(
          `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
           VALUES ($1, $2, 'income', $3, CURRENT_DATE, 'Vault Starting Balance', 'Savings deposit', 'Opening Balance')`,
          [userId, savRes.rows[0].id, savBal]
        );
      }
    }

    await client.query('COMMIT');
    res.status(201).json({
      success: true,
      message: 'Bank account setup completed successfully!',
      accounts: [mainRes.rows[0], savingsRow].filter(Boolean),
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Setup accounts error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

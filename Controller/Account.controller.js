const db = require('../db');
const { encrypt, decrypt, encryptNumber, decryptNumber, decryptRow, decryptRows } = require('../utils/crypto');
const { reconcileAccountBalances } = require('../utils/accountHelper');

// Get all accounts and wallet summary for a user
exports.getAccounts = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  try {
    // Reconcile and auto-heal account balances directly from all transactions
    await reconcileAccountBalances(db, userId);

    const result = await db.query(
      `SELECT id, user_id, account_name, account_type, balance, currency, color_hex, icon_name, is_primary, notes, updated_at
       FROM public.accounts
       WHERE user_id = $1
       ORDER BY is_primary DESC, id ASC`,
      [userId]
    );

    const accounts = decryptRows(result.rows, ['account_name', 'notes', 'balance']);
    let netWorth = 0;
    let mainBalance = 0;
    let savingsBalance = 0;

    accounts.forEach((acc) => {
      const b = parseFloat(acc.balance) || 0;
      netWorth += b;
      if (acc.account_type === 'main') mainBalance += b;
      if (acc.account_type === 'savings') savingsBalance += b;
    });

    // Compute credit and debit totals per bank account directly from the ledger
    const txRes = await db.query(
      `SELECT account_id, to_account_id, type, amount FROM public.transactions WHERE user_id = $1`,
      [userId]
    );

    const accMetrics = {};
    accounts.forEach((a) => {
      accMetrics[a.id] = { credits: 0, debits: 0, count: 0 };
    });

    for (const t of txRes.rows) {
      const amt = decryptNumber(t.amount, 0);
      if (t.type === 'income') {
        if (accMetrics[t.account_id]) {
          accMetrics[t.account_id].credits += amt;
          accMetrics[t.account_id].count++;
        }
      } else if (t.type === 'expense') {
        if (accMetrics[t.account_id]) {
          accMetrics[t.account_id].debits += amt;
          accMetrics[t.account_id].count++;
        }
      } else if (t.type === 'transfer') {
        if (accMetrics[t.account_id]) {
          accMetrics[t.account_id].debits += amt;
          accMetrics[t.account_id].count++;
        }
        if (accMetrics[t.to_account_id]) {
          accMetrics[t.to_account_id].credits += amt;
          accMetrics[t.to_account_id].count++;
        }
      }
    }

    const enrichedAccounts = accounts.map((acc) => {
      const m = accMetrics[acc.id] || { credits: 0, debits: 0, count: 0 };
      const credits = Math.round(m.credits * 100) / 100;
      const debits = Math.round(m.debits * 100) / 100;
      return {
        ...acc,
        total_credits: credits,
        total_debits: debits,
        net_flow: Math.round((credits - debits) * 100) / 100,
        transaction_count: m.count,
      };
    });

    res.status(200).json({
      success: true,
      summary: {
        totalNetWorth: Math.round(netWorth * 100) / 100,
        mainBalance: Math.round(mainBalance * 100) / 100,
        savingsBalance: Math.round(savingsBalance * 100) / 100,
        accountCount: accounts.length,
      },
      accounts: enrichedAccounts,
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

    const encAccountName = encrypt(account_name.trim());
    const encBalance = encryptNumber(numBalance);
    const encNotes = encrypt(notes || '');

    const result = await db.query(
      `INSERT INTO public.accounts (user_id, account_name, account_type, balance, currency, color_hex, is_primary, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        userId,
        encAccountName,
        account_type,
        encBalance,
        currency || '₹',
        color_hex || (account_type === 'savings' ? '#10b981' : '#6366f1'),
        is_primary,
        encNotes,
      ]
    );

    // If initial balance > 0, record initial deposit transaction
    if (numBalance > 0) {
      const encOpeningNotes = encrypt('Initial opening balance');
      const encOpeningTitle = encrypt(`Opening Balance: ${account_name.trim()}`);
      await db.query(
        `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
         VALUES ($1, $2, 'income', $3, CURRENT_DATE, $4, $5, 'Opening Balance')`,
        [userId, result.rows[0].id, encBalance, encOpeningTitle, encOpeningNotes]
      );
    }

    const decryptedAcc = decryptRow(result.rows[0], ['account_name', 'notes', 'balance']);
    res.status(201).json({ success: true, message: 'Bank account added successfully', account: decryptedAcc });
  } catch (error) {
    console.error('Create account error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// Update an existing bank account name, type, notes, or balance adjustment
exports.updateAccount = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { id } = req.params;
  const { account_name, account_type, notes, color_hex, is_primary, balance } = req.body;

  if (!userId || !account_name) {
    return res.status(400).json({ success: false, error: 'User ID and Bank Account Name are required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const accRes = await client.query(
      `SELECT * FROM public.accounts WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [id, userId]
    );

    if (accRes.rows.length === 0) {
      throw new Error('Bank account not found or access denied');
    }

    const currentAcc = accRes.rows[0];
    const currentBal = decryptNumber(currentAcc.balance, 0);

    let targetBal = currentBal;
    if (balance !== undefined && balance !== null && !isNaN(parseFloat(balance))) {
      targetBal = Math.round(parseFloat(balance) * 100) / 100;
      const delta = targetBal - currentBal;

      if (Math.abs(delta) > 0.009) {
        const encDelta = encryptNumber(Math.abs(delta));
        if (delta > 0) {
          const encTitle = encrypt('Balance Adjustment / Addition');
          const encNotes = encrypt('Balance adjustment in bank settings');
          await client.query(
            `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
             VALUES ($1, $2, 'income', $3, CURRENT_DATE, $4, $5, 'Balance Adjustment')`,
            [userId, id, encDelta, encTitle, encNotes]
          );
        } else {
          const encTitle = encrypt('Balance Adjustment / Correction');
          const encNotes = encrypt('Balance adjustment in bank settings');
          await client.query(
            `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
             VALUES ($1, $2, 'expense', $3, CURRENT_DATE, $4, $5, 'Balance Adjustment')`,
            [userId, id, encDelta, encTitle, encNotes]
          );
        }
      }
    }

    const encAccountName = encrypt(account_name.trim());
    const encNotes = notes !== undefined ? encrypt(notes) : currentAcc.notes;
    const encBal = encryptNumber(targetBal);

    const result = await client.query(
      `UPDATE public.accounts
       SET account_name = $1,
           account_type = COALESCE($2, account_type),
           notes = COALESCE($3, notes),
           color_hex = COALESCE($4, color_hex),
           is_primary = COALESCE($5, is_primary),
           balance = $6,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $7 AND user_id = $8
       RETURNING *`,
      [encAccountName, account_type || null, encNotes, color_hex || null, is_primary !== undefined ? is_primary : null, encBal, id, userId]
    );

    await client.query('COMMIT');

    const decryptedAcc = decryptRow(result.rows[0], ['account_name', 'notes', 'balance']);
    res.status(200).json({
      success: true,
      message: 'Bank account updated successfully',
      account: decryptedAcc,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Update account error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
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
    const mainEncName = encrypt(mainAccount.name.trim());
    const mainEncNotes = encrypt(mainAccount.notes || 'Primary salary & daily account');
    const mainEncBal = encryptNumber(mainBal);

    const mainRes = await client.query(
      `INSERT INTO public.accounts (user_id, account_name, account_type, balance, currency, color_hex, icon_name, is_primary, notes)
       VALUES ($1, $2, 'main', $3, $4, '#6366f1', 'credit-card', TRUE, $5)
       RETURNING *`,
      [
        userId,
        mainEncName,
        mainEncBal,
        mainAccount.currency || '₹',
        mainEncNotes,
      ]
    );

    if (mainBal > 0) {
      const encOpenNote = encrypt('Initial account balance');
      const encOpenTitle = encrypt('Opening Balance');
      await client.query(
        `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
         VALUES ($1, $2, 'income', $3, CURRENT_DATE, $4, $5, 'Opening Balance')`,
        [userId, mainRes.rows[0].id, mainEncBal, encOpenTitle, encOpenNote]
      );
    }

    // 2. Only create secondary account if user explicitly provided one (no default safety vault)
    let savingsRow = null;
    if (savingsAccount && savingsAccount.name && savingsAccount.name.trim()) {
      const savBal = parseFloat(savingsAccount.balance) || 0.00;
      const savEncName = encrypt(savingsAccount.name.trim());
      const savEncNotes = encrypt(savingsAccount.notes || 'Savings buffer');
      const savEncBal = encryptNumber(savBal);

      const savRes = await client.query(
        `INSERT INTO public.accounts (user_id, account_name, account_type, balance, currency, color_hex, icon_name, is_primary, notes)
         VALUES ($1, $2, 'savings', $3, $4, '#10b981', 'lock', FALSE, $5)
         RETURNING *`,
        [
          userId,
          savEncName,
          savEncBal,
          savingsAccount.currency || '₹',
          savEncNotes,
        ]
      );
      savingsRow = savRes.rows[0];

      if (savBal > 0) {
        const encSavNote = encrypt('Savings deposit');
        const encSavTitle = encrypt('Vault Starting Balance');
        await client.query(
          `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
           VALUES ($1, $2, 'income', $3, CURRENT_DATE, $4, $5, 'Opening Balance')`,
          [userId, savRes.rows[0].id, savEncBal, encSavTitle, encSavNote]
        );
      }
    }

    await client.query('COMMIT');
    const decMain = decryptRow(mainRes.rows[0], ['account_name', 'notes', 'balance']);
    const decSavings = savingsRow ? decryptRow(savingsRow, ['account_name', 'notes', 'balance']) : null;

    res.status(201).json({
      success: true,
      message: 'Bank account setup completed successfully!',
      mainAccount: decMain,
      savingsAccount: decSavings,
      accounts: [decMain, decSavings].filter(Boolean),
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Setup accounts error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

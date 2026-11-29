const { encryptNumber, decryptNumber } = require('./crypto');

/**
 * Atomically adjusts an encrypted bank account balance in PostgreSQL.
 * Safe for concurrent operations via SELECT ... FOR UPDATE.
 */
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

/**
 * Reconciles and synchronizes bank account balances directly from all ledger transactions.
 * Calculates exact mathematical truth:
 * balance = SUM(income) - SUM(expense) + SUM(transfers in) - SUM(transfers out)
 */
async function reconcileAccountBalances(client, userId) {
  if (!userId) return {};

  const accsRes = await client.query(
    `SELECT id, balance FROM public.accounts WHERE user_id = $1`,
    [userId]
  );
  if (accsRes.rows.length === 0) return {};

  const txRes = await client.query(
    `SELECT account_id, to_account_id, type, amount FROM public.transactions WHERE user_id = $1`,
    [userId]
  );

  const balances = {};
  for (const acc of accsRes.rows) {
    balances[acc.id] = 0;
  }

  for (const tx of txRes.rows) {
    const amt = decryptNumber(tx.amount, 0);
    if (tx.type === 'income') {
      if (balances[tx.account_id] !== undefined) balances[tx.account_id] += amt;
    } else if (tx.type === 'expense') {
      if (balances[tx.account_id] !== undefined) balances[tx.account_id] -= amt;
    } else if (tx.type === 'transfer') {
      if (balances[tx.account_id] !== undefined) balances[tx.account_id] -= amt;
      if (balances[tx.to_account_id] !== undefined) balances[tx.to_account_id] += amt;
    }
  }

  // Update encrypted balance for each account if different
  for (const acc of accsRes.rows) {
    const computedBal = Math.round((balances[acc.id] || 0) * 100) / 100;
    const currentBal = decryptNumber(acc.balance, 0);
    if (Math.abs(computedBal - currentBal) > 0.009) {
      const encNewBal = encryptNumber(computedBal);
      await client.query(
        `UPDATE public.accounts SET balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
        [encNewBal, acc.id, userId]
      );
    }
  }

  return balances;
}

module.exports = { adjustAccountBalance, reconcileAccountBalances };

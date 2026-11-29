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

module.exports = { adjustAccountBalance };

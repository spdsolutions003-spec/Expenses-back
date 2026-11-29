const db = require('../db');
const { decrypt, decryptNumber } = require('../utils/crypto');

(async () => {
  try {
    const accs = await db.query('SELECT id, user_id, account_name, balance FROM public.accounts ORDER BY id ASC');
    console.log('--- ACCOUNTS ---');
    accs.rows.forEach(a => {
      console.log(`ID: ${a.id}, User: ${a.user_id}, Name: ${decrypt(a.account_name)}, Balance: ${decryptNumber(a.balance)}`);
    });

    const txs = await db.query('SELECT id, user_id, account_id, to_account_id, type, amount, title, tags, transaction_date FROM public.transactions ORDER BY id DESC LIMIT 50');
    console.log('--- RECENT TRANSACTIONS (Top 50) ---');
    txs.rows.forEach(t => {
      console.log(`ID: ${t.id}, Acc: ${t.account_id}, ToAcc: ${t.to_account_id}, Type: ${t.type}, Amt: ${decryptNumber(t.amount)}, Title: ${decrypt(t.title)}, Tag: ${decrypt(t.tags)}, Date: ${t.transaction_date}`);
    });

    const loans = await db.query('SELECT id, user_id, person_name, direction, original_amount, amount_repaid, status FROM public.loans_helped ORDER BY id DESC');
    console.log('--- LOANS ---');
    loans.rows.forEach(l => {
      console.log(`ID: ${l.id}, Person: ${decrypt(l.person_name)}, Dir: ${l.direction}, Orig: ${decryptNumber(l.original_amount)}, Repaid: ${decryptNumber(l.amount_repaid)}, Status: ${l.status}`);
    });

    process.exit(0);
  } catch(e) {
    console.error('Error:', e);
    process.exit(1);
  }
})();

const db = require('../db');
const { decrypt, decryptNumber } = require('../utils/crypto');

(async () => {
  try {
    const txs = await db.query('SELECT * FROM public.transactions WHERE user_id = 2 ORDER BY id ASC');
    console.log('=== ALL TRANSACTIONS FOR USER 2 (Count: ' + txs.rows.length + ') ===');
    let totalIncome = 0;
    let totalExpense = 0;
    let totalTransfer = 0;

    txs.rows.forEach(t => {
      const amt = decryptNumber(t.amount, 0);
      const title = decrypt(t.title);
      const tags = decrypt(t.tags) || '';
      const notes = decrypt(t.notes) || '';
      console.log(`[ID ${t.id}] ${t.transaction_date.toISOString().slice(0, 10)} | Acc ${t.account_id} -> ${t.to_account_id || '-'} | Type: ${t.type} | Amt: ₹${amt} | Title: "${title}" | Tag: "${tags}" | Notes: "${notes}"`);
      
      if (t.account_id === 5) {
        if (t.type === 'income') totalIncome += amt;
        if (t.type === 'expense') totalExpense += amt;
        if (t.type === 'transfer') totalTransfer += amt;
      }
    });

    console.log('\n--- SBI (Acc 5) RAW TOTALS ---');
    console.log(`Total Income: ₹${totalIncome.toFixed(2)}`);
    console.log(`Total Expense: ₹${totalExpense.toFixed(2)}`);
    console.log(`Total Transfers out: ₹${totalTransfer.toFixed(2)}`);
    console.log(`Calculated Net: ₹${(totalIncome - totalExpense - totalTransfer).toFixed(2)}`);

    const splits = await db.query('SELECT * FROM public.split_bills WHERE user_id = 2');
    console.log('\n=== SPLIT BILLS (Count: ' + splits.rows.length + ') ===');
    splits.rows.forEach(s => {
      console.log(`[Split ID ${s.id}] Title: "${decrypt(s.title)}" | Total: ₹${decryptNumber(s.total_amount)} | MyShare: ₹${decryptNumber(s.my_share)} | PaidBy: "${s.paid_by_name}" (type: ${s.payer_type}) | AccId: ${s.account_id}`);
    });

    const participants = await db.query('SELECT * FROM public.split_participants');
    console.log('\n=== SPLIT PARTICIPANTS (Count: ' + participants.rows.length + ') ===');
    participants.rows.forEach(p => {
      console.log(`[Part ID ${p.id}] BillId: ${p.split_bill_id} | Name: "${decrypt(p.participant_name)}" | Share: ₹${decryptNumber(p.share_amount)} | Paid: ₹${decryptNumber(p.amount_paid)} | Settled: ${p.is_settled}`);
    });

    process.exit(0);
  } catch(e) {
    console.error(e);
    process.exit(1);
  }
})();

const db = require('../db');

// Get all split bills with their participants
exports.getSplitBills = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  try {
    const billsRes = await db.query(
      `SELECT sb.*, a.account_name, a.currency
       FROM public.split_bills sb
       LEFT JOIN public.accounts a ON sb.account_id = a.id
       WHERE sb.user_id = $1
       ORDER BY sb.bill_date DESC, sb.id DESC`,
      [userId]
    );

    const bills = billsRes.rows;
    if (bills.length === 0) {
      return res.status(200).json({ success: true, summary: { totalBilled: 0, totalOwedToMe: 0, totalRecovered: 0 }, splitBills: [] });
    }

    const billIds = bills.map((b) => b.id);
    const partsRes = await db.query(
      `SELECT * FROM public.split_bill_participants WHERE split_bill_id = ANY($1::int[]) ORDER BY id ASC`,
      [billIds]
    );

    const participantsByBill = {};
    partsRes.rows.forEach((p) => {
      if (!participantsByBill[p.split_bill_id]) participantsByBill[p.split_bill_id] = [];
      participantsByBill[p.split_bill_id].push(p);
    });

    let totalBilled = 0;
    let totalOwedToMe = 0;
    let totalRecovered = 0;

    const enrichedBills = bills.map((b) => {
      const parts = participantsByBill[b.id] || [];
      const othersTotalShare = parts.reduce((sum, p) => sum + parseFloat(p.share_amount || 0), 0);
      const othersPaidShare = parts.reduce((sum, p) => sum + parseFloat(p.amount_paid || 0), 0);
      const remainingToCollect = Math.max(0, othersTotalShare - othersPaidShare);

      totalBilled += parseFloat(b.total_amount || 0);
      totalOwedToMe += remainingToCollect;
      totalRecovered += othersPaidShare;

      return {
        ...b,
        participants: parts,
        othersTotalShare,
        othersPaidShare,
        remainingToCollect,
      };
    });

    res.status(200).json({
      success: true,
      summary: {
        totalBilled,
        totalOwedToMe,
        totalRecovered,
        activeBillsCount: enrichedBills.filter((b) => b.status !== 'settled').length,
      },
      splitBills: enrichedBills,
    });
  } catch (error) {
    console.error('Get split bills error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// Create a split bill
exports.createSplitBill = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { account_id, title, total_amount, my_share, split_method = 'equal', bill_date, notes, participants } = req.body;

  if (!userId || !account_id || !title || !total_amount || !participants || !Array.isArray(participants) || participants.length === 0) {
    return res.status(400).json({ success: false, error: 'User ID, Account, Title, Total, and at least 1 participant are required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const numTotal = parseFloat(total_amount);
    const numMyShare = parseFloat(my_share) || 0;

    // 1. Create split bill header
    const billRes = await client.query(
      `INSERT INTO public.split_bills (user_id, account_id, title, total_amount, my_share, split_method, status, bill_date, notes)
       VALUES ($1, $2, $3, $4, $5, $6, 'active', COALESCE($7, CURRENT_DATE), $8)
       RETURNING *`,
      [userId, account_id, title.trim(), numTotal, numMyShare, split_method, bill_date || null, notes || null]
    );

    const newBill = billRes.rows[0];

    // 2. Insert participants
    for (const p of participants) {
      if (p.name && parseFloat(p.share) > 0) {
        const shareAmount = parseFloat(p.share);
        await client.query(
          `INSERT INTO public.split_bill_participants (split_bill_id, participant_name, participant_contact, share_amount, amount_paid, is_paid, notes)
           VALUES ($1, $2, $3, $4, 0.00, FALSE, $5)`,
          [newBill.id, p.name.trim(), p.contact || null, shareAmount, p.notes || null]
        );

        // Add reminder notification for participant's share
        await client.query(
          `INSERT INTO public.reminders_notifications (user_id, title, message, type, reference_type, reference_id, reminder_date)
           VALUES ($1, $2, $3, 'split_reminder', 'split_bill', $4, CURRENT_TIMESTAMP + INTERVAL '3 days')`,
          [
            userId,
            `Split Due: ${p.name}`,
            `${p.name} owes ₹${shareAmount.toLocaleString('en-IN')} for "${title}".`,
            newBill.id,
          ]
        );
      }
    }

    // 3. Debit user's account for total paid and record expense
    await client.query(
      `UPDATE public.accounts SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
      [numTotal, account_id, userId]
    );

    await client.query(
      `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
       VALUES ($1, $2, 'expense', $3, COALESCE($4, CURRENT_DATE), $5, $6, 'Split Bill, Party')`,
      [userId, account_id, numTotal, bill_date || null, `Party Bill: ${title}`, notes || `Paid full bill of ₹${numTotal}`]
    );

    await client.query('COMMIT');
    res.status(201).json({ success: true, message: 'Split bill created successfully!', splitBill: newBill });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Create split bill error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

// Settle / Toggle Participant payment with strict deduplication guard
exports.updateParticipantPayment = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { participant_id, is_paid, receiving_account_id, notes } = req.body;

  if (!participant_id) {
    return res.status(400).json({ success: false, error: 'Participant ID is required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    // Fetch participant & verify ownership via split_bill with FOR UPDATE lock
    const pRes = await client.query(
      `SELECT p.*, sb.user_id, sb.title, sb.id as bill_id, a.id as default_account_id
       FROM public.split_bill_participants p
       JOIN public.split_bills sb ON p.split_bill_id = sb.id
       JOIN public.accounts a ON sb.account_id = a.id
       WHERE p.id = $1 AND sb.user_id = $2
       FOR UPDATE`,
      [participant_id, userId]
    );

    if (pRes.rows.length === 0) {
      throw new Error('Participant or permission not found');
    }

    const p = pRes.rows[0];
    const targetAccountId = receiving_account_id || p.default_account_id;
    const share = parseFloat(p.share_amount);

    if (is_paid) {
      // PREVENT DUPLICATE ENTRIES: If already paid, do NOT insert again!
      if (p.is_paid) {
        await client.query('ROLLBACK');
        return res.status(200).json({ success: true, message: 'Payment already marked as received' });
      }

      // Check if an income transaction for this participant already exists
      const existTx = await client.query(
        `SELECT id FROM public.transactions WHERE user_id = $1 AND tags LIKE $2 LIMIT 1`,
        [userId, `%PartId:${participant_id}%`]
      );

      if (existTx.rows.length > 0) {
        // Transaction already exists! Just ensure participant is marked paid
        await client.query(
          `UPDATE public.split_bill_participants
           SET is_paid = TRUE, amount_paid = share_amount, paid_date = CURRENT_DATE, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [participant_id]
        );
        await client.query('COMMIT');
        return res.status(200).json({ success: true, message: 'Payment already recorded' });
      }

      // 1. Mark as paid
      await client.query(
        `UPDATE public.split_bill_participants
         SET is_paid = TRUE, amount_paid = share_amount, paid_date = CURRENT_DATE, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [participant_id]
      );

      // 2. Credit receiving wallet
      await client.query(
        `UPDATE public.accounts SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
        [share, targetAccountId, userId]
      );

      // 3. Record EXACTLY ONE income transaction
      await client.query(
        `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
         VALUES ($1, $2, 'income', $3, CURRENT_DATE, $4, $5, $6)`,
        [
          userId,
          targetAccountId,
          share,
          `Split Received: ${p.participant_name}`,
          notes || `Reimbursement for ${p.title}`,
          `Split Reimbursement, PartId:${participant_id}`,
        ]
      );
    } else {
      // PREVENT DUPLICATE REVERSALS: If already unpaid, do NOT deduct again!
      if (!p.is_paid) {
        await client.query('ROLLBACK');
        return res.status(200).json({ success: true, message: 'Payment already marked as unpaid' });
      }

      // 1. Mark as unpaid
      await client.query(
        `UPDATE public.split_bill_participants
         SET is_paid = FALSE, amount_paid = 0.00, paid_date = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [participant_id]
      );

      // 2. Deduct from wallet
      await client.query(
        `UPDATE public.accounts SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
        [share, targetAccountId, userId]
      );

      // 3. Delete the reimbursement transaction entry so it does not stay in ledger
      await client.query(
        `DELETE FROM public.transactions
         WHERE user_id = $1 AND (tags LIKE $2 OR (title = $3 AND type = 'income'))
         AND id = (SELECT id FROM public.transactions WHERE user_id = $1 AND (tags LIKE $2 OR title = $3) ORDER BY id DESC LIMIT 1)`,
        [userId, `%PartId:${participant_id}%`, `Split Received: ${p.participant_name}`]
      );
    }

    // Check if entire bill is now settled
    const unpaids = await client.query(
      `SELECT COUNT(*) FROM public.split_bill_participants WHERE split_bill_id = $1 AND is_paid = FALSE`,
      [p.bill_id]
    );

    const isAllSettled = parseInt(unpaids.rows[0].count, 10) === 0;
    await client.query(
      `UPDATE public.split_bills SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
      [isAllSettled ? 'settled' : 'active', p.bill_id]
    );

    await client.query('COMMIT');
    res.status(200).json({ success: true, message: is_paid ? 'Payment marked as received!' : 'Payment marked as pending' });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Update participant error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

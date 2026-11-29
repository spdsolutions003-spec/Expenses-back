const db = require('../db');
const { encrypt, decrypt, encryptNumber, decryptNumber, decryptRow, decryptRows } = require('../utils/crypto');
const { adjustAccountBalance } = require('../utils/accountHelper');

// Automatically offset mutual debts between user and a friend (Google Pay Net Offset Engine)
async function autoOffsetFriendDebts(client, userId, friendName) {
  if (!friendName || !friendName.trim()) return;
  const cleanFriend = friendName.trim();

  try {
    // 1. Unpaid shares the friend owes user (user was payer)
    const owesUserRes = await client.query(
      `SELECT p.id, p.share_amount, p.amount_paid, p.split_bill_id, sb.title
       FROM public.split_bill_participants p
       JOIN public.split_bills sb ON p.split_bill_id = sb.id
       WHERE sb.user_id = $1 
         AND LOWER(TRIM(p.participant_name)) = LOWER($2)
         AND p.is_paid = FALSE
         AND (sb.payer_type = 'user' OR sb.payer_type IS NULL)
       ORDER BY p.id ASC`,
      [userId, cleanFriend]
    );

    // 2. Unpaid shares user owes this friend (friend was payer)
    const userOwesRes = await client.query(
      `SELECT sb.id, sb.my_share, sb.title
       FROM public.split_bills sb
       WHERE sb.user_id = $1
         AND LOWER(TRIM(sb.paid_by_name)) = LOWER($2)
         AND sb.payer_type = 'friend'
         AND sb.is_my_share_paid = FALSE
       ORDER BY sb.id ASC`,
      [userId, cleanFriend]
    );

    if (owesUserRes.rows.length === 0 || userOwesRes.rows.length === 0) {
      return;
    }

    let friendDebtRows = owesUserRes.rows.map((r) => ({
      ...r,
      remaining: Math.max(0, parseFloat(r.share_amount) - parseFloat(r.amount_paid || 0)),
    }));

    let userDebtRows = userOwesRes.rows.map((r) => ({
      ...r,
      remaining: parseFloat(r.my_share || 0),
    }));

    let fIdx = 0;
    let uIdx = 0;

    while (fIdx < friendDebtRows.length && uIdx < userDebtRows.length) {
      const fDebt = friendDebtRows[fIdx];
      const uDebt = userDebtRows[uIdx];

      const offsetAmount = Math.min(fDebt.remaining, uDebt.remaining);

      if (offsetAmount > 0.009) {
        // Offset friend's debt to user
        fDebt.remaining -= offsetAmount;
        const newAmountPaid = parseFloat(fDebt.amount_paid || 0) + offsetAmount;
        const isPaid = fDebt.remaining <= 0.01;

        await client.query(
          `UPDATE public.split_bill_participants
           SET amount_paid = $1, is_paid = $2, paid_date = CURRENT_DATE, notes = COALESCE(notes, '') || ' [Auto-offset ₹' || $3 || ' against ' || $4 || ']', updated_at = CURRENT_TIMESTAMP
           WHERE id = $5`,
          [newAmountPaid, isPaid, offsetAmount.toFixed(2), uDebt.title, fDebt.id]
        );

        // Offset user's debt to friend
        uDebt.remaining -= offsetAmount;
        const isUserPaid = uDebt.remaining <= 0.01;

        if (isUserPaid) {
          await client.query(
            `UPDATE public.split_bills
             SET is_my_share_paid = TRUE, my_share_paid_date = CURRENT_DATE, notes = COALESCE(notes, '') || ' [Auto-offset ₹' || $1 || ' against ' || $2 || ']', updated_at = CURRENT_TIMESTAMP
             WHERE id = $3`,
            [offsetAmount.toFixed(2), fDebt.title, uDebt.id]
          );
        }
      }

      if (fDebt.remaining <= 0.01) fIdx++;
      if (uDebt.remaining <= 0.01) uIdx++;
    }

    // Update statuses for settled bills
    await client.query(`
      UPDATE public.split_bills sb
      SET status = 'settled', updated_at = CURRENT_TIMESTAMP
      WHERE sb.user_id = $1 AND sb.status = 'active'
        AND (sb.is_my_share_paid = TRUE OR sb.payer_type = 'user')
        AND NOT EXISTS (
          SELECT 1 FROM public.split_bill_participants p
          WHERE p.split_bill_id = sb.id AND p.is_paid = FALSE
        )
    `, [userId]);
  } catch (err) {
    console.warn('Auto-offset warning:', err.message);
  }
}

// Get all split bills with enriched GPay-style net balances and participants (strictly read-only)
exports.getSplitBills = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  const client = await db.pool.connect();
  try {
    // 1. Fetch enriched bills (Read-Only without mutating database)
    const billsRes = await client.query(
      `SELECT sb.*, 
              a.account_name, 
              a.currency,
              ma.account_name AS my_share_account_name
       FROM public.split_bills sb
       LEFT JOIN public.accounts a ON sb.account_id = a.id
       LEFT JOIN public.accounts ma ON sb.my_share_account_id = ma.id
       WHERE sb.user_id = $1
       ORDER BY sb.bill_date DESC, sb.id DESC`,
      [userId]
    );

    const bills = billsRes.rows;
    if (bills.length === 0) {
      return res.status(200).json({
        success: true,
        summary: {
          totalBilled: 0,
          totalPaidByMe: 0,
          totalOwedToMe: 0,
          totalIOwe: 0,
          netGroupBalance: 0,
          totalRecovered: 0,
          activeBillsCount: 0,
          friendBalances: [],
        },
        splitBills: [],
      });
    }

    const billIds = bills.map((b) => b.id);
    const partsRes = await client.query(
      `SELECT * FROM public.split_bill_participants WHERE split_bill_id = ANY($1::int[]) ORDER BY id ASC`,
      [billIds]
    );

    const participantsByBill = {};
    partsRes.rows.forEach((p) => {
      if (!participantsByBill[p.split_bill_id]) participantsByBill[p.split_bill_id] = [];
      participantsByBill[p.split_bill_id].push(p);
    });

    let totalBilled = 0;
    let totalPaidByMe = 0;
    let totalOwedToMe = 0;
    let totalIOwe = 0;
    let totalRecovered = 0;

    // GPay Net Balances by Friend Map
    const friendMap = {};

    const getFriendRecord = (name) => {
      if (!name) return null;
      const cleanName = name.trim();
      const key = cleanName.toLowerCase();
      if (!friendMap[key]) {
        friendMap[key] = {
          friendName: cleanName,
          theyOweYou: 0,
          youOweThem: 0,
          netBalance: 0,
          status: 'settled',
          unpaidCount: 0,
        };
      }
      return friendMap[key];
    };

    const enrichedBills = bills.map((b) => {
      const parts = participantsByBill[b.id] || [];
      const isUserPayer = (b.payer_type || 'user') === 'user';
      const myShare = decryptNumber(b.my_share, 0);
      const totalAmount = decryptNumber(b.total_amount, 0);
      const billTitle = decrypt(b.title);
      const paidByName = decrypt(b.paid_by_name) || (isUserPayer ? 'You' : 'Friend');

      totalBilled += totalAmount;

      let othersTotalShare = 0;
      let othersPaidShare = 0;
      let remainingToCollect = 0;

      const decryptedParts = parts.map((p) => {
        const share = decryptNumber(p.share_amount, 0);
        const paid = decryptNumber(p.amount_paid, 0);
        const pName = decrypt(p.participant_name);
        return {
          ...p,
          participant_name: pName,
          share_amount: share,
          amount_paid: paid,
          notes: decrypt(p.notes),
        };
      });

      if (isUserPayer) {
        totalPaidByMe += totalAmount;

        decryptedParts.forEach((p) => {
          othersTotalShare += p.share_amount;
          othersPaidShare += p.amount_paid;

          const fRec = getFriendRecord(p.participant_name);
          if (fRec) {
            if (!p.is_paid) {
              const unpaid = Math.max(0, p.share_amount - p.amount_paid);
              fRec.theyOweYou += unpaid;
              fRec.unpaidCount += 1;
              totalOwedToMe += unpaid;
            } else {
              totalRecovered += p.amount_paid;
            }
          }
        });

        remainingToCollect = Math.max(0, othersTotalShare - othersPaidShare);
      } else {
        const payerName = paidByName;
        const fRec = getFriendRecord(payerName);

        if (b.is_my_share_paid) {
          totalPaidByMe += myShare;
        } else {
          totalIOwe += myShare;
          if (fRec) {
            fRec.youOweThem += myShare;
            fRec.unpaidCount += 1;
          }
        }

        decryptedParts.forEach((p) => {
          othersTotalShare += p.share_amount;
          othersPaidShare += p.amount_paid;
        });
      }

      return {
        ...b,
        title: billTitle,
        my_share: myShare,
        total_amount: totalAmount,
        notes: decrypt(b.notes),
        account_name: decrypt(b.account_name),
        payer_type: b.payer_type || 'user',
        paid_by_name: paidByName,
        participants: decryptedParts,
        othersTotalShare,
        othersPaidShare,
        remainingToCollect,
      };
    });

    // Compute Net Balances for each friend (GPay style)
    const friendBalances = Object.values(friendMap).map((f) => {
      const net = Math.round((f.theyOweYou - f.youOweThem) * 100) / 100;
      let status = 'settled';
      if (net > 0) status = 'owes_you';
      else if (net < 0) status = 'you_owe';

      return {
        ...f,
        netBalance: net,
        status,
      };
    }).sort((a, b) => Math.abs(b.netBalance) - Math.abs(a.netBalance));

    const netGroupBalance = Math.round((totalOwedToMe - totalIOwe) * 100) / 100;

    res.status(200).json({
      success: true,
      summary: {
        totalBilled,
        totalPaidByMe,
        totalOwedToMe,
        totalIOwe,
        netGroupBalance,
        totalRecovered,
        activeBillsCount: enrichedBills.filter((b) => b.status !== 'settled').length,
        friendBalances,
      },
      splitBills: enrichedBills,
    });
  } catch (error) {
    console.error('Get split bills error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

// Create a split bill with Automatic Netting Off
exports.createSplitBill = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  let {
    account_id,
    title,
    total_amount,
    my_share,
    payer_type = 'user',
    paid_by_name = 'You',
    split_method = 'equal',
    bill_date,
    notes,
    participants,
  } = req.body;

  const isUserPayer = payer_type === 'user';
  if (!userId || !title || !total_amount) {
    return res.status(400).json({ success: false, error: 'User ID, Title, and Total amount are required' });
  }

  if (isUserPayer && (!participants || !Array.isArray(participants) || participants.length === 0)) {
    return res.status(400).json({ success: false, error: 'At least 1 participant is required when you pay the bill' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    // If account_id is missing, default to user's primary or first bank account
    if (!account_id) {
      const accRes = await client.query('SELECT id FROM public.accounts WHERE user_id = $1 ORDER BY is_primary DESC, id ASC LIMIT 1', [userId]);
      if (accRes.rows.length > 0) {
        account_id = accRes.rows[0].id;
      }
    }

    const numTotal = parseFloat(total_amount);
    const numMyShare = parseFloat(my_share) || 0;
    const cleanPaidBy = isUserPayer ? 'You' : (paid_by_name?.trim() || 'Friend');
    const isMySharePaid = isUserPayer ? true : false;

    const encTitle = encrypt(title.trim());
    const encTotal = encryptNumber(numTotal);
    const encMyShare = encryptNumber(numMyShare);
    const encNotes = encrypt(notes || null);
    const encPaidBy = encrypt(cleanPaidBy);

    // 1. Create split bill header
    const billRes = await client.query(
      `INSERT INTO public.split_bills (
        user_id, account_id, title, total_amount, my_share, 
        payer_type, paid_by_name, is_my_share_paid, split_method, status, bill_date, notes
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', COALESCE($10, CURRENT_DATE), $11)
       RETURNING *`,
      [
        userId,
        account_id || null,
        encTitle,
        encTotal,
        encMyShare,
        payer_type,
        encPaidBy,
        isMySharePaid,
        split_method,
        bill_date || null,
        encNotes,
      ]
    );

    const newBill = billRes.rows[0];

    // 2. Insert participants (if any)
    if (participants && Array.isArray(participants)) {
      for (const p of participants) {
        if (p.name && parseFloat(p.share) > 0) {
          const shareAmount = parseFloat(p.share);
          const encPartName = encrypt(p.name.trim());
          const encPartShare = encryptNumber(shareAmount);
          const encPartPaid = encryptNumber(0);
          const encPartNotes = p.notes ? encrypt(p.notes) : null;

          await client.query(
            `INSERT INTO public.split_bill_participants (split_bill_id, participant_name, participant_contact, share_amount, amount_paid, is_paid, notes)
             VALUES ($1, $2, $3, $4, $5, FALSE, $6)`,
            [newBill.id, encPartName, p.contact || null, encPartShare, encPartPaid, encPartNotes]
          );

          if (isUserPayer) {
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
      }
    }

    // 3. Ledger Updates & Google Pay Style Netting Check
    if (isUserPayer) {
      // User paid the full bill upfront -> debit user's bank account atomically
      if (account_id) {
        await adjustAccountBalance(client, account_id, -numTotal, userId);

        const encTxTitle = encrypt(`Party Bill: ${title}`);
        const encTxNotes = encrypt(notes || `Paid full bill of ₹${numTotal}`);
        await client.query(
          `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
           VALUES ($1, $2, 'expense', $3, COALESCE($4, CURRENT_DATE), $5, $6, 'Split Bill, Party')`,
          [userId, account_id, encTotal, bill_date || null, encTxTitle, encTxNotes]
        );
      }
      // Note: On "I Paid" bills, participants start as unpaid (is_paid = FALSE) so user can collect from them.
      // We do NOT auto-offset them here, preserving open checkboxes for collection.
    } else {
      // Friend paid the bill upfront!
      // Check who owes more money between user and this friend
      const owesUserRes = await client.query(
        `SELECT p.id, p.share_amount, p.amount_paid, p.split_bill_id, sb.title
         FROM public.split_bill_participants p
         JOIN public.split_bills sb ON p.split_bill_id = sb.id
         WHERE sb.user_id = $1 
           AND LOWER(TRIM(p.participant_name)) = LOWER($2)
           AND p.is_paid = FALSE
           AND (sb.payer_type = 'user' OR sb.payer_type IS NULL)
         ORDER BY p.id ASC`,
        [userId, cleanPaidBy]
      );

      let totalFriendOwesUser = 0;
      const unpaidFriendShares = owesUserRes.rows.map((r) => {
        const rem = Math.max(0, parseFloat(r.share_amount) - parseFloat(r.amount_paid || 0));
        totalFriendOwesUser += rem;
        return { ...r, remaining: rem };
      });

      if (totalFriendOwesUser >= numMyShare && numMyShare > 0) {
        // Friend owes user MORE (or equal) than user's share!
        // Settle user's share immediately without any bank account debit
        const settledNote = ` [Settled: ₹${numMyShare.toFixed(2)} netted against ${cleanPaidBy}'s debt to you]`;
        await client.query(
          `UPDATE public.split_bills
           SET is_my_share_paid = TRUE,
               my_share_paid_date = CURRENT_DATE,
               notes = COALESCE(notes, '') || $1
           WHERE id = $2`,
          [settledNote, newBill.id]
        );

        // Deduct user's share from friend's unpaid shares to user
        let needed = numMyShare;
        for (const share of unpaidFriendShares) {
          if (needed <= 0.009) break;
          const deduct = Math.min(share.remaining, needed);
          needed -= deduct;
          const newPaid = parseFloat(share.amount_paid || 0) + deduct;
          const isPaid = (share.remaining - deduct) <= 0.01;
          const partNote = ` [Netted ₹${deduct.toFixed(2)} against ${title}]`;

          await client.query(
            `UPDATE public.split_bill_participants
             SET amount_paid = $1, is_paid = $2, paid_date = CURRENT_DATE,
                 notes = COALESCE(notes, '') || $3,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $4`,
            [newPaid, isPaid, partNote, share.id]
          );

          // Check if previous split bill is now settled
          const unp = await client.query(
            `SELECT COUNT(*) FROM public.split_bill_participants WHERE split_bill_id = $1 AND is_paid = FALSE`,
            [share.split_bill_id]
          );
          if (parseInt(unp.rows[0].count, 10) === 0) {
            await client.query(
              `UPDATE public.split_bills SET status = 'settled', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
              [share.split_bill_id]
            );
          }
        }

        // Check if this new bill has no other unpaid participants
        const unpaidsOnNewBill = await client.query(
          `SELECT COUNT(*) FROM public.split_bill_participants WHERE split_bill_id = $1 AND is_paid = FALSE`,
          [newBill.id]
        );
        if (parseInt(unpaidsOnNewBill.rows[0].count, 10) === 0) {
          await client.query(
            `UPDATE public.split_bills SET status = 'settled', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
            [newBill.id]
          );
        }
      } else if (totalFriendOwesUser > 0 && totalFriendOwesUser < numMyShare) {
        // Friend owes user some money, but user owes more on this bill
        // Offset entire friend debt against user's share
        for (const share of unpaidFriendShares) {
          const deduct = share.remaining;
          const partNote = ` [Netted ₹${deduct.toFixed(2)} against ${title}]`;
          await client.query(
            `UPDATE public.split_bill_participants
             SET amount_paid = share_amount, is_paid = TRUE, paid_date = CURRENT_DATE,
                 notes = COALESCE(notes, '') || $1,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $2`,
            [partNote, share.id]
          );

          const unp = await client.query(
            `SELECT COUNT(*) FROM public.split_bill_participants WHERE split_bill_id = $1 AND is_paid = FALSE`,
            [share.split_bill_id]
          );
          if (parseInt(unp.rows[0].count, 10) === 0) {
            await client.query(
              `UPDATE public.split_bills SET status = 'settled', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
              [share.split_bill_id]
            );
          }
        }

        const remainingToPay = numMyShare - totalFriendOwesUser;
        const partialNote = ` [Netted ₹${totalFriendOwesUser.toFixed(2)} against ${cleanPaidBy}'s previous debt. Remaining share to pay: ₹${remainingToPay.toFixed(2)}]`;
        await client.query(
          `UPDATE public.split_bills
           SET notes = COALESCE(notes, '') || $1
           WHERE id = $2`,
          [partialNote, newBill.id]
        );
      }
    }

    await client.query('COMMIT');
    res.status(201).json({ success: true, message: 'Split bill created with automatic net offset!', splitBill: newBill });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Create split bill error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

// Settle / Toggle Participant payment (When a friend pays user for their share)
exports.updateParticipantPayment = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { participant_id, is_paid, receiving_account_id, notes } = req.body;

  if (!participant_id) {
    return res.status(400).json({ success: false, error: 'Participant ID is required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const pRes = await client.query(
      `SELECT p.*, sb.user_id, sb.title, sb.id as bill_id, sb.account_id as default_account_id
       FROM public.split_bill_participants p
       JOIN public.split_bills sb ON p.split_bill_id = sb.id
       WHERE p.id = $1 AND sb.user_id = $2
       FOR UPDATE`,
      [participant_id, userId]
    );

    if (pRes.rows.length === 0) {
      throw new Error('Participant or permission not found');
    }

    const p = pRes.rows[0];
    const targetAccountId = receiving_account_id || p.default_account_id;
    const share = parseFloat(p.share_amount || 0);
    const amountAlreadyPaid = parseFloat(p.amount_paid || 0);
    const remainingToCollect = Math.max(0, share - amountAlreadyPaid);

    if (is_paid) {
      if (p.is_paid) {
        await client.query('ROLLBACK');
        return res.status(200).json({ success: true, message: 'Payment already marked as received' });
      }

      const existTx = await client.query(
        `SELECT id FROM public.transactions WHERE user_id = $1 AND tags LIKE $2 LIMIT 1`,
        [userId, `%PartId:${participant_id}%`]
      );

      if (existTx.rows.length > 0) {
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

      // 2. Credit receiving wallet ONLY the remaining cash amount the friend owes (not double crediting any netted portion)
      if (targetAccountId && remainingToCollect > 0.009) {
        await client.query(
          `UPDATE public.accounts SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
          [remainingToCollect, targetAccountId, userId]
        );

        await client.query(
          `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
           VALUES ($1, $2, 'income', $3, CURRENT_DATE, $4, $5, $6)`,
          [
            userId,
            targetAccountId,
            remainingToCollect,
            `Split Received: ${p.participant_name}`,
            notes || `Reimbursement for ${p.title} (Remaining ₹${remainingToCollect.toFixed(2)})`,
            `Split Reimbursement, PartId:${participant_id}`,
          ]
        );
      }
    } else {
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

      // 2. Deduct from wallet what was previously credited
      if (targetAccountId && remainingToCollect > 0.009) {
        await client.query(
          `UPDATE public.accounts SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
          [remainingToCollect, targetAccountId, userId]
        );

        await client.query(
          `DELETE FROM public.transactions
           WHERE user_id = $1 AND (tags LIKE $2 OR (title = $3 AND type = 'income'))
           AND id = (SELECT id FROM public.transactions WHERE user_id = $1 AND (tags LIKE $2 OR title = $3) ORDER BY id DESC LIMIT 1)`,
          [userId, `%PartId:${participant_id}%`, `Split Received: ${p.participant_name}`]
        );
      }
    }

    // Check if entire bill is settled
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

// Pay My Share (When a friend paid for a bill and user repays their share)
exports.payMyShare = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { bill_id, paying_account_id, is_paid = true, notes } = req.body;

  if (!bill_id) {
    return res.status(400).json({ success: false, error: 'Bill ID is required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const billRes = await client.query(
      `SELECT * FROM public.split_bills WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [bill_id, userId]
    );

    if (billRes.rows.length === 0) {
      throw new Error('Split bill not found');
    }

    const bill = billRes.rows[0];
    const myShare = parseFloat(bill.my_share || 0);
    const targetAccountId = paying_account_id || bill.my_share_account_id || bill.account_id;

    if (is_paid) {
      if (bill.is_my_share_paid) {
        await client.query('ROLLBACK');
        return res.status(200).json({ success: true, message: 'Your share is already marked as paid' });
      }

      await client.query(
        `UPDATE public.split_bills
         SET is_my_share_paid = TRUE,
             my_share_paid_date = CURRENT_DATE,
             my_share_account_id = $1,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [targetAccountId, bill_id]
      );

      if (targetAccountId && myShare > 0) {
        await client.query(
          `UPDATE public.accounts SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
          [myShare, targetAccountId, userId]
        );

        await client.query(
          `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
           VALUES ($1, $2, 'expense', $3, CURRENT_DATE, $4, $5, $6)`,
          [
            userId,
            targetAccountId,
            myShare,
            `Split Paid to ${bill.paid_by_name || 'Friend'}`,
            notes || `My share for ${bill.title}`,
            `Split Repayment, BillId:${bill_id}`,
          ]
        );
      }
    } else {
      if (!bill.is_my_share_paid) {
        await client.query('ROLLBACK');
        return res.status(200).json({ success: true, message: 'Your share is already pending' });
      }

      await client.query(
        `UPDATE public.split_bills
         SET is_my_share_paid = FALSE,
             my_share_paid_date = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [bill_id]
      );

      if (targetAccountId && myShare > 0) {
        await client.query(
          `UPDATE public.accounts SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
          [myShare, targetAccountId, userId]
        );

        await client.query(
          `DELETE FROM public.transactions
           WHERE user_id = $1 AND (tags LIKE $2 OR title = $3)
           AND id = (SELECT id FROM public.transactions WHERE user_id = $1 AND (tags LIKE $2 OR title = $3) ORDER BY id DESC LIMIT 1)`,
          [userId, `%BillId:${bill_id}%`, `Split Paid to ${bill.paid_by_name || 'Friend'}`]
        );
      }
    }

    const unpaids = await client.query(
      `SELECT COUNT(*) FROM public.split_bill_participants WHERE split_bill_id = $1 AND is_paid = FALSE`,
      [bill_id]
    );
    const areParticipantsSettled = parseInt(unpaids.rows[0].count, 10) === 0;
    const isBillDone = is_paid && areParticipantsSettled;

    await client.query(
      `UPDATE public.split_bills SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
      [isBillDone ? 'settled' : 'active', bill_id]
    );

    await client.query('COMMIT');
    res.status(200).json({ success: true, message: is_paid ? 'Share paid and recorded in ledger!' : 'Share marked unpaid' });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Pay my share error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

// Settle Up with Friend (GPay 1-click Net Balance Settlement)
exports.settleFriendBalance = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { friend_name, settlement_type, account_id, amount, notes } = req.body;

  if (!userId || !friend_name || !account_id) {
    return res.status(400).json({ success: false, error: 'User ID, Friend Name, and Account are required' });
  }

  const cleanFriend = friend_name.trim();
  const settleAmount = parseFloat(amount) || 0;

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    if (settlement_type === 'receive') {
      if (settleAmount > 0) {
        await client.query(
          `UPDATE public.accounts SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
          [settleAmount, account_id, userId]
        );

        await client.query(
          `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
           VALUES ($1, $2, 'income', $3, CURRENT_DATE, $4, $5, 'Split Net Settlement')`,
          [
            userId,
            account_id,
            settleAmount,
            `Net Split Received: ${cleanFriend}`,
            notes || `GPay Net Settlement with ${cleanFriend}`,
          ]
        );
      }

      await client.query(
        `UPDATE public.split_bill_participants
         SET is_paid = TRUE, amount_paid = share_amount, paid_date = CURRENT_DATE, updated_at = CURRENT_TIMESTAMP
         WHERE id IN (
           SELECT p.id FROM public.split_bill_participants p
           JOIN public.split_bills sb ON p.split_bill_id = sb.id
           WHERE sb.user_id = $1 AND LOWER(TRIM(p.participant_name)) = LOWER($2) AND p.is_paid = FALSE
         )`,
        [userId, cleanFriend]
      );

      await client.query(
        `UPDATE public.split_bills
         SET is_my_share_paid = TRUE, my_share_paid_date = CURRENT_DATE, updated_at = CURRENT_TIMESTAMP
         WHERE user_id = $1 AND LOWER(TRIM(paid_by_name)) = LOWER($2) AND is_my_share_paid = FALSE`,
        [userId, cleanFriend]
      );
    } else {
      if (settleAmount > 0) {
        await client.query(
          `UPDATE public.accounts SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
          [settleAmount, account_id, userId]
        );

        await client.query(
          `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
           VALUES ($1, $2, 'expense', $3, CURRENT_DATE, $4, $5, 'Split Net Settlement')`,
          [
            userId,
            account_id,
            settleAmount,
            `Net Split Paid: ${cleanFriend}`,
            notes || `GPay Net Settlement with ${cleanFriend}`,
          ]
        );
      }

      await client.query(
        `UPDATE public.split_bills
         SET is_my_share_paid = TRUE, my_share_paid_date = CURRENT_DATE, my_share_account_id = $3, updated_at = CURRENT_TIMESTAMP
         WHERE user_id = $1 AND LOWER(TRIM(paid_by_name)) = LOWER($2) AND is_my_share_paid = FALSE`,
        [userId, cleanFriend, account_id]
      );

      await client.query(
        `UPDATE public.split_bill_participants
         SET is_paid = TRUE, amount_paid = share_amount, paid_date = CURRENT_DATE, updated_at = CURRENT_TIMESTAMP
         WHERE id IN (
           SELECT p.id FROM public.split_bill_participants p
           JOIN public.split_bills sb ON p.split_bill_id = sb.id
           WHERE sb.user_id = $1 AND LOWER(TRIM(p.participant_name)) = LOWER($2) AND p.is_paid = FALSE
         )`,
        [userId, cleanFriend]
      );
    }

    await client.query(`
      UPDATE public.split_bills sb
      SET status = 'settled', updated_at = CURRENT_TIMESTAMP
      WHERE sb.user_id = $1 AND sb.status = 'active'
        AND (sb.is_my_share_paid = TRUE OR sb.payer_type = 'user')
        AND NOT EXISTS (
          SELECT 1 FROM public.split_bill_participants p
          WHERE p.split_bill_id = sb.id AND p.is_paid = FALSE
        )
    `, [userId]);

    await client.query('COMMIT');
    res.status(200).json({ success: true, message: `All split balances with ${cleanFriend} successfully settled!` });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Settle friend error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

// Delete Split Bill and all related transactions, refunding balances
exports.deleteSplitBill = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id || req.body.user_id;
  const id = req.params.id || req.query.id || req.body.id;

  if (!userId || !id) {
    return res.status(400).json({ success: false, error: 'User ID and Split Bill ID are required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Fetch split bill
    const billRes = await client.query(
      `SELECT * FROM public.split_bills WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [id, userId]
    );

    if (billRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: 'Split bill not found' });
    }

    const bill = billRes.rows[0];
    const isUserPayer = (bill.payer_type || 'user') === 'user';
    const numTotal = parseFloat(bill.total_amount || 0);
    const numMyShare = parseFloat(bill.my_share || 0);

    // 2. If user was the payer (they paid numTotal upfront from their bank account)
    if (isUserPayer && bill.account_id && numTotal > 0) {
      // Refund the upfront bill debit back to user's bank account
      await client.query(
        `UPDATE public.accounts SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
        [numTotal, bill.account_id, userId]
      );
    }

    // 3. If friend was payer and user had paid their share
    if (!isUserPayer && bill.is_my_share_paid && numMyShare > 0) {
      const payingAccId = bill.my_share_account_id || bill.account_id;
      if (payingAccId) {
        // Revert my_share debit if an actual expense transaction was logged
        const txCheck = await client.query(
          `SELECT id, amount, account_id FROM public.transactions 
           WHERE user_id = $1 AND tags LIKE $2 AND type = 'expense'`,
          [userId, `%BillId:${id}%`]
        );
        for (const tx of txCheck.rows) {
          const amt = parseFloat(tx.amount || 0);
          await client.query(
            `UPDATE public.accounts SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
            [amt, tx.account_id, userId]
          );
        }
      }
    }

    // 4. Fetch participants and revert any received reimbursement payments that were credited
    const partsRes = await client.query(
      `SELECT * FROM public.split_bill_participants WHERE split_bill_id = $1`,
      [id]
    );

    for (const p of partsRes.rows) {
      const txRes = await client.query(
        `SELECT id, amount, account_id FROM public.transactions 
         WHERE user_id = $1 AND tags LIKE $2 AND type = 'income'`,
        [userId, `%PartId:${p.id}%`]
      );

      for (const tx of txRes.rows) {
        const amt = parseFloat(tx.amount || 0);
        await client.query(
          `UPDATE public.accounts SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3`,
          [amt, tx.account_id, userId]
        );
      }
    }

    // 5. Delete all transactions linked to this split bill and its participants
    await client.query(
      `DELETE FROM public.transactions 
       WHERE user_id = $1 AND (
         tags LIKE $2 OR 
         title = $3 OR 
         tags LIKE $4
       )`,
      [
        userId,
        `%BillId:${id}%`,
        `Party Bill: ${bill.title}`,
        `%Split Reimbursement%`,
      ]
    );

    // Also specifically delete by PartIds
    if (partsRes.rows.length > 0) {
      for (const p of partsRes.rows) {
        await client.query(
          `DELETE FROM public.transactions WHERE user_id = $1 AND tags LIKE $2`,
          [userId, `%PartId:${p.id}%`]
        );
      }
    }

    // 6. Delete reminders/notifications
    await client.query(
      `DELETE FROM public.reminders_notifications 
       WHERE user_id = $1 AND reference_type = 'split_bill' AND reference_id = $2`,
      [userId, id]
    );

    // 7. Delete participants and split bill
    await client.query(`DELETE FROM public.split_bill_participants WHERE split_bill_id = $1`, [id]);
    await client.query(`DELETE FROM public.split_bills WHERE id = $1 AND user_id = $2`, [id, userId]);

    await client.query('COMMIT');
    res.status(200).json({ success: true, message: 'Split bill and all associated transactions deleted successfully' });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Delete split bill error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

// Update split bill details (title, notes, bill_date)
exports.updateSplitBill = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { id } = req.params;
  const { title, notes, bill_date } = req.body;

  if (!userId || !id) {
    return res.status(400).json({ success: false, error: 'User ID and Split Bill ID are required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const billRes = await client.query(
      `SELECT * FROM public.split_bills WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [id, userId]
    );

    if (billRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: 'Split bill not found' });
    }

    const oldBill = billRes.rows[0];
    const newTitle = title !== undefined ? title.trim() : oldBill.title;
    const newNotes = notes !== undefined ? encrypt(notes) : oldBill.notes;
    const newDate = bill_date || oldBill.bill_date;

    const updatedBillRes = await client.query(
      `UPDATE public.split_bills
       SET title = $1, notes = $2, bill_date = $3, updated_at = CURRENT_TIMESTAMP
       WHERE id = $4 AND user_id = $5
       RETURNING *`,
      [newTitle, newNotes, newDate, id, userId]
    );

    // If title or date changed, update linked main transaction if any
    if (newTitle !== oldBill.title || newDate !== oldBill.bill_date) {
      await client.query(
        `UPDATE public.transactions
         SET title = $1, transaction_date = $2, updated_at = CURRENT_TIMESTAMP
         WHERE user_id = $3 AND (tags LIKE $4 OR title = $5)`,
        [
          `Party Bill: ${newTitle}`,
          newDate,
          userId,
          `%SplitId:${id}%`,
          `Party Bill: ${oldBill.title}`,
        ]
      );
    }

    await client.query('COMMIT');
    const decryptedBill = decryptRow(updatedBillRes.rows[0], ['notes']);
    res.status(200).json({
      success: true,
      message: 'Split bill updated successfully',
      splitBill: decryptedBill,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Update split bill error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

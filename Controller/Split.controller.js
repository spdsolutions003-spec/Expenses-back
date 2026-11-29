const db = require('../db');
const { encrypt, decrypt, encryptNumber, decryptNumber, decryptRow, decryptRows } = require('../utils/crypto');
const { adjustAccountBalance, reconcileAccountBalances } = require('../utils/accountHelper');

// Automatically offset mutual debts between user and a friend (Google Pay Net Offset Engine)
async function autoOffsetFriendDebts(client, userId, friendName) {
  if (!friendName || !friendName.trim()) return;
  const cleanFriend = friendName.trim();

  try {
    // 1. Unpaid shares the friend owes user (user was payer)
    const owesUserRes = await client.query(
      `SELECT p.id, p.participant_name, p.share_amount, p.amount_paid, p.split_bill_id, p.notes, sb.title
       FROM public.split_bill_participants p
       JOIN public.split_bills sb ON p.split_bill_id = sb.id
       WHERE sb.user_id = $1 
         AND p.is_paid = FALSE
         AND (sb.payer_type = 'user' OR sb.payer_type IS NULL)
       ORDER BY p.id ASC`,
      [userId]
    );

    // 2. Unpaid shares user owes this friend (friend was payer)
    const userOwesRes = await client.query(
      `SELECT sb.id, sb.paid_by_name, sb.my_share, sb.title, sb.notes
       FROM public.split_bills sb
       WHERE sb.user_id = $1
         AND sb.payer_type = 'friend'
         AND sb.is_my_share_paid = FALSE
       ORDER BY sb.id ASC`,
      [userId]
    );

    const friendDebtRows = [];
    for (const r of owesUserRes.rows) {
      const pName = (decrypt(r.participant_name) || '').trim().toLowerCase();
      if (pName === cleanFriend.toLowerCase()) {
        const share = decryptNumber(r.share_amount, 0);
        const paid = decryptNumber(r.amount_paid, 0);
        friendDebtRows.push({
          ...r,
          remaining: Math.max(0, share - paid),
          share,
          paid,
        });
      }
    }

    const userDebtRows = [];
    for (const r of userOwesRes.rows) {
      const payer = (decrypt(r.paid_by_name) || '').trim().toLowerCase();
      if (payer === cleanFriend.toLowerCase()) {
        const myShare = decryptNumber(r.my_share, 0);
        userDebtRows.push({
          ...r,
          remaining: myShare,
        });
      }
    }

    let fIdx = 0;
    let uIdx = 0;

    while (fIdx < friendDebtRows.length && uIdx < userDebtRows.length) {
      const fDebt = friendDebtRows[fIdx];
      const uDebt = userDebtRows[uIdx];

      const offsetAmount = Math.min(fDebt.remaining, uDebt.remaining);

      if (offsetAmount > 0.009) {
        // Offset friend's debt to user
        fDebt.remaining -= offsetAmount;
        const newAmountPaid = fDebt.paid + offsetAmount;
        const isPaid = fDebt.remaining <= 0.01;
        const encAmountPaid = encryptNumber(newAmountPaid);
        const uTitle = decrypt(uDebt.title) || 'Trip';
        const fTitle = decrypt(fDebt.title) || 'Trip';
        const currentPNotes = decrypt(fDebt.notes) || '';
        const newPNotes = encrypt(currentPNotes + ` [Auto-offset ₹${offsetAmount.toFixed(2)} against ${uTitle}]`);

        await client.query(
          `UPDATE public.split_bill_participants
           SET amount_paid = $1, is_paid = $2, paid_date = CURRENT_DATE, notes = $3, updated_at = CURRENT_TIMESTAMP
           WHERE id = $4`,
          [encAmountPaid, isPaid, newPNotes, fDebt.id]
        );

        // Offset user's debt to friend
        uDebt.remaining -= offsetAmount;
        const isUserPaid = uDebt.remaining <= 0.01;

        if (isUserPaid) {
          const currentBNotes = decrypt(uDebt.notes) || '';
          const newBNotes = encrypt(currentBNotes + ` [Auto-offset ₹${offsetAmount.toFixed(2)} against ${fTitle}]`);
          await client.query(
            `UPDATE public.split_bills
             SET is_my_share_paid = TRUE, my_share_paid_date = CURRENT_DATE, notes = $1, updated_at = CURRENT_TIMESTAMP
             WHERE id = $2`,
            [newBNotes, uDebt.id]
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
            if (!p.is_paid && b.status !== 'settled') {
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

        if (b.is_my_share_paid || b.status === 'settled') {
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
      if (net > 0.009) status = 'owes_you';
      else if (net < -0.009) status = 'you_owe';

      return {
        ...f,
        netBalance: net,
        status,
      };
    }).sort((a, b) => {
      if (a.status !== 'settled' && b.status === 'settled') return -1;
      if (a.status === 'settled' && b.status !== 'settled') return 1;
      return Math.abs(b.netBalance) - Math.abs(a.netBalance);
    });

    const netGroupBalance = Math.round((totalOwedToMe - totalIOwe) * 100) / 100;

    res.status(200).json({
      success: true,
      summary: {
        totalBilled: Math.round(totalBilled * 100) / 100,
        totalPaidByMe: Math.round(totalPaidByMe * 100) / 100,
        totalOwedToMe: Math.round(totalOwedToMe * 100) / 100,
        totalIOwe: Math.round(totalIOwe * 100) / 100,
        netGroupBalance,
        totalRecovered: Math.round(totalRecovered * 100) / 100,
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

// Create a split bill with automatic net offset & ledger synchronization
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
      if (account_id) {
        await adjustAccountBalance(client, account_id, -numTotal, userId);

        const encTxTitle = encrypt(`Party Bill: ${title.trim()}`);
        const encTxNotes = encrypt(notes || `Paid full bill of ₹${numTotal}`);
        const encTxTags = encrypt(`Split Bill, BillId:${newBill.id}`);
        await client.query(
          `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
           VALUES ($1, $2, 'expense', $3, COALESCE($4, CURRENT_DATE), $5, $6, $7)`,
          [userId, account_id, encTotal, bill_date || null, encTxTitle, encTxNotes, encTxTags]
        );
      }
    } else {
      // Friend paid the bill upfront -> Run automatic net debt offset
      await autoOffsetFriendDebts(client, userId, cleanPaidBy);
    }

    await reconcileAccountBalances(client, userId);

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
    const share = decryptNumber(p.share_amount, 0);
    const amountAlreadyPaid = decryptNumber(p.amount_paid, 0);
    const remainingToCollect = Math.max(0, share - amountAlreadyPaid);

    // Fetch user transactions for this account to safely check / delete existing transactions
    const txRes = await client.query(
      `SELECT id, tags, title FROM public.transactions WHERE user_id = $1 AND account_id = $2`,
      [userId, targetAccountId]
    );

    const existingTxIds = [];
    for (const t of txRes.rows) {
      const dTags = (decrypt(t.tags) || '').toLowerCase();
      if (dTags.includes(`partid:${participant_id}`)) {
        existingTxIds.push(t.id);
      }
    }

    if (is_paid) {
      if (p.is_paid && existingTxIds.length > 0) {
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

      // 2. Credit receiving bank account ONLY if not previously credited
      if (targetAccountId && remainingToCollect > 0.009 && existingTxIds.length === 0) {
        await adjustAccountBalance(client, targetAccountId, remainingToCollect, userId);

        const encRemaining = encryptNumber(remainingToCollect);
        const pName = decrypt(p.participant_name) || 'Friend';
        const billTitle = decrypt(p.title) || 'Split Bill';
        const encTitle = encrypt(`Split Received: ${pName}`);
        const encNotes = encrypt(notes || `Reimbursement for ${billTitle} (Remaining ₹${remainingToCollect.toFixed(2)})`);
        const encTags = encrypt(`Split Reimbursement, PartId:${participant_id}`);

        await client.query(
          `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
           VALUES ($1, $2, 'income', $3, CURRENT_DATE, $4, $5, $6)`,
          [
            userId,
            targetAccountId,
            encRemaining,
            encTitle,
            encNotes,
            encTags,
          ]
        );
      }
    } else {
      // 1. Mark as unpaid
      const encZero = encryptNumber(0);
      await client.query(
        `UPDATE public.split_bill_participants
         SET is_paid = FALSE, amount_paid = $1, paid_date = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [encZero, participant_id]
      );

      // 2. Revert credit from bank account and delete transaction
      if (existingTxIds.length > 0) {
        await client.query(
          `DELETE FROM public.transactions WHERE id = ANY($1::int[]) AND user_id = $2`,
          [existingTxIds, userId]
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

    // Keep bank balances 100% reconciled to the ledger
    await reconcileAccountBalances(client, userId);

    await client.query('COMMIT');
    res.status(200).json({ success: true, message: is_paid ? 'Payment marked received and synchronized with bank!' : 'Payment marked pending and reversed from bank' });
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
    const myShare = decryptNumber(bill.my_share, 0);
    const targetAccountId = paying_account_id || bill.my_share_account_id || bill.account_id;

    // Fetch user transactions for this account to check existing transactions
    const txRes = await client.query(
      `SELECT id, tags, title FROM public.transactions WHERE user_id = $1 AND account_id = $2`,
      [userId, targetAccountId]
    );

    const existingTxIds = [];
    for (const t of txRes.rows) {
      const dTags = (decrypt(t.tags) || '').toLowerCase();
      if (dTags.includes(`billid:${bill_id}`) && dTags.includes('split repayment')) {
        existingTxIds.push(t.id);
      }
    }

    if (is_paid) {
      await client.query(
        `UPDATE public.split_bills
         SET is_my_share_paid = TRUE,
             my_share_paid_date = CURRENT_DATE,
             my_share_account_id = $1,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [targetAccountId, bill_id]
      );

      if (targetAccountId && myShare > 0 && existingTxIds.length === 0) {
        await adjustAccountBalance(client, targetAccountId, -myShare, userId);

        const encShareAmt = encryptNumber(myShare);
        const payerName = decrypt(bill.paid_by_name) || 'Friend';
        const billTitle = decrypt(bill.title) || 'Split Bill';
        const encTitle = encrypt(`Split Paid to ${payerName}`);
        const encNotes = encrypt(notes || `My share for ${billTitle}`);
        const encTags = encrypt(`Split Repayment, BillId:${bill_id}`);

        await client.query(
          `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
           VALUES ($1, $2, 'expense', $3, CURRENT_DATE, $4, $5, $6)`,
          [
            userId,
            targetAccountId,
            encShareAmt,
            encTitle,
            encNotes,
            encTags,
          ]
        );
      }
    } else {
      await client.query(
        `UPDATE public.split_bills
         SET is_my_share_paid = FALSE,
             my_share_paid_date = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [bill_id]
      );

      if (existingTxIds.length > 0) {
        await client.query(
          `DELETE FROM public.transactions WHERE id = ANY($1::int[]) AND user_id = $2`,
          [existingTxIds, userId]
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

    // Keep bank balances 100% reconciled to the ledger
    await reconcileAccountBalances(client, userId);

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

    // 1. Fetch all unpaid participants for this user to match decrypted friend name
    const allPartsRes = await client.query(
      `SELECT p.id, p.participant_name, p.share_amount, p.split_bill_id
       FROM public.split_bill_participants p
       JOIN public.split_bills sb ON p.split_bill_id = sb.id
       WHERE sb.user_id = $1 AND p.is_paid = FALSE`,
      [userId]
    );

    const matchingPartIds = [];
    for (const p of allPartsRes.rows) {
      const pName = (decrypt(p.participant_name) || '').trim().toLowerCase();
      if (pName === cleanFriend.toLowerCase()) {
        matchingPartIds.push(p);
      }
    }

    // 2. Fetch all bills for this user where friend was payer and user share is unpaid
    const allBillsRes = await client.query(
      `SELECT id, paid_by_name, my_share
       FROM public.split_bills
       WHERE user_id = $1 AND is_my_share_paid = FALSE`,
      [userId]
    );

    const matchingBillIds = [];
    for (const b of allBillsRes.rows) {
      const payer = (decrypt(b.paid_by_name) || '').trim().toLowerCase();
      if (payer === cleanFriend.toLowerCase()) {
        matchingBillIds.push(b.id);
      }
    }

    // Idempotency check: see if net settlement transaction already recorded today
    const recentTx = await client.query(
      `SELECT id, title, tags FROM public.transactions 
       WHERE user_id = $1 AND account_id = $2 AND transaction_date = CURRENT_DATE`,
      [userId, account_id]
    );

    const alreadySettled = recentTx.rows.some((t) => {
      const dTitle = (decrypt(t.title) || '').toLowerCase();
      const dTags = (decrypt(t.tags) || '').toLowerCase();
      return dTags.includes('split net settlement') && dTitle.includes(cleanFriend.toLowerCase());
    });

    if (settlement_type === 'receive') {
      if (settleAmount > 0 && !alreadySettled) {
        const encSettleAmt = encryptNumber(settleAmount);
        const encTitle = encrypt(`Net Split Received: ${cleanFriend}`);
        const encNotes = encrypt(notes || `GPay Net Settlement with ${cleanFriend}`);
        const encTags = encrypt(`Split Net Settlement: ${cleanFriend}`);

        await adjustAccountBalance(client, account_id, settleAmount, userId);
        await client.query(
          `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
           VALUES ($1, $2, 'income', $3, CURRENT_DATE, $4, $5, $6)`,
          [
            userId,
            account_id,
            encSettleAmt,
            encTitle,
            encNotes,
            encTags,
          ]
        );
      }

      // Mark matched participants as paid
      for (const p of matchingPartIds) {
        await client.query(
          `UPDATE public.split_bill_participants
           SET is_paid = TRUE, amount_paid = share_amount, paid_date = CURRENT_DATE, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [p.id]
        );
      }

      // Mark matched user share in bills as paid
      for (const bId of matchingBillIds) {
        await client.query(
          `UPDATE public.split_bills
           SET is_my_share_paid = TRUE, my_share_paid_date = CURRENT_DATE, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [bId]
        );
      }
    } else {
      if (settleAmount > 0 && !alreadySettled) {
        const encSettleAmt = encryptNumber(settleAmount);
        const encTitle = encrypt(`Net Split Paid: ${cleanFriend}`);
        const encNotes = encrypt(notes || `GPay Net Settlement with ${cleanFriend}`);
        const encTags = encrypt(`Split Net Settlement: ${cleanFriend}`);

        await adjustAccountBalance(client, account_id, -settleAmount, userId);
        await client.query(
          `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
           VALUES ($1, $2, 'expense', $3, CURRENT_DATE, $4, $5, $6)`,
          [
            userId,
            account_id,
            encSettleAmt,
            encTitle,
            encNotes,
            encTags,
          ]
        );
      }

      for (const bId of matchingBillIds) {
        await client.query(
          `UPDATE public.split_bills
           SET is_my_share_paid = TRUE, my_share_paid_date = CURRENT_DATE, my_share_account_id = $1, updated_at = CURRENT_TIMESTAMP
           WHERE id = $2`,
          [account_id, bId]
        );
      }

      for (const p of matchingPartIds) {
        await client.query(
          `UPDATE public.split_bill_participants
           SET is_paid = TRUE, amount_paid = share_amount, paid_date = CURRENT_DATE, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [p.id]
        );
      }
    }

    // Update status to 'settled' for all active bills that are now fully paid
    const activeBillsRes = await client.query(
      `SELECT sb.id, sb.payer_type, sb.is_my_share_paid
       FROM public.split_bills sb
       WHERE sb.user_id = $1 AND sb.status = 'active'`,
      [userId]
    );

    for (const ab of activeBillsRes.rows) {
      const unpaids = await client.query(
        `SELECT COUNT(*) FROM public.split_bill_participants WHERE split_bill_id = $1 AND is_paid = FALSE`,
        [ab.id]
      );
      const isParticipantsDone = parseInt(unpaids.rows[0].count, 10) === 0;
      const isUserDone = ab.is_my_share_paid || ab.payer_type === 'user';
      if (isParticipantsDone && isUserDone) {
        await client.query(
          `UPDATE public.split_bills SET status = 'settled', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [ab.id]
        );
      }
    }

    // Keep bank balances 100% reconciled to the ledger
    await reconcileAccountBalances(client, userId);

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

// Delete Split Bill and all related transactions, auto-reconciling balances
exports.deleteSplitBill = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id || req.body.user_id;
  const id = req.params.id || req.query.id || req.body.id;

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

    const bill = billRes.rows[0];
    const billTitle = (decrypt(bill.title) || '').trim().toLowerCase();

    // Fetch participants
    const partsRes = await client.query(
      `SELECT id FROM public.split_bill_participants WHERE split_bill_id = $1`,
      [id]
    );
    const partIdStrs = partsRes.rows.map((p) => `partid:${p.id}`);

    // Fetch user transactions to locate linked transactions using in-memory decryption
    const txRes = await client.query(
      `SELECT id, title, tags, notes FROM public.transactions WHERE user_id = $1`,
      [userId]
    );

    const txIdsToDelete = [];
    for (const t of txRes.rows) {
      const title = (decrypt(t.title) || '').trim().toLowerCase();
      const tags = (decrypt(t.tags) || '').trim().toLowerCase();
      const notes = (decrypt(t.notes) || '').trim().toLowerCase();

      const matchesBill = tags.includes(`billid:${id}`) || tags.includes(`splitid:${id}`) || (billTitle && title.includes(billTitle));
      const matchesPart = partIdStrs.some((tagStr) => tags.includes(tagStr) || notes.includes(tagStr));

      if (matchesBill || matchesPart) {
        txIdsToDelete.push(t.id);
      }
    }

    if (txIdsToDelete.length > 0) {
      await client.query(
        `DELETE FROM public.transactions WHERE id = ANY($1::int[]) AND user_id = $2`,
        [txIdsToDelete, userId]
      );
    }

    // Delete reminders/notifications
    await client.query(
      `DELETE FROM public.reminders_notifications 
       WHERE user_id = $1 AND reference_type = 'split_bill' AND reference_id = $2`,
      [userId, id]
    );

    // Delete participants and split bill
    await client.query(`DELETE FROM public.split_bill_participants WHERE split_bill_id = $1`, [id]);
    await client.query(`DELETE FROM public.split_bills WHERE id = $1 AND user_id = $2`, [id, userId]);

    // Reconcile and auto-heal bank balances directly from the remaining clean ledger
    await reconcileAccountBalances(client, userId);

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
    const oldTitle = decrypt(oldBill.title);
    const newTitle = title !== undefined ? title.trim() : oldTitle;
    const encTitle = encrypt(newTitle);
    const newNotes = notes !== undefined ? encrypt(notes) : oldBill.notes;
    const newDate = bill_date || oldBill.bill_date;

    const updatedBillRes = await client.query(
      `UPDATE public.split_bills
       SET title = $1, notes = $2, bill_date = $3, updated_at = CURRENT_TIMESTAMP
       WHERE id = $4 AND user_id = $5
       RETURNING *`,
      [encTitle, newNotes, newDate, id, userId]
    );

    // If title or date changed, update linked transactions
    if (newTitle !== oldTitle || newDate !== oldBill.bill_date) {
      const txRes = await client.query(
        `SELECT id, tags, title FROM public.transactions WHERE user_id = $1`,
        [userId]
      );
      const matchingTx = [];
      for (const t of txRes.rows) {
        const dTags = (decrypt(t.tags) || '').toLowerCase();
        const dTitle = (decrypt(t.title) || '').toLowerCase();
        if (dTags.includes(`billid:${id}`) || dTags.includes(`splitid:${id}`) || (oldTitle && dTitle.includes(oldTitle.toLowerCase()))) {
          matchingTx.push(t.id);
        }
      }
      if (matchingTx.length > 0) {
        const encUpdatedTitle = encrypt(`Party Bill: ${newTitle}`);
        await client.query(
          `UPDATE public.transactions
           SET title = $1, transaction_date = $2, updated_at = CURRENT_TIMESTAMP
           WHERE id = ANY($3::int[]) AND user_id = $4`,
          [encUpdatedTitle, newDate, matchingTx, userId]
        );
      }
    }

    await client.query('COMMIT');
    const decryptedBill = decryptRow(updatedBillRes.rows[0], ['title', 'notes']);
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

// Audit and synchronize all split bills, participant payments, and net settlements with bank accounts
exports.syncSplitWithBank = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id || req.body.user_id;

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Fetch user accounts
    const accsRes = await client.query(
      `SELECT id FROM public.accounts WHERE user_id = $1 ORDER BY is_primary DESC, id ASC`,
      [userId]
    );
    if (accsRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, error: 'No bank account found' });
    }
    const defaultAccountId = accsRes.rows[0].id;

    // 2. Fetch all split bills
    const billsRes = await client.query(
      `SELECT * FROM public.split_bills WHERE user_id = $1`,
      [userId]
    );

    // 3. Fetch all participants
    const partsRes = await client.query(
      `SELECT p.*, sb.account_id as bill_account_id, sb.title as bill_title
       FROM public.split_bill_participants p
       JOIN public.split_bills sb ON p.split_bill_id = sb.id
       WHERE sb.user_id = $1`,
      [userId]
    );

    // 4. Fetch all transactions for this user
    const txRes = await client.query(
      `SELECT id, account_id, type, amount, title, tags FROM public.transactions WHERE user_id = $1`,
      [userId]
    );

    const decryptedTxs = txRes.rows.map((t) => ({
      id: t.id,
      account_id: t.account_id,
      type: t.type,
      amount: decryptNumber(t.amount, 0),
      title: (decrypt(t.title) || '').toLowerCase(),
      tags: (decrypt(t.tags) || '').toLowerCase(),
    }));

    let syncedCount = 0;

    // Audit Bills where User was Payer -> Expense transaction
    for (const b of billsRes.rows) {
      const isUserPayer = (b.payer_type || 'user') === 'user';
      const totalAmt = decryptNumber(b.total_amount, 0);
      const bTitle = decrypt(b.title) || 'Split Bill';
      const targetAcc = b.account_id || defaultAccountId;

      if (isUserPayer && totalAmt > 0 && targetAcc) {
        const hasBillTx = decryptedTxs.some(
          (t) =>
            t.account_id === targetAcc &&
            t.type === 'expense' &&
            (t.tags.includes(`billid:${b.id}`) || t.title.includes(bTitle.toLowerCase()))
        );

        if (!hasBillTx) {
          const encAmt = encryptNumber(totalAmt);
          const encTitle = encrypt(`Party Bill: ${bTitle}`);
          const encNotes = encrypt(`Full bill paid upfront`);
          const encTags = encrypt(`Split Bill, BillId:${b.id}`);

          await client.query(
            `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
             VALUES ($1, $2, 'expense', $3, COALESCE($4, CURRENT_DATE), $5, $6, $7)`,
            [userId, targetAcc, encAmt, b.bill_date || null, encTitle, encNotes, encTags]
          );
          syncedCount++;
        }
      } else if (!isUserPayer && b.is_my_share_paid) {
        // Friend was payer and user paid their share -> Expense transaction
        const myShare = decryptNumber(b.my_share, 0);
        const payerName = decrypt(b.paid_by_name) || 'Friend';
        const shareAcc = b.my_share_account_id || b.account_id || defaultAccountId;

        if (myShare > 0 && shareAcc) {
          const hasShareTx = decryptedTxs.some(
            (t) =>
              t.account_id === shareAcc &&
              t.type === 'expense' &&
              (t.tags.includes(`billid:${b.id}`) && t.tags.includes('split repayment'))
          );

          if (!hasShareTx) {
            const encAmt = encryptNumber(myShare);
            const encTitle = encrypt(`Split Paid to ${payerName}`);
            const encNotes = encrypt(`My share for ${bTitle}`);
            const encTags = encrypt(`Split Repayment, BillId:${b.id}`);

            await client.query(
              `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
               VALUES ($1, $2, 'expense', $3, COALESCE($4, CURRENT_DATE), $5, $6, $7)`,
              [userId, shareAcc, encAmt, b.my_share_paid_date || b.bill_date || null, encTitle, encNotes, encTags]
            );
            syncedCount++;
          }
        }
      }
    }

    // Audit Participants who have paid -> Income reimbursement transaction
    for (const p of partsRes.rows) {
      if (p.is_paid) {
        const shareAmt = decryptNumber(p.share_amount, 0);
        const pName = decrypt(p.participant_name) || 'Friend';
        const billTitle = decrypt(p.bill_title) || 'Split Bill';
        const targetAcc = p.bill_account_id || defaultAccountId;

        if (shareAmt > 0 && targetAcc) {
          const hasPartTx = decryptedTxs.some(
            (t) =>
              t.account_id === targetAcc &&
              t.type === 'income' &&
              t.tags.includes(`partid:${p.id}`)
          );

          if (!hasPartTx) {
            const encAmt = encryptNumber(shareAmt);
            const encTitle = encrypt(`Split Received: ${pName}`);
            const encNotes = encrypt(`Reimbursement for ${billTitle}`);
            const encTags = encrypt(`Split Reimbursement, PartId:${p.id}`);

            await client.query(
              `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
               VALUES ($1, $2, 'income', $3, COALESCE($4, CURRENT_DATE), $5, $6, $7)`,
              [userId, targetAcc, encAmt, p.paid_date || null, encTitle, encNotes, encTags]
            );
            syncedCount++;
          }
        }
      }
    }

    // Auto-update settled status for all bills where all shares are paid
    for (const b of billsRes.rows) {
      const unpaids = await client.query(
        `SELECT COUNT(*) FROM public.split_bill_participants WHERE split_bill_id = $1 AND is_paid = FALSE`,
        [b.id]
      );
      const isParticipantsDone = parseInt(unpaids.rows[0].count, 10) === 0;
      const isUserDone = b.is_my_share_paid || (b.payer_type || 'user') === 'user';
      const targetStatus = isParticipantsDone && isUserDone ? 'settled' : 'active';
      if (b.status !== targetStatus) {
        await client.query(
          `UPDATE public.split_bills SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
          [targetStatus, b.id]
        );
      }
    }

    // Reconcile and auto-heal all bank balances directly from the verified ledger
    await reconcileAccountBalances(client, userId);

    await client.query('COMMIT');
    res.status(200).json({
      success: true,
      message: `Bank synchronization complete! Reconciled ${syncedCount} split transactions and synchronized all bank balances.`,
      syncedCount,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Sync split with bank error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};


// Audit and synchronize all split bills, participant payments, and net settlements with bank accounts
exports.syncSplitWithBank = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id || req.body.user_id;

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Fetch user accounts
    const accsRes = await client.query(
      `SELECT id FROM public.accounts WHERE user_id = $1 ORDER BY is_primary DESC, id ASC`,
      [userId]
    );
    if (accsRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, error: 'No bank account found' });
    }
    const defaultAccountId = accsRes.rows[0].id;

    // 2. Fetch all split bills
    const billsRes = await client.query(
      `SELECT * FROM public.split_bills WHERE user_id = $1`,
      [userId]
    );

    // 3. Fetch all participants
    const partsRes = await client.query(
      `SELECT p.*, sb.account_id as bill_account_id, sb.title as bill_title
       FROM public.split_bill_participants p
       JOIN public.split_bills sb ON p.split_bill_id = sb.id
       WHERE sb.user_id = $1`,
      [userId]
    );

    // 4. Fetch all transactions for this user
    const txRes = await client.query(
      `SELECT id, account_id, type, amount, title, tags FROM public.transactions WHERE user_id = $1`,
      [userId]
    );

    const decryptedTxs = txRes.rows.map((t) => ({
      id: t.id,
      account_id: t.account_id,
      type: t.type,
      amount: decryptNumber(t.amount, 0),
      title: (decrypt(t.title) || '').toLowerCase(),
      tags: (decrypt(t.tags) || '').toLowerCase(),
    }));

    let syncedCount = 0;

    // Audit Bills where User was Payer -> Expense transaction
    for (const b of billsRes.rows) {
      const isUserPayer = (b.payer_type || 'user') === 'user';
      const totalAmt = decryptNumber(b.total_amount, 0);
      const bTitle = decrypt(b.title) || 'Split Bill';
      const targetAcc = b.account_id || defaultAccountId;

      if (isUserPayer && totalAmt > 0 && targetAcc) {
        const hasBillTx = decryptedTxs.some(
          (t) =>
            t.account_id === targetAcc &&
            t.type === 'expense' &&
            (t.tags.includes(`billid:${b.id}`) || t.title.includes(bTitle.toLowerCase()))
        );

        if (!hasBillTx) {
          const encAmt = encryptNumber(totalAmt);
          const encTitle = encrypt(`Party Bill: ${bTitle}`);
          const encNotes = encrypt(`Full bill paid upfront`);
          const encTags = encrypt(`Split Bill, BillId:${b.id}`);

          await client.query(
            `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
             VALUES ($1, $2, 'expense', $3, COALESCE($4, CURRENT_DATE), $5, $6, $7)`,
            [userId, targetAcc, encAmt, b.bill_date || null, encTitle, encNotes, encTags]
          );
          syncedCount++;
        }
      } else if (!isUserPayer && b.is_my_share_paid) {
        // Friend was payer and user paid their share -> Expense transaction
        const myShare = decryptNumber(b.my_share, 0);
        const payerName = decrypt(b.paid_by_name) || 'Friend';
        const shareAcc = b.my_share_account_id || b.account_id || defaultAccountId;

        if (myShare > 0 && shareAcc) {
          const hasShareTx = decryptedTxs.some(
            (t) =>
              t.account_id === shareAcc &&
              t.type === 'expense' &&
              (t.tags.includes(`billid:${b.id}`) && t.tags.includes('split repayment'))
          );

          if (!hasShareTx) {
            const encAmt = encryptNumber(myShare);
            const encTitle = encrypt(`Split Paid to ${payerName}`);
            const encNotes = encrypt(`My share for ${bTitle}`);
            const encTags = encrypt(`Split Repayment, BillId:${b.id}`);

            await client.query(
              `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
               VALUES ($1, $2, 'expense', $3, COALESCE($4, CURRENT_DATE), $5, $6, $7)`,
              [userId, shareAcc, encAmt, b.my_share_paid_date || b.bill_date || null, encTitle, encNotes, encTags]
            );
            syncedCount++;
          }
        }
      }
    }

    // Audit Participants who have paid -> Income reimbursement transaction
    for (const p of partsRes.rows) {
      if (p.is_paid) {
        const shareAmt = decryptNumber(p.share_amount, 0);
        const pName = decrypt(p.participant_name) || 'Friend';
        const billTitle = decrypt(p.bill_title) || 'Split Bill';
        const targetAcc = p.bill_account_id || defaultAccountId;

        if (shareAmt > 0 && targetAcc) {
          const hasPartTx = decryptedTxs.some(
            (t) =>
              t.account_id === targetAcc &&
              t.type === 'income' &&
              t.tags.includes(`partid:${p.id}`)
          );

          if (!hasPartTx) {
            const encAmt = encryptNumber(shareAmt);
            const encTitle = encrypt(`Split Received: ${pName}`);
            const encNotes = encrypt(`Reimbursement for ${billTitle}`);
            const encTags = encrypt(`Split Reimbursement, PartId:${p.id}`);

            await client.query(
              `INSERT INTO public.transactions (user_id, account_id, type, amount, transaction_date, title, notes, tags)
               VALUES ($1, $2, 'income', $3, COALESCE($4, CURRENT_DATE), $5, $6, $7)`,
              [userId, targetAcc, encAmt, p.paid_date || null, encTitle, encNotes, encTags]
            );
            syncedCount++;
          }
        }
      }
    }

    // Auto-update settled status for all bills where all shares are paid
    for (const b of billsRes.rows) {
      const unpaids = await client.query(
        `SELECT COUNT(*) FROM public.split_bill_participants WHERE split_bill_id = $1 AND is_paid = FALSE`,
        [b.id]
      );
      const isParticipantsDone = parseInt(unpaids.rows[0].count, 10) === 0;
      const isUserDone = b.is_my_share_paid || (b.payer_type || 'user') === 'user';
      const targetStatus = isParticipantsDone && isUserDone ? 'settled' : 'active';
      if (b.status !== targetStatus) {
        await client.query(
          `UPDATE public.split_bills SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
          [targetStatus, b.id]
        );
      }
    }

    // Reconcile and auto-heal all bank balances directly from the verified ledger
    await reconcileAccountBalances(client, userId);

    await client.query('COMMIT');
    res.status(200).json({
      success: true,
      message: `Bank synchronization complete! Reconciled ${syncedCount} split transactions and synchronized all bank balances.`,
      syncedCount,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Sync split with bank error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};
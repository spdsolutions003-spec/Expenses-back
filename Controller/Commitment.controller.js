const db = require('../db');
const { encrypt, decrypt, encryptNumber, decryptNumber, decryptRow, decryptRows } = require('../utils/crypto');
const { adjustAccountBalance } = require('../utils/accountHelper');
const { resolveCommitmentCategoryId } = require('../utils/categoryHelper');

// Ensure recurring_commitments table exists automatically
let tableInitialized = false;
async function ensureTable() {
  if (tableInitialized) return;
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS public.recurring_commitments (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
        account_id INTEGER NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
        title VARCHAR(150) NOT NULL,
        type VARCHAR(30) NOT NULL CHECK (type IN ('rd', 'lic', 'loan_emi', 'sip', 'bill', 'other')),
        amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
        frequency VARCHAR(20) DEFAULT 'monthly' CHECK (frequency IN ('monthly', 'quarterly', 'half_yearly', 'yearly')),
        due_day INTEGER DEFAULT 5 CHECK (due_day >= 1 AND due_day <= 31),
        total_installments INTEGER DEFAULT 24,
        installments_paid INTEGER DEFAULT 0,
        interest_rate NUMERIC(5, 2) DEFAULT 7.10,
        start_date DATE DEFAULT CURRENT_DATE,
        last_paid_date DATE,
        notes TEXT,
        policy_or_loan_number VARCHAR(100),
        status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'completed', 'paused')),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);
    // Ensure interest_rate, previous_credit, due_months & category_id columns exist if table was created previously
    await db.query(`
      ALTER TABLE public.recurring_commitments 
      ADD COLUMN IF NOT EXISTS interest_rate NUMERIC(5, 2) DEFAULT 7.10,
      ADD COLUMN IF NOT EXISTS previous_credit NUMERIC(14, 2) DEFAULT 0.00,
      ADD COLUMN IF NOT EXISTS due_months VARCHAR(50) DEFAULT 'all',
      ADD COLUMN IF NOT EXISTS category_id INTEGER REFERENCES public.categories(id) ON DELETE SET NULL;
    `);
    tableInitialized = true;
  } catch (e) {
    console.error('Error ensuring recurring_commitments table:', e);
  }
}

// Precision Financial Calculators
function calculateRD(monthlyP, months, annualRatePercent) {
  if (months <= 0 || monthlyP <= 0) return { totalDeposited: 0, maturityValue: 0, interestEarned: 0 };
  const r = annualRatePercent;
  let maturity = 0;
  for (let k = 1; k <= months; k++) {
    const tQuarters = (months - k + 1) / 3;
    maturity += monthlyP * Math.pow(1 + r / 400, tQuarters);
  }
  const totalDeposited = monthlyP * months;
  const interestEarned = Math.max(0, maturity - totalDeposited);
  return {
    totalDeposited: Math.round(totalDeposited * 100) / 100,
    maturityValue: Math.round(maturity * 100) / 100,
    interestEarned: Math.round(interestEarned * 100) / 100,
  };
}

function calculateSIP(monthlyP, months, annualRatePercent) {
  if (months <= 0 || monthlyP <= 0) return { totalDeposited: 0, maturityValue: 0, interestEarned: 0 };
  const i = (annualRatePercent / 100) / 12;
  const totalDeposited = monthlyP * months;
  let maturity = 0;
  if (i === 0) {
    maturity = totalDeposited;
  } else {
    maturity = monthlyP * ((Math.pow(1 + i, months) - 1) / i) * (1 + i);
  }
  const interestEarned = Math.max(0, maturity - totalDeposited);
  return {
    totalDeposited: Math.round(totalDeposited * 100) / 100,
    maturityValue: Math.round(maturity * 100) / 100,
    interestEarned: Math.round(interestEarned * 100) / 100,
  };
}

const monthShortNames = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function computeSchedule(c, currentMonth, isPaidThisMonth) {
  const dueMonthsStr = c.due_months || 'all';
  const dueDay = c.due_day || 5;

  if (dueMonthsStr === 'all' || !dueMonthsStr.trim()) {
    return {
      isScheduledThisMonth: true,
      dueMonthsDisplay: 'Monthly',
      nextDueLabel: isPaidThisMonth ? 'Paid for this Month' : `Due on Day ${dueDay}`,
      isDueNow: !isPaidThisMonth,
    };
  }

  const months = dueMonthsStr
    .split(',')
    .map((m) => parseInt(m.trim(), 10))
    .filter((m) => !isNaN(m) && m >= 1 && m <= 12)
    .sort((a, b) => a - b);

  if (months.length === 0) {
    return {
      isScheduledThisMonth: true,
      dueMonthsDisplay: 'Monthly',
      nextDueLabel: isPaidThisMonth ? 'Paid for this Month' : `Due on Day ${dueDay}`,
      isDueNow: !isPaidThisMonth,
    };
  }

  const isScheduledThisMonth = months.includes(currentMonth);
  const dueMonthsDisplay = months.map((m) => monthShortNames[m]).join(', ');

  let nextDueLabel = '';
  let isDueNow = false;

  if (isScheduledThisMonth) {
    if (isPaidThisMonth) {
      nextDueLabel = `Paid for ${monthShortNames[currentMonth]}`;
    } else {
      nextDueLabel = `Due on Day ${dueDay} of ${monthShortNames[currentMonth]}`;
      isDueNow = true;
    }
  } else {
    let nextMonth = months.find((m) => m > currentMonth);
    if (!nextMonth) {
      nextMonth = months[0]; // wraps to next year
    }
    nextDueLabel = `Due in ${monthShortNames[nextMonth]} (Day ${dueDay})`;
    isDueNow = false;
  }

  return {
    isScheduledThisMonth,
    dueMonthsDisplay,
    nextDueLabel,
    isDueNow,
  };
}

// Get all recurring commitments with live payment status checker
exports.getCommitments = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  await ensureTable();

  try {
    const result = await db.query(
      `SELECT rc.*,
              a.account_name, a.balance as account_balance, a.currency,
              cat.name as category_name, cat.color_hex as category_color
       FROM public.recurring_commitments rc
       LEFT JOIN public.accounts a ON rc.account_id = a.id
       LEFT JOIN public.categories cat ON rc.category_id = cat.id
       WHERE rc.user_id = $1
       ORDER BY rc.status ASC, rc.due_day ASC, rc.id DESC`,
      [userId]
    );

    const decryptedRows = decryptRows(result.rows, ['title', 'notes', 'policy_or_loan_number', 'account_name', 'amount', 'previous_credit']);

    const now = new Date();
    const currentMonth = now.getMonth() + 1;
    const currentYear = now.getFullYear();

    let totalMonthlyObligation = 0;
    let paidThisMonth = 0;
    let dueThisMonth = 0;

    let totalPrincipalSaved = 0;
    let totalInterestEarned = 0;
    let totalAccumulatedWealth = 0;
    let totalProjectedMaturity = 0;

    const enriched = decryptedRows.map((c) => {
      const amount = parseFloat(c.amount || 0);
      const total = parseInt(c.total_installments, 10) || 0;
      const paid = parseInt(c.installments_paid, 10) || 0;
      const interestRate = parseFloat(c.interest_rate) || (c.type === 'sip' ? 12.0 : 7.10);

      // Payment Checker: Was it paid in the current month?
      let isPaidThisMonth = false;
      if (c.last_paid_date) {
        const lastPaid = new Date(c.last_paid_date);
        isPaidThisMonth =
          lastPaid.getMonth() + 1 === currentMonth &&
          lastPaid.getFullYear() === currentYear;
      }

      // Calculate payment schedule and checker based on due_months & due_day
      const schedule = computeSchedule(c, currentMonth, isPaidThisMonth);

      if (c.status === 'active') {
        if (schedule.isScheduledThisMonth) {
          totalMonthlyObligation += amount;
          if (isPaidThisMonth) {
            paidThisMonth += amount;
          } else {
            dueThisMonth += amount;
          }
        }
      }

      const previousCredit = parseFloat(c.previous_credit || 0);
      const effectivePaid = Math.max(
        paid,
        amount > 0 && previousCredit > 0 ? Math.floor(previousCredit / amount) : 0
      );

      // Financial Calculation for RD & SIP (Principal vs Interest Earned)
      let investedSoFar = Math.max(paid * amount, previousCredit);
      let interestEarnedSoFar = 0;
      let currentWealthValue = investedSoFar;
      let projectedInvestment = total * amount;
      let projectedInterest = 0;
      let projectedMaturityValue = projectedInvestment;
      let isSavingsOrInvestment = c.type === 'rd' || c.type === 'sip';

      if (c.type === 'rd') {
        const currentCalc = calculateRD(amount, effectivePaid, interestRate);
        const projectedCalc = calculateRD(amount, total, interestRate);
        investedSoFar = Math.max(currentCalc.totalDeposited, previousCredit);
        interestEarnedSoFar = currentCalc.interestEarned;
        currentWealthValue = investedSoFar + interestEarnedSoFar;
        projectedInvestment = projectedCalc.totalDeposited;
        projectedInterest = projectedCalc.interestEarned;
        projectedMaturityValue = projectedCalc.maturityValue;
      } else if (c.type === 'sip') {
        const currentCalc = calculateSIP(amount, effectivePaid, interestRate);
        const projectedCalc = calculateSIP(amount, total, interestRate);
        investedSoFar = Math.max(currentCalc.totalDeposited, previousCredit);
        interestEarnedSoFar = currentCalc.interestEarned;
        currentWealthValue = investedSoFar + interestEarnedSoFar;
        projectedInvestment = projectedCalc.totalDeposited;
        projectedInterest = projectedCalc.interestEarned;
        projectedMaturityValue = projectedCalc.maturityValue;
      }

      if (isSavingsOrInvestment && c.status === 'active') {
        totalPrincipalSaved += investedSoFar;
        totalInterestEarned += interestEarnedSoFar;
        totalAccumulatedWealth += currentWealthValue;
        totalProjectedMaturity += projectedMaturityValue;
      }

      const progressPercent = total > 0 ? Math.min(100, Math.round((paid / total) * 100)) : 0;
      const remainingAmount = total > 0 ? Math.max(0, (total - paid) * amount) : 0;

      return {
        ...c,
        interest_rate: interestRate,
        invested_so_far: investedSoFar,
        interest_earned_so_far: interestEarnedSoFar,
        current_wealth_value: currentWealthValue,
        projected_investment: projectedInvestment,
        projected_interest: projectedInterest,
        projected_maturity_value: projectedMaturityValue,
        is_savings_or_investment: isSavingsOrInvestment,
        is_paid_this_month: isPaidThisMonth,
        is_scheduled_this_month: schedule.isScheduledThisMonth,
        due_months: c.due_months || 'all',
        due_months_display: schedule.dueMonthsDisplay,
        next_due_label: schedule.nextDueLabel,
        is_due_now: schedule.isDueNow,
        progress_percent: progressPercent,
        remaining_amount: remainingAmount,
        installments_remaining: total > 0 ? Math.max(0, total - paid) : 0,
      };
    });

    res.status(200).json({
      success: true,
      summary: {
        totalMonthlyObligation,
        paidThisMonth,
        dueThisMonth,
        totalPrincipalSaved: Math.round(totalPrincipalSaved * 100) / 100,
        totalInterestEarned: Math.round(totalInterestEarned * 100) / 100,
        totalAccumulatedWealth: Math.round(totalAccumulatedWealth * 100) / 100,
        totalProjectedMaturity: Math.round(totalProjectedMaturity * 100) / 100,
        activeCount: enriched.filter((c) => c.status === 'active').length,
        pendingDueCount: enriched.filter((c) => c.status === 'active' && c.is_due_now).length,
      },
      commitments: enriched,
    });
  } catch (error) {
    console.error('Get commitments error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// Create a new recurring commitment (RD, LIC, Loan EMI, SIP)
exports.createCommitment = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const {
    account_id,
    category_id,
    title,
    type = 'rd',
    amount,
    frequency = 'monthly',
    due_day = 5,
    due_months = 'all',
    total_installments = 24,
    installments_paid = 0,
    already_paid_months,
    previous_credit = 0,
    interest_rate,
    start_date,
    policy_or_loan_number,
    notes,
  } = req.body;

  if (!userId || !account_id || !title || !amount) {
    return res.status(400).json({ success: false, error: 'User ID, Account, Title, and Amount are required' });
  }

  await ensureTable();

  try {
    const numAmount = parseFloat(amount);
    const numDueDay = Math.min(31, Math.max(1, parseInt(due_day, 10) || 5));
    const numTotal = parseInt(total_installments, 10) || 24;
    
    // Support either already_paid_months (count) or previous_credit (rupees)
    let numPaid = already_paid_months !== undefined && already_paid_months !== ''
      ? parseInt(already_paid_months, 10) || 0
      : parseInt(installments_paid, 10) || 0;
    
    let numPreviousCredit = parseFloat(previous_credit) || (numPaid * numAmount);
    if (numPreviousCredit > 0 && numPaid === 0 && numAmount > 0) {
      numPaid = Math.floor(numPreviousCredit / numAmount);
    }

    const defaultRate = type === 'sip' ? 12.0 : (type === 'rd' ? 7.1 : 7.0);
    const numRate = interest_rate !== undefined && interest_rate !== '' ? parseFloat(interest_rate) : defaultRate;
    const cleanDueMonths = due_months ? String(due_months).trim() : 'all';
    const resolvedCategoryId = await resolveCommitmentCategoryId(db, type, category_id, userId);

    const encTitle = encrypt(title.trim());
    const encAmount = encryptNumber(numAmount);
    const encPreviousCredit = encryptNumber(numPreviousCredit);

    const result = await db.query(
      `INSERT INTO public.recurring_commitments (
         user_id, account_id, category_id, title, type, amount, frequency,
         due_day, due_months, total_installments, installments_paid, previous_credit, interest_rate, start_date,
         policy_or_loan_number, notes, status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14, CURRENT_DATE), $15, $16, 'active')
       RETURNING *`,
      [
        userId,
        account_id,
        resolvedCategoryId,
        encTitle,
        type,
        encAmount,
        frequency,
        numDueDay,
        cleanDueMonths,
        numTotal,
        numPaid,
        encPreviousCredit,
        numRate,
        start_date || null,
        policy_or_loan_number ? encrypt(policy_or_loan_number.trim()) : null,
        notes ? encrypt(notes.trim()) : null,
      ]
    );

    const newCommitment = decryptRow(result.rows[0], ['title', 'notes', 'policy_or_loan_number', 'amount', 'previous_credit']);

    // Create a reminder notification in reminders_notifications table
    try {
      await db.query(
        `INSERT INTO public.reminders_notifications (user_id, title, message, type, reference_type, reference_id, reminder_date)
         VALUES ($1, $2, $3, 'general', 'recurring_commitment', $4, CURRENT_TIMESTAMP + INTERVAL '3 days')`,
        [
          userId,
          `Due Reminder: ${title.trim()}`,
          `₹${numAmount.toLocaleString('en-IN')} due on day ${numDueDay} of this month for "${title.trim()}".`,
          newCommitment.id,
        ]
      );
    } catch (notifErr) {
      console.warn('Reminder creation notice:', notifErr.message);
    }

    res.status(201).json({
      success: true,
      message: 'Recurring commitment created successfully!',
      commitment: newCommitment,
    });
  } catch (error) {
    console.error('Create commitment error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// 1-Click Pay Installment: Debits linked bank account and logs categorized expense transaction
exports.payInstallment = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { id } = req.params;
  const { category_id, account_id } = req.body || {};

  if (!userId || !id) {
    return res.status(400).json({ success: false, error: 'User ID and Commitment ID are required' });
  }

  await ensureTable();

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    // Fetch commitment with row lock
    const cRes = await client.query(
      `SELECT * FROM public.recurring_commitments WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [id, userId]
    );

    if (cRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: 'Commitment not found' });
    }

    const c = cRes.rows[0];
    const targetAccountId = account_id ? parseInt(account_id, 10) : c.account_id;
    const resolvedCategoryId = await resolveCommitmentCategoryId(
      client,
      c.type,
      category_id || c.category_id,
      userId
    );
    const amount = decryptNumber(c.amount, 0);
    const title = decrypt(c.title);
    const policyNumber = decrypt(c.policy_or_loan_number);
    const nextPaidCount = (parseInt(c.installments_paid, 10) || 0) + 1;
    const isCompleted = c.total_installments > 0 && nextPaidCount >= c.total_installments;

    // 1. Debit linked bank account atomically
    await adjustAccountBalance(client, targetAccountId, -amount, userId);

    // 2. Record categorized expense transaction
    const typeLabel =
      c.type === 'rd'
        ? 'Recurring Deposit (RD)'
        : c.type === 'lic'
        ? 'LIC Premium'
        : c.type === 'loan_emi'
        ? 'Loan EMI'
        : c.type === 'sip'
        ? 'SIP Investment'
        : 'Recurring Bill';

    const transTitle = `${typeLabel}: ${title} (#${nextPaidCount}/${c.total_installments})`;
    const transNotes = policyNumber
      ? `Installment #${nextPaidCount}. Account/Policy: ${policyNumber}`
      : `Installment #${nextPaidCount} for ${title}`;

    const encAmount = encryptNumber(amount);
    const encTransTitle = encrypt(transTitle);
    const encTransNotes = encrypt(transNotes);
    const encTags = encrypt(`${c.type.toUpperCase()}, Recurring, Installment`);

    await client.query(
      `INSERT INTO public.transactions (user_id, account_id, category_id, type, amount, transaction_date, title, notes, tags)
       VALUES ($1, $2, $3, 'expense', $4, CURRENT_DATE, $5, $6, $7)`,
      [
        userId,
        targetAccountId,
        resolvedCategoryId,
        encAmount,
        encTransTitle,
        encTransNotes,
        encTags,
      ]
    );

    // 3. Update commitment progress, last_paid_date & persist selected category
    const updRes = await client.query(
      `UPDATE public.recurring_commitments
       SET installments_paid = $1,
           last_paid_date = CURRENT_DATE,
           status = $2,
           category_id = COALESCE($3, category_id),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $4 AND user_id = $5
       RETURNING *`,
      [nextPaidCount, isCompleted ? 'completed' : 'active', resolvedCategoryId, id, userId]
    );

    await client.query('COMMIT');
    res.status(200).json({
      success: true,
      message: `Installment #${nextPaidCount} paid successfully! ₹${amount.toLocaleString('en-IN')} debited.`,
      commitment: updRes.rows[0],
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Pay installment error:', error);
    res.status(500).json({ success: false, error: error.message });
  } finally {
    client.release();
  }
};

// Delete a commitment
exports.deleteCommitment = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;
  const { id } = req.params;

  if (!userId || !id) {
    return res.status(400).json({ success: false, error: 'User ID and Commitment ID are required' });
  }

  await ensureTable();

  try {
    const result = await db.query(
      `DELETE FROM public.recurring_commitments WHERE id = $1 AND user_id = $2 RETURNING *`,
      [id, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Commitment not found' });
    }

    res.status(200).json({ success: true, message: 'Recurring commitment deleted successfully' });
  } catch (error) {
    console.error('Delete commitment error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

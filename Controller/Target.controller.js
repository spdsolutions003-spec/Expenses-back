const db = require('../db');
const { decrypt, decryptNumber } = require('../utils/crypto');

let targetTableEnsured = false;

async function ensureTargetTable() {
  if (targetTableEnsured) return;
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS public.daily_spend_targets (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL UNIQUE REFERENCES public.users(id) ON DELETE CASCADE,
        daily_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
        carry_forward_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        start_date DATE NOT NULL DEFAULT CURRENT_DATE,
        end_date DATE,
        next_salary_date DATE,
        expected_salary NUMERIC(14, 2) DEFAULT 0,
        category_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await db.query(`
      ALTER TABLE public.daily_spend_targets
      ADD COLUMN IF NOT EXISTS end_date DATE,
      ADD COLUMN IF NOT EXISTS next_salary_date DATE,
      ADD COLUMN IF NOT EXISTS expected_salary NUMERIC(14, 2) DEFAULT 0,
      ADD COLUMN IF NOT EXISTS category_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
    `);
    targetTableEnsured = true;
  } catch (err) {
    console.error('Error ensuring daily_spend_targets table:', err);
  }
}

function toDateStr(val) {
  if (!val) return '';
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val)) {
    return val;
  }
  const d = new Date(val);
  if (isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function addDays(dateStr, delta) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

function diffDaysInclusive(startStr, endStr) {
  if (!startStr || !endStr) return 0;
  const [sy, sm, sd] = startStr.split('-').map(Number);
  const [ey, em, ed] = endStr.split('-').map(Number);
  const startUtc = Date.UTC(sy, sm - 1, sd);
  const endUtc = Date.UTC(ey, em - 1, ed);
  return Math.max(0, Math.floor((endUtc - startUtc) / 86400000) + 1);
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function getDefaultNextSalaryDate(todayStr) {
  const [y, m] = todayStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m, 1)); // 1st of next month
  return dt.toISOString().slice(0, 10);
}

async function fetchSalaryContext(userId, todayStr) {
  const [y, m] = todayStr.split('-').map(Number);
  const [accRes, commRes, incRes] = await Promise.all([
    db.query(`SELECT account_type, balance FROM public.accounts WHERE user_id = $1`, [userId]),
    db.query(
      `SELECT amount, due_months, last_paid_date, status
       FROM public.recurring_commitments
       WHERE user_id = $1 AND status = 'active'`,
      [userId]
    ),
    db.query(
      `SELECT t.amount, t.title, c.name AS category_name
       FROM public.transactions t
       LEFT JOIN public.categories c ON t.category_id = c.id
       WHERE t.user_id = $1
         AND t.type = 'income'
         AND EXTRACT(MONTH FROM t.transaction_date) = $2
         AND EXTRACT(YEAR FROM t.transaction_date) = $3`,
      [userId, m, y]
    ),
  ]);

  let totalBankBalance = 0;
  let mainBankBalance = 0;
  for (const a of accRes.rows) {
    const b = decryptNumber(a.balance, 0);
    totalBankBalance += b;
    if (a.account_type === 'main') mainBankBalance += b;
  }

  let pendingCommitmentsDue = 0;
  let totalMonthlyCommitments = 0;
  for (const c of commRes.rows) {
    const amt = decryptNumber(c.amount, 0);
    const dueMonths = (c.due_months || 'all').trim();
    const isScheduledThisMonth =
      dueMonths === 'all' ||
      dueMonths
        .split(',')
        .map((x) => parseInt(x.trim(), 10))
        .includes(m);
    if (!isScheduledThisMonth) continue;

    totalMonthlyCommitments += amt;
    let isPaidThisMonth = false;
    if (c.last_paid_date) {
      const lp = new Date(c.last_paid_date);
      isPaidThisMonth = lp.getMonth() + 1 === m && lp.getFullYear() === y;
    }
    if (!isPaidThisMonth) {
      pendingCommitmentsDue += amt;
    }
  }

  let detectedMonthlyIncome = 0;
  for (const r of incRes.rows) {
    detectedMonthlyIncome += decryptNumber(r.amount, 0);
  }

  return {
    totalBankBalance: round2(totalBankBalance),
    mainBankBalance: round2(mainBankBalance),
    pendingCommitmentsDue: round2(pendingCommitmentsDue),
    totalMonthlyCommitments: round2(totalMonthlyCommitments),
    detectedMonthlyIncome: round2(detectedMonthlyIncome),
  };
}

function buildSalaryProjection({
  todayStr,
  nextSalaryDate,
  expectedSalary,
  dailyAmount,
  remainingToday,
  totalSavedUnderTargetSoFar,
  salaryCtx,
}) {
  const effectiveSalaryDate =
    nextSalaryDate && nextSalaryDate >= todayStr ? nextSalaryDate : getDefaultNextSalaryDate(todayStr);

  // Days from today through the day before nextSalaryDate (if same day, 0 spending days left)
  const daysInclusiveToSalary = diffDaysInclusive(todayStr, effectiveSalaryDate);
  const daysUntilSalary = effectiveSalaryDate === todayStr ? 0 : Math.max(0, daysInclusiveToSalary - 1);

  const todayLeft = Math.max(0, round2(remainingToday));
  const futureTargetSpend = Math.max(0, daysUntilSalary - 1) * round2(dailyAmount);
  const remainingTargetSpendTillSalary =
    daysUntilSalary === 0 ? 0 : round2(todayLeft + futureTargetSpend);

  const projectedCashLeftTillSalary = round2(
    salaryCtx.totalBankBalance - salaryCtx.pendingCommitmentsDue - remainingTargetSpendTillSalary
  );
  const projectedMainLeftTillSalary = round2(
    salaryCtx.mainBankBalance - salaryCtx.pendingCommitmentsDue - remainingTargetSpendTillSalary
  );

  const monthlySalaryEstimate =
    expectedSalary > 0 ? round2(expectedSalary) : salaryCtx.detectedMonthlyIncome;
  const projectedMonthlyTargetSavings =
    monthlySalaryEstimate > 0
      ? round2(monthlySalaryEstimate - round2(dailyAmount) * 30 - salaryCtx.totalMonthlyCommitments)
      : 0;

  return {
    nextSalaryDate: effectiveSalaryDate,
    daysUntilSalary,
    totalBankBalance: salaryCtx.totalBankBalance,
    mainBankBalance: salaryCtx.mainBankBalance,
    pendingCommitmentsDue: salaryCtx.pendingCommitmentsDue,
    totalMonthlyCommitments: salaryCtx.totalMonthlyCommitments,
    remainingTargetSpendTillSalary,
    projectedCashLeftTillSalary,
    projectedMainLeftTillSalary,
    totalSavedUnderTargetSoFar: round2(totalSavedUnderTargetSoFar),
    monthlySalaryEstimate,
    expectedSalaryInput: round2(expectedSalary),
    projectedMonthlyTargetSavings,
  };
}

async function computeTargetState(userId, clientTodayStr) {
  await ensureTargetTable();

  const todayStr = /^\d{4}-\d{2}-\d{2}$/.test(clientTodayStr || '')
    ? clientTodayStr
    : toDateStr(new Date());

  const [targetRes, salaryCtx] = await Promise.all([
    db.query(
      `SELECT user_id, daily_amount, carry_forward_enabled,
              TO_CHAR(start_date, 'YYYY-MM-DD') AS start_date,
              TO_CHAR(end_date, 'YYYY-MM-DD') AS end_date,
              TO_CHAR(next_salary_date, 'YYYY-MM-DD') AS next_salary_date,
              expected_salary,
              category_ids,
              is_active
       FROM public.daily_spend_targets
       WHERE user_id = $1`,
      [userId]
    ),
    fetchSalaryContext(userId, todayStr),
  ]);

  if (targetRes.rows.length === 0) {
    return {
      isConfigured: false,
      isActive: false,
      dailyAmount: 0,
      carryForwardEnabled: true,
      startDate: todayStr,
      endDate: null,
      nextSalaryDate: getDefaultNextSalaryDate(todayStr),
      expectedSalary: 0,
      categoryIds: [],
      selectedCategories: [],
      today: todayStr,
      isExpired: false,
      isLastDay: false,
      totalDaysInRange: 0,
      daysRemaining: 0,
      baseTarget: 0,
      carriedIn: 0,
      availableLimit: 0,
      spentToday: 0,
      remainingToday: 0,
      nextDayCarryForward: 0,
      percentUsed: 0,
      isLimitReached: false,
      isExceeded: false,
      isDoubleExceeded: false,
      overAmount: 0,
      yesterdaySaved: 0,
      yesterdayExceeded: false,
      yesterdayDoubleExceeded: false,
      yesterdayOverAmount: 0,
      totalSpentInPeriod: 0,
      salaryProjection: buildSalaryProjection({
        todayStr,
        nextSalaryDate: null,
        expectedSalary: 0,
        dailyAmount: 0,
        remainingToday: 0,
        totalSavedUnderTargetSoFar: 0,
        salaryCtx,
      }),
      statusMessage: 'Set a daily spend target to track daily limits and carry-forward.',
      history: [],
    };
  }

  const cfg = targetRes.rows[0];
  const dailyAmount = round2(parseFloat(cfg.daily_amount) || 0);
  const carryForwardEnabled = cfg.carry_forward_enabled !== false;
  const isActive = Boolean(cfg.is_active) && dailyAmount > 0;
  const endDate = cfg.end_date || null;
  const nextSalaryDate = cfg.next_salary_date || getDefaultNextSalaryDate(todayStr);
  const expectedSalary = round2(parseFloat(cfg.expected_salary) || 0);
  const categoryIds = Array.isArray(cfg.category_ids)
    ? cfg.category_ids.map((id) => parseInt(id, 10)).filter((id) => !isNaN(id) && id > 0)
    : [];

  let selectedCategories = [];
  if (categoryIds.length > 0) {
    const catRes = await db.query(
      `SELECT id, name, color_hex FROM public.categories WHERE id = ANY($1::int[]) ORDER BY name ASC`,
      [categoryIds]
    );
    selectedCategories = catRes.rows;
  }

  // Guard startDate so it doesn't exceed today or span more than 365 days
  const minLookbackDate = addDays(todayStr, -365);
  let startDate = cfg.start_date || todayStr;
  if (startDate > todayStr) startDate = todayStr;
  if (startDate < minLookbackDate) startDate = minLookbackDate;

  const isExpired = Boolean(endDate && todayStr > endDate);
  const isLastDay = Boolean(endDate && todayStr === endDate);
  const effectiveEndDate = endDate && endDate < todayStr ? endDate : todayStr;

  const totalDaysInRange = endDate ? diffDaysInclusive(startDate, endDate) : 0;
  const daysRemaining = endDate
    ? todayStr > endDate
      ? 0
      : diffDaysInclusive(todayStr, endDate)
    : 0;

  // Fetch expense transactions within [startDate, effectiveEndDate]
  const txRes = await db.query(
    `SELECT category_id, amount, tags, TO_CHAR(transaction_date, 'YYYY-MM-DD') AS tx_date
     FROM public.transactions
     WHERE user_id = $1
       AND type = 'expense'
       AND transaction_date >= $2::date
       AND transaction_date <= $3::date`,
    [userId, startDate, effectiveEndDate]
  );

  const spentByDate = {};
  for (const row of txRes.rows) {
    const tags = (decrypt(row.tags) || '').toLowerCase();
    if (tags.includes('balance adjustment')) continue;
    // Filter by tracked categories when category_ids is configured
    if (categoryIds.length > 0) {
      const txCatId = row.category_id ? Number(row.category_id) : null;
      if (!txCatId || !categoryIds.includes(txCatId)) continue;
    }
    const amt = decryptNumber(row.amount, 0);
    if (amt <= 0) continue;
    spentByDate[row.tx_date] = round2((spentByDate[row.tx_date] || 0) + amt);
  }

  const history = [];
  let carryIn = 0;
  let curDate = startDate;
  let guard = 0;
  let totalSpentInPeriod = 0;

  while (curDate <= effectiveEndDate && guard < 400) {
    const baseTarget = isActive ? dailyAmount : 0;
    const effectiveCarriedIn = carryForwardEnabled ? round2(carryIn) : 0;
    const availableLimit = round2(baseTarget + effectiveCarriedIn);
    const spent = round2(spentByDate[curDate] || 0);
    totalSpentInPeriod = round2(totalSpentInPeriod + spent);
    const remaining = round2(availableLimit - spent);
    const canRollToNext = carryForwardEnabled && isActive && (!endDate || curDate < endDate);
    const carryOut = canRollToNext ? Math.max(0, remaining) : 0;

    history.push({
      date: curDate,
      baseTarget,
      carriedIn: effectiveCarriedIn,
      availableLimit,
      spent,
      remaining,
      carryOut,
      isLimitReached: isActive && availableLimit > 0 && spent >= availableLimit,
      isExceeded: isActive && availableLimit > 0 && spent > availableLimit,
    });

    carryIn = carryOut;
    curDate = addDays(curDate, 1);
    guard++;
  }

  const todayEntry = !isExpired
    ? history[history.length - 1] || {
        date: todayStr,
        baseTarget: dailyAmount,
        carriedIn: 0,
        availableLimit: dailyAmount,
        spent: 0,
        remaining: dailyAmount,
        carryOut: dailyAmount,
        isLimitReached: false,
        isExceeded: false,
      }
    : {
        date: todayStr,
        baseTarget: 0,
        carriedIn: 0,
        availableLimit: 0,
        spent: 0,
        remaining: 0,
        carryOut: 0,
        isLimitReached: false,
        isExceeded: false,
      };

  const yesterdayEntry = !isExpired && history.length >= 2
    ? history[history.length - 2]
    : isExpired && history.length >= 1
    ? history[history.length - 1]
    : null;

  const yesterdaySaved = yesterdayEntry ? Math.max(0, round2(yesterdayEntry.remaining)) : 0;
  const yesterdayExceeded = Boolean(yesterdayEntry?.isExceeded);
  const yesterdayDoubleExceeded = Boolean(
    yesterdayEntry && yesterdayEntry.availableLimit > 0 && yesterdayEntry.spent >= yesterdayEntry.availableLimit * 2
  );
  const yesterdayOverAmount = yesterdayExceeded ? Math.abs(yesterdayEntry.remaining) : 0;

  const spentToday = todayEntry.spent;
  const availableLimit = todayEntry.availableLimit;
  const remainingToday = todayEntry.remaining;
  const nextDayCarryForward = isLastDay || isExpired ? 0 : todayEntry.carryOut;
  const percentUsed = availableLimit > 0 ? Math.round((spentToday / availableLimit) * 100) : 0;
  const overAmount = Math.max(0, round2(spentToday - availableLimit));
  const isDoubleExceeded = Boolean(isActive && availableLimit > 0 && spentToday >= availableLimit * 2);

  let statusMessage = '';
  if (!isActive) {
    statusMessage = 'Daily spend target is currently paused.';
  } else if (isExpired) {
    statusMessage = `Target window ended on ${endDate}. Set a new start/end date to continue tracking!`;
  } else if (todayEntry.isExceeded) {
    statusMessage = `Spent ₹${overAmount.toLocaleString('en-IN')} more than today's ₹${availableLimit.toLocaleString('en-IN')} target!`;
  } else if (todayEntry.isLimitReached) {
    statusMessage = `Max daily limit reached! You hit 100% of today's ₹${availableLimit.toLocaleString('en-IN')} spend target.`;
  } else if (percentUsed >= 80) {
    statusMessage = `Approaching daily limit: ₹${remainingToday.toLocaleString('en-IN')} left today (${percentUsed}% used).`;
  } else if (isLastDay) {
    statusMessage = `Final day of target! ₹${Math.max(0, remainingToday).toLocaleString('en-IN')} remaining today.`;
  } else if (remainingToday > 0) {
    statusMessage = carryForwardEnabled
      ? `On track! ₹${nextDayCarryForward.toLocaleString('en-IN')} unspent today will carry forward to tomorrow.`
      : `On track! ₹${remainingToday.toLocaleString('en-IN')} left to spend today.`;
  }

  const totalSavedUnderTargetSoFar = round2(
    history.reduce((sum, h) => sum + (h.baseTarget - h.spent), 0)
  );

  const salaryProjection = buildSalaryProjection({
    todayStr,
    nextSalaryDate,
    expectedSalary,
    dailyAmount: isActive ? dailyAmount : 0,
    remainingToday,
    totalSavedUnderTargetSoFar,
    salaryCtx,
  });

  return {
    isConfigured: true,
    isActive,
    dailyAmount,
    carryForwardEnabled,
    startDate: cfg.start_date || startDate,
    endDate,
    nextSalaryDate: salaryProjection.nextSalaryDate,
    expectedSalary,
    categoryIds,
    selectedCategories,
    today: todayStr,
    isExpired,
    isLastDay,
    totalDaysInRange,
    daysRemaining,
    baseTarget: todayEntry.baseTarget,
    carriedIn: todayEntry.carriedIn,
    availableLimit,
    spentToday,
    remainingToday,
    nextDayCarryForward,
    percentUsed,
    isLimitReached: todayEntry.isLimitReached,
    isExceeded: todayEntry.isExceeded,
    isDoubleExceeded,
    overAmount,
    yesterdaySaved,
    yesterdayExceeded,
    yesterdayDoubleExceeded,
    yesterdayOverAmount,
    totalSpentInPeriod,
    salaryProjection,
    statusMessage,
    history: history.slice(-30).reverse(),
  };
}

// GET /api/target
exports.getDailyTarget = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;
  const clientToday = req.query.today;

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  try {
    const target = await computeTargetState(userId, clientToday);
    res.status(200).json({ success: true, target });
  } catch (err) {
    console.error('Get daily target error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

// PUT /api/target
exports.upsertDailyTarget = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const {
    daily_amount,
    carry_forward_enabled = true,
    start_date,
    end_date,
    next_salary_date,
    expected_salary,
    category_ids = [],
    is_active = true,
    today,
  } = req.body;

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  await ensureTargetTable();

  try {
    const numAmount = Math.max(0, round2(parseFloat(daily_amount) || 0));
    const numExpectedSalary = Math.max(0, round2(parseFloat(expected_salary) || 0));
    const effectiveStartDate = /^\d{4}-\d{2}-\d{2}$/.test(start_date || '')
      ? start_date
      : (/^\d{4}-\d{2}-\d{2}$/.test(today || '') ? today : toDateStr(new Date()));

    let effectiveEndDate = /^\d{4}-\d{2}-\d{2}$/.test(end_date || '') ? end_date : null;
    if (effectiveEndDate && effectiveEndDate < effectiveStartDate) {
      effectiveEndDate = effectiveStartDate;
    }

    const effectiveNextSalaryDate = /^\d{4}-\d{2}-\d{2}$/.test(next_salary_date || '')
      ? next_salary_date
      : null;

    const cleanCategoryIds = Array.isArray(category_ids)
      ? Array.from(new Set(category_ids.map((c) => parseInt(c, 10)).filter((c) => !isNaN(c) && c > 0)))
      : [];

    await db.query(
      `INSERT INTO public.daily_spend_targets (user_id, daily_amount, carry_forward_enabled, start_date, end_date, next_salary_date, expected_salary, category_ids, is_active, updated_at)
       VALUES ($1, $2, $3, $4::date, $5::date, $6::date, $7, $8::jsonb, $9, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id)
       DO UPDATE SET
         daily_amount = EXCLUDED.daily_amount,
         carry_forward_enabled = EXCLUDED.carry_forward_enabled,
         start_date = EXCLUDED.start_date,
         end_date = EXCLUDED.end_date,
         next_salary_date = EXCLUDED.next_salary_date,
         expected_salary = EXCLUDED.expected_salary,
         category_ids = EXCLUDED.category_ids,
         is_active = EXCLUDED.is_active,
         updated_at = CURRENT_TIMESTAMP`,
      [
        userId,
        numAmount,
        Boolean(carry_forward_enabled),
        effectiveStartDate,
        effectiveEndDate,
        effectiveNextSalaryDate,
        numExpectedSalary,
        JSON.stringify(cleanCategoryIds),
        Boolean(is_active),
      ]
    );

    const target = await computeTargetState(userId, today);
    res.status(200).json({
      success: true,
      message: 'Daily spend target updated successfully!',
      target,
    });
  } catch (err) {
    console.error('Upsert daily target error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

const db = require('../db');
const { decrypt, decryptNumber } = require('../utils/crypto');

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function addDaysUtc(dateStr, delta) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

// Compute Monday..Sunday range containing dateStr (YYYY-MM-DD)
function getWeekBounds(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dayOfWeek = dt.getUTCDay(); // 0=Sun, 1=Mon..6=Sat
  const diffToMon = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  const startDate = addDaysUtc(dateStr, diffToMon);
  const endDate = addDaysUtc(startDate, 6);
  return { startDate, endDate };
}

function summarizeTransactions(txList) {
  let income = 0;
  let expense = 0;
  let saved = 0;
  let expenseTotal = 0;
  const catMap = {};

  for (const t of txList) {
    if (t.type === 'income') {
      income += t.amount;
    } else if (t.type === 'expense') {
      expense += t.amount;
      expenseTotal += t.amount;
      const cat = t.category_name || 'Uncategorized';
      if (!catMap[cat]) {
        catMap[cat] = {
          category: cat,
          color: t.category_color || '#94a3b8',
          icon: t.category_icon || 'tag',
          amount: 0,
          count: 0,
        };
      }
      catMap[cat].amount += t.amount;
      catMap[cat].count += 1;
    } else if (t.type === 'transfer' && t.to_account_id) {
      saved += t.amount;
    }
  }

  const categories = Object.values(catMap)
    .map((c) => ({
      ...c,
      amount: round2(c.amount),
      percentage: expenseTotal > 0 ? Math.round((c.amount * 100.0 / expenseTotal) * 10) / 10 : 0,
    }))
    .sort((a, b) => b.amount - a.amount);

  return {
    income: round2(income),
    expense: round2(expense),
    saved: round2(saved),
    netSavings: round2(income - expense),
    categories,
  };
}

function buildSpendInsights(expenseTxs) {
  const cleanExpenses = expenseTxs.filter(
    (t) => !((t.tags || '').toLowerCase().includes('balance adjustment'))
  );

  // 1. Small frequent "death by a thousand cuts" leaks (<= ₹300)
  const smallBuys = cleanExpenses.filter((t) => t.amount > 0 && t.amount <= 300);
  const smallBuysTotal = round2(smallBuys.reduce((s, t) => s + t.amount, 0));

  // 2. Repeated purchase titles (e.g. Tea, Tea vada, Ice cream)
  const titleMap = {};
  for (const t of cleanExpenses) {
    const key = (t.title || '').trim().toLowerCase();
    if (!key) continue;
    if (!titleMap[key]) {
      titleMap[key] = {
        title: t.title.trim(),
        category: t.category_name || 'Uncategorized',
        count: 0,
        total: 0,
      };
    }
    titleMap[key].count += 1;
    titleMap[key].total += t.amount;
  }

  const repeatItems = Object.values(titleMap)
    .filter((r) => r.count >= 2)
    .map((r) => ({ ...r, total: round2(r.total), avg: round2(r.total / r.count) }))
    .sort((a, b) => b.total - a.total)
    .slice(0, 6);

  // 3. Weekend vs Weekday spend analysis
  let weekdayTotal = 0;
  let weekendTotal = 0;
  const weekdayDates = new Set();
  const weekendDates = new Set();

  for (const t of cleanExpenses) {
    if (!t.transaction_date) continue;
    const [y, m, d] = t.transaction_date.split('-').map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    if (dow === 0 || dow === 6) {
      weekendTotal += t.amount;
      weekendDates.add(t.transaction_date);
    } else {
      weekdayTotal += t.amount;
      weekdayDates.add(t.transaction_date);
    }
  }

  const weekdayAvg = weekdayDates.size > 0 ? round2(weekdayTotal / weekdayDates.size) : 0;
  const weekendAvg = weekendDates.size > 0 ? round2(weekendTotal / weekendDates.size) : 0;
  const weekendSpikePct =
    weekdayAvg > 0 && weekendAvg > 0
      ? Math.round(((weekendAvg - weekdayAvg) / weekdayAvg) * 100)
      : 0;

  // 4. Discretionary / Trim-able categories (exclude Housing/Commitments/Loan/Bills)
  const essentialKeywords = ['rent', 'housing', 'rd', 'sip', 'lic', 'emi', 'insurance', 'help', 'safekeeping'];
  const catTotals = {};
  let uncategorizedTotal = 0;
  let uncategorizedCount = 0;

  for (const t of cleanExpenses) {
    const catName = t.category_name || 'Uncategorized';
    if (!t.category_name) {
      uncategorizedTotal += t.amount;
      uncategorizedCount += 1;
    }
    if (!catTotals[catName]) {
      catTotals[catName] = { category: catName, amount: 0, count: 0, color: t.category_color || '#f59e0b' };
    }
    catTotals[catName].amount += t.amount;
    catTotals[catName].count += 1;
  }

  const topTrimCategories = Object.values(catTotals)
    .filter((c) => !essentialKeywords.some((k) => c.category.toLowerCase().includes(k)))
    .map((c) => ({
      ...c,
      amount: round2(c.amount),
      trim15Save: round2(c.amount * 0.15),
      trim25Save: round2(c.amount * 0.25),
    }))
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 4);

  const potentialMonthlyTrimSavings = round2(
    topTrimCategories.slice(0, 3).reduce((sum, c) => sum + c.trim25Save, 0)
  );

  return {
    smallBuysCount: smallBuys.length,
    smallBuysTotal,
    smallBuysTrim25Save: round2(smallBuysTotal * 0.25),
    repeatItems,
    weekendVsWeekday: {
      weekdayAvg,
      weekendAvg,
      weekdayTotal: round2(weekdayTotal),
      weekendTotal: round2(weekendTotal),
      weekendSpikePct,
    },
    topTrimCategories,
    potentialMonthlyTrimSavings,
    uncategorizedTotal: round2(uncategorizedTotal),
    uncategorizedCount,
  };
}

// Monthly, Weekly, Yearly & Daily Analytics with Fast In-Memory Processing for Encrypted Numbers
exports.getAnalytics = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;
  const targetYear = parseInt(req.query.year, 10) || new Date().getFullYear();
  const targetMonth = parseInt(req.query.month, 10) || (new Date().getMonth() + 1);
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '')
    ? req.query.date
    : new Date().toISOString().split('T')[0];

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  const { startDate: weekStart, endDate: weekEnd } = getWeekBounds(targetDate);

  try {
    // Concurrent fetch covering targetYear AND selected week bounds
    const [accountsRes, commitmentsRes, txRes] = await Promise.all([
      db.query(
        `SELECT id, account_name, account_type, balance FROM public.accounts WHERE user_id = $1`,
        [userId]
      ),
      db.query(
        `SELECT id, amount, status FROM public.recurring_commitments WHERE user_id = $1 AND status = 'active'`,
        [userId]
      ),
      db.query(
        `SELECT t.id, t.user_id, t.account_id, t.to_account_id, t.category_id, t.type, t.amount,
                TO_CHAR(t.transaction_date, 'YYYY-MM-DD') AS transaction_date,
                EXTRACT(YEAR FROM t.transaction_date)::int AS tx_year,
                EXTRACT(MONTH FROM t.transaction_date)::int AS tx_month,
                t.title, t.notes, t.tags,
                a.account_name, to_acc.account_name AS to_account_name,
                c.name AS category_name, c.color_hex AS category_color, c.icon AS category_icon
         FROM public.transactions t
         LEFT JOIN public.accounts a ON t.account_id = a.id
         LEFT JOIN public.accounts to_acc ON t.to_account_id = to_acc.id
         LEFT JOIN public.categories c ON t.category_id = c.id
         WHERE t.user_id = $1
           AND (
             EXTRACT(YEAR FROM t.transaction_date) = $2
             OR (t.transaction_date >= $3::date AND t.transaction_date <= $4::date)
           )
         ORDER BY t.transaction_date DESC, t.id DESC`,
        [userId, targetYear, weekStart, weekEnd]
      ),
    ]);

    // 1. Process Accounts & Balances
    let netWorth = 0;
    let vaultBalance = 0;
    for (const acc of accountsRes.rows) {
      const b = decryptNumber(acc.balance, 0);
      netWorth += b;
      if (acc.account_type === 'savings') {
        vaultBalance += b;
      }
    }

    // 2. Process Commitments
    let fixedCommitments = 0;
    for (const comm of commitmentsRes.rows) {
      fixedCommitments += decryptNumber(comm.amount, 0);
    }

    // 3. Process & Decrypt All Transactions
    const fetchedTxs = txRes.rows.map((r) => ({
      ...r,
      amount: decryptNumber(r.amount, 0),
      title: decrypt(r.title),
      notes: decrypt(r.notes),
      tags: decrypt(r.tags),
      account_name: decrypt(r.account_name),
      to_account_name: decrypt(r.to_account_name),
    }));

    const allYearTx = fetchedTxs.filter((t) => t.tx_year === targetYear);

    // Daily Stats & Categories
    const dailyTx = fetchedTxs.filter((t) => t.transaction_date === targetDate);
    const dailySummary = summarizeTransactions(dailyTx);

    // Weekly Stats, Categories & 7-Day Daily Bars
    const weeklyTx = fetchedTxs.filter(
      (t) => t.transaction_date >= weekStart && t.transaction_date <= weekEnd
    );
    const weeklySummary = summarizeTransactions(weeklyTx);

    const dayShortNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const weeklyDailyBars = [];
    for (let i = 0; i < 7; i++) {
      const dStr = addDaysUtc(weekStart, i);
      const dayRows = weeklyTx.filter((t) => t.transaction_date === dStr);
      let dInc = 0;
      let dExp = 0;
      for (const r of dayRows) {
        if (r.type === 'income') dInc += r.amount;
        else if (r.type === 'expense') dExp += r.amount;
      }
      weeklyDailyBars.push({
        date: dStr,
        label: dayShortNames[i],
        income: round2(dInc),
        expense: round2(dExp),
        count: dayRows.length,
      });
    }

    // Monthly Stats, Categories, Transactions & Top Expenses
    const monthlyTx = allYearTx.filter((t) => t.tx_month === targetMonth);
    const monthlySummary = summarizeTransactions(monthlyTx);

    const monthlyExpensesList = monthlyTx.filter((t) => t.type === 'expense');
    const topExpenses = [...monthlyExpensesList]
      .sort((a, b) => b.amount - a.amount)
      .slice(0, 4)
      .map((t) => ({
        id: t.id,
        title: t.title,
        amount: t.amount,
        transaction_date: t.transaction_date,
        notes: t.notes,
        account_name: t.account_name,
        category_name: t.category_name,
      }));

    // Yearly Category Summary
    const yearlySummary = summarizeTransactions(allYearTx);

    // Month-by-Month Trend for Full Year
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const fullYearTrend = monthNames.map((name, idx) => ({
      month: name,
      monthNum: idx + 1,
      income: 0,
      expense: 0,
      saved: 0,
      net: 0,
    }));

    for (const t of allYearTx) {
      const mIdx = (t.tx_month || 1) - 1;
      if (mIdx >= 0 && mIdx < 12) {
        if (t.type === 'income') {
          fullYearTrend[mIdx].income += t.amount;
        } else if (t.type === 'expense') {
          fullYearTrend[mIdx].expense += t.amount;
        } else if (t.type === 'transfer' && t.to_account_id) {
          fullYearTrend[mIdx].saved += t.amount;
        }
      }
    }

    for (const m of fullYearTrend) {
      m.income = round2(m.income);
      m.expense = round2(m.expense);
      m.saved = round2(m.saved);
      m.net = round2(m.income - m.expense);
    }

    // Days in Month & Daily Burn Rate Calculations
    const now = new Date();
    const daysInMonth = new Date(targetYear, targetMonth, 0).getDate();
    const isCurrentCalendarMonth = targetYear === now.getFullYear() && targetMonth === (now.getMonth() + 1);
    const elapsedDays = isCurrentCalendarMonth ? Math.max(1, now.getDate()) : daysInMonth;
    const remainingDays = isCurrentCalendarMonth ? Math.max(0, daysInMonth - elapsedDays) : 0;

    const { income, expense, saved, netSavings, categories: categoryBreakdown } = monthlySummary;
    const savingsRate = income > 0 ? Math.round(((income - expense) / income) * 100) : 0;
    const dailyBurnRate = round2(expense / elapsedDays);
    const projectedMonthEndExpense = Math.round(dailyBurnRate * daysInMonth);

    const emergencyRunwayMonths = expense > 0
      ? Math.round((vaultBalance / expense) * 10) / 10
      : (vaultBalance > 0 ? 12 : 0);

    const commitmentBurdenRatio = income > 0
      ? Math.round((fixedCommitments / income) * 100)
      : 0;

    // Financial Health Score (0-100)
    let healthScore = 20;
    if (savingsRate >= 30) healthScore += 35;
    else if (savingsRate >= 15) healthScore += 25;
    else if (savingsRate > 0) healthScore += 15;

    if (netSavings >= 0) healthScore += 20;
    if (emergencyRunwayMonths >= 3) healthScore += 25;
    else if (emergencyRunwayMonths >= 1) healthScore += 15;
    else if (vaultBalance > 0) healthScore += 8;

    healthScore = Math.min(100, Math.max(10, healthScore));

    let healthStatus = 'Moderate Stability';
    let healthColor = '#eab308';
    if (healthScore >= 80) {
      healthStatus = 'Elite Wealth Builder';
      healthColor = '#10b981';
    } else if (healthScore >= 65) {
      healthStatus = 'Healthy Financial Discipline';
      healthColor = '#06b6d4';
    } else if (healthScore < 45) {
      healthStatus = 'High Expense Burn Warning';
      healthColor = '#f43f5e';
    }

    const spendInsights = buildSpendInsights(monthlyExpensesList);
    const weekSpendInsights = buildSpendInsights(weeklyTx.filter((t) => t.type === 'expense'));

    res.status(200).json({
      success: true,
      year: targetYear,
      month: targetMonth,
      date: targetDate,
      daily: {
        date: targetDate,
        ...dailySummary,
        transactions: dailyTx,
      },
      weekly: {
        startDate: weekStart,
        endDate: weekEnd,
        ...weeklySummary,
        dailyBars: weeklyDailyBars,
        transactions: weeklyTx,
        spendInsights: weekSpendInsights,
      },
      kpis: {
        healthScore,
        healthStatus,
        healthColor,
        netWorth: round2(netWorth),
        vaultBalance: round2(vaultBalance),
        emergencyRunwayMonths,
        dailyBurnRate,
        projectedMonthEndExpense,
        commitmentBurdenRatio,
        fixedCommitments: round2(fixedCommitments),
        elapsedDays,
        remainingDays,
        topExpenses,
      },
      monthly: {
        income,
        expense,
        saved,
        netSavings,
        savingsRate,
        categories: categoryBreakdown,
        transactions: monthlyTx,
        spendInsights,
      },
      yearly: {
        totalIncome: yearlySummary.income,
        totalExpense: yearlySummary.expense,
        totalSaved: yearlySummary.saved,
        netSavings: yearlySummary.netSavings,
        categories: yearlySummary.categories,
        transactions: allYearTx,
        monthlyTrend: fullYearTrend,
      },
    });
  } catch (error) {
    console.error('Get analytics error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

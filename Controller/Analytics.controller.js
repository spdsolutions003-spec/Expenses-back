const db = require('../db');
const { decrypt, decryptNumber, decryptRows } = require('../utils/crypto');

// Monthly, Yearly & Daily Analytics with Fast In-Memory Processing for Encrypted Numbers
exports.getAnalytics = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;
  const targetYear = parseInt(req.query.year, 10) || new Date().getFullYear();
  const targetMonth = parseInt(req.query.month, 10) || (new Date().getMonth() + 1);
  const targetDate = req.query.date || new Date().toISOString().split('T')[0];

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  try {
    // Ultra-Fast 3-Query Concurrent Fetch (sub-100ms total round-trip)
    const [accountsRes, commitmentsRes, txRes] = await Promise.all([
      // 1. All accounts (to calculate net worth and vault balance)
      db.query(
        `SELECT id, account_name, account_type, balance FROM public.accounts WHERE user_id = $1`,
        [userId]
      ),
      // 2. Active recurring commitments (to calculate monthly burden)
      db.query(
        `SELECT id, amount, status FROM public.recurring_commitments WHERE user_id = $1 AND status = 'active'`,
        [userId]
      ),
      // 3. Transactions for the target year (single fetch, all math processed in Node memory)
      db.query(
        `SELECT t.id, t.user_id, t.account_id, t.to_account_id, t.category_id, t.type, t.amount,
                TO_CHAR(t.transaction_date, 'YYYY-MM-DD') AS transaction_date,
                EXTRACT(YEAR FROM t.transaction_date)::int AS tx_year,
                EXTRACT(MONTH FROM t.transaction_date)::int AS tx_month,
                t.title, t.notes, t.tags,
                a.account_name, c.name AS category_name, c.color_hex AS category_color, c.icon AS category_icon
         FROM public.transactions t
         LEFT JOIN public.accounts a ON t.account_id = a.id
         LEFT JOIN public.categories c ON t.category_id = c.id
         WHERE t.user_id = $1 AND EXTRACT(YEAR FROM t.transaction_date) = $2
         ORDER BY t.id DESC`,
        [userId, targetYear]
      ),
    ]);

    // 1. Process Accounts & Balances (Decrypted from DB)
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

    // 3. Process & Decrypt All Transactions for the Year
    const allYearTx = txRes.rows.map((r) => ({
      ...r,
      amount: decryptNumber(r.amount, 0),
      title: decrypt(r.title),
      notes: decrypt(r.notes),
      account_name: decrypt(r.account_name),
    }));

    // Daily Stats & Categories
    const dailyTx = allYearTx.filter((t) => t.transaction_date === targetDate);
    let dailyIncome = 0;
    let dailyExpense = 0;
    let dailySaved = 0;
    const dailyCatMap = {};
    let dailyExpenseTotal = 0;

    for (const t of dailyTx) {
      if (t.type === 'income') {
        dailyIncome += t.amount;
      } else if (t.type === 'expense') {
        dailyExpense += t.amount;
        dailyExpenseTotal += t.amount;
        const cat = t.category_name || 'Uncategorized';
        if (!dailyCatMap[cat]) {
          dailyCatMap[cat] = {
            category: cat,
            color: t.category_color || '#94a3b8',
            icon: t.category_icon || 'tag',
            amount: 0,
          };
        }
        dailyCatMap[cat].amount += t.amount;
      } else if (t.type === 'transfer' && t.to_account_id) {
        dailySaved += t.amount;
      }
    }

    const dailyCategories = Object.values(dailyCatMap)
      .map((c) => ({
        ...c,
        amount: Math.round(c.amount * 100) / 100,
        percentage: dailyExpenseTotal > 0 ? Math.round((c.amount * 100.0 / dailyExpenseTotal) * 10) / 10 : 0,
      }))
      .sort((a, b) => b.amount - a.amount);

    // Monthly Stats, Categories, and Top Expenses
    const monthlyTx = allYearTx.filter((t) => t.tx_month === targetMonth);
    let income = 0;
    let expense = 0;
    let saved = 0;
    const monthlyCatMap = {};
    let monthlyExpenseTotal = 0;
    const monthlyExpensesList = [];

    for (const t of monthlyTx) {
      if (t.type === 'income') {
        income += t.amount;
      } else if (t.type === 'expense') {
        expense += t.amount;
        monthlyExpenseTotal += t.amount;
        monthlyExpensesList.push(t);
        const cat = t.category_name || 'Uncategorized';
        if (!monthlyCatMap[cat]) {
          monthlyCatMap[cat] = {
            category: cat,
            color: t.category_color || '#94a3b8',
            icon: t.category_icon || 'tag',
            amount: 0,
          };
        }
        monthlyCatMap[cat].amount += t.amount;
      } else if (t.type === 'transfer' && t.to_account_id) {
        saved += t.amount;
      }
    }

    const categoryBreakdown = Object.values(monthlyCatMap)
      .map((c) => ({
        ...c,
        amount: Math.round(c.amount * 100) / 100,
        percentage: monthlyExpenseTotal > 0 ? Math.round((c.amount * 100.0 / monthlyExpenseTotal) * 10) / 10 : 0,
      }))
      .sort((a, b) => b.amount - a.amount);

    const topExpenses = monthlyExpensesList
      .sort((a, b) => b.amount - a.amount)
      .slice(0, 4)
      .map((t) => ({
        id: t.id,
        title: t.title,
        amount: t.amount,
        transaction_date: t.transaction_date,
        notes: t.notes,
        account_name: t.account_name,
      }));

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
      m.income = Math.round(m.income * 100) / 100;
      m.expense = Math.round(m.expense * 100) / 100;
      m.saved = Math.round(m.saved * 100) / 100;
      m.net = Math.round((m.income - m.expense) * 100) / 100;
    }

    // Days in Month & Daily Burn Rate Calculations
    const now = new Date();
    const daysInMonth = new Date(targetYear, targetMonth, 0).getDate();
    const isCurrentCalendarMonth = targetYear === now.getFullYear() && targetMonth === (now.getMonth() + 1);
    const elapsedDays = isCurrentCalendarMonth ? Math.max(1, now.getDate()) : daysInMonth;
    const remainingDays = isCurrentCalendarMonth ? Math.max(0, daysInMonth - elapsedDays) : 0;

    const netSavings = income - expense;
    const savingsRate = income > 0 ? Math.round(((income - expense) / income) * 100) : 0;
    const dailyBurnRate = Math.round((expense / elapsedDays) * 100) / 100;
    const projectedMonthEndExpense = Math.round(dailyBurnRate * daysInMonth);

    // Emergency Runway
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
    let healthColor = '#eab308'; // amber
    if (healthScore >= 80) {
      healthStatus = 'Elite Wealth Builder';
      healthColor = '#10b981'; // emerald
    } else if (healthScore >= 65) {
      healthStatus = 'Healthy Financial Discipline';
      healthColor = '#06b6d4'; // cyan
    } else if (healthScore < 45) {
      healthStatus = 'High Expense Burn Warning';
      healthColor = '#f43f5e'; // rose
    }

    const yearIncome = fullYearTrend.reduce((sum, m) => sum + m.income, 0);
    const yearExpense = fullYearTrend.reduce((sum, m) => sum + m.expense, 0);
    const yearSaved = fullYearTrend.reduce((sum, m) => sum + m.saved, 0);

    res.status(200).json({
      success: true,
      year: targetYear,
      month: targetMonth,
      date: targetDate,
      daily: {
        date: targetDate,
        income: Math.round(dailyIncome * 100) / 100,
        expense: Math.round(dailyExpense * 100) / 100,
        saved: Math.round(dailySaved * 100) / 100,
        netSavings: Math.round((dailyIncome - dailyExpense) * 100) / 100,
        categories: dailyCategories,
        transactions: dailyTx,
      },
      kpis: {
        healthScore,
        healthStatus,
        healthColor,
        netWorth: Math.round(netWorth * 100) / 100,
        vaultBalance: Math.round(vaultBalance * 100) / 100,
        emergencyRunwayMonths,
        dailyBurnRate,
        projectedMonthEndExpense,
        commitmentBurdenRatio,
        fixedCommitments: Math.round(fixedCommitments * 100) / 100,
        elapsedDays,
        remainingDays,
        topExpenses,
      },
      monthly: {
        income: Math.round(income * 100) / 100,
        expense: Math.round(expense * 100) / 100,
        saved: Math.round(saved * 100) / 100,
        netSavings: Math.round(netSavings * 100) / 100,
        savingsRate,
        categories: categoryBreakdown,
      },
      yearly: {
        totalIncome: Math.round(yearIncome * 100) / 100,
        totalExpense: Math.round(yearExpense * 100) / 100,
        totalSaved: Math.round(yearSaved * 100) / 100,
        netSavings: Math.round((yearIncome - yearExpense) * 100) / 100,
        monthlyTrend: fullYearTrend,
      },
    });
  } catch (error) {
    console.error('Get analytics error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

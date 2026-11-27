const db = require('../db');

// Monthly & Yearly Analytics
exports.getAnalytics = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;
  const targetYear = parseInt(req.query.year, 10) || new Date().getFullYear();
  const targetMonth = parseInt(req.query.month, 10) || (new Date().getMonth() + 1);

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  try {
    // 1. Current Selected Month Totals
    const monthlySummaryRes = await db.query(
      `SELECT 
         COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS total_income,
         COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS total_expense,
         COALESCE(SUM(CASE WHEN type = 'transfer' AND to_account_id IS NOT NULL THEN amount ELSE 0 END), 0) AS saved_to_vault
       FROM public.transactions
       WHERE user_id = $1 
         AND EXTRACT(YEAR FROM transaction_date) = $2
         AND EXTRACT(MONTH FROM transaction_date) = $3`,
      [userId, targetYear, targetMonth]
    );

    const monthlyStats = monthlySummaryRes.rows[0];
    const income = parseFloat(monthlyStats.total_income);
    const expense = parseFloat(monthlyStats.total_expense);
    const saved = parseFloat(monthlyStats.saved_to_vault);
    const netSavings = income - expense;
    const savingsRate = income > 0 ? Math.round(((income - expense) / income) * 100) : 0;

    // 1B. Advanced KPI Queries (Accounts, Top Expenses, Commitments)
    const [accountsRes, topExpensesRes, commitmentsRes] = await Promise.all([
      db.query(
        `SELECT 
           COALESCE(SUM(balance), 0) AS total_net_worth,
           COALESCE(SUM(CASE WHEN account_type = 'savings' THEN balance ELSE 0 END), 0) AS total_vault_balance
         FROM public.accounts WHERE user_id = $1`,
        [userId]
      ),
      db.query(
        `SELECT id, title, amount, transaction_date, notes
         FROM public.transactions
         WHERE user_id = $1 
           AND type = 'expense'
           AND EXTRACT(YEAR FROM transaction_date) = $2
           AND EXTRACT(MONTH FROM transaction_date) = $3
         ORDER BY amount DESC
         LIMIT 4`,
        [userId, targetYear, targetMonth]
      ),
      db.query(
        `SELECT COALESCE(SUM(amount), 0) AS monthly_commitments
         FROM public.recurring_commitments
         WHERE user_id = $1 AND status = 'active'`,
        [userId]
      ),
    ]);

    const netWorth = parseFloat(accountsRes.rows[0]?.total_net_worth || 0);
    const vaultBalance = parseFloat(accountsRes.rows[0]?.total_vault_balance || 0);
    const fixedCommitments = parseFloat(commitmentsRes.rows[0]?.monthly_commitments || 0);

    // Days in Month & Daily Burn Rate Calculations
    const now = new Date();
    const daysInMonth = new Date(targetYear, targetMonth, 0).getDate();
    const isCurrentCalendarMonth = targetYear === now.getFullYear() && targetMonth === (now.getMonth() + 1);
    const elapsedDays = isCurrentCalendarMonth ? Math.max(1, now.getDate()) : daysInMonth;
    const remainingDays = isCurrentCalendarMonth ? Math.max(0, daysInMonth - elapsedDays) : 0;

    const dailyBurnRate = Math.round((expense / elapsedDays) * 100) / 100;
    const projectedMonthEndExpense = Math.round(dailyBurnRate * daysInMonth);

    // Emergency Runway (Months of expenses covered by emergency vault)
    const emergencyRunwayMonths = expense > 0 
      ? Math.round((vaultBalance / expense) * 10) / 10 
      : (vaultBalance > 0 ? 12 : 0);

    // Fixed Commitment Burden Ratio (% of income consumed by fixed RD, LIC, and EMIs)
    const commitmentBurdenRatio = income > 0 
      ? Math.min(100, Math.round((fixedCommitments / income) * 100)) 
      : 0;

    // Financial Health Score (0-100) Algorithm
    let healthScore = 20; // baseline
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

    // 2. Category Breakdown for Selected Month
    const categoryBreakdownRes = await db.query(
      `SELECT 
         COALESCE(c.name, 'Uncategorized') as category,
         COALESCE(c.color_hex, '#94a3b8') as color,
         COALESCE(c.icon, 'tag') as icon,
         SUM(t.amount) as amount,
         ROUND((SUM(t.amount) * 100.0 / NULLIF(SUM(SUM(t.amount)) OVER (), 0)), 1) as percentage
       FROM public.transactions t
       LEFT JOIN public.categories c ON t.category_id = c.id
       WHERE t.user_id = $1 
         AND t.type = 'expense'
         AND EXTRACT(YEAR FROM t.transaction_date) = $2
         AND EXTRACT(MONTH FROM t.transaction_date) = $3
       GROUP BY c.name, c.color_hex, c.icon
       ORDER BY amount DESC`,
      [userId, targetYear, targetMonth]
    );

    // 3. Yearly Month-by-Month Trend for targetYear
    const yearlyTrendRes = await db.query(
      `SELECT 
         TO_CHAR(t.transaction_date, 'Mon') as month_name,
         EXTRACT(MONTH FROM t.transaction_date) as month_num,
         COALESCE(SUM(CASE WHEN t.type = 'income' THEN t.amount ELSE 0 END), 0) as income,
         COALESCE(SUM(CASE WHEN t.type = 'expense' THEN t.amount ELSE 0 END), 0) as expense,
         COALESCE(SUM(CASE WHEN t.type = 'transfer' AND t.to_account_id IS NOT NULL THEN t.amount ELSE 0 END), 0) as saved
       FROM public.transactions t
       WHERE t.user_id = $1 AND EXTRACT(YEAR FROM t.transaction_date) = $2
       GROUP BY TO_CHAR(t.transaction_date, 'Mon'), EXTRACT(MONTH FROM t.transaction_date)
       ORDER BY month_num ASC`,
      [userId, targetYear]
    );

    // Complete 12 months array
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthlyMap = {};
    yearlyTrendRes.rows.forEach((r) => {
      monthlyMap[parseInt(r.month_num, 10)] = r;
    });

    const fullYearTrend = monthNames.map((name, idx) => {
      const monthNum = idx + 1;
      const data = monthlyMap[monthNum];
      return {
        month: name,
        monthNum,
        income: data ? parseFloat(data.income) : 0,
        expense: data ? parseFloat(data.expense) : 0,
        saved: data ? parseFloat(data.saved) : 0,
        net: data ? parseFloat(data.income) - parseFloat(data.expense) : 0,
      };
    });

    // 4. Yearly Totals
    const yearIncome = fullYearTrend.reduce((sum, m) => sum + m.income, 0);
    const yearExpense = fullYearTrend.reduce((sum, m) => sum + m.expense, 0);
    const yearSaved = fullYearTrend.reduce((sum, m) => sum + m.saved, 0);

    res.status(200).json({
      success: true,
      year: targetYear,
      month: targetMonth,
      kpis: {
        healthScore,
        healthStatus,
        healthColor,
        netWorth,
        vaultBalance,
        emergencyRunwayMonths,
        dailyBurnRate,
        projectedMonthEndExpense,
        commitmentBurdenRatio,
        fixedCommitments,
        elapsedDays,
        remainingDays,
        topExpenses: topExpensesRes.rows,
      },
      monthly: {
        income,
        expense,
        saved,
        netSavings,
        savingsRate,
        categories: categoryBreakdownRes.rows,
      },
      yearly: {
        totalIncome: yearIncome,
        totalExpense: yearExpense,
        totalSaved: yearSaved,
        netSavings: yearIncome - yearExpense,
        monthlyTrend: fullYearTrend,
      },
    });
  } catch (error) {
    console.error('Get analytics error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

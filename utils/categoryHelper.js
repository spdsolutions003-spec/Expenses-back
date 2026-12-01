// Shared helper to ensure standard categories exist and resolve category_id for automated ledger entries

const SYSTEM_DEFAULT_CATEGORIES = [
  // Income
  { name: 'Monthly Salary', type: 'income', icon: 'briefcase', color_hex: '#10b981' },
  { name: 'Freelance & Side Gig', type: 'income', icon: 'laptop', color_hex: '#06b6d4' },
  { name: 'Bonus & Incentives', type: 'income', icon: 'gift', color_hex: '#8b5cf6' },
  { name: 'Investment Returns', type: 'income', icon: 'trending-up', color_hex: '#14b8a6' },
  { name: 'Loan / Help Recovered', type: 'income', icon: 'arrow-down-left', color_hex: '#10b981' },
  { name: 'Safekeeping Vault Deposit', type: 'income', icon: 'shield-check', color_hex: '#f59e0b' },
  { name: 'Borrowed Money', type: 'income', icon: 'arrow-down-left', color_hex: '#14b8a6' },
  { name: 'Other Income', type: 'income', icon: 'plus-circle', color_hex: '#22c55e' },

  // Expense
  { name: 'Food & Dining', type: 'expense', icon: 'utensils', color_hex: '#f97316' },
  { name: 'Rent & Housing', type: 'expense', icon: 'home', color_hex: '#ef4444' },
  { name: 'Groceries & Supplies', type: 'expense', icon: 'shopping-cart', color_hex: '#eab308' },
  { name: 'Party & Entertainment', type: 'expense', icon: 'music', color_hex: '#ec4899' },
  { name: 'Transport & Fuel', type: 'expense', icon: 'car', color_hex: '#6366f1' },
  { name: 'Petrol & Fuel', type: 'expense', icon: 'fuel', color_hex: '#f97316' },
  { name: 'Bills & Utilities', type: 'expense', icon: 'zap', color_hex: '#f59e0b' },
  { name: 'Health & Medical', type: 'expense', icon: 'heart-pulse', color_hex: '#06b6d4' },
  { name: 'Shopping & Personal', type: 'expense', icon: 'shopping-bag', color_hex: '#a855f7' },
  { name: 'RD & Savings', type: 'expense', icon: 'piggy-bank', color_hex: '#f59e0b' },
  { name: 'SIP & Investments', type: 'expense', icon: 'trending-up', color_hex: '#06b6d4' },
  { name: 'LIC & Insurance', type: 'expense', icon: 'shield-check', color_hex: '#10b981' },
  { name: 'Loan EMI', type: 'expense', icon: 'banknote', color_hex: '#f43f5e' },
  { name: 'Money Sent for Help', type: 'expense', icon: 'hand-helping', color_hex: '#3b82f6' },
  { name: 'Safekeeping Returned', type: 'expense', icon: 'shield-check', color_hex: '#f59e0b' },
  { name: 'Loan / Borrowed Repaid', type: 'expense', icon: 'arrow-up-right', color_hex: '#f43f5e' },
  { name: 'Other Expense', type: 'expense', icon: 'tag', color_hex: '#64748b' },

  // Transfer
  { name: 'Transfer to Savings Vault', type: 'transfer', icon: 'shield-check', color_hex: '#0ea5e9' },
];

const COMMITMENT_CATEGORY_DEFAULTS = {
  rd: { name: 'RD & Savings', type: 'expense', icon: 'piggy-bank', colorHex: '#f59e0b' },
  sip: { name: 'SIP & Investments', type: 'expense', icon: 'trending-up', colorHex: '#06b6d4' },
  lic: { name: 'LIC & Insurance', type: 'expense', icon: 'shield-check', colorHex: '#10b981' },
  loan_emi: { name: 'Loan EMI', type: 'expense', icon: 'banknote', colorHex: '#f43f5e' },
  bill: { name: 'Bills & Utilities', type: 'expense', icon: 'zap', colorHex: '#f59e0b' },
  other: { name: 'Bills & Utilities', type: 'expense', icon: 'tag', colorHex: '#8b5cf6' },
};

const LOAN_CATEGORY_DEFAULTS = {
  create: {
    lent: { name: 'Money Sent for Help', type: 'expense', icon: 'hand-helping', colorHex: '#3b82f6' },
    safekeeping: { name: 'Safekeeping Vault Deposit', type: 'income', icon: 'shield-check', colorHex: '#f59e0b' },
    borrowed: { name: 'Borrowed Money', type: 'income', icon: 'arrow-down-left', colorHex: '#14b8a6' },
  },
  repay: {
    lent: { name: 'Loan / Help Recovered', type: 'income', icon: 'arrow-down-left', colorHex: '#10b981' },
    safekeeping: { name: 'Safekeeping Returned', type: 'expense', icon: 'shield-check', colorHex: '#f59e0b' },
    borrowed: { name: 'Loan / Borrowed Repaid', type: 'expense', icon: 'arrow-up-right', colorHex: '#f43f5e' },
  },
};

let defaultsEnsured = false;

async function ensureDefaultCategories(queryRunner) {
  if (defaultsEnsured) return;
  try {
    const existingRes = await queryRunner.query(
      `SELECT LOWER(name) AS name_lower, type FROM public.categories WHERE user_id IS NULL`
    );
    const existingSet = new Set(existingRes.rows.map((r) => `${r.name_lower}::${r.type}`));

    for (const cat of SYSTEM_DEFAULT_CATEGORIES) {
      const key = `${cat.name.toLowerCase()}::${cat.type}`;
      if (!existingSet.has(key)) {
        await queryRunner.query(
          `INSERT INTO public.categories (user_id, name, type, icon, color_hex)
           VALUES (NULL, $1, $2, $3, $4)`,
          [cat.name, cat.type, cat.icon, cat.color_hex]
        );
        existingSet.add(key);
      }
    }
    defaultsEnsured = true;
  } catch (err) {
    console.warn('Ensure default categories notice:', err.message);
  }
}

async function resolveOrCreateCategoryId(queryRunner, { userId = null, categoryId = null, name, type, icon = 'tag', colorHex = '#6366f1' }) {
  if (categoryId !== undefined && categoryId !== null && categoryId !== '') {
    const parsed = parseInt(categoryId, 10);
    if (!isNaN(parsed) && parsed > 0) {
      return parsed;
    }
  }

  if (!name || !type) return null;

  const findRes = await queryRunner.query(
    `SELECT id FROM public.categories
     WHERE LOWER(name) = LOWER($1) AND type = $2 AND (user_id IS NULL OR user_id = $3)
     ORDER BY user_id NULLS LAST, id ASC
     LIMIT 1`,
    [name, type, userId || null]
  );

  if (findRes.rows.length > 0) {
    return findRes.rows[0].id;
  }

  const insRes = await queryRunner.query(
    `INSERT INTO public.categories (user_id, name, type, icon, color_hex)
     VALUES (NULL, $1, $2, $3, $4)
     RETURNING id`,
    [name, type, icon, colorHex]
  );

  return insRes.rows[0]?.id || null;
}

async function resolveCommitmentCategoryId(queryRunner, commitmentType, explicitCategoryId = null, userId = null) {
  const def = COMMITMENT_CATEGORY_DEFAULTS[commitmentType] || COMMITMENT_CATEGORY_DEFAULTS.other;
  return resolveOrCreateCategoryId(queryRunner, {
    userId,
    categoryId: explicitCategoryId,
    ...def,
  });
}

async function resolveLoanCategoryId(queryRunner, direction, action = 'create', explicitCategoryId = null, userId = null) {
  const actionMap = LOAN_CATEGORY_DEFAULTS[action] || LOAN_CATEGORY_DEFAULTS.create;
  const def = actionMap[direction] || actionMap.lent;
  return resolveOrCreateCategoryId(queryRunner, {
    userId,
    categoryId: explicitCategoryId,
    ...def,
  });
}

module.exports = {
  ensureDefaultCategories,
  resolveOrCreateCategoryId,
  resolveCommitmentCategoryId,
  resolveLoanCategoryId,
};

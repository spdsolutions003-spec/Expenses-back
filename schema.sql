    -- =========================================================================
    -- EXPENSE CALCULATOR (SMART WEALTH ENGINE)
    -- Target Database: expenses
    -- Schema: public
    -- Authentication: Username + 4-Digit Numeric PIN (No email required)
    -- Production Ready: Clean schema with NO dummy data
    -- =========================================================================

    -- Clean reset if re-running
    DROP TABLE IF EXISTS public.reminders_notifications CASCADE;
    DROP TABLE IF EXISTS public.split_bill_participants CASCADE;
    DROP TABLE IF EXISTS public.split_bills CASCADE;
    DROP TABLE IF EXISTS public.loan_repayments CASCADE;
    DROP TABLE IF EXISTS public.loans_helped CASCADE;
    DROP TABLE IF EXISTS public.transactions CASCADE;
    DROP TABLE IF EXISTS public.categories CASCADE;
    DROP TABLE IF EXISTS public.accounts CASCADE;
    DROP TABLE IF EXISTS public.users CASCADE;

    -- -------------------------------------------------------------------------
    -- 1. USERS TABLE (4-Digit PIN, No Email, Multi-User Isolation)
    -- -------------------------------------------------------------------------
    CREATE TABLE public.users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(50) UNIQUE NOT NULL,
        pin VARCHAR(4) NOT NULL CHECK (pin ~ '^[0-9]{4}$'), -- Exactly 4 numeric digits (e.g. 1234)
        full_name VARCHAR(150) NOT NULL,
        avatar_url TEXT,
        currency VARCHAR(10) DEFAULT '₹',
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    -- -------------------------------------------------------------------------
    -- 2. ACCOUNTS / WALLETS TABLE (Bank Accounts, Salary Accounts, Savings Vault)
    -- -------------------------------------------------------------------------
    CREATE TABLE public.accounts (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
        account_name VARCHAR(100) NOT NULL,
        account_type VARCHAR(50) NOT NULL CHECK (account_type IN ('main', 'savings', 'cash', 'credit_card', 'investment')),
        balance NUMERIC(14, 2) DEFAULT 0.00,
        currency VARCHAR(10) DEFAULT '₹',
        color_hex VARCHAR(20) DEFAULT '#6366f1',
        icon_name VARCHAR(50) DEFAULT 'wallet',
        is_primary BOOLEAN DEFAULT FALSE,
        notes TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    -- -------------------------------------------------------------------------
    -- 3. CATEGORIES TABLE
    -- -------------------------------------------------------------------------
    CREATE TABLE public.categories (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES public.users(id) ON DELETE CASCADE,
        name VARCHAR(100) NOT NULL,
        type VARCHAR(20) NOT NULL CHECK (type IN ('income', 'expense', 'transfer')),
        icon VARCHAR(50) DEFAULT 'tag',
        color_hex VARCHAR(20) DEFAULT '#3b82f6',
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    -- -------------------------------------------------------------------------
    -- 4. TRANSACTIONS TABLE (Credits, Debits with notes, Transfers to savings)
    -- -------------------------------------------------------------------------
    CREATE TABLE public.transactions (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
        account_id INTEGER NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
        to_account_id INTEGER REFERENCES public.accounts(id) ON DELETE SET NULL, -- destination for transfers to savings vault
        category_id INTEGER REFERENCES public.categories(id) ON DELETE SET NULL,
        type VARCHAR(20) NOT NULL CHECK (type IN ('income', 'expense', 'transfer')),
        amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
        transaction_date DATE NOT NULL DEFAULT CURRENT_DATE,
        title VARCHAR(200) NOT NULL,
        notes TEXT,
        tags VARCHAR(255),
        receipt_url TEXT,
        is_recurring BOOLEAN DEFAULT FALSE,
        recurring_period VARCHAR(20) CHECK (recurring_period IN ('monthly', 'weekly', 'yearly', NULL)),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    -- -------------------------------------------------------------------------
    -- 5. LENT / BORROWED ("HELPING HAND" LOAN TRACKER)
    -- -------------------------------------------------------------------------
    CREATE TABLE public.loans_helped (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
        account_id INTEGER NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
        person_name VARCHAR(150) NOT NULL,
        person_phone VARCHAR(50),
        direction VARCHAR(20) NOT NULL CHECK (direction IN ('lent', 'borrowed')),
        original_amount NUMERIC(14, 2) NOT NULL CHECK (original_amount > 0),
        amount_repaid NUMERIC(14, 2) DEFAULT 0.00,
        due_date DATE,
        status VARCHAR(20) DEFAULT 'pending' CHECK (status IN ('pending', 'partial', 'settled', 'overdue')),
        reason_notes TEXT,
        notify_enabled BOOLEAN DEFAULT TRUE,
        last_reminder_sent TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    -- Repayment logs when money is returned partially or fully
    CREATE TABLE public.loan_repayments (
        id SERIAL PRIMARY KEY,
        loan_id INTEGER NOT NULL REFERENCES public.loans_helped(id) ON DELETE CASCADE,
        account_id INTEGER REFERENCES public.accounts(id) ON DELETE SET NULL,
        amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
        payment_date DATE NOT NULL DEFAULT CURRENT_DATE,
        notes TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    -- -------------------------------------------------------------------------
    -- 6. SPLIT BILLS & GROUP EXPENSES (Parties & Outings)
    -- -------------------------------------------------------------------------
    CREATE TABLE public.split_bills (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
        account_id INTEGER REFERENCES public.accounts(id) ON DELETE SET NULL,
        title VARCHAR(200) NOT NULL,
        total_amount NUMERIC(14, 2) NOT NULL CHECK (total_amount > 0),
        my_share NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
        payer_type VARCHAR(20) DEFAULT 'user' CHECK (payer_type IN ('user', 'friend')),
        paid_by_name VARCHAR(150) DEFAULT 'You',
        is_my_share_paid BOOLEAN DEFAULT FALSE,
        my_share_paid_date DATE,
        my_share_account_id INTEGER REFERENCES public.accounts(id) ON DELETE SET NULL,
        split_method VARCHAR(20) DEFAULT 'equal' CHECK (split_method IN ('equal', 'exact', 'percentage')),
        status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'settled')),
        bill_date DATE NOT NULL DEFAULT CURRENT_DATE,
        notes TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    -- Participants in split bill who owe money
    CREATE TABLE public.split_bill_participants (
        id SERIAL PRIMARY KEY,
        split_bill_id INTEGER NOT NULL REFERENCES public.split_bills(id) ON DELETE CASCADE,
        participant_name VARCHAR(150) NOT NULL,
        participant_contact VARCHAR(100),
        share_amount NUMERIC(14, 2) NOT NULL CHECK (share_amount >= 0),
        amount_paid NUMERIC(14, 2) DEFAULT 0.00,
        is_paid BOOLEAN DEFAULT FALSE,
        paid_date DATE,
        notes TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

-- -------------------------------------------------------------------------
-- 7. RECURRING COMMITMENTS & EMIS (RD, LIC, Loan EMIs, SIPs)
-- -------------------------------------------------------------------------
CREATE TABLE public.recurring_commitments (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    title VARCHAR(150) NOT NULL,
    type VARCHAR(30) NOT NULL CHECK (type IN ('rd', 'lic', 'loan_emi', 'sip', 'bill', 'other')),
    amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
    frequency VARCHAR(20) DEFAULT 'monthly' CHECK (frequency IN ('monthly', 'quarterly', 'half_yearly', 'yearly')),
    due_day INTEGER DEFAULT 5 CHECK (due_day >= 1 AND due_day <= 31),
    total_installments INTEGER DEFAULT 24, -- e.g. 24 for 2 years monthly RD
    installments_paid INTEGER DEFAULT 0,
    start_date DATE DEFAULT CURRENT_DATE,
    end_date DATE,
    last_paid_date DATE,
    notes TEXT,
    policy_or_loan_number VARCHAR(100),
    status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'completed', 'paused')),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- -------------------------------------------------------------------------
-- 7. REMINDERS & NOTIFICATIONS (GET-BACK ALERTS)
-- -------------------------------------------------------------------------
CREATE TABLE public.reminders_notifications (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    title VARCHAR(200) NOT NULL,
    message TEXT NOT NULL,
    type VARCHAR(50) NOT NULL CHECK (type IN ('loan_reminder', 'split_reminder', 'savings_goal', 'monthly_report', 'general')),
    reference_type VARCHAR(50),
    reference_id INTEGER,
    reminder_date TIMESTAMP WITH TIME ZONE NOT NULL,
    is_read BOOLEAN DEFAULT FALSE,
    is_dismissed BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

    -- -------------------------------------------------------------------------
    -- 7. REMINDERS & NOTIFICATIONS (GET-BACK ALERTS)
    -- -------------------------------------------------------------------------
    CREATE TABLE public.reminders_notifications (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
        title VARCHAR(200) NOT NULL,
        message TEXT NOT NULL,
        type VARCHAR(50) NOT NULL CHECK (type IN ('loan_reminder', 'split_reminder', 'savings_goal', 'monthly_report', 'general')),
        reference_type VARCHAR(50),
        reference_id INTEGER,
        reminder_date TIMESTAMP WITH TIME ZONE NOT NULL,
        is_read BOOLEAN DEFAULT FALSE,
        is_dismissed BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    -- -------------------------------------------------------------------------
    -- PERFORMANCE INDEXES
    -- -------------------------------------------------------------------------
    CREATE INDEX idx_transactions_user_date ON public.transactions(user_id, transaction_date);
    CREATE INDEX idx_transactions_type ON public.transactions(type);
    CREATE INDEX idx_transactions_account ON public.transactions(account_id);
    CREATE INDEX idx_accounts_user ON public.accounts(user_id);
    CREATE INDEX idx_loans_user_status ON public.loans_helped(user_id, status);
    CREATE INDEX idx_split_bills_user ON public.split_bills(user_id);
    CREATE INDEX idx_reminders_user_unread ON public.reminders_notifications(user_id, is_read);

    -- =========================================================================
    -- SYSTEM DEFAULT CATEGORIES (NO DUMMY USERS OR TRANSACTIONS)
    -- =========================================================================
    INSERT INTO public.categories (user_id, name, type, icon, color_hex) VALUES
    (NULL, 'Monthly Salary', 'income', 'briefcase', '#10b981'),
    (NULL, 'Freelance & Side Gig', 'income', 'laptop', '#06b6d4'),
    (NULL, 'Bonus & Incentives', 'income', 'gift', '#8b5cf6'),
    (NULL, 'Investment Returns', 'income', 'trending-up', '#14b8a6'),
    (NULL, 'Other Income', 'income', 'plus-circle', '#22c55e'),

    (NULL, 'Food & Dining', 'expense', 'utensils', '#f97316'),
    (NULL, 'Rent & Housing', 'expense', 'home', '#ef4444'),
    (NULL, 'Groceries & Supplies', 'expense', 'shopping-cart', '#eab308'),
    (NULL, 'Party & Entertainment', 'expense', 'music', '#ec4899'),
    (NULL, 'Transport & Fuel', 'expense', 'car', '#6366f1'),
    (NULL, 'Bills & Utilities', 'expense', 'zap', '#f59e0b'),
    (NULL, 'Health & Medical', 'expense', 'heart-pulse', '#06b6d4'),
    (NULL, 'Shopping & Personal', 'expense', 'shopping-bag', '#a855f7'),
    (NULL, 'Money Sent for Help', 'expense', 'hand-helping', '#3b82f6'),
    (NULL, 'Other Expense', 'expense', 'tag', '#64748b'),

    (NULL, 'Transfer to Savings Vault', 'transfer', 'shield-check', '#0ea5e9')
    ON CONFLICT DO NOTHING;

    -- -------------------------------------------------------------------------
    -- 8. RECURRING COMMITMENTS (RD, LIC, LOAN EMIS, SIPS)
    -- -------------------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS public.recurring_commitments (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
        account_id INTEGER NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
        title VARCHAR(150) NOT NULL,
        type VARCHAR(30) NOT NULL CHECK (type IN ('rd', 'lic', 'loan_emi', 'sip', 'bill', 'other')),
        amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
        frequency VARCHAR(20) DEFAULT 'monthly' CHECK (frequency IN ('monthly', 'quarterly', 'half_yearly', 'yearly')),
        due_day INTEGER DEFAULT 5 CHECK (due_day >= 1 AND due_day <= 31),
        due_months VARCHAR(50) DEFAULT 'all',
        total_installments INTEGER DEFAULT 24,
        installments_paid INTEGER DEFAULT 0,
        previous_credit NUMERIC(14, 2) DEFAULT 0.00,
        interest_rate NUMERIC(5, 2) DEFAULT 7.10,
        start_date DATE DEFAULT CURRENT_DATE,
        last_paid_date DATE,
        notes TEXT,
        policy_or_loan_number VARCHAR(100),
        status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'completed', 'paused')),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_commitments_user ON public.recurring_commitments(user_id, status);
    CREATE INDEX IF NOT EXISTS idx_commitments_account ON public.recurring_commitments(account_id);


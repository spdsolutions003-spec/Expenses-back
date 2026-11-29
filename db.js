const { Pool } = require('pg');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const pool = new Pool({
  user: process.env.PGUSER || 'postgres',
  password: process.env.PGPASSWORD || 'Gokul@003',
  host: process.env.PGHOST || 'localhost',
  port: parseInt(process.env.PGPORT, 10) || 5432,
  database: process.env.PGDATABASE || 'expenses',
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : false,
  max: 20, // Maintain up to 20 warm client connections
  idleTimeoutMillis: 30000, // Keep idle connections alive for 30s
  connectionTimeoutMillis: 10000, // Timeout after 10s if DB unreachable
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000,
});

pool.on('error', (err) => {
  console.error('Unexpected error on idle PostgreSQL client', err);
});

// Auto-run safe idempotent schema migrations and performance indexes on startup
const runMigrations = async () => {
  try {
    await pool.query(`
      DO $$
      BEGIN
        -- Add payer_type and paid_by_name to split_bills
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'split_bills' AND column_name = 'payer_type') THEN
          ALTER TABLE public.split_bills ADD COLUMN payer_type VARCHAR(20) DEFAULT 'user';
        END IF;

        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'split_bills' AND column_name = 'paid_by_name') THEN
          ALTER TABLE public.split_bills ADD COLUMN paid_by_name VARCHAR(150) DEFAULT 'You';
        END IF;

        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'split_bills' AND column_name = 'is_my_share_paid') THEN
          ALTER TABLE public.split_bills ADD COLUMN is_my_share_paid BOOLEAN DEFAULT FALSE;
        END IF;

        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'split_bills' AND column_name = 'my_share_paid_date') THEN
          ALTER TABLE public.split_bills ADD COLUMN my_share_paid_date DATE;
        END IF;

        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'split_bills' AND column_name = 'my_share_account_id') THEN
          ALTER TABLE public.split_bills ADD COLUMN my_share_account_id INTEGER REFERENCES public.accounts(id) ON DELETE SET NULL;
        END IF;

        -- Allow account_id to be nullable if friend paid
        ALTER TABLE public.split_bills ALTER COLUMN account_id DROP NOT NULL;

        -- Drop 4-digit numeric regex check constraint on pin to allow bcrypt hashes
        ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_pin_check;

        -- Allow pin to store bcrypt hash (60 chars) or encrypted string
        ALTER TABLE public.users ALTER COLUMN pin TYPE VARCHAR(255);

        -- Allow account_name to store encrypted AES-256-GCM ciphertext
        ALTER TABLE public.accounts ALTER COLUMN account_name TYPE VARCHAR(255);

        -- Drop check constraints that require numeric > 0 so encrypted strings can be stored
        ALTER TABLE public.transactions DROP CONSTRAINT IF EXISTS transactions_amount_check;
        ALTER TABLE public.accounts DROP CONSTRAINT IF EXISTS accounts_balance_check;
        ALTER TABLE public.loans_helped DROP CONSTRAINT IF EXISTS loans_helped_original_amount_check;
        ALTER TABLE public.recurring_commitments DROP CONSTRAINT IF EXISTS recurring_commitments_amount_check;

        -- Expand columns to VARCHAR(255) to store encrypted AES-256-GCM numbers & titles
        ALTER TABLE public.accounts ALTER COLUMN balance TYPE VARCHAR(255);
        ALTER TABLE public.transactions ALTER COLUMN amount TYPE VARCHAR(255);
        ALTER TABLE public.transactions ALTER COLUMN title TYPE VARCHAR(255);
        ALTER TABLE public.loans_helped ALTER COLUMN original_amount TYPE VARCHAR(255);
        ALTER TABLE public.loans_helped ALTER COLUMN amount_repaid TYPE VARCHAR(255);
        ALTER TABLE public.loans_helped ALTER COLUMN person_name TYPE VARCHAR(255);
        ALTER TABLE public.split_bills ALTER COLUMN total_amount TYPE VARCHAR(255);
        ALTER TABLE public.split_bills ALTER COLUMN my_share TYPE VARCHAR(255);
        ALTER TABLE public.split_bills ALTER COLUMN title TYPE VARCHAR(255);
        ALTER TABLE public.split_bill_participants ALTER COLUMN share_amount TYPE VARCHAR(255);
        ALTER TABLE public.split_bill_participants ALTER COLUMN amount_paid TYPE VARCHAR(255);
        ALTER TABLE public.recurring_commitments ALTER COLUMN amount TYPE VARCHAR(255);
        ALTER TABLE public.recurring_commitments ALTER COLUMN previous_credit TYPE VARCHAR(255);
        ALTER TABLE public.recurring_commitments ALTER COLUMN title TYPE VARCHAR(255);
      EXCEPTION
        WHEN OTHERS THEN
          NULL;
      END $$;

      -- High-Speed Performance Indexes for Railway Cloud Database
      CREATE INDEX IF NOT EXISTS idx_tx_user_date ON public.transactions(user_id, transaction_date DESC);
      CREATE INDEX IF NOT EXISTS idx_tx_user_type ON public.transactions(user_id, type);
      CREATE INDEX IF NOT EXISTS idx_accounts_user ON public.accounts(user_id);
      CREATE INDEX IF NOT EXISTS idx_loans_user_dir ON public.loans_helped(user_id, direction, status);
      CREATE INDEX IF NOT EXISTS idx_split_user ON public.split_bills(user_id, status);
      CREATE INDEX IF NOT EXISTS idx_split_parts_bill ON public.split_bill_participants(split_bill_id);
      CREATE INDEX IF NOT EXISTS idx_commit_user ON public.recurring_commitments(user_id, status);
      CREATE INDEX IF NOT EXISTS idx_notif_user ON public.reminders_notifications(user_id, is_read, is_dismissed);
    `);

    // Auto-encrypt any legacy plaintext records (idempotent background pass)
    try {
      const { encryptExistingData } = require('./scripts/encrypt_existing_data');
      await encryptExistingData();
    } catch (migErr) {
      console.warn('Auto-encryption check note:', migErr.message);
    }
  } catch (e) {
    console.warn('Database schema auto-sync note:', e.message);
  }
};

runMigrations();

module.exports = {
  query: (text, params) => pool.query(text, params),
  pool,
};

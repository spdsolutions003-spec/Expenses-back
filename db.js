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
        -- Add payer_type and paid_by_name to split_bills if missing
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

    // Safely prepare columns and run encryption pass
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

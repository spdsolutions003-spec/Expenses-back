const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
  user: process.env.PGUSER || 'postgres',
  password: process.env.PGPASSWORD || 'Gokul@003',
  host: process.env.PGHOST || 'localhost',
  port: parseInt(process.env.PGPORT, 10) || 5432,
  database: process.env.PGDATABASE || 'expenses',
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : false,
});

pool.on('error', (err) => {
  console.error('Unexpected error on idle PostgreSQL client', err);
});

// Auto-run safe idempotent schema migrations on startup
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
      EXCEPTION
        WHEN OTHERS THEN
          -- Ignore migration errors if already configured or permissions restricted
          NULL;
      END $$;
    `);
  } catch (e) {
    // Non-blocking warning
    console.warn('Database schema auto-sync note:', e.message);
  }
};

runMigrations();

module.exports = {
  query: (text, params) => pool.query(text, params),
  pool,
};

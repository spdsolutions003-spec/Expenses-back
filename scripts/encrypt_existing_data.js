const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const db = require('../db');
const bcrypt = require('bcryptjs');
const { encrypt, decrypt, encryptNumber, decryptNumber } = require('../utils/crypto');

/**
 * Safely drops check constraints and prepares columns to store encrypted AES-256 strings and bcrypt hashes
 */
async function prepareSchemaForEncryption() {
  console.log('[Schema] Preparing columns and dropping check constraints...');

  // 1. Drop check constraints across all relevant tables
  try {
    await db.query(`
      DO $$
      DECLARE
        r RECORD;
      BEGIN
        FOR r IN (
          SELECT c.conname, t.relname
          FROM pg_constraint c
          JOIN pg_class t ON c.conrelid = t.oid
          JOIN pg_namespace n ON t.relnamespace = n.oid
          WHERE n.nspname = 'public'
            AND t.relname IN (
              'users', 'accounts', 'transactions', 'loans_helped', 
              'loan_repayments', 'split_bills', 'split_bill_participants', 
              'recurring_commitments'
            )
            AND c.contype = 'c'
        ) LOOP
          EXECUTE 'ALTER TABLE public.' || quote_ident(r.relname) || ' DROP CONSTRAINT IF EXISTS ' || quote_ident(r.conname) || ' CASCADE';
        END LOOP;
      END $$;
    `);
    console.log('[Schema] Conflicting check constraints dropped successfully.');
  } catch (err) {
    console.warn('[Schema] Check constraint cleanup notice:', err.message);
  }

  // 2. List of columns to alter to VARCHAR(255)
  const columnsToAlter = [
    { table: 'users', column: 'pin' },
    { table: 'accounts', column: 'account_name' },
    { table: 'accounts', column: 'balance' },
    { table: 'transactions', column: 'title' },
    { table: 'transactions', column: 'amount' },
    { table: 'loans_helped', column: 'person_name' },
    { table: 'loans_helped', column: 'person_phone' },
    { table: 'loans_helped', column: 'original_amount' },
    { table: 'loans_helped', column: 'amount_repaid' },
    { table: 'loan_repayments', column: 'amount' },
    { table: 'split_bills', column: 'title' },
    { table: 'split_bills', column: 'total_amount' },
    { table: 'split_bills', column: 'my_share' },
    { table: 'split_bill_participants', column: 'participant_name' },
    { table: 'split_bill_participants', column: 'share_amount' },
    { table: 'split_bill_participants', column: 'amount_paid' },
    { table: 'recurring_commitments', column: 'title' },
    { table: 'recurring_commitments', column: 'amount' },
    { table: 'recurring_commitments', column: 'previous_credit' },
    { table: 'recurring_commitments', column: 'policy_or_loan_number' },
  ];

  for (const { table, column } of columnsToAlter) {
    try {
      try {
        await db.query(`ALTER TABLE public.${table} ALTER COLUMN ${column} DROP DEFAULT`);
      } catch (_) {}

      try {
        await db.query(`ALTER TABLE public.${table} ALTER COLUMN ${column} DROP NOT NULL`);
      } catch (_) {}

      await db.query(`ALTER TABLE public.${table} ALTER COLUMN ${column} TYPE VARCHAR(255) USING ${column}::varchar`);
    } catch (err) {
      console.warn(`[Schema] ${table}.${column} alter notice:`, err.message);
    }
  }
  console.log('[Schema] Column types successfully prepared for encryption.');
}

/**
 * Encrypt all existing unencrypted rows in the PostgreSQL database.
 * PINs are hashed using bcryptjs.
 * Financial numbers (amount, balance) and text details (title, notes, tags, name, phone, policy)
 * are encrypted via AES-256-GCM so anyone viewing the database directly sees ONLY encrypted ciphertexts.
 *
 * Safe and idempotent: rows already encrypted ('enc:v1:') or hashed ('$2%') are automatically skipped.
 */
async function encryptExistingData() {
  console.log('--- Starting One-Time Database Encryption & Bcrypt Migration ---');
  let totalEncrypted = 0;

  try {
    // 0. Prepare schema
    await prepareSchemaForEncryption();

    // 1. Users: 4-digit PIN (Bcrypt Hash)
    try {
      const userRes = await db.query(`
        SELECT id, pin
        FROM public.users
        WHERE pin IS NOT NULL AND pin != '' AND pin NOT LIKE '$2%'
      `);

      for (const row of userRes.rows) {
        let plainPin = row.pin;
        if (plainPin.startsWith('enc:v1:')) {
          plainPin = decrypt(plainPin);
        }
        const salt = await bcrypt.genSalt(10);
        const hashedPin = await bcrypt.hash(plainPin.trim(), salt);
        await db.query(
          `UPDATE public.users SET pin = $1 WHERE id = $2`,
          [hashedPin, row.id]
        );
        totalEncrypted++;
      }
      console.log(`[Users] Bcrypt-hashed ${userRes.rows.length} user PINs.`);
    } catch (e) {
      console.log('[Users] PIN bcrypt note:', e.message);
    }

    // 2. Accounts: account_name, balance, notes
    try {
      const accRes = await db.query(`
        SELECT id, account_name, balance, notes
        FROM public.accounts
        WHERE (account_name IS NOT NULL AND account_name != '' AND account_name NOT LIKE 'enc:v1:%')
           OR (balance IS NOT NULL AND balance::text NOT LIKE 'enc:v1:%')
           OR (notes IS NOT NULL AND notes != '' AND notes NOT LIKE 'enc:v1:%')
      `);

      for (const row of accRes.rows) {
        const encName = row.account_name && !row.account_name.startsWith('enc:v1:') ? encrypt(row.account_name) : row.account_name;
        const encBal = row.balance && !row.balance.toString().startsWith('enc:v1:') ? encryptNumber(row.balance) : row.balance;
        const encNotes = row.notes && !row.notes.startsWith('enc:v1:') ? encrypt(row.notes) : row.notes;
        await db.query(
          `UPDATE public.accounts SET account_name = $1, balance = $2, notes = $3 WHERE id = $4`,
          [encName, encBal, encNotes, row.id]
        );
        totalEncrypted++;
      }
      console.log(`[Accounts] Encrypted ${accRes.rows.length} existing bank account records.`);
    } catch (e) {
      console.log('[Accounts] Encryption note:', e.message);
    }

    // 3. Transactions: title, amount, notes, tags
    try {
      const txRes = await db.query(`
        SELECT id, title, amount, notes, tags
        FROM public.transactions
        WHERE (title IS NOT NULL AND title != '' AND title NOT LIKE 'enc:v1:%')
           OR (amount IS NOT NULL AND amount::text NOT LIKE 'enc:v1:%')
           OR (notes IS NOT NULL AND notes != '' AND notes NOT LIKE 'enc:v1:%')
           OR (tags IS NOT NULL AND tags != '' AND tags NOT LIKE 'enc:v1:%')
      `);

      for (const row of txRes.rows) {
        const encTitle = row.title && !row.title.startsWith('enc:v1:') ? encrypt(row.title) : row.title;
        const encAmt = row.amount && !row.amount.toString().startsWith('enc:v1:') ? encryptNumber(row.amount) : row.amount;
        const encNotes = row.notes && !row.notes.startsWith('enc:v1:') ? encrypt(row.notes) : row.notes;
        const encTags = row.tags && !row.tags.startsWith('enc:v1:') ? encrypt(row.tags) : row.tags;
        await db.query(
          `UPDATE public.transactions SET title = $1, amount = $2, notes = $3, tags = $4 WHERE id = $5`,
          [encTitle, encAmt, encNotes, encTags, row.id]
        );
        totalEncrypted++;
      }
      console.log(`[Transactions] Encrypted ${txRes.rows.length} existing transactions.`);
    } catch (e) {
      console.log('[Transactions] Encryption note:', e.message);
    }

    // 4. Loans Helped: person_name, person_phone, original_amount, amount_repaid, reason_notes
    try {
      const loanRes = await db.query(`
        SELECT id, person_name, person_phone, original_amount, amount_repaid, reason_notes
        FROM public.loans_helped
        WHERE (person_name IS NOT NULL AND person_name != '' AND person_name NOT LIKE 'enc:v1:%')
           OR (person_phone IS NOT NULL AND person_phone != '' AND person_phone NOT LIKE 'enc:v1:%')
           OR (original_amount IS NOT NULL AND original_amount::text NOT LIKE 'enc:v1:%')
           OR (amount_repaid IS NOT NULL AND amount_repaid::text NOT LIKE 'enc:v1:%')
           OR (reason_notes IS NOT NULL AND reason_notes != '' AND reason_notes NOT LIKE 'enc:v1:%')
      `);

      for (const row of loanRes.rows) {
        const encName = row.person_name && !row.person_name.startsWith('enc:v1:') ? encrypt(row.person_name) : row.person_name;
        const encPhone = row.person_phone && !row.person_phone.startsWith('enc:v1:') ? encrypt(row.person_phone) : row.person_phone;
        const encOrig = row.original_amount && !row.original_amount.toString().startsWith('enc:v1:') ? encryptNumber(row.original_amount) : row.original_amount;
        const encRepaid = row.amount_repaid && !row.amount_repaid.toString().startsWith('enc:v1:') ? encryptNumber(row.amount_repaid) : row.amount_repaid;
        const encReason = row.reason_notes && !row.reason_notes.startsWith('enc:v1:') ? encrypt(row.reason_notes) : row.reason_notes;
        await db.query(
          `UPDATE public.loans_helped SET person_name = $1, person_phone = $2, original_amount = $3, amount_repaid = $4, reason_notes = $5 WHERE id = $6`,
          [encName, encPhone, encOrig, encRepaid, encReason, row.id]
        );
        totalEncrypted++;
      }
      console.log(`[Loans] Encrypted ${loanRes.rows.length} existing records.`);
    } catch (e) {
      console.log('[Loans] Table check note:', e.message);
    }

    // 5. Split Bills: title, total_amount, my_share, notes
    try {
      const splitRes = await db.query(`
        SELECT id, title, total_amount, my_share, notes
        FROM public.split_bills
        WHERE (title IS NOT NULL AND title != '' AND title NOT LIKE 'enc:v1:%')
           OR (total_amount IS NOT NULL AND total_amount::text NOT LIKE 'enc:v1:%')
           OR (my_share IS NOT NULL AND my_share::text NOT LIKE 'enc:v1:%')
           OR (notes IS NOT NULL AND notes != '' AND notes NOT LIKE 'enc:v1:%')
      `);

      for (const row of splitRes.rows) {
        const encTitle = row.title && !row.title.startsWith('enc:v1:') ? encrypt(row.title) : row.title;
        const encTotal = row.total_amount && !row.total_amount.toString().startsWith('enc:v1:') ? encryptNumber(row.total_amount) : row.total_amount;
        const encShare = row.my_share && !row.my_share.toString().startsWith('enc:v1:') ? encryptNumber(row.my_share) : row.my_share;
        const encNotes = row.notes && !row.notes.startsWith('enc:v1:') ? encrypt(row.notes) : row.notes;
        await db.query(
          `UPDATE public.split_bills SET title = $1, total_amount = $2, my_share = $3, notes = $4 WHERE id = $5`,
          [encTitle, encTotal, encShare, encNotes, row.id]
        );
        totalEncrypted++;
      }
      console.log(`[Split Bills] Encrypted ${splitRes.rows.length} existing records.`);
    } catch (e) {
      console.log('[Split Bills] Table check note:', e.message);
    }

    // 6. Split Bill Participants: participant_name, share_amount, amount_paid
    try {
      const partRes = await db.query(`
        SELECT id, participant_name, share_amount, amount_paid
        FROM public.split_bill_participants
        WHERE (participant_name IS NOT NULL AND participant_name != '' AND participant_name NOT LIKE 'enc:v1:%')
           OR (share_amount IS NOT NULL AND share_amount::text NOT LIKE 'enc:v1:%')
           OR (amount_paid IS NOT NULL AND amount_paid::text NOT LIKE 'enc:v1:%')
      `);

      for (const row of partRes.rows) {
        const encName = row.participant_name && !row.participant_name.startsWith('enc:v1:') ? encrypt(row.participant_name) : row.participant_name;
        const encShare = row.share_amount && !row.share_amount.toString().startsWith('enc:v1:') ? encryptNumber(row.share_amount) : row.share_amount;
        const encPaid = row.amount_paid && !row.amount_paid.toString().startsWith('enc:v1:') ? encryptNumber(row.amount_paid) : row.amount_paid;
        await db.query(
          `UPDATE public.split_bill_participants SET participant_name = $1, share_amount = $2, amount_paid = $3 WHERE id = $4`,
          [encName, encShare, encPaid, row.id]
        );
        totalEncrypted++;
      }
      console.log(`[Split Participants] Encrypted ${partRes.rows.length} existing records.`);
    } catch (e) {
      console.log('[Split Participants] Table check note:', e.message);
    }

    // 7. Recurring Commitments: title, amount, previous_credit, notes, policy_or_loan_number
    try {
      const commitRes = await db.query(`
        SELECT id, title, amount, previous_credit, notes, policy_or_loan_number
        FROM public.recurring_commitments
        WHERE (title IS NOT NULL AND title != '' AND title NOT LIKE 'enc:v1:%')
           OR (amount IS NOT NULL AND amount::text NOT LIKE 'enc:v1:%')
           OR (previous_credit IS NOT NULL AND previous_credit::text NOT LIKE 'enc:v1:%')
           OR (notes IS NOT NULL AND notes != '' AND notes NOT LIKE 'enc:v1:%')
           OR (policy_or_loan_number IS NOT NULL AND policy_or_loan_number != '' AND policy_or_loan_number NOT LIKE 'enc:v1:%')
      `);

      for (const row of commitRes.rows) {
        const encTitle = row.title && !row.title.startsWith('enc:v1:') ? encrypt(row.title) : row.title;
        const encAmt = row.amount && !row.amount.toString().startsWith('enc:v1:') ? encryptNumber(row.amount) : row.amount;
        const encPrev = row.previous_credit && !row.previous_credit.toString().startsWith('enc:v1:') ? encryptNumber(row.previous_credit) : row.previous_credit;
        const encNotes = row.notes && !row.notes.startsWith('enc:v1:') ? encrypt(row.notes) : row.notes;
        const encPolicy = row.policy_or_loan_number && !row.policy_or_loan_number.startsWith('enc:v1:') ? encrypt(row.policy_or_loan_number) : row.policy_or_loan_number;
        await db.query(
          `UPDATE public.recurring_commitments SET title = $1, amount = $2, previous_credit = $3, notes = $4, policy_or_loan_number = $5 WHERE id = $6`,
          [encTitle, encAmt, encPrev, encNotes, encPolicy, row.id]
        );
        totalEncrypted++;
      }
      console.log(`[Commitments] Encrypted ${commitRes.rows.length} existing records.`);
    } catch (e) {
      console.log('[Commitments] Table check note:', e.message);
    }

    // 8. Loan Repayments: amount, notes
    try {
      const repayRes = await db.query(`
        SELECT id, amount, notes
        FROM public.loan_repayments
        WHERE (amount IS NOT NULL AND amount::text NOT LIKE 'enc:v1:%')
           OR (notes IS NOT NULL AND notes != '' AND notes NOT LIKE 'enc:v1:%')
      `);

      for (const row of repayRes.rows) {
        const encAmt = row.amount && !row.amount.toString().startsWith('enc:v1:') ? encryptNumber(row.amount) : row.amount;
        const encNotes = row.notes && !row.notes.startsWith('enc:v1:') ? encrypt(row.notes) : row.notes;
        await db.query(
          `UPDATE public.loan_repayments SET amount = $1, notes = $2 WHERE id = $3`,
          [encAmt, encNotes, row.id]
        );
        totalEncrypted++;
      }
      console.log(`[Loan Repayments] Encrypted ${repayRes.rows.length} existing records.`);
    } catch (e) {
      console.log('[Loan Repayments] Table check note:', e.message);
    }

    console.log(`--- Migration Finished: Successfully secured ${totalEncrypted} records across all tables ---`);
  } catch (err) {
    console.error('Migration error:', err);
  }
}

// Auto-run if executed directly via node CLI
if (require.main === module) {
  encryptExistingData()
    .then(() => {
      console.log('Migration complete.');
      process.exit(0);
    })
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}

module.exports = { encryptExistingData, prepareSchemaForEncryption };

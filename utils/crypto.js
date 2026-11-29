const crypto = require('crypto');

// Master Encryption Key (32 bytes = 256 bits for AES-256-GCM)
// If process.env.DB_ENCRYPTION_KEY is provided, use it; otherwise derive a stable key
const RAW_KEY = process.env.DB_ENCRYPTION_KEY || 'expense_max_aes256_super_secure_vault_key_2026_gokul';
const MASTER_KEY = crypto.createHash('sha256').update(RAW_KEY).digest();
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96-bit recommended for GCM
const PREFIX = 'enc:v1:';

/**
 * Encrypt a plaintext string using AES-256-GCM
 * Output format: enc:v1:<iv_hex>:<authTag_hex>:<ciphertext_hex>
 */
function encrypt(plaintext) {
  if (plaintext === null || plaintext === undefined || plaintext === '') {
    return plaintext;
  }

  // Already encrypted check
  const textStr = String(plaintext);
  if (textStr.startsWith(PREFIX)) {
    return textStr;
  }

  try {
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, MASTER_KEY, iv);
    
    let encrypted = cipher.update(textStr, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');

    return `${PREFIX}${iv.toString('hex')}:${authTag}:${encrypted}`;
  } catch (err) {
    console.error('Encryption error:', err.message);
    return textStr; // Fallback to original text if error occurs
  }
}

/**
 * Decrypt a ciphertext string using AES-256-GCM
 * Transparently returns plaintext if string is not encrypted (backward compatible)
 */
function decrypt(ciphertext) {
  if (ciphertext === null || ciphertext === undefined || ciphertext === '') {
    return ciphertext;
  }

  const textStr = String(ciphertext);
  if (!textStr.startsWith(PREFIX)) {
    return textStr; // Unencrypted legacy plaintext
  }

  try {
    const payload = textStr.slice(PREFIX.length);
    const parts = payload.split(':');
    if (parts.length !== 3) {
      return textStr;
    }

    const [ivHex, authTagHex, encryptedHex] = parts;
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const decipher = crypto.createDecipheriv(ALGORITHM, MASTER_KEY, iv);
    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(encryptedHex, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  } catch (err) {
    // If decryption fails (e.g. key changed or corrupt), return original safely
    console.warn('Decryption notice: could not decrypt token, returning stored representation');
    return textStr;
  }
}

/**
 * Helper to decrypt sensitive fields across a single DB row
 */
function decryptRow(row, fields = []) {
  if (!row) return row;
  const result = { ...row };
  for (const field of fields) {
    if (result[field] !== undefined && result[field] !== null) {
      result[field] = decrypt(result[field]);
    }
  }
  return result;
}

/**
 * Helper to decrypt sensitive fields across an array of DB rows
 */
function decryptRows(rows, fields = []) {
  if (!Array.isArray(rows)) return rows;
  return rows.map((r) => decryptRow(r, fields));
}

/**
 * Helper to encrypt a numeric amount (e.g. 14313.34) into AES-256-GCM ciphertext
 */
function encryptNumber(val) {
  if (val === null || val === undefined || val === '') return val;
  const num = parseFloat(val);
  if (isNaN(num)) return encrypt(String(val));
  return encrypt(num.toFixed(2));
}

/**
 * Helper to decrypt an AES-256-GCM ciphertext back into a JavaScript number
 */
function decryptNumber(val, defaultVal = 0) {
  if (val === null || val === undefined || val === '') return defaultVal;
  const decrypted = decrypt(val);
  const num = parseFloat(decrypted);
  return isNaN(num) ? defaultVal : num;
}

module.exports = {
  encrypt,
  decrypt,
  encryptNumber,
  decryptNumber,
  decryptRow,
  decryptRows,
};

const db = require('../db');

// Verify currently stored user
exports.verifyUser = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;
  if (!userId) {
    return res.status(401).json({ success: false, error: 'No user ID provided' });
  }

  try {
    const result = await db.query(
      'SELECT id, username, full_name, avatar_url, currency FROM public.users WHERE id = $1',
      [userId]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ success: false, error: 'User does not exist in database' });
    }

    const user = result.rows[0];
    const accCount = await db.query('SELECT COUNT(*) FROM public.accounts WHERE user_id = $1', [user.id]);
    const hasAccounts = parseInt(accCount.rows[0].count, 10) > 0;

    res.status(200).json({ success: true, user, hasAccounts });
  } catch (err) {
    console.error('Verify user error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

// Login with Username and 4-Digit PIN
exports.login = async (req, res) => {
  const { username, pin } = req.body;

  try {
    if (!username || !pin) {
      return res.status(400).json({ success: false, error: 'Username and 4-digit PIN are required' });
    }

    if (!/^\d{4}$/.test(pin)) {
      return res.status(400).json({ success: false, error: 'PIN must be exactly 4 numeric digits' });
    }

    const result = await db.query(
      'SELECT id, username, full_name, avatar_url, currency, created_at FROM public.users WHERE LOWER(username) = LOWER($1) AND pin = $2',
      [username.trim(), pin.trim()]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ success: false, error: 'Invalid username or 4-digit PIN' });
    }

    const user = result.rows[0];

    // Check account count for this user
    const accCount = await db.query('SELECT COUNT(*) FROM public.accounts WHERE user_id = $1', [user.id]);
    const hasAccounts = parseInt(accCount.rows[0].count, 10) > 0;

    res.status(200).json({
      success: true,
      message: 'Login successful',
      user,
      hasAccounts,
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ success: false, error: error.message || 'Server error during login' });
  }
};

// Register new user with 4-digit PIN (No dummy data)
exports.register = async (req, res) => {
  const { username, pin, full_name, currency } = req.body;

  try {
    if (!username || !pin || !full_name) {
      return res.status(400).json({ success: false, error: 'Username, 4-digit PIN, and Name are required' });
    }

    if (!/^\d{4}$/.test(pin)) {
      return res.status(400).json({ success: false, error: 'PIN must be exactly 4 numeric digits' });
    }

    const userCheck = await db.query('SELECT id FROM public.users WHERE LOWER(username) = LOWER($1)', [username.trim()]);
    if (userCheck.rows.length > 0) {
      return res.status(400).json({ success: false, error: 'Username already taken. Please choose another.' });
    }

    const userInsert = await db.query(
      `INSERT INTO public.users (username, pin, full_name, currency)
       VALUES ($1, $2, $3, $4)
       RETURNING id, username, full_name, currency, created_at`,
      [username.trim(), pin.trim(), full_name.trim(), currency || '₹']
    );

    const newUser = userInsert.rows[0];

    res.status(201).json({
      success: true,
      message: 'User created successfully! Now set up your bank accounts.',
      user: newUser,
      hasAccounts: false,
    });
  } catch (error) {
    console.error('Register error:', error);
    res.status(500).json({ success: false, error: error.message || 'Server error during registration' });
  }
};

// List registered users for fast profile switching
exports.listUsers = async (req, res) => {
  try {
    const result = await db.query(
      'SELECT id, username, full_name, currency, created_at FROM public.users ORDER BY id ASC'
    );
    res.status(200).json({ success: true, users: result.rows });
  } catch (error) {
    console.error('List users error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

const db = require('../db');

// Get active reminders & notifications for user
exports.getNotifications = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.query.user_id;

  if (!userId) {
    return res.status(400).json({ success: false, error: 'User ID is required' });
  }

  try {
    const result = await db.query(
      `SELECT * FROM public.reminders_notifications
       WHERE user_id = $1 AND is_dismissed = FALSE
       ORDER BY is_read ASC, reminder_date ASC, id DESC
       LIMIT 50`,
      [userId]
    );

    const unreadCount = result.rows.filter((n) => !n.is_read).length;

    res.status(200).json({
      success: true,
      unreadCount,
      notifications: result.rows,
    });
  } catch (error) {
    console.error('Get notifications error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// Mark notification as read
exports.markAsRead = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { id } = req.params;

  try {
    await db.query(
      `UPDATE public.reminders_notifications SET is_read = TRUE WHERE id = $1 AND user_id = $2`,
      [id, userId]
    );
    res.status(200).json({ success: true, message: 'Notification marked as read' });
  } catch (error) {
    console.error('Mark read error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// Dismiss notification
exports.dismiss = async (req, res) => {
  const userId = req.headers['x-user-id'] || req.body.user_id;
  const { id } = req.params;

  try {
    await db.query(
      `UPDATE public.reminders_notifications SET is_dismissed = TRUE WHERE id = $1 AND user_id = $2`,
      [id, userId]
    );
    res.status(200).json({ success: true, message: 'Notification dismissed' });
  } catch (error) {
    console.error('Dismiss error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

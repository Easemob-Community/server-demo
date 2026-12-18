const express = require('express');
const { getUserToken } = require('../easemobClient');

const router = express.Router();

router.post('/token', async (req, res) => {
  const { userId } = req.body || {};
  if (!userId) {
    return res.status(400).json({ error: 'userId is required' });
  }
  try {
    const token = await getUserToken(userId);
    res.json({ userId, token });
  } catch (err) {
    const status = err.response?.status || 500;
    const detail = err.response?.data || err.message;
    res.status(status).json({ error: 'failed to get user token', detail });
  }
});

module.exports = router;

/**
 * server.js
 * Self-hosted Web Push Notification backend for a Blogger blog.
 * Stack: Express + Firebase Admin (FCM + Firestore)
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const path = require('path');
const admin = require('firebase-admin');
const cron = require('node-cron');

// ------------------------------------------------------------------
// 1. FIREBASE INITIALIZATION
// ------------------------------------------------------------------
function initFirebase() {
  const b64 = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;
  if (!b64) {
    throw new Error(
      'Missing FIREBASE_SERVICE_ACCOUNT_BASE64 env var. See .env.example for how to generate it.'
    );
  }
  let serviceAccount;
  try {
    const jsonStr = Buffer.from(b64, 'base64').toString('utf8');
    serviceAccount = JSON.parse(jsonStr);
  } catch (err) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_BASE64 is not valid base64-encoded JSON: ' + err.message);
  }

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    projectId: process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id,
  });

  console.log(`[firebase] Initialized for project: ${serviceAccount.project_id}`);
}

initFirebase();
const db = admin.firestore();
const messaging = admin.messaging();

// Firestore collections
const SUBSCRIBERS = db.collection('subscribers');
const LOGS = db.collection('logs');
const META = db.collection('meta').doc('bloggerSync'); // tracks last-sent post

// ------------------------------------------------------------------
// 2. APP SETUP
// ------------------------------------------------------------------
const app = express();
app.use(express.json());

const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: function (origin, callback) {
      // allow non-browser requests (curl, cron pings) with no origin header
      if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`Origin ${origin} not allowed by CORS`));
    },
  })
);

app.use(express.static(path.join(__dirname, 'public')));

// ------------------------------------------------------------------
// 3. AUTH MIDDLEWARE (for admin-only routes)
// ------------------------------------------------------------------
function requireAdminKey(req, res, next) {
  const key = req.headers['x-admin-key'];
  if (!process.env.ADMIN_API_KEY) {
    return res.status(500).json({ error: 'Server misconfigured: ADMIN_API_KEY not set' });
  }
  if (key !== process.env.ADMIN_API_KEY) {
    return res.status(401).json({ error: 'Invalid or missing admin key' });
  }
  next();
}

function requireCronSecret(req, res, next) {
  const secret = req.headers['x-cron-secret'] || req.query.secret;
  if (!process.env.CRON_SECRET) {
    return res.status(500).json({ error: 'Server misconfigured: CRON_SECRET not set' });
  }
  if (secret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Invalid or missing cron secret' });
  }
  next();
}

// ------------------------------------------------------------------
// 4. HELPERS
// ------------------------------------------------------------------

/** Save a log entry visible on the admin dashboard */
async function writeLog(entry) {
  await LOGS.add({
    ...entry,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

/**
 * Fetch and parse the Blogger JSON feed, returning the newest post as:
 * { id, title, url, published, image }
 */
async function fetchLatestBloggerPost() {
  const feedUrl = process.env.BLOGGER_FEED_URL;
  if (!feedUrl) throw new Error('BLOGGER_FEED_URL is not set');

  const { data } = await axios.get(feedUrl, { timeout: 15000 });
  const entries = data && data.feed && data.feed.entry;
  if (!entries || entries.length === 0) {
    return null; // no posts yet
  }

  const entry = entries[0]; // Blogger returns newest-first by default
  const idRaw = entry.id.$t; // e.g. tag:blogger.com,1999:blog-XXXX.post-YYYY
  const postId = idRaw.split('-').pop();
  const title = entry.title.$t;

  const links = entry.link || [];
  const altLink = links.find((l) => l.rel === 'alternate');
  const url = altLink ? altLink.href : null;

  let image = null;
  if (entry.media$thumbnail && entry.media$thumbnail.url) {
    // Blogger thumbnails are small by default; strip the size suffix for a bigger image
    image = entry.media$thumbnail.url.replace(/\/s72-c\//, '/s1600/');
  }

  return {
    id: postId,
    title,
    url,
    published: entry.published ? entry.published.$t : null,
    image,
  };
}

/**
 * Send a push notification to every stored subscriber token.
 * Automatically cleans up invalid/expired tokens.
 * Returns { successCount, failureCount, totalTokens }
 */
async function sendNotificationToAll({ title, body, url, icon }) {
  const snapshot = await SUBSCRIBERS.get();
  const tokens = snapshot.docs.map((d) => d.id);

  if (tokens.length === 0) {
    return { successCount: 0, failureCount: 0, totalTokens: 0 };
  }

  const message = {
    notification: {
      title,
      body,
      imageUrl: icon || process.env.DEFAULT_NOTIFICATION_ICON || undefined,
    },
    webpush: {
      fcmOptions: {
        link: url,
      },
      notification: {
        icon: icon || process.env.DEFAULT_NOTIFICATION_ICON || undefined,
      },
    },
    tokens,
  };

  const response = await messaging.sendEachForMulticast(message);

  // Clean up tokens that are no longer valid
  const invalidCodes = new Set([
    'messaging/invalid-registration-token',
    'messaging/registration-token-not-registered',
  ]);
  const batch = db.batch();
  let removed = 0;
  response.responses.forEach((res, i) => {
    if (!res.success && res.error && invalidCodes.has(res.error.code)) {
      batch.delete(SUBSCRIBERS.doc(tokens[i]));
      removed++;
    }
  });
  if (removed > 0) await batch.commit();

  return {
    successCount: response.successCount,
    failureCount: response.failureCount,
    totalTokens: tokens.length,
    removedInvalidTokens: removed,
  };
}

/** Core "check blogger feed, send if new" logic — reused by cron and manual trigger */
async function checkBloggerAndNotify() {
  const latest = await fetchLatestBloggerPost();
  if (!latest) {
    return { sent: false, reason: 'No posts found in feed' };
  }

  const metaDoc = await META.get();
  const lastSentId = metaDoc.exists ? metaDoc.data().lastPostId : null;

  if (latest.id === lastSentId) {
    return { sent: false, reason: 'Already sent for latest post', post: latest };
  }

  const result = await sendNotificationToAll({
    title: latest.title,
    body: 'New post on the blog — tap to read.',
    url: latest.url,
    icon: latest.image,
  });

  await META.set(
    {
      lastPostId: latest.id,
      lastPostTitle: latest.title,
      lastPostUrl: latest.url,
      lastCheckedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  await writeLog({
    type: 'auto',
    title: latest.title,
    url: latest.url,
    ...result,
  });

  return { sent: true, post: latest, result };
}

// ------------------------------------------------------------------
// 5. ROUTES
// ------------------------------------------------------------------

// Health check
app.get('/api/health', (req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

// Public: browser registers its FCM token here
app.post('/api/subscribe', async (req, res) => {
  try {
    const { token, userAgent } = req.body;
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'Missing or invalid "token" in request body' });
    }

    await SUBSCRIBERS.doc(token).set(
      {
        token,
        userAgent: userAgent || null,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    res.json({ ok: true });
  } catch (err) {
    console.error('[subscribe] error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Public: allow a user to unsubscribe (called from blogger-script.js if desired)
app.post('/api/unsubscribe', async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) return res.status(400).json({ error: 'Missing token' });
    await SUBSCRIBERS.doc(token).delete();
    res.json({ ok: true });
  } catch (err) {
    console.error('[unsubscribe] error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Admin: dashboard stats
app.get('/api/stats', requireAdminKey, async (req, res) => {
  try {
    const subsSnap = await SUBSCRIBERS.count().get();
    const metaDoc = await META.get();
    const logsSnap = await LOGS.orderBy('createdAt', 'desc').limit(10).get();

    res.json({
      totalSubscribers: subsSnap.data().count,
      lastSync: metaDoc.exists ? metaDoc.data() : null,
      recentLogs: logsSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
    });
  } catch (err) {
    console.error('[stats] error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Admin: full logs list
app.get('/api/logs', requireAdminKey, async (req, res) => {
  try {
    const snap = await LOGS.orderBy('createdAt', 'desc').limit(100).get();
    res.json({ logs: snap.docs.map((d) => ({ id: d.id, ...d.data() })) });
  } catch (err) {
    console.error('[logs] error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Admin: manually compose + send a notification to all subscribers
app.post('/api/send-manual', requireAdminKey, async (req, res) => {
  try {
    const { title, body, url, icon } = req.body;
    if (!title || !body) {
      return res.status(400).json({ error: 'title and body are required' });
    }

    const result = await sendNotificationToAll({ title, body, url, icon });
    await writeLog({ type: 'manual', title, body, url, ...result });

    res.json({ ok: true, result });
  } catch (err) {
    console.error('[send-manual] error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Cron / manual trigger: check Blogger feed and notify if there's a new post.
// Protected by CRON_SECRET so random people can't spam-trigger it.
app.get('/api/check-blogger', requireCronSecret, async (req, res) => {
  try {
    const result = await checkBloggerAndNotify();
    res.json(result);
  } catch (err) {
    console.error('[check-blogger] error:', err);
    res.status(500).json({ error: 'Internal server error', details: err.message });
  }
});

// Admin dashboard also triggers the same check via a header-based secret
app.post('/api/check-blogger', requireAdminKey, async (req, res) => {
  try {
    const result = await checkBloggerAndNotify();
    res.json(result);
  } catch (err) {
    console.error('[check-blogger] error:', err);
    res.status(500).json({ error: 'Internal server error', details: err.message });
  }
});

// ------------------------------------------------------------------
// 6. OPTIONAL IN-PROCESS CRON (Render/Railway only — NOT for Vercel)
// ------------------------------------------------------------------
if (process.env.CRON_ENABLED === 'true') {
  const schedule = process.env.CRON_SCHEDULE || '*/10 * * * *';
  console.log(`[cron] Enabled with schedule: ${schedule}`);
  cron.schedule(schedule, async () => {
    try {
      const result = await checkBloggerAndNotify();
      console.log('[cron] check-blogger result:', result);
    } catch (err) {
      console.error('[cron] error:', err);
    }
  });
} else {
  console.log('[cron] Disabled. Use an external cron service (e.g. cron-job.org) to hit /api/check-blogger.');
}

// ------------------------------------------------------------------
// 7. START SERVER
// ------------------------------------------------------------------
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Blogger Push Dashboard backend running on port ${PORT}`);
});

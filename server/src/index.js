import express from 'express';
import compression from 'compression';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { config } from './config.js';
import { pool } from './db.js';
import authRoutes from './routes/auth.js';
import profileRoutes from './routes/profiles.js';
import matchRoutes from './routes/matches.js';
import reviewRoutes from './routes/reviews.js';
import pointsRoutes from './routes/points.js';
import aiRoutes from './routes/ai.js';
import adminRoutes from './routes/admin.js';
import adminPortalAuthRoutes from './routes/admin-portal-auth.js';
import chatMessageRoutes from './routes/chat-messages.js';
import presenceRoutes from './routes/presence.js';
import adminPortalReportRoutes from './routes/admin-portal-reports.js';
import reportRoutes from './routes/reports.js';
import blockRoutes from './routes/blocks.js';
import blindRoutes from './routes/blind.js';
import firstMoveRoutes from './routes/first-moves.js';

const app = express();
if (config.TRUST_PROXY) app.set('trust proxy', 1);

app.disable('x-powered-by');
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  contentSecurityPolicy: false
}));

// Shrink JSON responses. The live chat stream is sent as `no-transform`, which
// compression leaves untouched so messages still arrive instantly.
app.use(compression());

const allowedOrigins = new Set(config.corsOrigins);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) return callback(null, true);
    const error = new Error('This website origin is not allowed to access the SEEN API.');
    error.status = 403;
    return callback(error);
  },
  methods: ['GET','POST','PATCH','DELETE','OPTIONS'],
  allowedHeaders: ['Content-Type','Authorization'],
  maxAge: 7200
}));
// SEEN AI accepts a compressed screenshot payload. Its router owns a tighter 6 MB JSON parser.
app.use('/api/ai', aiRoutes);
app.use('/api/profiles/me/photos/upload',express.raw({
  type:['image/jpeg','image/png','image/webp'],
  limit:'10mb'
}));
app.use(express.json({ limit: '100kb', strict: true }));

// Keep the Admin Portal protected from repeated login attempts. The regular
// member auth endpoints are intentionally unthrottled during active QA account
// creation/deletion testing; restore a member-auth limiter before public launch.
const adminPortalLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many Admin Portal sign-in attempts. Try again in 15 minutes.' }
});

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    return res.json({ status: 'ok', service: 'seen-api', database: 'connected' });
  } catch {
    return res.status(503).json({ status: 'unavailable', service: 'seen-api', database: 'disconnected' });
  }
});

// Member registration/login are not rate-limited during QA account churn.
app.use('/api/auth', authRoutes);
// Keep the separate Admin Portal login rate limit enabled.
app.use('/api/admin-portal/login', adminPortalLoginLimiter);
app.use('/api/admin-portal', adminPortalAuthRoutes);
app.use('/api/admin-portal', adminPortalReportRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/profiles', profileRoutes);
app.use('/api/matches', matchRoutes);
app.use('/api/chat', chatMessageRoutes);
app.use('/api/first-moves', firstMoveRoutes);
app.use('/api/presence', presenceRoutes);
app.use('/api/blind', blindRoutes);
app.use('/api/blocks', blockRoutes);
app.use('/api', reportRoutes);
app.use('/api', reviewRoutes);
app.use('/api/points', pointsRoutes);

app.use((_req, res) => res.status(404).json({ error: 'API route not found.' }));

// PostgreSQL codes for malformed IDs, text and numbers sent by the client.
const BAD_INPUT_CODES = new Set(['22P02','22021','22003']);
app.use((error, _req, res, _next) => {
  if (BAD_INPUT_CODES.has(error.code) && !res.headersSent) {
    return res.status(400).json({ error: 'Some of the information sent was not valid.' });
  }
  console.error('SEEN API request failed:', error);
  if (res.headersSent) return;
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
  return res.status(status).json({
    error: status === 500 ? 'Something went wrong. Please try again.' : error.message
  });
});

const server = app.listen(config.PORT, () => {
  console.log(`SEEN API listening on port ${config.PORT}`);
});

async function shutdown(signal) {
  console.log(`${signal} received. Closing SEEN API...`);
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export default app;

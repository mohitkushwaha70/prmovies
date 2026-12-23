const express = require('express');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const passport = require('passport');
const path = require('path');
const fs = require('fs');
const ejs = require('ejs');
const compression = require('compression');
const { IS_WORKERS, IS_VERCEL, ROOT_DIR, PORT } = require('./services/runtime');
const envBridge = require('./services/env-bridge.cjs');

if (!IS_WORKERS) {
  try { require('dotenv').config(); } catch(e) {}
}

const _realWarn = console.warn;
console.warn = function() {
  if (arguments[0] && String(arguments[0]).includes('MemoryStore')) return;
  _realWarn.apply(console, arguments);
};

if (!IS_WORKERS) {
  process.on('uncaughtException', (err) => {
    console.error('Uncaught exception:', err.message);
    process.exit(1);
  });
  process.on('unhandledRejection', (err) => {
    console.error('Unhandled rejection:', err?.message || err);
    process.exit(1);
  });
}

const db = require('./services/database');

const app = express();
const VIEWS_DIR = path.join(ROOT_DIR, 'views');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

// Cloudflare already compresses HTTP responses at the edge; running the Node
// compression stream inside Workers double-encodes responses there.
if (!IS_WORKERS) {
  app.use(compression());
}
app.engine('ejs', ejs.__express);
app.set('view engine', 'ejs');
app.set('views', VIEWS_DIR);
app.set('trust proxy', 1);

if (IS_WORKERS || process.env.NODE_ENV === 'production') {
  app.set('view cache', true);
}

// Workers disallow eval/new Function during requests, so compile every EJS
// template once at startup and seed EJS's cache with the precompiled functions.
function precompileTemplates(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    console.error('[EJS] Failed to read views directory:', dir, e.message);
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      count += precompileTemplates(file);
    } else if (entry.name.endsWith('.ejs')) {
      try {
        const src = fs.readFileSync(file, 'utf8');
        const fn = ejs.compile(src, { filename: file, cache: true, compileDebug: false });
        ejs.cache.set(file, fn);
        count++;
      } catch (e) {
        console.error('[EJS] Failed to precompile:', file, e.message);
      }
    }
  }
  return count;
}

if (IS_WORKERS) {
  const count = precompileTemplates(VIEWS_DIR);
  console.log(`[EJS] Precompiled ${count} templates`);
}

app.use(express.static(PUBLIC_DIR, { maxAge: '30d', etag: true, immutable: true }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));
app.use(express.json({ limit: '5mb' }));
app.use(cookieParser());
const SESSION_SECRET = process.env.SESSION_SECRET || process.env.session_secret || 'prmovies_internal_secret_2026';
const MongoStore = require('connect-mongo');
const _Store = MongoStore.MongoStore || MongoStore;
const MongoURL = process.env.MONGODB_URI || process.env.MONGO_URL || '';
const sessionStore = MongoURL
  ? _Store.create({ mongoUrl: MongoURL, collectionName: 'sessions', ttl: 86400 })
  : new session.MemoryStore();
app.use(session({
  secret: SESSION_SECRET,
  store: sessionStore,
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: 'lax',
    secure: IS_WORKERS
  }
}));
app.use(passport.initialize());
app.use(passport.session());

app.use((req, res, next) => {
  res.locals.user = req.session.user || null;
  res.locals.success = req.session.success;
  res.locals.error = req.session.error;
  res.locals.navAvatarMap = navAvatarMap;
  res.locals.displayTitle = app.locals.displayTitle;
  delete req.session.success;
  delete req.session.error;
  next();
});

// Ensure DB is initialized before serving (important for Vercel first request)
app.use((req, res, next) => {
  ensureInit().then(() => next()).catch(next);
});

const mainRoutes = require('./routes/main');
const authRoutes = require('./routes/auth');
const moviesRoutes = require('./routes/movies');
const seriesRoutes = require('./routes/series');
const watchRoutes = require('./routes/watch');
const adminRoutes = require('./routes/admin');
const animeRoutes = require('./routes/anime');
const profileRoutes = require('./routes/profile');
const watchlistRoutes = require('./routes/watchlist');
const downloadRoutes = require('./routes/download');
const videoProxyRoutes = require('./routes/video-proxy');
const searchRoutes = require('./routes/search');
const paymentRoutes = require('./routes/payment');
const apiRoutes = require('./routes/api');
const freeRoutes = require('./routes/free');
const { changeEmitter } = require('./data/sample');
const { getSourceIcon, getSourceColor } = require('./services/watchmode');
const { avatars: allAvatars, categories: avatarCategories } = require('./data/avatars');
const { cleanVideoTitle } = require('./services/metadata');

const navAvatarMap = {};
allAvatars.forEach(a => { navAvatarMap[a.id] = a.svg; });

app.locals.getSourceIcon = getSourceIcon;
app.locals.getSourceColor = getSourceColor;

// Clean display titles - never show ".mp4", "?download=true", etc. in UI
app.locals.displayTitle = function(title) {
  if (!title) return 'Untitled';
  var t = String(title);
  // If it looks like a filename/URL fragment, clean it
  if (/\.(mp4|mkv|webm|avi|mov|m3u8|mpd)/i.test(t) || /\?download/i.test(t) || /1080p|720p|480p/i.test(t)) {
    return cleanVideoTitle(t);
  }
  return t;
};

changeEmitter.setMaxListeners(100);

// Debug endpoint to inspect available env vars
app.get('/debug-env', (req, res) => {
  const keys = Object.keys(envBridge).sort();
  const envInfo = {};
  for (const key of keys) {
    if (key.includes('GOOGLE') || key.includes('APP_URL') || key.includes('SESSION') || key.includes('MONGODB') || key.includes('ADMIN')) {
      envInfo[key] = envBridge[key] ? 'SET' : 'EMPTY';
    }
  }
  res.json({ env: envInfo, totalKeys: keys.length });
});

if (IS_VERCEL || IS_WORKERS) {
  // Serverless/Workers can't hold SSE streams open indefinitely. Serve a
  // bounded one-shot response; clients retry a few times then give up.
  app.get('/events', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('data: {"type":"ok"}\n\n');
    setTimeout(() => { try { res.end(); } catch(e) {} }, 1500);
  });
} else {
app.get('/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write('\n');

  const onChange = (data) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };
  changeEmitter.on('change', onChange);

  req.on('close', () => {
    changeEmitter.removeListener('change', onChange);
  });
});
}

app.use('/', mainRoutes);
app.use('/auth', authRoutes);
app.use('/movies', moviesRoutes);
app.use('/series', seriesRoutes);
app.use('/watch', watchRoutes);
app.use('/anime', animeRoutes);
app.use('/admin', adminRoutes);
app.use('/profile', profileRoutes);
app.use('/watchlist', watchlistRoutes);
app.use('/download', downloadRoutes);
app.use('/stream', videoProxyRoutes);
app.use('/api', apiRoutes);
app.use('/api/search', searchRoutes);
app.use('/api/payment', paymentRoutes);
app.use('/free-movies', freeRoutes);
app.use((err, req, res, next) => {
  console.error('=== ERROR ===');
  console.error('URL:', req.method, req.originalUrl);
  console.error('Message:', err.message);
  console.error('Stack:', err.stack);
  console.error('=============');
  res.status(500).send('Something went wrong. Please try again.');
});

// Content served from database only

// Lazy DB init guard — idempotent, safe to call on every import
let _initPromise = null;
function ensureInit() {
  if (!_initPromise) {
    _initPromise = db.init().then(() => {
      console.log('Database initialized');
    }).catch(err => {
      console.error('DB init failed:', err.message);
      _initPromise = null;
    });
  }
  return _initPromise;
}

// Vercel: no listen, no keepalive; just export the app
if (IS_VERCEL) {
  // Warm the DB cache early so the first request isn't slow
  ensureInit();
} else if (IS_WORKERS) {
  // Cloudflare's httpServerHandler (worker.js) requires app.listen() to be
  // called synchronously while the module is evaluated. DB init still runs
  // lazily per request via the ensureInit() middleware above.
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`PrMovies running on port ${PORT} (Cloudflare Workers)`);
  }).on('error', (err) => {
    console.error('Server error:', err.message);
  });
} else {
  async function start() {
    await ensureInit();

    function listen(port) {
      const server = app.listen(port, '0.0.0.0', () => {
        console.log(`PrMovies running on port ${port}`);
      });
      server.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          console.error(`Port ${port} already in use. Exiting.`);
          process.exit(1);
        } else {
          console.error('Server error:', err.message);
        }
      });

      // Self-ping keepalive — only for Render (disabled on Vercel)
      const selfUrl = process.env.SELF_URL || `https://prmovies-tnhr.onrender.com`;
      const pingInterval = parseInt(process.env.PING_INTERVAL || '600000', 10); // 10 min
      if (process.env.DISABLE_SELF_PING !== 'true') {
        const http = selfUrl.startsWith('https:') ? require('https') : require('http');
        setInterval(() => {
          const req = http.get(selfUrl, (res) => {
            console.log(`[KeepAlive] ping ${selfUrl} -> ${res.statusCode}`);
            res.resume();
          });
          req.on('error', (e) => console.error('[KeepAlive] ping failed:', e.message));
          req.setTimeout(15000, () => { req.destroy(); console.error('[KeepAlive] ping timeout'); });
        }, pingInterval);
        console.log(`[KeepAlive] self-ping every ${pingInterval / 60000} min to ${selfUrl}`);
      }
    }

    listen(PORT);

    // Graceful shutdown — flush DB to disk before exit
    function shutdown() {
      console.log('[Server] Shutting down...');
      try { db.saveNow(); } catch(e) {}
      const mongo = db.getMongo ? db.getMongo() : null;
      if (mongo && mongo.close) mongo.close().catch(() => {});
      process.exit(0);
    }
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  }

  start().catch(err => {
    console.error('Failed to start:', err);
    process.exit(1);
  });
}

module.exports = app;

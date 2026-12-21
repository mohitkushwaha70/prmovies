const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const db = require('../services/database');
const { logActivity, syncUser } = require('../services/mongo-log');
const envBridge = require('../services/env-bridge.cjs');

passport.serializeUser((user, done) => done(null, user.id));
passport.deserializeUser((id, done) => {
  const user = db.users.findById(id);
  done(null, user || null);
});

function registerGoogleStrategy() {
  if (envBridge.GOOGLE_CLIENT_ID && envBridge.GOOGLE_CLIENT_SECRET) {
    if (!passport._strategies || !passport._strategies.google) {
      passport.use(new GoogleStrategy({
        clientID: envBridge.GOOGLE_CLIENT_ID,
        clientSecret: envBridge.GOOGLE_CLIENT_SECRET,
        proxy: true
      }, (accessToken, refreshToken, profile, done) => {
        let user = db.users.findByEmail(profile.emails?.[0]?.value || '');
        const isNew = !user;
        if (!user) {
          user = db.users.create({
            name: profile.displayName,
            email: profile.emails?.[0]?.value || '',
            password: '',
            google_id: profile.id,
            role: 'user',
            avatar: profile.displayName.charAt(0).toUpperCase(),
            plan: 'free'
          });
        }
        user._isNew = isNew;
        return done(null, user);
      }));
    }
  }
}

// Register at module load (for local dev / non-Workers)
registerGoogleStrategy();

// Resolve the public base URL (no trailing slash) for OAuth callbacks.
// Prefers an explicit env override (works on Cloudflare Workers via APP_URL),
// then Vercel's auto-set production URL, then falls back to the production deployment.
function getBaseURL() {
  if (envBridge.APP_URL || envBridge.PUBLIC_APP_URL) {
    return (envBridge.APP_URL || envBridge.PUBLIC_APP_URL).replace(/\/+$/, '');
  }
  if (process.env.NEXT_PUBLIC_APP_URL) return process.env.NEXT_PUBLIC_APP_URL.replace(/\/+$/, '');
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL &&
      /^[a-z0-9.-]+$/i.test(process.env.VERCEL_PROJECT_PRODUCTION_URL)) {
    return 'https://' + process.env.VERCEL_PROJECT_PRODUCTION_URL.replace(/^https?:\/\//, '');
  }
  if (process.env.VERCEL_URL &&
      /^[a-z0-9.-]+$/i.test(process.env.VERCEL_URL)) {
    return 'https://' + process.env.VERCEL_URL.replace(/^https?:\/\//, '');
  }
  return 'https://streamx-two-ruby.vercel.app';
}

// ===== LOGIN =====
router.get('/login', (req, res) => {
  if (req.session.user) return res.redirect('/');
  res.render('login');
});

router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    req.session.error = 'Please fill in all fields';
    return res.redirect('/auth/login');
  }

  const user = db.users.findByEmail(email);
  if (!user) {
    req.session.error = 'Invalid email or password';
    return res.redirect('/auth/login');
  }

  if (user.banned) {
    req.session.error = 'Your account has been suspended. Contact support.';
    return res.redirect('/auth/login');
  }

  if (!user.password) {
    req.session.error = 'This account uses Google sign-in. Please use Google to login.';
    return res.redirect('/auth/login');
  }

  const valid = await bcrypt.compare(password, user.password);
  if (!valid) {
    req.session.error = 'Invalid email or password';
    return res.redirect('/auth/login');
  }

  db.users.updateLastActive(user.id);
  db.logs.add('user', `User logged in: ${user.name}`, user.name);

  logActivity('login', `${user.name} (${user.email}) logged in`, user.id, {
    ip: req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown',
    userAgent: req.headers['user-agent'] || 'unknown',
    email: user.email,
    role: user.role,
    provider: 'password',
  });

  syncUser(user);

  req.session.user = {
    id: user.id, name: user.name, email: user.email,
    role: user.role, avatar: user.avatar, plan: user.plan,
    plan_chosen: user.plan_chosen
  };
  res.redirect(user.role === 'admin' ? '/admin' : '/');
});

// ===== REGISTER =====
router.get('/register', (req, res) => {
  if (req.session.user) return res.redirect('/');
  res.render('register');
});

router.post('/register', async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) {
    req.session.error = 'Please fill in all fields';
    return res.redirect('/auth/register');
  }
  if (password.length < 6) {
    req.session.error = 'Password must be at least 6 characters';
    return res.redirect('/auth/register');
  }
  if (db.users.findByEmail(email)) {
    req.session.error = 'Email already registered';
    return res.redirect('/auth/register');
  }

  const hash = await bcrypt.hash(password, 10);
  const newUser = db.users.create({
    name, email, password: hash,
    role: 'user', avatar: name.charAt(0).toUpperCase(), plan: 'free'
  });

  db.logs.add('user', `New user registered: ${name} (${email})`, 'System');

  logActivity('register', `New user registered: ${name} (${email})`, newUser.id, {
    ip: req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown',
    userAgent: req.headers['user-agent'] || 'unknown',
    email,
    role: 'user',
  });

  syncUser(newUser);

  req.session.user = {
    id: newUser.id, name: newUser.name, email: newUser.email,
    role: newUser.role, avatar: newUser.avatar, plan: newUser.plan,
    plan_chosen: 0
  };
  res.redirect('/auth/choose-plan');
});

// ===== CHOOSE PLAN =====
router.get('/choose-plan', (req, res) => {
  if (!req.session.user) return res.redirect('/auth/login');
  res.redirect('/pricing');
});

router.post('/choose-plan', (req, res) => {
  if (!req.session.user) return res.redirect('/auth/login');
  const { plan } = req.body;
  if (plan !== 'free') return res.redirect('/pricing');

  db.users.update(req.session.user.id, { plan: 'free', plan_chosen: 1 });
  req.session.user.plan = 'free';
  req.session.user.plan_chosen = 1;

  res.redirect('/');
});

// ===== GOOGLE OAUTH =====
router.get('/google', (req, res) => {
  if (!envBridge.GOOGLE_CLIENT_ID || !envBridge.GOOGLE_CLIENT_SECRET) {
    return res.redirect('/auth/login?error=google_not_configured');
  }
  const params = new URLSearchParams({
    client_id: envBridge.GOOGLE_CLIENT_ID,
    redirect_uri: getBaseURL() + '/auth/google/callback',
    scope: 'openid profile email',
    response_type: 'code',
    access_type: 'offline',
    prompt: 'consent'
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
});

router.get('/google/callback', async (req, res) => {
  const { code, error } = req.query;

  if (error || !code) {
    return res.redirect('/auth/login?error=oauth_error');
  }

  try {
    // Exchange authorization code for access token
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: envBridge.GOOGLE_CLIENT_ID,
        client_secret: envBridge.GOOGLE_CLIENT_SECRET,
        redirect_uri: getBaseURL() + '/auth/google/callback',
        grant_type: 'authorization_code'
      })
    });

    if (!tokenResponse.ok) {
      console.error('[Google OAuth] Token exchange failed:', tokenResponse.status, await tokenResponse.text());
      return res.redirect('/auth/login?error=oauth_error');
    }

    const tokens = await tokenResponse.json();

    // Get user profile from Google
    const profileResponse = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${tokens.access_token}` }
    });

    if (!profileResponse.ok) {
      console.error('[Google OAuth] Userinfo fetch failed:', profileResponse.status);
      return res.redirect('/auth/login?error=oauth_error');
    }

    const profile = await profileResponse.json();

    // Find or create user
    let user = db.users.findByEmail(profile.email);
    const isNew = !user;

    if (!user) {
      user = db.users.create({
        name: profile.name,
        email: profile.email,
        password: '',
        google_id: profile.id,
        role: 'user',
        avatar: profile.picture || profile.name.charAt(0).toUpperCase(),
        plan: 'free'
      });
    }

    user._isNew = isNew;

    // Set session
    req.session.user = {
      id: user.id, name: user.name, email: user.email,
      role: user.role, avatar: user.avatar, plan: user.plan,
      plan_chosen: user.plan_chosen || 0
    };

    // Sync to MongoDB
    syncUser(user);

    res.redirect(user._isNew || !user.plan_chosen ? '/auth/choose-plan' : '/');
  } catch (err) {
    console.error('[Google OAuth] Error:', err.message);
    return res.redirect('/auth/login?error=oauth_error');
  }
});

// ===== LOGOUT =====
router.get('/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('connect.sid');
    res.redirect('/');
  });
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('connect.sid');
    res.redirect('/');
  });
});

module.exports = router;

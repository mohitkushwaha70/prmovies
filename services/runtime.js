const path = require('path');

// Cloudflare Workers exposes navigator.userAgent as "Cloudflare-Workers".
// On Workers, bundled EJS/static/data files live in the read-only VFS at /bundle
// (process.cwd()), and __dirname is not available in the bundled ESM entry.
const IS_WORKERS = typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
const IS_VERCEL = !IS_WORKERS && !!(process.env.VERCEL || process.env.VERCEL_ENV || process.env.NOW_REGION);

const ROOT_DIR = IS_WORKERS ? process.cwd() : path.join(__dirname, '..');
const DATA_DIR = IS_WORKERS ? '/tmp' : path.join(ROOT_DIR, 'data');
// Cloudflare's httpServerHandler is bound to 3000 (see worker.js), so ignore PORT there.
const PORT = IS_WORKERS ? 3000 : Number(process.env.PORT || 3000);

module.exports = { IS_WORKERS, IS_VERCEL, ROOT_DIR, DATA_DIR, PORT };

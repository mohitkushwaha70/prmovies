// Cloudflare Workers environment bridge
// worker.js populates this object on every request from the Worker's env bindings.
// server.js and routes read from it instead of process.env (which is unreliable
// with httpServerHandler on Cloudflare Workers).
const env = {};
module.exports = env;

import { httpServerHandler } from "cloudflare:node";
import "./server.js";

// server.js calls app.listen(3000) synchronously at module load on Workers.
// Cloudflare Worker env bindings (including secrets from wrangler secret put)
// are copied to process.env on every request so Express can read them.
const appHandler = httpServerHandler({ port: 3000 });

export default {
  async fetch(request, env, ctx) {
    try {
      // Bind Cloudflare Worker environment variables (incl. secrets) to process.env
      if (env) {
        const keys = Object.keys(env);
        for (const key of keys) {
          try {
            process.env[key] = String(env[key]);
          } catch (e) {
            // skip non-stringable bindings
          }
        }
      }
      return await appHandler.fetch(request);
    } catch (err) {
      return new Response(JSON.stringify({ error: err.message, stack: err.stack }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  }
};

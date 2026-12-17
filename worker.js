import { httpServerHandler } from "cloudflare:node";
import "./server.js";

// server.js calls app.listen(3000) synchronously at module load on Workers.
export default httpServerHandler({ port: 3000 });

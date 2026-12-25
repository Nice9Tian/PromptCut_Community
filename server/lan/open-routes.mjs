import { selectInterfaces } from "./discovery.mjs";
import { fromLocalClient } from "../lib/http-guard.mjs";
import { LAN_OPEN_PATH, lanOpenInfo } from "../lib/lan-open.mjs";

/**
 * Vite-independent LAN "Open on mobile" route (`GET /api/lan-open`).
 * Lives inside `server/lan/` so it stays under `LAN_DIRS` and is cleanly cut in PromptCut_Lite.
 * @param {{ middlewares: any, httpServer?: any }} ctx
 */
export function registerLanOpenRoutes(ctx) {
  ctx.middlewares.use(LAN_OPEN_PATH, (req, res, next) => {
    if ((req.method ?? "GET") !== "GET") return next();
    if (!fromLocalClient(req)) {
      res.statusCode = 403;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "This message is only for the editor page on this machine" }));
      return;
    }
    const addr = ctx.httpServer?.address();
    const bound = addr && typeof addr === "object" ? addr.address : addr;
    const port = addr && typeof addr === "object" ? addr.port : null;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify(lanOpenInfo({ bound, port, nics: selectInterfaces() })));
  });
}

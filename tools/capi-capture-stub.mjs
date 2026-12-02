/* Preload for fixtures (node --import): nothing leaves the machine. Meta Graph calls are answered here with
   {events_received: 1} and each request body is appended to $CAPI_CAPTURE as one JSON line; every other
   outside address gets a 503. Calls to the local server itself pass through. */
import fs from "node:fs";

const out = process.env.CAPI_CAPTURE || "";
const real = globalThis.fetch;
globalThis.fetch = async (input, opts = {}) => {
  const u = String(input && input.url ? input.url : input);
  if (/^https:\/\/graph\.facebook\.com\//.test(u)) {
    let body = null;
    try { body = opts.body ? JSON.parse(opts.body) : null; } catch { body = String(opts.body || ""); }
    if (out) fs.appendFileSync(out, JSON.stringify({ url: u.replace(/access_token=[^&]+/, "access_token=x"), body }) + "\n");
    return new Response(JSON.stringify({ events_received: 1 }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u)) return real(input, opts);
  return new Response("blocked in fixture", { status: 503 });
};

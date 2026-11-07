/* ==========================================================================
   Razorpay integration — zero external dependencies (uses fetch + node:crypto).
   - createRazorpayOrder: creates an order on Razorpay, returns its id/amount
   - verifyRazorpaySignature: validates the payment signature after checkout
   Docs: https://razorpay.com/docs/api/orders / payments/
   ========================================================================== */
import crypto from "node:crypto";

export async function createRazorpayOrder({ amountPaise, receipt, notes, config }) {
  const { keyId, keySecret } = config.razorpay || {};
  if (!keyId || !keySecret) return { skipped: true, reason: "razorpay disabled" };
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
  const res = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + auth },
    body: JSON.stringify({ amount: amountPaise, currency: "INR", receipt, notes, payment_capture: 1 }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error?.description || ("razorpay HTTP " + res.status));
  return { id: json.id, amount: json.amount, currency: json.currency };
}

export function verifyRazorpaySignature({ orderId, paymentId, signature, config }) {
  const { keySecret } = config.razorpay || {};
  if (!keySecret || !orderId || !paymentId || !signature) return false;
  const expected = crypto.createHmac("sha256", keySecret).update(orderId + "|" + paymentId).digest("hex");
  try { return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature)); } catch { return false; }
}

// POST /api/booking — Cloudflare Pages Function for ljthedj.org
//
// Port of the Vercel handler in lj/api/booking.js, which cannot run on the
// static Cloudflare Pages hosting the site now lives on (it needs a Neon
// database and a Resend API key). Field names, limits, validation and the
// honeypot match the live booking form on /contact exactly — the form POSTs
// JSON to /api/booking and only checks response.ok; on failure it falls
// back to a pre-filled mailto: to LJ, which this function preserves as the
// honest failure path.
//
// Kept from the original: honeypot ("company"), name/email validation,
// field length caps, and the "more than 3 links in the message" spam guard.
// Not carried over: the database insert and uploaded-media attachment
// (batchId is accepted and forwarded in the payload, but attaching media
// needs the separate /api/media/* endpoints, which are not part of this
// function — nothing here pretends media was attached).
//
// Delivery routes, in order — no paid service, no hard-coded secrets:
//   1. Cloudflare Email Routing "send_email" binding.
//      Pages project settings -> Functions -> Email Routing bindings:
//      variable name SEND_EMAIL. Recipient: env CONTACT_TO, defaulting to
//      the public contact email the site itself publishes
//      (LJtheDJ25@gmail.com). The binding only delivers to destination
//      addresses verified in Email Routing.
//   2. env CONTACT_WEBHOOK_URL — an HTTPS endpoint that accepts a JSON POST.
//   3. Neither configured -> 503 { ok:false, error:"delivery_not_configured" }.
//      The form then honestly falls back to its mailto: path.
//      A submission is NEVER reported as sent when nothing delivered it.
//
// Honeypot: the form's hidden "company" input is invisible to people. If it
// arrives filled, the request is a bot: return 200 without delivering.

const FIELD_LIMITS = {
  name: 120,
  email: 320,
  phone: 40,
  serviceType: 80,
  eventDate: 40,
  venue: 160,
  guestCount: 40,
  budget: 80,
  message: 4000,
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DEFAULT_TO = "LJtheDJ25@gmail.com"; // the email the site itself publishes

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function clean(value, max) {
  return String(value ?? "").trim().slice(0, max);
}

function countUrls(text) {
  return (String(text).match(/https?:\/\/|www\./gi) || []).length;
}

async function deliverViaEmailBinding(env, payload) {
  const to = String(env.CONTACT_TO || "").trim() || DEFAULT_TO;
  const { EmailMessage } = await import("cloudflare:email");
  const from = String(env.CONTACT_FROM || "").trim() || to;
  const subject = `New booking inquiry — ${payload.serviceType || "Event"} — ${payload.eventDate || "date TBD"}`;
  const rows = [
    ["Name", payload.name],
    ["Email", payload.email],
    ["Phone", payload.phone],
    ["Event Type", payload.serviceType],
    ["Event Date", payload.eventDate],
    ["Venue / City", payload.venue],
    ["Guest Count", payload.guestCount],
    ["Budget or Scope", payload.budget],
  ].filter(([, v]) => Boolean(v));
  const text = [
    "New booking inquiry for LJ The DJ",
    ...rows.map(([k, v]) => `${k}: ${v}`),
    "",
    payload.message || "",
    "",
    `Submitted: ${payload.submittedAt}`,
  ].join("\n");
  const raw = [
    `From: ${from}`,
    `To: ${to}`,
    `Reply-To: ${payload.email}`,
    `Subject: ${subject}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    text,
  ].join("\r\n");
  await env.SEND_EMAIL.send(new EmailMessage(from, to, raw));
}

async function deliverViaWebhook(env, payload) {
  let url;
  try {
    url = new URL(env.CONTACT_WEBHOOK_URL);
    const isLocal = ["localhost", "127.0.0.1"].includes(url.hostname);
    if (url.protocol !== "https:" && !isLocal) throw new Error("https required");
  } catch {
    return json({ ok: false, error: "Booking webhook is invalid." }, 500);
  }
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return json({ ok: false, error: "Booking webhook could not be reached." }, 502);
  }
  if (!response.ok) return json({ ok: false, error: "Booking webhook failed." }, 502);
  return json({ ok: true });
}

export async function onRequestPost(context) {
  const { request, env } = context;

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid submission." }, 400);
  }
  if (!body || typeof body !== "object") {
    return json({ ok: false, error: "Invalid submission." }, 400);
  }

  // Honeypot — see header note.
  if (clean(body.company, 80)) return json({ ok: true });

  const fields = {};
  for (const [key, max] of Object.entries(FIELD_LIMITS)) {
    fields[key] = clean(body[key], max);
  }

  if (!fields.name) return json({ ok: false, error: "Please include your name." }, 400);
  if (!EMAIL_RE.test(fields.email)) {
    return json({ ok: false, error: "Please include a valid email address." }, 400);
  }
  if (fields.eventDate && !/^\d{4}-\d{2}-\d{2}$/.test(fields.eventDate)) {
    return json({ ok: false, error: "Please use a valid event date." }, 400);
  }
  if (countUrls(fields.message) > 3) {
    return json({ ok: false, error: "That message contains too many links." }, 400);
  }

  const payload = {
    ...fields,
    batchId: typeof body.batchId === "string" && body.batchId ? body.batchId : null,
    submittedAt: new Date().toISOString(),
    source: "lj-website-booking-form",
  };

  if (env.SEND_EMAIL) {
    try {
      await deliverViaEmailBinding(env, payload);
      return json({ ok: true });
    } catch (error) {
      console.error("[booking] email binding delivery failed:", error?.message);
      return json({ ok: false, error: "Your inquiry could not be delivered. Please call or text LJ directly." }, 502);
    }
  }

  if (env.CONTACT_WEBHOOK_URL) {
    return deliverViaWebhook(env, payload);
  }

  console.error("[booking] no delivery route configured (set SEND_EMAIL binding or CONTACT_WEBHOOK_URL)");
  return json(
    { ok: false, error: "delivery_not_configured", detail: "Booking delivery is not configured yet." },
    503,
  );
}

export async function onRequest(context) {
  if (context.request.method === "POST") return onRequestPost(context);
  if (context.request.method === "OPTIONS") return new Response(null, { status: 204 });
  return json({ ok: false, error: "Method not allowed." }, 405);
}

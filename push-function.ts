// Mamitte プッシュ通知の送信（家族のほかの端末に通知を送ります）
const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => { s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); };
const cat = (...a) => { const n = a.reduce((x, y) => x + y.length, 0), o = new Uint8Array(n); let p = 0; for (const y of a) { o.set(y, p); p += y.length; } return o; };

async function vapidAuth(endpoint, pub, priv, subject) {
  const aud = new URL(endpoint).origin;
  const pb = unb64u(pub);
  const key = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", d: priv, x: b64u(pb.slice(1, 33)), y: b64u(pb.slice(33, 65)), ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(head + "." + body));
  return "vapid t=" + head + "." + body + "." + b64u(sig) + ", k=" + pub;
}

async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}

// RFC 8291 (aes128gcm)
async function encryptPayload(payload, p256dh, auth) {
  const ua = unb64u(p256dh), authSecret = unb64u(auth);
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", ua, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, eph.privateKey, 256));
  const prk = await hkdf(authSecret, shared, cat(enc.encode("WebPush: info\0"), ua, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, prk, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, prk, enc.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, cat(payload, new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 0x10, 0]); // 4096
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

async function sendPush(sub, message, vapid) {
  const body = await encryptPayload(enc.encode(JSON.stringify(message)), sub.p256dh, sub.auth);
  const r = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: await vapidAuth(sub.endpoint, vapid.pub, vapid.priv, vapid.subject),
      "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "86400", Urgency: "high",
    },
    body,
  });
  return r.status;
}

// ---- ここから送信の入口 ----
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const VAPID = {
  pub: Deno.env.get("VAPID_PUBLIC_KEY")!,
  priv: Deno.env.get("VAPID_PRIVATE_KEY")!,
  subject: Deno.env.get("VAPID_SUBJECT") ?? "https://mamitte.com",
};
const sb = createClient(SB_URL, SB_KEY, { auth: { persistSession: false } });

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!token) return json({ error: "no token" }, 401);
    const { data: u, error: ue } = await sb.auth.getUser(token);
    if (ue || !u?.user) return json({ error: "bad token" }, 401);
    const me = u.user.id;

    const b = await req.json().catch(() => ({}));
    const title = String(b.title ?? "Mamitte").slice(0, 60);
    const body = String(b.body ?? "").slice(0, 140);

    const mine = await sb.from("family_members").select("family_id").eq("user_id", me).limit(1).maybeSingle();
    if (!mine.data) return json({ sent: 0, note: "no family" });
    const others = await sb.from("family_members").select("user_id").eq("family_id", mine.data.family_id).neq("user_id", me);
    const ids = (others.data ?? []).map((x: any) => x.user_id);
    if (!ids.length) return json({ sent: 0 });
    const subs = await sb.from("push_subs").select("endpoint,p256dh,auth").in("user_id", ids);

    let sent = 0, failed = 0;
    await Promise.all((subs.data ?? []).map(async (s: any) => {
      try {
        const st = await sendPush(s, { title, body, url: "/" }, VAPID);
        if (st >= 200 && st < 300) sent++;
        else {
          failed++;
          if (st === 404 || st === 410) await sb.from("push_subs").delete().eq("endpoint", s.endpoint);
          console.log("push status", st, s.endpoint.slice(0, 40));
        }
      } catch (e) { failed++; console.log("push error", String((e as any)?.message ?? e)); }
    }));
    return json({ sent, failed });
  } catch (e) {
    console.log("push fatal", String((e as any)?.message ?? e));
    return json({ error: String((e as any)?.message ?? e).slice(0, 200) }, 500);
  }
});

"use strict";
/** OIDC-ready admin auth, zero dependencies.
 *
 * Accepted credentials (any one):
 *  1. Static admin token (AEGIS_ADMIN_TOKEN), constant-time compare.
 *     Kept as break-glass / service-to-service credential.
 *  2. OIDC JWT (Authorization: Bearer <jwt>): HS256 with a shared
 *     secret, or RS256 verified against the issuer JWKS (cached,
 *     refetched once on unknown kid for key rotation). Validates
 *     alg allowlist (never `none`), exp/nbf, iss, aud, and an
 *     optional required scope/role claim.
 *  3. Neither configured = dev mode, allowed with loud warning
 *     (existing local behaviour; never run this way in prod).
 *
 * Env: OIDC_ISSUER, OIDC_AUDIENCE, OIDC_JWKS_URL,
 *      OIDC_HS256_SECRET, OIDC_REQUIRED_SCOPE (e.g. aegis:admin).
 * Point OIDC_JWKS_URL at e.g. https://login.microsoftonline.com/
 * <tenant>/discovery/v2.0/keys or https://www.googleapis.com/
 * oauth2/v3/certs and this becomes real SSO with no code change. */
const crypto = require("node:crypto");
const { log, tokenOk } = require("./hardening");

function b64urlJson(part) {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}
function presentedToken(req) {
  const header = req.headers.authorization || "";
  if (header.startsWith("Bearer ")) return header.slice(7);
  return req.headers["x-admin-token"] || "";
}
function looksLikeJwt(token) {
  return typeof token === "string" && token.split(".").length === 3;
}

class Authenticator {
  constructor(opts = {}) {
    this.adminToken = opts.adminToken ?? process.env.AEGIS_ADMIN_TOKEN ?? "";
    this.issuer = opts.issuer ?? process.env.OIDC_ISSUER ?? "";
    this.audience = opts.audience ?? process.env.OIDC_AUDIENCE ?? "";
    this.jwksUrl = opts.jwksUrl ?? process.env.OIDC_JWKS_URL ?? "";
    this.hs256Secret = opts.hs256Secret ?? process.env.OIDC_HS256_SECRET ?? "";
    this.requiredScope = opts.requiredScope ?? process.env.OIDC_REQUIRED_SCOPE ?? "";
    this.fetchImpl = opts.fetchImpl || fetch;
    this.now = opts.now || (() => Date.now());
    this.clockSkewSec = opts.clockSkewSec ?? 60;
    this.jwksCache = { keys: new Map(), fetchedAt: 0 };
    this.jwksTtlMs = opts.jwksTtlMs ?? 3600_000;
  }
  get oidcConfigured() { return Boolean(this.jwksUrl || this.hs256Secret); }
  get devMode() { return !this.adminToken && !this.oidcConfigured; }

  async verify(req) {
    if (this.devMode) return { ok: true, method: "dev" };
    const token = presentedToken(req);
    if (!token) return { ok: false, error: "missing_credentials" };
    // Static token first (also covers gateway->service forwarding).
    if (this.adminToken && tokenOk(req, this.adminToken)) {
      return { ok: true, method: "static" };
    }
    if (this.oidcConfigured && looksLikeJwt(token)) {
      return this.verifyJwt(token);
    }
    return { ok: false, error: "invalid_credentials" };
  }

  async jwksKey(kid) {
    const fresh = Date.now() - this.jwksCache.fetchedAt < this.jwksTtlMs;
    if (fresh && this.jwksCache.keys.has(kid)) return this.jwksCache.keys.get(kid);
    // Fetch (also the key-rotation path: unknown kid forces refetch).
    const res = await this.fetchImpl(this.jwksUrl,
      { signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(`jwks fetch ${res.status}`);
    const doc = await res.json();
    this.jwksCache = { fetchedAt: Date.now(),
      keys: new Map((doc.keys || []).map((k) => [k.kid, k])) };
    return this.jwksCache.keys.get(kid) || null;
  }

  async verifyJwt(token) {
    let header, claims, signature;
    try {
      const [h, p, s] = token.split(".");
      header = b64urlJson(h); claims = b64urlJson(p);
      signature = Buffer.from(s, "base64url");
      var signingInput = `${h}.${p}`;
    } catch { return { ok: false, error: "malformed_jwt" }; }
    // Alg allowlist: `none` and confusion attacks die here.
    if (header.alg !== "HS256" && header.alg !== "RS256") {
      return { ok: false, error: `alg_not_allowed:${header.alg}` };
    }
    try {
      if (header.alg === "HS256") {
        if (!this.hs256Secret) return { ok: false, error: "hs256_not_configured" };
        const expected = crypto.createHmac("sha256", this.hs256Secret)
          .update(signingInput).digest();
        if (expected.length !== signature.length ||
            !crypto.timingSafeEqual(expected, signature)) {
          return { ok: false, error: "bad_signature" };
        }
      } else {
        if (!this.jwksUrl) return { ok: false, error: "rs256_not_configured" };
        const jwk = await this.jwksKey(header.kid);
        if (!jwk) return { ok: false, error: "unknown_kid" };
        const key = crypto.createPublicKey({ key: jwk, format: "jwk" });
        const ok = crypto.verify("RSA-SHA256",
          Buffer.from(signingInput), key, signature);
        if (!ok) return { ok: false, error: "bad_signature" };
      }
    } catch (e) {
      return { ok: false, error: `verify_failed:${e.message}` };
    }
    const nowSec = Math.floor(this.now() / 1000);
    if (claims.exp && nowSec > claims.exp + this.clockSkewSec) {
      return { ok: false, error: "token_expired" };
    }
    if (claims.nbf && nowSec + this.clockSkewSec < claims.nbf) {
      return { ok: false, error: "token_not_yet_valid" };
    }
    if (this.issuer && claims.iss !== this.issuer) {
      return { ok: false, error: "wrong_issuer" };
    }
    if (this.audience) {
      const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (!auds.includes(this.audience)) return { ok: false, error: "wrong_audience" };
    }
    if (this.requiredScope) {
      const scopes = String(claims.scope || claims.scp || "").split(" ");
      const roles = Array.isArray(claims.roles) ? claims.roles : [];
      if (!scopes.includes(this.requiredScope) && !roles.includes(this.requiredScope)) {
        return { ok: false, error: "missing_required_scope" };
      }
    }
    return { ok: true, method: "jwt", claims: {
      sub: claims.sub, iss: claims.iss, aud: claims.aud, exp: claims.exp } };
  }
}

/** Headers for downstream admin calls: prefer our static token;
 * in OIDC-only deployments forward the caller's JWT unchanged. */
function downstreamAuthHeaders(req, adminToken) {
  if (adminToken) return { authorization: `Bearer ${adminToken}` };
  const presented = presentedToken(req);
  return presented ? { authorization: `Bearer ${presented}` } : {};
}
module.exports = { Authenticator, presentedToken, looksLikeJwt, downstreamAuthHeaders };

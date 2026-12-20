import crypto from "node:crypto";
import express from "express";
import session from "express-session";
import {
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  jwtVerify,
} from "jose";
import { Issuer, generators } from "openid-client";

const app = express();
app.use(express.json());

const APP_NAME = process.env.APP_NAME || "App";
const PORT = Number(process.env.PORT || 3000);
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const CLIENT_ID = process.env.CLIENT_ID;
const CLIENT_SECRET = process.env.CLIENT_SECRET;
const REDIRECT_URI = process.env.REDIRECT_URI || `${BASE_URL}/callback`;
const POST_LOGOUT_REDIRECT_URI =
  process.env.POST_LOGOUT_REDIRECT_URI || BASE_URL;
const ISSUER_URL = process.env.KEYCLOAK_ISSUER;
const PUBLIC_ISSUER_URL =
  process.env.KEYCLOAK_PUBLIC_ISSUER ||
  ISSUER_URL?.replace("host.docker.internal", "localhost");
const TOKEN_MODE = "secure";
const EXPECTED_AUD = process.env.EXPECTED_AUD || CLIENT_ID;
const ACCEPTED_ISSUERS = Array.from(
  new Set([PUBLIC_ISSUER_URL]),
);

if (!CLIENT_ID || !CLIENT_SECRET || !ISSUER_URL) {
  throw new Error("Missing CLIENT_ID, CLIENT_SECRET or KEYCLOAK_ISSUER");
}

app.use(
  session({
    secret: crypto.randomBytes(32).toString("hex"),
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: "lax" },
  }),
);

let oidcClient;
let issuer;
let jwks;
let localJwks;
const usedTokenHashes = new Map();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

setInterval(() => {
  const now = Date.now();
  for (const [tokenHash, expTs] of usedTokenHashes.entries()) {
    if (expTs <= now) usedTokenHashes.delete(tokenHash);
  }
}, 30_000);

async function init() {
  issuer = await discoverIssuerWithRetry(ISSUER_URL, 20);
  oidcClient = new issuer.Client({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    redirect_uris: [REDIRECT_URI],
    response_types: ["code"],
  });

  const jwksResp = await fetch(`${ISSUER_URL}/protocol/openid-connect/certs`);
  const jwksJson = await jwksResp.json();
  jwks = jwksJson;
  localJwks = createLocalJWKSet(jwksJson);

  if (!jwks?.keys?.length) throw new Error("No JWKS keys from issuer");
}

async function discoverIssuerWithRetry(url, maxAttempts) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await Issuer.discover(url);
    } catch (err) {
      lastError = err;
      await sleep(1000 * attempt);
    }
  }
  throw lastError;
}

async function exchangeAuthorizationCode(code, codeVerifier) {
  const response = await fetch(`${ISSUER_URL}/protocol/openid-connect/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      redirect_uri: REDIRECT_URI,
      code_verifier: codeVerifier,
    }),
  });

  const json = await response.json();
  if (!response.ok) {
    throw new Error(json.error_description || json.error || "Token exchange failed");
  }
  return json;
}

async function validateIdToken(idToken, expectedNonce) {
  const { payload } = await jwtVerify(idToken, localJwks, {
    algorithms: ["RS256"],
    issuer: ACCEPTED_ISSUERS,
    audience: CLIENT_ID,
  });
  if (expectedNonce && payload.nonce !== expectedNonce) {
    throw new Error("Nonce mismatch");
  }
  return payload;
}

function tokenClaims(req) {
  const token = req.session.tokenSet?.access_token;
  if (!token) return null;
  try {
    return decodeJwt(token);
  } catch {
    return null;
  }
}

function hasRole(claims, role) {
  return (claims?.realm_access?.roles || []).includes(role);
}

function requireLogin(req, res, next) {
  if (!req.session.tokenSet?.access_token) return res.redirect("/login");
  next();
}

async function verifySecure(rawToken) {
  const header = decodeProtectedHeader(rawToken);
  if (header.alg !== "RS256") {
    throw new Error("Rejected algorithm");
  }

  const { payload } = await jwtVerify(rawToken, localJwks, {
    algorithms: ["RS256"],
    issuer: ACCEPTED_ISSUERS,
    maxTokenAge: "5m",
  });

  if (!payload.iat || !payload.exp) throw new Error("Missing iat/exp");
  if (!isAudienceValid(payload, EXPECTED_AUD)) {
    throw new Error("Invalid audience/authorized-party");
  }
  return payload;
}

function isAudienceValid(payload, expectedAud) {
  const aud = payload.aud;
  if (typeof aud === "string" && aud === expectedAud) return true;
  if (Array.isArray(aud) && aud.includes(expectedAud)) return true;
  if (payload.azp === expectedAud) return true;
  return false;
}

async function verifyBearer(req, res, next) {
  const auth = req.headers.authorization || "";
  if (!auth.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing bearer token" });
  }

  const rawToken = auth.slice("Bearer ".length).trim();
  try {
    const payload = await verifySecure(rawToken);

    req.rawToken = rawToken;
    req.authPayload = payload;
    next();
  } catch (err) {
    res.status(401).json({ error: err.message });
  }
}

function requireRole(role) {
  return (req, res, next) => {
    if (!hasRole(req.authPayload, role)) {
      return res.status(403).json({ error: `Requires role: ${role}` });
    }
    next();
  };
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function browserIssuerUrl(url) {
  if (!url || !ISSUER_URL || !PUBLIC_ISSUER_URL) return url;
  return url.replace(ISSUER_URL, PUBLIC_ISSUER_URL);
}

function appColors() {
  if (APP_NAME.toLowerCase().includes("a")) {
    return {
      primary: "#2463EB",
      accent: "#17B3A3",
      glow: "rgba(36,99,235,0.35)",
    };
  }
  return {
    primary: "#E14B3B",
    accent: "#F5A524",
    glow: "rgba(225,75,59,0.35)",
  };
}

function renderPage({ title, claims, bodyHtml }) {
  const colors = appColors();
  const username = claims?.preferred_username || "anonymous";
  const roles = claims?.realm_access?.roles || [];
  const roleBadges = roles.length
    ? roles
        .map((role) => `<span class="badge role">${escapeHtml(role)}</span>`)
        .join("")
    : '<span class="badge muted">none</span>';
  const loginBadge = claims
    ? '<span class="badge ok">authenticated</span>'
    : '<span class="badge warn">not authenticated</span>';

  return `
    <!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${escapeHtml(APP_NAME)} - ${escapeHtml(title)}</title>
        <style>
          :root {
            --bg: #0b1020;
            --surface: #121a31;
            --surface-2: #1a2545;
            --text: #eaf0ff;
            --muted: #9eb0d6;
            --primary: ${colors.primary};
            --accent: ${colors.accent};
            --ok: #2fd67b;
            --warn: #f0b84d;
          }
          * { box-sizing: border-box; }
          body {
            margin: 0;
            font-family: "Segoe UI", "Trebuchet MS", sans-serif;
            color: var(--text);
            background:
              radial-gradient(circle at 12% 0%, ${colors.glow}, transparent 36%),
              radial-gradient(circle at 88% 100%, rgba(23, 179, 163, 0.22), transparent 32%),
              linear-gradient(180deg, #090d1a 0%, var(--bg) 42%, #070b17 100%);
            min-height: 100vh;
          }
          .container {
            max-width: 1100px;
            margin: 0 auto;
            padding: 24px;
          }
          .hero {
            background: linear-gradient(120deg, var(--surface) 0%, var(--surface-2) 100%);
            border: 1px solid rgba(255,255,255,0.08);
            border-radius: 18px;
            padding: 20px;
            box-shadow: 0 16px 45px rgba(0,0,0,0.28);
          }
          .title {
            margin: 0;
            font-size: clamp(1.5rem, 3vw, 2.2rem);
            line-height: 1.15;
            letter-spacing: 0.02em;
          }
          .subtitle {
            margin: 8px 0 0;
            color: var(--muted);
            font-size: 0.98rem;
          }
          .meta {
            margin-top: 16px;
            display: flex;
            gap: 8px;
            flex-wrap: wrap;
          }
          .badge {
            padding: 6px 10px;
            border-radius: 999px;
            font-size: 0.78rem;
            border: 1px solid rgba(255,255,255,0.12);
            background: rgba(255,255,255,0.04);
          }
          .badge.ok { color: #032f16; background: var(--ok); border-color: transparent; font-weight: 700; }
          .badge.warn { color: #3f2c00; background: var(--warn); border-color: transparent; font-weight: 700; }
          .badge.role { color: #051432; background: #7cb2ff; border-color: transparent; font-weight: 700; }
          .badge.muted { color: var(--muted); }
          .grid {
            display: grid;
            grid-template-columns: repeat(12, 1fr);
            gap: 14px;
            margin-top: 16px;
          }
          .card {
            grid-column: span 12;
            background: rgba(255,255,255,0.04);
            border: 1px solid rgba(255,255,255,0.08);
            border-radius: 14px;
            padding: 14px;
          }
          .card h3 {
            margin: 0 0 10px;
            font-size: 1rem;
          }
          .links {
            display: flex;
            flex-wrap: wrap;
            gap: 10px;
          }
          .btn {
            text-decoration: none;
            color: white;
            background: linear-gradient(100deg, var(--primary), var(--accent));
            border: none;
            border-radius: 10px;
            padding: 9px 12px;
            font-weight: 700;
            font-size: 0.9rem;
            display: inline-block;
            cursor: pointer;
          }
          .btn.ghost {
            background: transparent;
            border: 1px solid rgba(255,255,255,0.18);
            color: var(--text);
          }
          code, pre {
            font-family: "Cascadia Code", Consolas, monospace;
            font-size: 0.86rem;
          }
          pre {
            margin: 0;
            overflow: auto;
            padding: 12px;
            border-radius: 10px;
            background: #0a1228;
            border: 1px solid rgba(255,255,255,0.09);
          }
          .kv { color: var(--muted); }
          .kv strong { color: var(--text); font-weight: 700; }
          .field {
            display: grid;
            gap: 8px;
            margin-top: 12px;
          }
          .field label {
            font-size: 0.86rem;
            color: var(--muted);
            font-weight: 700;
          }
          .input {
            width: 100%;
            min-height: 190px;
            padding: 12px;
            border-radius: 10px;
            border: 1px solid rgba(255,255,255,0.12);
            background: #0a1228;
            color: var(--text);
            font-family: "Cascadia Code", Consolas, monospace;
            font-size: 0.86rem;
          }
          .hint {
            margin: 0;
            color: var(--muted);
          }
          .status-line {
            margin: 0 0 10px;
            font-weight: 700;
            color: var(--muted);
          }
          .status-line.ok { color: var(--ok); }
          .status-line.bad { color: #ff8d8d; }
          @media (min-width: 860px) {
            .span-4 { grid-column: span 4; }
            .span-8 { grid-column: span 8; }
            .span-6 { grid-column: span 6; }
          }
        </style>
      </head>
      <body>
        <main class="container">
          <section class="hero">
            <h1 class="title">${escapeHtml(APP_NAME)} | ${escapeHtml(title)}</h1>
            <p class="subtitle">OIDC lab with SSO, RBAC and attack simulation modes.</p>
            <div class="meta">
              ${loginBadge}
              <span class="badge">mode: <strong>${escapeHtml(TOKEN_MODE)}</strong></span>
              <span class="badge">user: <strong>${escapeHtml(username)}</strong></span>
              <span class="badge">client: <strong>${escapeHtml(CLIENT_ID)}</strong></span>
              <span class="badge">issuer: <strong>${escapeHtml(ACCEPTED_ISSUERS[0])}</strong></span>
            </div>
            <div class="meta">
              <span class="badge muted">roles:</span>${roleBadges}
            </div>
          </section>
          ${bodyHtml}
        </main>
      </body>
    </html>
  `;
}

app.get("/", (req, res) => {
  const claims = tokenClaims(req);
  const bodyHtml = `
    <section class="grid">
      <article class="card span-8">
        <h3>Quick Actions</h3>
        <div class="links">
          <a class="btn" href="/login">Login</a>
          <a class="btn ghost" href="/logout">Logout</a>
          <a class="btn ghost" href="/admin">Admin Page</a>
          <a class="btn ghost" href="/profile">Profile JSON</a>
          <a class="btn ghost" href="/health">Health</a>
        </div>
      </article>
      <article class="card span-4">
        <h3>Current Status</h3>
        <p class="kv"><strong>App:</strong> ${escapeHtml(APP_NAME)}</p>
        <p class="kv"><strong>Mode:</strong> ${escapeHtml(TOKEN_MODE)}</p>
        <p class="kv"><strong>Audience:</strong> ${escapeHtml(EXPECTED_AUD)}</p>
      </article>
    </section>
  `;
  res.send(renderPage({ title: "Dashboard", claims, bodyHtml }));
});

app.get("/login", (req, res) => {
  const state = generators.state();
  const nonce = generators.nonce();
  const codeVerifier = generators.codeVerifier();
  const codeChallenge = generators.codeChallenge(codeVerifier);

  req.session.state = state;
  req.session.nonce = nonce;
  req.session.codeVerifier = codeVerifier;

  const url = oidcClient.authorizationUrl({
    scope: "openid profile email",
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });

  res.redirect(browserIssuerUrl(url));
});

app.get("/callback", async (req, res) => {
  try {
    const params = oidcClient.callbackParams(req);
    if (params.error) {
      throw new Error(params.error_description || params.error);
    }
    if (!params.code) {
      throw new Error("Missing authorization code");
    }
    if (params.state !== req.session.state) {
      throw new Error("State mismatch");
    }

    const tokenSet = await exchangeAuthorizationCode(
      params.code,
      req.session.codeVerifier,
    );
    await validateIdToken(tokenSet.id_token, req.session.nonce);

    req.session.tokenSet = {
      access_token: tokenSet.access_token,
      id_token: tokenSet.id_token,
      refresh_token: tokenSet.refresh_token,
      expires_at:
        tokenSet.expires_at ||
        Math.floor(Date.now() / 1000) + Number(tokenSet.expires_in || 0),
    };
    delete req.session.state;
    delete req.session.nonce;
    delete req.session.codeVerifier;

    res.redirect("/");
  } catch (err) {
    res.status(500).send("Login failed");
  }
});

app.get("/profile", requireLogin, (req, res) => {
  res.json({ app: APP_NAME, mode: TOKEN_MODE, claims: tokenClaims(req) });
});

app.get("/admin", requireLogin, (req, res) => {
  const claims = tokenClaims(req);
  if (!hasRole(claims, "admin")) {
    const deniedHtml = `
      <section class="grid">
        <article class="card span-12">
          <h3>Admin Access Denied</h3>
          <p class="kv">You are authenticated, but you do not have the <strong>admin</strong> role.</p>
          <div class="links">
            <a class="btn ghost" href="/">Back to Home</a>
          </div>
        </article>
      </section>
    `;
    return res.status(403).send(
      renderPage({ title: "Admin Denied", claims, bodyHtml: deniedHtml }),
    );
  }

  const adminHtml = `
    <section class="grid">
      <article class="card span-12">
        <h3>Admin Panel</h3>
        <p class="kv">Authorization confirmed. The admin role is active for this session.</p>
        <div class="links">
          <a class="btn" href="/">Back to Dashboard</a>
        </div>
      </article>
    </section>
  `;
  res.send(renderPage({ title: "Admin Panel", claims, bodyHtml: adminHtml }));
});

app.get("/logout", (req, res) => {
  const idToken = req.session.tokenSet?.id_token;
  req.session.destroy(() => {
    if (!idToken) return res.redirect("/");

    const endSession = browserIssuerUrl(issuer.metadata.end_session_endpoint);
    const logoutUrl = new URL(endSession);
    logoutUrl.searchParams.set("id_token_hint", idToken);
    logoutUrl.searchParams.set(
      "post_logout_redirect_uri",
      POST_LOGOUT_REDIRECT_URI,
    );
    res.redirect(logoutUrl.toString());
  });
});

app.get("/health", (_req, res) => {
  res.json({ ok: true, app: APP_NAME, mode: TOKEN_MODE });
});

let transferCounter = 0;
app.post("/api/transfer", verifyBearer, requireRole("user"), (req, res) => {
  if (TOKEN_MODE === "secure") {
    const tokenHash = crypto
      .createHash("sha256")
      .update(req.rawToken)
      .digest("hex");
    if (usedTokenHashes.has(tokenHash)) {
      return res.status(409).json({ error: "Replay detected" });
    }
    const expMs = Number(req.authPayload.exp || 0) * 1000;
    usedTokenHashes.set(tokenHash, expMs || Date.now() + 300_000);
  }

  transferCounter += 1;
  res.json({
    app: APP_NAME,
    transfer_id: transferCounter,
    amount: Number(req.body?.amount || 0),
    by: req.authPayload.preferred_username,
    mode: TOKEN_MODE,
    accepted: true,
  });
});

app.post(
  "/api/admin/action",
  verifyBearer,
  requireRole("admin"),
  (req, res) => {
    res.json({
      app: APP_NAME,
      mode: TOKEN_MODE,
      accepted: true,
      by: req.authPayload.preferred_username,
    });
  },
);

init()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`${APP_NAME} listening on port ${PORT} mode=${TOKEN_MODE}`);
    });
  })
  .catch((err) => {
    console.error("Startup error", err);
    process.exit(1);
  });

import express from "express";
import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import { DarazIntegration } from "../integrations/Daraz.js";
import { runWithDarazApp } from "../integrations/darazAppContext.js";
// Importing this module also activates the per-company app context on DarazIntegration.
import { darazAppCredentialsError } from "../services/darazAppCredentials.js";
import { config } from "../config.js";
import { authMiddleware } from "../middleware/auth.js";

const router = express.Router();

const AUTHORIZE_URL = "https://api.daraz.pk/oauth/authorize";
const MOBILE_OAUTH_TTL_MS = 10 * 60 * 1000;
const str = (v) => (typeof v === "string" ? v.trim() : "");

function createMobileOAuthState(userKey, appKey) {
  const payload = Buffer.from(JSON.stringify({
    nonce: randomBytes(32).toString("hex"),
    expires_at: Date.now() + MOBILE_OAUTH_TTL_MS,
    user_key: userKey,
    app_key: appKey,
  })).toString("base64url");
  const signature = createHmac("sha256", config.jwtSecret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function readMobileOAuthState(state) {
  const [payload, signature, extra] = state.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  const expected = createHmac("sha256", config.jwtSecret).update(payload).digest();
  let received;
  try {
    received = Buffer.from(signature, "base64url");
  } catch {
    return null;
  }
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof data.nonce === "string" &&
      /^[a-f0-9]{64}$/.test(data.nonce) &&
      Number.isFinite(data.expires_at) &&
      data.expires_at > Date.now() &&
      typeof data.user_key === "string" &&
      typeof data.app_key === "string"
      ? data
      : null;
  } catch {
    return null;
  }
}

/**
 * Step 1 — build the Daraz sign-in URL for a specific app.
 * GET /api/daraz/connect?app_key=<company's app key>
 * Without app_key the server-wide DARAZ_APP_KEY is used (legacy single-app setup).
 */
router.get(
  "/connect",
  (req, res, next) => req.query.mobile === "true" ? authMiddleware(req, res, next) : next(),
  (req, res) => {
    try {
      const redirectUri = str(process.env.DARAZ_REDIRECT_URI);
      if (!redirectUri) {
        return res.status(500).json({
          error: "Daraz is not configured. Set DARAZ_REDIRECT_URI on the server (the /api/daraz/callback URL).",
        });
      }

      const appKey = str(req.query.app_key) || str(process.env.DARAZ_APP_KEY);
      if (!appKey) {
        return res.status(400).json({ error: "Enter the Daraz App Key for this company's app." });
      }

      const mobile = req.query.mobile === "true";
      const state = mobile ? createMobileOAuthState(req.user.sub, appKey) : "";

      const url =
        `${AUTHORIZE_URL}` +
        `?response_type=code` +
        `&force_auth=true` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&client_id=${encodeURIComponent(appKey)}` +
        (state ? `&state=${encodeURIComponent(state)}` : "");

      return res.json({ url, ...(state ? { state } : {}) });
    } catch (err) {
      console.error("[Daraz] connect error:", err);
      return res.status(500).json({ error: err.message || "Daraz connect failed" });
    }
  },
);

/**
 * Step 2 — Daraz redirects here. Browser flows return the one-time code to the popup;
 * native flows return it to the app through a signed, expiring state.
 * (The callback itself can't know which company's app was used.)
 */
router.get("/callback", (req, res) => {
  const { code, error, error_description, state: rawState } = req.query;
  const state = str(rawState);

  if (state) {
    if (!readMobileOAuthState(state)) {
      return res.status(400).send(popupHtml({ ok: false, error: "Daraz authorization expired. Please try again." }));
    }
    const redirectUrl = new URL("unisell://daraz/oauth");
    redirectUrl.searchParams.set("state", state);
    if (error) {
      redirectUrl.searchParams.set("error", String(error_description || error));
    } else if (code) {
      redirectUrl.searchParams.set("code", String(code));
    } else {
      redirectUrl.searchParams.set("error", "No authorization code returned from Daraz.");
    }
    return res.redirect(302, redirectUrl.toString());
  }

  if (error) {
    const detail = String(error_description || error);
    console.error("[Daraz] OAuth denied:", detail);
    return res.send(popupHtml({ ok: false, error: detail }));
  }
  if (!code) {
    return res.send(popupHtml({ ok: false, error: "No authorization code returned from Daraz." }));
  }
  return res.send(popupHtml({ ok: true, code: String(code) }));
});

/**
 * Step 3 — exchange the code for tokens using that company's app.
 * POST /api/daraz/exchange { app_key, app_secret, code, state? }
 * Leave app_key/app_secret empty to use the server-wide DARAZ_APP_KEY/SECRET.
 * Daraz codes are single-use and short-lived, so the UI calls this immediately.
 */
router.post(
  "/exchange",
  (req, res, next) => req.body?.state ? authMiddleware(req, res, next) : next(),
  async (req, res) => {
    const code = str(req.body?.code);
    const app_key = str(req.body?.app_key);
    const app_secret = str(req.body?.app_secret);
    const state = str(req.body?.state);

    if (!code) return res.status(400).json({ error: "Authorization code is required." });
    if (state) {
      const stateData = readMobileOAuthState(state);
      if (
        !stateData ||
        stateData.user_key !== req.user?.sub ||
        stateData.app_key !== (app_key || str(process.env.DARAZ_APP_KEY))
      ) {
        return res.status(400).json({ error: "Daraz authorization expired. Please connect again." });
      }
    }

    const appError = darazAppCredentialsError({ app_key, app_secret });
    if (appError) return res.status(400).json({ error: appError });

    try {
      const app = app_key && app_secret ? { app_key, app_secret } : null;
      const tokens = await runWithDarazApp(app, () => DarazIntegration.exchangeCode(code));
      if (!tokens?.access_token) {
        throw new Error("Daraz did not return an access token. Try connecting again.");
      }
      console.log("[Daraz] token exchange ok");
      return res.json({
        credentials: { ...tokens, oauth_connected: "true", authorization_code: "" },
      });
    } catch (err) {
      console.error("[Daraz] token exchange failed:", err.message);
      return res.status(400).json({ error: err.message || "Daraz token exchange failed" });
    }
  },
);

function popupHtml(payload) {
  const json = JSON.stringify({ type: "DARAZ_OAUTH_CODE", ...payload }).replace(/</g, "\\u003c");
  const ok = payload.ok === true;
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Daraz</title></head>
<body>
<p>${ok ? "Daraz authorized. Finishing the connection — you can close this window." : "Daraz connect failed. You can close this window."}</p>
<script>
  try {
    if (window.opener) {
      window.opener.postMessage(${json}, "*");
    }
  } catch (e) {}
  setTimeout(function () { window.close(); }, 400);
</script>
</body></html>`;
}

export default router;

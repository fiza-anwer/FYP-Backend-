import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import express from "express";
import test from "node:test";
import { config } from "../config.js";
import darazRouter from "./daraz.js";

test("mobile Daraz OAuth requires login and validates signed state before returning to the app", async () => {
  const originalRedirectUri = process.env.DARAZ_REDIRECT_URI;
  process.env.DARAZ_REDIRECT_URI = "https://api.example.test/api/daraz/callback";
  const app = express();
  app.use(express.json());
  app.use("/api/daraz", darazRouter);
  const server = app.listen(0);

  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}/api/daraz`;
    const unauthenticatedConnect = await fetch(`${baseUrl}/connect?mobile=true&app_key=mobile-app-key`);
    assert.equal(unauthenticatedConnect.status, 401);

    const payload = Buffer.from(JSON.stringify({
      nonce: "a".repeat(64),
      expires_at: Date.now() + 60_000,
      user_key: "signed-in-user",
      app_key: "mobile-app-key",
    })).toString("base64url");
    const signature = createHmac("sha256", config.jwtSecret).update(payload).digest("base64url");
    const state = `${payload}.${signature}`;

    const callback = await fetch(
      `${baseUrl}/callback?state=${encodeURIComponent(state || "")}&code=${encodeURIComponent("single-use-code")}`,
      { redirect: "manual" },
    );
    assert.equal(callback.status, 302);
    const redirectUrl = new URL(callback.headers.get("location") || "");
    assert.equal(redirectUrl.protocol, "unisell:");
    assert.equal(redirectUrl.hostname, "daraz");
    assert.equal(redirectUrl.pathname, "/oauth");
    assert.equal(redirectUrl.searchParams.get("code"), "single-use-code");
    assert.equal(redirectUrl.searchParams.get("state"), state);

    const invalidState = `${state || ''}x`;
    const invalidCallback = await fetch(
      `${baseUrl}/callback?state=${encodeURIComponent(invalidState)}&code=single-use-code`,
      { redirect: "manual" },
    );
    assert.equal(invalidCallback.status, 400);

    const unauthenticatedExchange = await fetch(`${baseUrl}/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_key: "mobile-app-key", code: "single-use-code", state }),
    });
    assert.equal(unauthenticatedExchange.status, 401);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (originalRedirectUri === undefined) delete process.env.DARAZ_REDIRECT_URI;
    else process.env.DARAZ_REDIRECT_URI = originalRedirectUri;
  }
});

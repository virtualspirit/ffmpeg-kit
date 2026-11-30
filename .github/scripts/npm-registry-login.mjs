#!/usr/bin/env node
/**
 * Exchange Verdaccio username/password for an API token (same call as
 * `npm login --auth-type=legacy`), so CI keeps only credentials as secrets and
 * gets a fresh token every run — no long-lived token to rotate or expire.
 *
 * In GitHub Actions ($GITHUB_ENV set): masks the token and exports
 * NODE_AUTH_TOKEN (setup-node .npmrc) + NPM_REGISTRY_TOKEN (host bumps) for
 * later steps. Elsewhere: prints the token to stdout.
 *
 * Usage:
 *   node .github/scripts/npm-registry-login.mjs
 *
 * Env:
 *   NPM_REGISTRY_USERNAME / NPM_REGISTRY_PASSWORD — required for a real login
 *   NPM_REGISTRY_URL — optional; default https://npm-registry.virtualspirit.me/
 */

import fs from "node:fs";

const REGISTRY = (
  process.env.NPM_REGISTRY_URL || "https://npm-registry.virtualspirit.me/"
).replace(/\/?$/, "/");
const IN_ACTIONS = Boolean(process.env.GITHUB_ENV);

function log(msg) {
  // stdout is reserved for the token outside Actions.
  (IN_ACTIONS ? console.log : console.error)(msg);
}

function fail(msg) {
  console.error(IN_ACTIONS ? `::error::${msg}` : msg);
  process.exit(1);
}

async function readJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function request(url, init) {
  try {
    return await fetch(url, {...init, signal: AbortSignal.timeout(20_000)});
  } catch (err) {
    fail(`Registry request to ${REGISTRY} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function badCredentials(status, reason) {
  fail(
    `Registry login failed (HTTP ${status}: ${reason}). Check NPM_REGISTRY_USERNAME / NPM_REGISTRY_PASSWORD — wrong password or the user does not exist on ${REGISTRY}.`,
  );
}

async function login(username, password) {
  const url = `${REGISTRY}-/user/org.couchdb.user:${encodeURIComponent(username)}`;
  const headers = {
    accept: "application/json",
    // Verdaccio treats Basic auth on this path as "log in existing user".
    authorization: `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`,
  };

  // 1. Verify credentials with GET first. If Basic auth is rejected, Verdaccio's
  //    PUT falls through to "add user" — on a registry with sign-up enabled a
  //    typo would create a junk account. GET never creates users.
  const check = await request(url, {method: "GET", headers});
  const checkData = await readJson(check);
  if (!check.ok || !checkData.ok) {
    badCredentials(check.status, checkData.error || checkData.message || "credentials rejected");
  }

  // 2. Same call as `npm login --auth-type=legacy` → {ok, token}.
  const res = await request(url, {
    method: "PUT",
    headers: {...headers, "content-type": "application/json"},
    body: JSON.stringify({name: username, password}),
  });
  const data = await readJson(res);
  if (res.ok && typeof data.token === "string" && data.token) {
    return data.token;
  }
  const reason = data.error || data.message || res.statusText || "no token in response";
  if ([401, 403, 409].includes(res.status)) {
    badCredentials(res.status, reason);
  }
  fail(`Registry login failed (HTTP ${res.status}: ${reason}).`);
}

async function whoami(token) {
  const res = await request(`${REGISTRY}-/whoami`, {
    headers: {authorization: `Bearer ${token}`, accept: "application/json"},
  });
  const data = await readJson(res);
  if (!res.ok || !data.username) {
    fail(`Registry token check failed (GET -/whoami → HTTP ${res.status}).`);
  }
  return data.username;
}

async function main() {
  const username = process.env.NPM_REGISTRY_USERNAME || "";
  const password = process.env.NPM_REGISTRY_PASSWORD || "";
  if (!username || !password) {
    const msg =
      "NPM_REGISTRY_USERNAME / NPM_REGISTRY_PASSWORD unset — skipping registry login (registry calls will be unauthenticated; a real publish will fail).";
    if (IN_ACTIONS) {
      console.log(`::warning::${msg}`);
      return;
    }
    fail(msg);
  }

  const token = await login(username, password);
  if (/[\r\n]/.test(token)) {
    fail("Registry returned a malformed token.");
  }
  if (IN_ACTIONS) {
    // Mask before anything else can print it.
    console.log(`::add-mask::${token}`);
  }

  const user = await whoami(token);

  if (IN_ACTIONS) {
    fs.appendFileSync(
      process.env.GITHUB_ENV,
      `NODE_AUTH_TOKEN=${token}\nNPM_REGISTRY_TOKEN=${token}\n`,
    );
    log(`Logged in to ${REGISTRY} as ${user}; exported NODE_AUTH_TOKEN / NPM_REGISTRY_TOKEN.`);
  } else {
    log(`Logged in to ${REGISTRY} as ${user}.`);
    process.stdout.write(`${token}\n`);
  }
}

await main();

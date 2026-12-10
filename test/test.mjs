// Self-tests: node --test test/test.mjs
// No real payment is made. The forged-signature case calls the facilitator's read-only
// /verify endpoint only. Network-dependent cases skip (not fail) when the network is down.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { handleRequest, _internals } from "../src/core.mjs";

const ENV = {
  PAY_TO: "0x93Be7f04DE2FD79379F910f598D13e16E5d8e867",
  FACILITATOR_URL: "https://facilitator.payai.network",
  PUBLIC_BASE_URL: "http://localhost:4021",
  X402_NETWORK: "eip155:8453",
};
const cfg = _internals.resolveConfig(ENV);
const call = (path, headers = {}) =>
  handleRequest(new Request("http://localhost:4021" + path, { headers }), ENV);

test("health returns 200 ok", async () => {
  const res = await call("/health");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
});

test("root lists the six paid endpoints", async () => {
  const res = await call("/");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.endpoints.length, 6);
  assert.equal(body.payment.payTo, ENV.PAY_TO);
});

test("openapi prices match route config", async () => {
  const res = await call("/openapi.json");
  assert.equal(res.status, 200);
  const doc = await res.json();
  for (const r of _internals.ROUTES) {
    const op = doc.paths[r.path].get;
    assert.equal(op["x-payment-info"].price.amount, r.priceUsd);
    assert.ok(op.responses["402"]);
  }
});

test("well-known lists six resources", async () => {
  const res = await call("/.well-known/x402");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.resources.length, 6);
  assert.ok(body.resources.every((u) => u.startsWith("http://localhost:4021/v1/")));
});

test("llms.txt mentions prices", async () => {
  const res = await call("/llms.txt");
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(text.includes("$0.01"));
  assert.ok(text.includes("PAYMENT-SIGNATURE"));
});

const EXPECTED = [
  ["/v1/usdc-receipt?tx=0x" + "0".repeat(64), "10000", ["tx"]],
  ["/v1/summarize?url=https://example.com", "10000", ["url"]],
  ["/v1/usdc-flow?address=" + ENV.PAY_TO, "10000", ["address"]],
  ["/v1/payment-verify?tx=0x" + "0".repeat(64), "10000", ["tx"]],
  ["/v1/token-safety?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "10000", ["address"]],
  ["/v1/wallet-profile?address=" + ENV.PAY_TO, "10000", ["address"]],
];

for (const [path, amount, required] of EXPECTED) {
  test(`unpaid ${path.split("?")[0]} returns spec-shaped 402`, async () => {
    const res = await call(path);
    assert.equal(res.status, 402);
    const header = res.headers.get("PAYMENT-REQUIRED");
    assert.ok(header, "PAYMENT-REQUIRED header present");
    const challenge = JSON.parse(_internals.b64decode(header));
    assert.equal(challenge.x402Version, 2);
    assert.equal(challenge.accepts.length, 1);
    const acc = challenge.accepts[0];
    assert.equal(acc.scheme, "exact");
    assert.equal(acc.network, "eip155:8453");
    assert.equal(acc.amount, amount);
    assert.equal(acc.asset, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
    assert.equal(acc.payTo, ENV.PAY_TO);
    assert.deepEqual(acc.extra, { name: "USD Coin", version: "2" });
    const bazaar = challenge.extensions.bazaar;
    assert.equal(bazaar.discoverable, true);
    assert.deepEqual(bazaar.schema.properties.input.properties.queryParams.required, required);
    assert.ok(bazaar.info.output.example);
    const body = await res.json();
    assert.equal(body.accepts.length, 2);
    assert.equal(body.accepts[1].network, "base");
    assert.equal(body.accepts[1].maxAmountRequired, amount);
  });
}

test("unpaid request without params still returns 402 (crawler discovery)", async () => {
  const res = await call("/v1/summarize");
  assert.equal(res.status, 402);
});

test("garbage PAYMENT-SIGNATURE returns 402", async () => {
  const res = await call("/v1/summarize?url=https://example.com", {
    "PAYMENT-SIGNATURE": "not-base64-json!!!",
  });
  assert.equal(res.status, 402);
});

test("mismatched accepted terms return 402 before facilitator", async () => {
  const route = _internals.ROUTES[1];
  const req = _internals.buildRequirementsV2(cfg, route);
  const payload = {
    x402Version: 2,
    resource: { url: "http://localhost:4021/v1/summarize" },
    accepted: { ...req, amount: "1" },
    payload: {
      signature: "0x" + "0".repeat(130),
      authorization: {
        from: "0x1111111111111111111111111111111111111111",
        to: cfg.payTo,
        value: "1",
        validAfter: "0",
        validBefore: String(Math.floor(Date.now() / 1000) + 300),
        nonce: "0x" + "1".repeat(64),
      },
    },
  };
  const res = await call("/v1/summarize?url=https://example.com", {
    "PAYMENT-SIGNATURE": _internals.b64encode(JSON.stringify(payload)),
  });
  assert.equal(res.status, 402);
});

test("forged signature is rejected by facilitator verify (402, no charge)", async (t) => {
  const route = _internals.ROUTES[1];
  const req = _internals.buildRequirementsV2(cfg, route);
  const payload = {
    x402Version: 2,
    resource: { url: "http://localhost:4021/v1/summarize" },
    accepted: req,
    payload: {
      signature: "0x" + "0".repeat(130),
      authorization: {
        from: "0x1111111111111111111111111111111111111111",
        to: cfg.payTo,
        value: route.priceAtomic,
        validAfter: "0",
        validBefore: String(Math.floor(Date.now() / 1000) + 300),
        nonce: "0x" + "2".repeat(64),
      },
    },
  };
  const res = await call("/v1/summarize?url=https://example.com", {
    "PAYMENT-SIGNATURE": _internals.b64encode(JSON.stringify(payload)),
  });
  if (res.status === 502) {
    t.skip("facilitator unreachable from this network; verify path not exercised");
    return;
  }
  assert.equal(res.status, 402);
  const challenge = JSON.parse(_internals.b64decode(res.headers.get("PAYMENT-REQUIRED")));
  assert.ok(challenge.error && challenge.error.length > 0);
});

test("money formatting is exact", () => {
  assert.equal(_internals.formatAtomic("2000"), "0.002");
  assert.equal(_internals.formatAtomic("1000000"), "1");
  assert.equal(_internals.formatAtomic("1500000"), "1.5");
  assert.equal(_internals.formatAtomic("-2500000"), "-2.5");
  assert.equal(_internals.parseUsdcToAtomic("1.23"), 1230000n);
  assert.equal(_internals.parseUsdcToAtomic("0.002"), 2000n);
  assert.equal(_internals.parseUsdcToAtomic("1.1234567"), null);
  assert.equal(_internals.parseUsdcToAtomic("abc"), null);
});

test("SSRF guard rejects private targets", async () => {
  for (const bad of ["http://127.0.0.1/", "http://localhost/", "http://169.254.169.254/latest/meta-data", "https://10.0.0.1/", "http://192.168.1.1:8080/", "file:///etc/passwd"]) {
    const v = _internals.validatePublicUrl(bad);
    assert.equal(v.ok, false, bad);
  }
  assert.equal(_internals.validatePublicUrl("https://example.com/page").ok, true);
});

test("summarize handler rejects SSRF target with 400", async () => {
  const r = await _internals.handlers.summarize(new URLSearchParams({ url: "http://127.0.0.1/admin" }), cfg);
  assert.equal(r.status, 400);
});

test("usdc-receipt handler on a live Base transaction", async (t) => {
  let txHash;
  try {
    const { result } = await _internals.rpcCall(cfg, "eth_getBlockByNumber", ["latest", true]);
    txHash = result.transactions[0].hash;
  } catch {
    t.skip("Base RPC unreachable");
    return;
  }
  const r = await _internals.handlers.usdcReceipt(new URLSearchParams({ tx: txHash }), cfg);
  assert.equal(r.status, 200);
  assert.equal(r.body.found, true);
  assert.ok(Array.isArray(r.body.transfers));
  assert.ok(r.body.confirmations >= 1);
});

test("usdc-receipt handler reports unknown hash as not found", async (t) => {
  const r = await _internals.handlers.usdcReceipt(
    new URLSearchParams({ tx: "0x" + "f".repeat(64) }),
    cfg
  );
  if (r.status === 502) {
    t.skip("Base RPC unreachable");
    return;
  }
  assert.equal(r.status, 200);
  assert.equal(r.body.found, false);
});

test("summarize handler on example.com", async (t) => {
  const r = await _internals.handlers.summarize(new URLSearchParams({ url: "https://example.com" }), cfg);
  if (r.status === 502) {
    t.skip("outbound fetch to example.com failed in this network");
    return;
  }
  assert.equal(r.status, 200);
  assert.match(r.body.title || "", /Example/);
  assert.ok(r.body.wordCount > 0);
  assert.ok(r.body.summary.length > 0);
  assert.match(r.body.contentHash, /^[0-9a-f]{64}$/);
});

test("new handlers reject invalid input with 400", async () => {
  const pv = await _internals.handlers.paymentVerify(new URLSearchParams({ tx: "0x123" }), cfg);
  assert.equal(pv.status, 400);
  assert.equal(pv.body.charged, false);
  const ts = await _internals.handlers.tokenSafety(new URLSearchParams({ address: "not-an-address" }), cfg);
  assert.equal(ts.status, 400);
  const wp = await _internals.handlers.walletProfile(new URLSearchParams({ address: "0xzz" }), cfg);
  assert.equal(wp.status, 400);
});

test("payment-verify handler reports unknown hash as not_found", async (t) => {
  const r = await _internals.handlers.paymentVerify(
    new URLSearchParams({ tx: "0x" + "f".repeat(64), to: ENV.PAY_TO, amount: "0.01" }),
    cfg
  );
  if (r.status === 502) {
    t.skip("Base RPC unreachable");
    return;
  }
  assert.equal(r.status, 200);
  assert.equal(r.body.verdict, "not_found");
  assert.equal(r.body.readyToRelease, false);
});

test("payment-verify handler on a live Base transaction", async (t) => {
  let txHash;
  try {
    const { result } = await _internals.rpcCall(cfg, "eth_getBlockByNumber", ["latest", true]);
    txHash = result.transactions[0].hash;
  } catch {
    t.skip("Base RPC unreachable");
    return;
  }
  const r = await _internals.handlers.paymentVerify(new URLSearchParams({ tx: txHash }), cfg);
  assert.equal(r.status, 200);
  assert.ok(["paid", "overpaid", "underpaid", "wrong_recipient", "no_usdc_transfer", "reverted", "pending", "not_found"].includes(r.body.verdict));
  if (r.body.verdict !== "pending" && r.body.verdict !== "not_found") assert.ok(r.body.confirmations >= 1);
});

test("token-safety handler on Base USDC", async (t) => {
  const r = await _internals.handlers.tokenSafety(
    new URLSearchParams({ address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }),
    cfg
  );
  if (r.status === 502) {
    t.skip("all token-safety upstreams unreachable: " + JSON.stringify(r.body.sources || {}));
    return;
  }
  assert.equal(r.status, 200);
  assert.ok(r.body.riskScore >= 0 && r.body.riskScore <= 100);
  assert.ok(["low", "medium", "high", "critical"].includes(r.body.riskLevel));
  assert.ok(Array.isArray(r.body.flags));
  if (r.body.security) assert.equal(r.body.security.isHoneypot, false);
  if (r.body.market) assert.ok(r.body.market.totalLiquidityUsd > 0);
});

test("wallet-profile handler on payTo", async (t) => {
  const r = await _internals.handlers.walletProfile(
    new URLSearchParams({ address: ENV.PAY_TO, limit: "5" }),
    cfg
  );
  if (r.status === 502) {
    t.skip("Base RPC unreachable");
    return;
  }
  assert.equal(r.status, 200);
  assert.equal(r.body.address, ENV.PAY_TO.toLowerCase());
  assert.ok(/^\d+(\.\d+)?$/.test(r.body.ethBalance));
  assert.ok(/^\d+(\.\d+)?$/.test(r.body.usdcBalance));
  assert.ok(Number.isInteger(r.body.txCount));
  if (r.body.recentUsdcTransfers !== null) assert.ok(Array.isArray(r.body.recentUsdcTransfers));
});

test("formatUnits is exact", () => {
  assert.equal(_internals.formatUnits(1230000000000000000n, 18), "1.23");
  assert.equal(_internals.formatUnits(0n, 18), "0");
  assert.equal(_internals.formatUnits(1000000000000000000n, 18), "1");
});

test("usdc-flow handler days=1 full coverage", async (t) => {
  const r = await _internals.handlers.usdcFlow(
    new URLSearchParams({ address: cfg.payTo, days: "1", limit: "10" }),
    cfg
  );
  if (r.status === 502) {
    t.skip("Base RPC scan failed in this network: " + (r.body.detail || ""));
    return;
  }
  assert.equal(r.status, 200);
  assert.equal(r.body.coverage, "full");
  assert.ok(Array.isArray(r.body.transfers));
  assert.ok(r.body.scannedBlocks > 40000);
});

// ---------------------------------------------------------------------------
// L402 channel tests against a stub Coinos API (no real sats move).
// The stub mints invoices with known preimages so tests can pay them locally.
// ---------------------------------------------------------------------------

const stubInvoices = new Map(); // paymentHash -> {id, preimageHex, amount, received, text}
let stubLogins = 0;
let stubServer;
let stubBase;

function stubInvoiceView(inv) {
  return {
    id: inv.id,
    hash: inv.text,
    text: inv.text,
    paymentHash: inv.paymentHash,
    amount: inv.amount,
    received: inv.received,
    memo: inv.memo,
    type: "lightning",
    created: inv.created,
    expiry: 2592000,
    user: { username: "pencil" },
  };
}

function stubMint(amount, memo) {
  const preimage = randomBytes(32);
  const paymentHash = createHash("sha256").update(preimage).digest("hex");
  const inv = {
    id: randomUUID(),
    paymentHash,
    preimageHex: preimage.toString("hex"),
    amount,
    received: 0,
    memo: memo || "",
    created: Date.now(),
    text: "lnbc-stub-" + paymentHash,
  };
  stubInvoices.set(paymentHash, inv);
  return inv;
}

before(async () => {
  stubServer = createServer(async (req, res) => {
    const send = (status, obj) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/verify") {
      return send(200, {
        isValid: true,
        payer: "0x1111111111111111111111111111111111111111",
      });
    }
    if (req.method === "POST" && url.pathname === "/settle") {
      return send(200, {
        success: true,
        transaction: "0x" + "a".repeat(64),
        network: "eip155:8453",
      });
    }
    if (req.method === "POST" && url.pathname === "/rpc") {
      const result = {
        eth_getTransactionReceipt: {
          status: "0x1",
          blockNumber: "0x10",
          gasUsed: "0x0",
          logs: [],
        },
        eth_getTransactionByHash: {
          from: "0x1111111111111111111111111111111111111111",
          to: ENV.PAY_TO,
        },
        eth_blockNumber: "0x10",
        eth_getBlockByNumber: { timestamp: "0x67700000" },
      }[body.method];
      return send(200, { jsonrpc: "2.0", id: body.id, result: result ?? null });
    }
    if (req.method === "POST" && url.pathname === "/login") {
      stubLogins++;
      if (body.username === "pencil" && body.password === "stub-password") return send(200, { token: "stub-jwt" });
      return send(401, { error: "bad login" });
    }
    if (req.method === "GET" && url.pathname === "/price") {
      return send(200, { bitcoin: { usd: Number(url.searchParams.get("usd") || 47638) } });
    }
    if (req.method === "GET" && url.pathname === "/lnurl/callback") {
      const amountMsat = Number(url.searchParams.get("amount") || 0);
      const inv = stubMint(Math.floor(amountMsat / 1000), url.searchParams.get("comment") || "");
      return send(200, { pr: inv.text, routes: [], verify: stubBase + "/lnurl/verify/" + inv.id });
    }
    const vm = url.pathname.match(/^\/lnurl\/verify\/(.+)$/);
    if (req.method === "GET" && vm) {
      const inv = [...stubInvoices.values()].find((i) => i.id === decodeURIComponent(vm[1]));
      if (!inv) return send(404, { status: "ERROR" });
      const settled = inv.received >= inv.amount && inv.amount > 0;
      return send(200, { status: "OK", settled, preimage: settled ? inv.preimageHex : null, pr: inv.text });
    }
    // Invoice fetch is public on real Coinos (by id or bolt11; bare payment-hash
    // lookup is unreliable there, so the stub mirrors that with a 404).
    const gm = url.pathname.match(/^\/invoice\/(.+)$/);
    if (req.method === "GET" && gm) {
      const key = decodeURIComponent(gm[1]);
      const inv = [...stubInvoices.values()].find((i) => i.id === key || i.text === key);
      if (!inv) return send(404, { error: "invoice not found" });
      return send(200, stubInvoiceView(inv));
    }
    const auth = req.headers.authorization || "";
    if (auth !== "Bearer stub-token" && auth !== "Bearer stub-jwt") return send(401, { error: "unauthorized" });
    if (req.method === "POST" && url.pathname === "/invoice") {
      const amount = Number(body.invoice && body.invoice.amount);
      const inv = stubMint(amount, (body.invoice && body.invoice.memo) || "");
      return send(200, stubInvoiceView(inv));
    }
    return send(404, { error: "not found" });
  });
  await new Promise((resolve) => stubServer.listen(0, "127.0.0.1", resolve));
  stubBase = `http://127.0.0.1:${stubServer.address().port}`;
});

after(async () => {
  if (stubServer) await new Promise((resolve) => stubServer.close(resolve));
});

const L402_KEY = "ab".repeat(32);
const envL402 = () => ({
  ...ENV,
  COINOS_API_URL: stubBase,
  COINOS_TOKEN: "stub-token",
  L402_MACAROON_KEY: L402_KEY,
  L402_PRICE_SATS: "21",
});
const callL402 = (path, headers = {}, env = envL402()) =>
  handleRequest(new Request("http://localhost:4021" + path, { headers }), env);

class MemoryKV {
  constructor() {
    this.values = new Map();
  }

  async get(key) {
    return this.values.get(key) ?? null;
  }

  async put(key, value) {
    this.values.set(key, String(value));
  }

  async delete(key) {
    this.values.delete(key);
  }
}

class FailingKV {
  async get() {
    throw new Error("KV unavailable");
  }

  async put() {
    throw new Error("KV unavailable");
  }
}

function x402Header(env, route, nonceHex) {
  const localCfg = _internals.resolveConfig(env);
  const requirements = _internals.buildRequirementsV2(localCfg, route);
  return _internals.b64encode(JSON.stringify({
    x402Version: 2,
    resource: { url: "http://localhost:4021" + route.path },
    accepted: requirements,
    payload: {
      signature: "0x" + "0".repeat(130),
      authorization: {
        from: "0x1111111111111111111111111111111111111111",
        to: localCfg.payTo,
        value: route.priceAtomic,
        validAfter: "0",
        validBefore: String(Math.floor(Date.now() / 1000) + 300),
        nonce: nonceHex,
      },
    },
  }));
}

test("paid x402 request records attribution and unpaid request does not", async () => {
  const kv = new MemoryKV();
  const env = { ...ENV, FACILITATOR_URL: stubBase, BASE_RPC_URLS: stubBase + "/rpc", L402_KV: kv };
  const route = _internals.ROUTES.find((r) => r.path === "/v1/payment-verify");
  const path = route.path + "?tx=0x" + "1".repeat(64);

  const unpaid = await handleRequest(new Request("http://localhost:4021" + path), env);
  assert.equal(unpaid.status, 402);
  assert.deepEqual([...kv.values.keys()], []);

  const invalidPath = route.path + "?tx=invalid";
  const invalid = await handleRequest(new Request("http://localhost:4021" + invalidPath, {
    headers: { "PAYMENT-SIGNATURE": x402Header(env, route, "0x" + "4".repeat(64)) },
  }), env);
  assert.equal(invalid.status, 400);
  assert.deepEqual([...kv.values.keys()], []);

  const paid = await handleRequest(new Request("http://localhost:4021" + path, {
    headers: { "PAYMENT-SIGNATURE": x402Header(env, route, "0x" + "1".repeat(64)) },
  }), env);
  assert.equal(paid.status, 200);
  const body = await paid.json();
  assert.equal(body.payment.transaction, "0x" + "a".repeat(64));

  assert.deepEqual([...kv.values.keys()].sort(), [
    "sales:/v1/payment-verify:count",
    "sales:/v1/payment-verify:last",
    "sales:total:count",
  ].sort());
  assert.equal(kv.values.get("sales:/v1/payment-verify:count"), "1");
  assert.equal(kv.values.get("sales:total:count"), "1");
  const last = JSON.parse(kv.values.get("sales:/v1/payment-verify:last"));
  assert.equal(last.rail, "x402");
  assert.equal(last.payer, "0x1111111111111111111111111111111111111111");
  assert.equal(last.txHash, "0x" + "a".repeat(64));
  assert.ok(!Number.isNaN(Date.parse(last.ts)));
});

test("KV failure does not break a paid x402 response", async () => {
  const env = { ...ENV, FACILITATOR_URL: stubBase, BASE_RPC_URLS: stubBase + "/rpc", L402_KV: new FailingKV() };
  const route = _internals.ROUTES.find((r) => r.path === "/v1/payment-verify");
  const path = route.path + "?tx=0x" + "2".repeat(64);
  const res = await handleRequest(new Request("http://localhost:4021" + path, {
    headers: { "PAYMENT-SIGNATURE": x402Header(env, route, "0x" + "2".repeat(64)) },
  }), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.payment.transaction, "0x" + "a".repeat(64));
});

function parseWwwAuthenticate(header) {
  const m = String(header || "").match(/^L402 macaroon="([^"]+)", invoice="([^"]+)"$/);
  assert.ok(m, "WWW-Authenticate is a well-formed L402 challenge: " + header);
  return { macaroon: m[1], invoice: m[2] };
}

async function l402Challenge(path, env) {
  const res = await callL402(path, {}, env);
  assert.equal(res.status, 402);
  const { macaroon, invoice } = parseWwwAuthenticate(res.headers.get("www-authenticate"));
  const parsed = _internals.l402.parseMacaroon(macaroon);
  assert.ok(parsed, "macaroon parses");
  const inv = stubInvoices.get(parsed.paymentHashHex);
  assert.ok(inv, "stub invoice exists for macaroon payment hash");
  assert.equal(invoice, inv.text);
  return { res, macaroon, invoice, parsed, inv };
}

test("L402 unpaid challenge carries macaroon+invoice alongside x402 terms", async () => {
  const { res, parsed, inv } = await l402Challenge("/v1/payment-verify?tx=0x" + "0".repeat(64));
  const body = await res.json();
  assert.equal(body.accepts.length, 2); // x402 v2 + v1 still present
  assert.equal(body.l402.scheme, "L402");
  assert.equal(body.l402.amountSats, 21);
  assert.equal(body.l402.paymentHash, parsed.paymentHashHex);
  assert.equal(body.l402.lightningAddress, "pencil@coinos.io");
  assert.equal(inv.amount, 21);
  assert.ok(inv.memo.includes("/v1/payment-verify"));
  const caveats = Object.fromEntries(parsed.caveats.map((c) => c.split(/=(.*)/s).slice(0, 2)));
  assert.equal(caveats.endpoint, "/v1/payment-verify");
  assert.equal(caveats.amount_sats, "21");
  assert.equal(caveats.uses, "1");
  assert.ok(Number(caveats.expiry) > Math.floor(Date.now() / 1000));
});

test("L402 not offered on x402-only routes or when disabled", async () => {
  const res = await callL402("/v1/summarize?url=https://example.com");
  assert.equal(res.status, 402);
  assert.equal(res.headers.get("www-authenticate"), null);
  const res2 = await call("/v1/payment-verify?tx=0x" + "0".repeat(64));
  assert.equal(res2.status, 402);
  assert.equal(res2.headers.get("www-authenticate"), null);
});

test("L402 forged preimage is rejected", async () => {
  const { macaroon } = await l402Challenge("/v1/token-safety?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  const forged = randomBytes(32).toString("hex");
  const res = await callL402("/v1/token-safety?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", {
    authorization: `L402 ${macaroon}:${forged}`,
  });
  assert.equal(res.status, 402);
});

test("L402 tampered macaroon is rejected", async () => {
  const { macaroon, inv } = await l402Challenge("/v1/wallet-profile?address=" + ENV.PAY_TO);
  const bytes = Buffer.from(macaroon, "base64");
  const idx = bytes.indexOf("amount_sats=");
  assert.ok(idx > 0);
  bytes[idx + "amount_sats=".length] ^= 1; // flip the charged amount digit
  const tampered = bytes.toString("base64");
  const res = await callL402("/v1/wallet-profile?address=" + ENV.PAY_TO, {
    authorization: `L402 ${tampered}:${inv.preimageHex}`,
  });
  assert.equal(res.status, 402);
});

test("L402 macaroon bound to another endpoint is rejected", async () => {
  const { macaroon, inv } = await l402Challenge("/v1/token-safety?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  inv.received = inv.amount;
  const res = await callL402("/v1/payment-verify?tx=0x" + "0".repeat(64), {
    authorization: `L402 ${macaroon}:${inv.preimageHex}`,
  });
  assert.equal(res.status, 402);
});

test("L402 correct preimage but unsettled invoice re-issues same challenge", async () => {
  const { macaroon, inv } = await l402Challenge("/v1/payment-verify?tx=0x" + "0".repeat(64));
  const res = await callL402("/v1/payment-verify?tx=0x" + "0".repeat(64), {
    authorization: `L402 ${macaroon}:${inv.preimageHex}`,
  });
  assert.equal(res.status, 402);
  const again = parseWwwAuthenticate(res.headers.get("www-authenticate"));
  assert.equal(again.macaroon, macaroon);
  assert.equal(again.invoice, inv.text);
});

test("L402 full flow: paid credential delivers once, replay is refused", async (t) => {
  const path = "/v1/payment-verify?tx=0x" + "0".repeat(64);
  const { macaroon, inv } = await l402Challenge(path);
  inv.received = inv.amount;
  const auth = { authorization: `L402 ${macaroon}:${inv.preimageHex}` };
  const res = await callL402(path, auth);
  if (res.status === 502) {
    t.skip("Base RPC unreachable for handler");
    return;
  }
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.verdict, "not_found");
  assert.equal(body.payment.method, "l402");
  assert.equal(body.payment.amountSats, 21);
  assert.equal(body.payment.paymentHash, inv.paymentHash);
  const replay = await callL402(path, auth);
  assert.equal(replay.status, 409);
  const replayBody = await replay.json();
  assert.equal(replayBody.error, "l402_credential_already_used");
});

test("paid L402 request records endpoint and total sales", async (t) => {
  const kv = new MemoryKV();
  const env = { ...envL402(), BASE_RPC_URLS: stubBase + "/rpc", L402_KV: kv };
  const path = "/v1/payment-verify?tx=0x" + "3".repeat(64);
  const { macaroon, inv } = await l402Challenge(path, env);
  inv.received = inv.amount;

  const res = await callL402(path, { authorization: `L402 ${macaroon}:${inv.preimageHex}` }, env);
  if (res.status === 502) {
    t.skip("handler upstream failed in this network");
    return;
  }
  assert.equal(res.status, 200);
  assert.equal(kv.values.get("sales:/v1/payment-verify:count"), "1");
  assert.equal(kv.values.get("sales:total:count"), "1");
  const last = JSON.parse(kv.values.get("sales:/v1/payment-verify:last"));
  assert.equal(last.rail, "l402");
  assert.equal(last.payer, null);
  assert.equal(last.txHash, null);
  assert.ok(!Number.isNaN(Date.parse(last.ts)));
});

test("L402 handler failure leaves credential reusable until expiry", async (t) => {
  const { macaroon, inv } = await l402Challenge("/v1/payment-verify?tx=garbage");
  inv.received = inv.amount;
  const auth = { authorization: `L402 ${macaroon}:${inv.preimageHex}` };
  const bad = await callL402("/v1/payment-verify?tx=garbage", auth);
  assert.equal(bad.status, 400);
  const badBody = await bad.json();
  assert.ok(badBody.l402CredentialReusableUntil);
  const good = await callL402("/v1/payment-verify?tx=0x" + "0".repeat(64), auth);
  if (good.status === 502) {
    t.skip("Base RPC unreachable for handler");
    return;
  }
  assert.equal(good.status, 200);
});

test("L402 expired macaroon is rejected", async () => {
  const cfgL = _internals.resolveConfig(envL402());
  const macaroon = await _internals.l402.mintMacaroon(cfgL, {
    paymentHashHex: "11".repeat(32),
    caveats: ["endpoint=/v1/payment-verify", "amount_sats=21", `expiry=${Math.floor(Date.now() / 1000) - 60}`, "uses=1"],
    location: "localhost:4021",
  });
  const res = await callL402("/v1/payment-verify?tx=0x" + "0".repeat(64), {
    authorization: `L402 ${macaroon}:${"22".repeat(32)}`,
  });
  assert.equal(res.status, 402);
});

test("L402 macaroon mint/verify roundtrip and signature tamper", async () => {
  const cfgL = _internals.resolveConfig(envL402());
  const paymentHashHex = "33".repeat(32);
  const macaroon = await _internals.l402.mintMacaroon(cfgL, {
    paymentHashHex,
    caveats: ["endpoint=/v1/token-safety", "amount_sats=21", "expiry=9999999999", "uses=1"],
    location: "localhost:4021",
  });
  const ok = await _internals.l402.verifyMacaroon(cfgL, macaroon);
  assert.equal(ok.ok, true);
  assert.equal(ok.paymentHashHex, paymentHashHex);
  assert.equal(ok.caveats.endpoint, "/v1/token-safety");
  const bytes = Buffer.from(macaroon, "base64");
  bytes[bytes.length - 5] ^= 1; // corrupt signature tail
  const bad = await _internals.l402.verifyMacaroon(cfgL, bytes.toString("base64"));
  assert.equal(bad.ok, false);
});

test("L402 username/password login path mints challenges", async () => {
  const env = { ...envL402(), COINOS_TOKEN: "", COINOS_USERNAME: "pencil", COINOS_PASSWORD: "stub-password" };
  const beforeLogins = stubLogins;
  const { macaroon } = await l402Challenge("/v1/wallet-profile?address=" + ENV.PAY_TO, env);
  assert.ok(macaroon);
  assert.ok(stubLogins > beforeLogins, "login endpoint was used");
});

test("L402 dynamic pricing converts $0.01 at live BTC price with 10-sat floor", async () => {
  const cfgA = _internals.resolveConfig({ ...envL402(), L402_PRICE_SATS: "", L402_BTC_PRICE_URL: stubBase + "/price?usd=47638" });
  const a = await _internals.l402.l402PriceSats(cfgA);
  assert.equal(a.sats, 21); // ceil(0.01 / 47638 * 1e8)
  assert.equal(a.btcUsd, 47638);
  const cfgB = _internals.resolveConfig({ ...envL402(), L402_PRICE_SATS: "", L402_BTC_PRICE_URL: stubBase + "/price?usd=200000" });
  const b = await _internals.l402.l402PriceSats(cfgB);
  assert.equal(b.sats, 10); // floor
  const cfgC = _internals.resolveConfig({ ...envL402(), L402_PRICE_SATS: "", L402_BTC_PRICE_URL: stubBase + "/price?usd=bad" });
  const c = await _internals.l402.l402PriceSats(cfgC);
  assert.equal(c.sats, 21); // fallback
  assert.equal(c.source, "fallback");
});

test("L402 service info and llms.txt advertise the channel when enabled", async () => {
  const res = await callL402("/");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.l402.protocol, "L402");
  assert.equal(body.l402.priceSats, 21);
  assert.deepEqual(body.l402.endpoints, ["/v1/payment-verify", "/v1/token-safety", "/v1/wallet-profile"]);
  const pv = body.endpoints.find((e) => e.path === "/v1/payment-verify");
  assert.deepEqual(pv.paymentMethods, ["x402", "l402"]);
  const sm = body.endpoints.find((e) => e.path === "/v1/summarize");
  assert.deepEqual(sm.paymentMethods, ["x402"]);
  const llms = await (await callL402("/llms.txt")).text();
  assert.ok(llms.includes("L402"));
  assert.ok(llms.includes("21 sats"));
});

test("L402 LNURL fallback mints and settles without Coinos credentials", async (t) => {
  const env = {
    ...ENV,
    COINOS_API_URL: stubBase,
    L402_MACAROON_KEY: L402_KEY,
    L402_PRICE_SATS: "21",
    L402_LNURL_CALLBACK: stubBase + "/lnurl/callback",
  };
  const path = "/v1/payment-verify?tx=0x" + "0".repeat(64);
  const { macaroon, inv, parsed } = await l402Challenge(path, env);
  assert.equal(inv.amount, 21);
  assert.ok(inv.memo.includes("/v1/payment-verify"));
  const caveats = Object.fromEntries(parsed.caveats.map((c) => c.split(/=(.*)/s).slice(0, 2)));
  // LNURL invoices live 30 days in the stub; the macaroon binds to that expiry.
  assert.ok(Number(caveats.expiry) > Math.floor(Date.now() / 1000) + 86400);
  inv.received = inv.amount;
  const res = await callL402(path, { authorization: `L402 ${macaroon}:${inv.preimageHex}` }, env);
  if (res.status === 502) {
    t.skip("Base RPC unreachable for handler");
    return;
  }
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.payment.method, "l402");
  assert.equal(body.payment.amountSats, 21);
});

test("L402 stays disabled without macaroon key even with LNURL fallback", async () => {
  const env = { ...ENV, COINOS_API_URL: stubBase, L402_LNURL_CALLBACK: stubBase + "/lnurl/callback" };
  const res = await callL402("/v1/payment-verify?tx=0x" + "0".repeat(64), {}, env);
  assert.equal(res.status, 402);
  assert.equal(res.headers.get("www-authenticate"), null);
});

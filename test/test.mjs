// Self-tests: node --test test/test.mjs
// No real payment is made. The forged-signature case calls the facilitator's read-only
// /verify endpoint only. Network-dependent cases skip (not fail) when the network is down.
import { test } from "node:test";
import assert from "node:assert/strict";
import { handleRequest, _internals } from "../src/core.mjs";

const ENV = {
  PAY_TO: "0xfb6375c9b6fc6f94d9b33607dd91d1e594c0243b",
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

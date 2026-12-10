// x402-seller core: pay-per-call seller with two payment channels.
// 1) x402 v2 (with v1 compatibility) for Base USDC via a facilitator (PayAI by default);
//    the server never holds a private key, funds land directly at PAY_TO.
// 2) L402 (Lightning Labs bLIP-0026) for Bitcoin Lightning via the Coinos custodial API:
//    402 challenge carries a macaroon + BOLT11 invoice, the buyer pays and retries with
//    Authorization: L402 <macaroon>:<preimage>. Enabled only when Coinos credentials and
//    L402_MACAROON_KEY are configured; otherwise the service is x402-only.
// Zero dependencies. Runs on Node 22 and Cloudflare Workers (Web-standard fetch/Request/Response).

const SERVICE = {
  name: "x402-seller",
  version: "1.2.0",
  description:
    "Pay-per-call data services for AI agents: transaction receipt verification, " +
    "payment verdicts, token safety checks, wallet profiles, web page summarization, and address " +
    "USDC flow reports. Paid per call in USDC on Base via x402, or in sats over Bitcoin Lightning " +
    "via L402 on the data-verification endpoints; no account, no API key. " +
    "Failed calls (4xx/5xx from this service) are not charged.",
};

const DEFAULT_PAY_TO = "0x93Be7f04DE2FD79379F910f598D13e16E5d8e867";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const MAX_TIMEOUT_SECONDS = 300;
const FACILITATOR_TIMEOUT_MS = 20000;
const RPC_TIMEOUT_MS = 10000;
const FLOW_DEADLINE_MS = 75000;
const FLOW_CHUNK_BLOCKS = 10000;
const FLOW_CACHE_MS = 5 * 60 * 1000;
const NONCE_TTL_MS = 10 * 60 * 1000;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX_REQUESTS = 120; // per IP per minute, 402 probes included
const RATE_MAX_PAID_EXECUTIONS = 30; // per IP per minute, actual handler runs

const NETWORKS = {
  "eip155:8453": {
    caip2: "eip155:8453",
    v1Name: "base",
    chainId: 8453,
    chainName: "base",
    usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    usdcName: "USD Coin",
    explorer: "https://basescan.org",
    defaultFacilitator: "https://facilitator.payai.network",
    defaultRpcs: [
      "https://mainnet.base.org",
      "https://base-rpc.publicnode.com",
      "https://base.drpc.org",
      "https://1rpc.io/base",
    ],
    // eth_getLogs needs a wide block range; most free RPCs cap it at 50-1000 blocks.
    // PublicNode was verified (2026-12-03) to serve 10k-block ranges in batches of 20.
    defaultLogRpcs: ["https://base-rpc.publicnode.com"],
  },
  "eip155:84532": {
    caip2: "eip155:84532",
    v1Name: "base-sepolia",
    chainId: 84532,
    chainName: "base-sepolia",
    usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    usdcName: "USDC",
    explorer: "https://sepolia.basescan.org",
    defaultFacilitator: "https://x402.org/facilitator",
    defaultRpcs: [
      "https://sepolia.base.org",
      "https://base-sepolia-rpc.publicnode.com",
      "https://base-sepolia.drpc.org",
    ],
    defaultLogRpcs: ["https://base-sepolia-rpc.publicnode.com"],
  },
};

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function resolveConfig(env = {}) {
  const net = NETWORKS[env.X402_NETWORK] || NETWORKS["eip155:8453"];
  const payTo = /^0x[0-9a-fA-F]{40}$/.test(env.PAY_TO || "") ? env.PAY_TO : DEFAULT_PAY_TO;
  const facilitator = (env.FACILITATOR_URL || net.defaultFacilitator).replace(/\/+$/, "");
  const rpcs = env.BASE_RPC_URLS
    ? env.BASE_RPC_URLS.split(",").map((s) => s.trim()).filter(Boolean)
    : net.defaultRpcs;
  const logRpcs = env.BASE_LOG_RPC_URLS
    ? env.BASE_LOG_RPC_URLS.split(",").map((s) => s.trim()).filter(Boolean)
    : net.defaultLogRpcs;
  const publicBaseUrl = env.PUBLIC_BASE_URL ? env.PUBLIC_BASE_URL.replace(/\/+$/, "") : null;
  // L402 (Lightning) channel: enabled only with a macaroon root key AND Coinos auth
  // (a read-only COINOS_TOKEN is preferred; username/password login is the fallback).
  const l402KeyHex = String(env.L402_MACAROON_KEY || "").trim();
  const coinosToken = String(env.COINOS_TOKEN || "").trim();
  const coinosPassword = String(env.COINOS_PASSWORD || "");
  // Invoice minting prefers the authenticated Coinos API (expiry control, ownership
  // proof). Without credentials it falls back to LNURL-pay minting against our own
  // lightning address + public invoice fetch (both verified live 2026-12-08).
  const lnurlFallback = env.L402_LNURL_FALLBACK !== "0";
  const l402Enabled =
    /^[0-9a-fA-F]{64,}$/.test(l402KeyHex) &&
    l402KeyHex.length % 2 === 0 &&
    Boolean(coinosToken || coinosPassword || lnurlFallback);
  const posInt = (v) => {
    const n = Number.parseInt(v, 10);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  };
  const l402 = {
    enabled: l402Enabled,
    apiUrl: String(env.COINOS_API_URL || "https://coinos.io/api").replace(/\/+$/, ""),
    token: coinosToken || null,
    username: String(env.COINOS_USERNAME || "pencil").trim() || "pencil",
    password: coinosPassword || null,
    macaroonKeyHex: l402Enabled ? l402KeyHex.toLowerCase() : null,
    priceSatsOverride: posInt(env.L402_PRICE_SATS),
    // Fallback when the BTC price feed is unreachable: 21 sats ~= $0.01 at BTC $47,638 (2026-12-07).
    fallbackSats: posInt(env.L402_FALLBACK_SATS) || 21,
    btcPriceUrl:
      env.L402_BTC_PRICE_URL || "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd",
    lightningAddress: String(env.L402_LIGHTNING_ADDRESS || "pencil@coinos.io").trim(),
    invoiceExpirySec: 3600,
    minSats: 10,
    lnurlFallback,
    // Optional preset LNURL-pay callback (skips well-known resolution); mainly for tests.
    lnurlCallback: String(env.L402_LNURL_CALLBACK || "").trim() || null,
    hasApiAuth: Boolean(coinosToken || coinosPassword),
  };
  return { ...net, payTo, facilitator, rpcs, logRpcs, publicBaseUrl, l402, l402Kv: env.L402_KV || null };
}

function baseUrlFor(request, cfg) {
  if (cfg.publicBaseUrl) return cfg.publicBaseUrl;
  return new URL(request.url).origin;
}

// ---------------------------------------------------------------------------
// Small helpers (money is BigInt/string only, never float)
// ---------------------------------------------------------------------------

function formatAtomic(atomic) {
  const v = BigInt(atomic);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = abs / 1000000n;
  const frac = (abs % 1000000n).toString().padStart(6, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + whole.toString() + (frac ? "." + frac : "");
}

// Parse a USDC decimal string like "1.23" to atomic BigInt. Returns null when invalid.
function parseUsdcToAtomic(str) {
  if (typeof str !== "string") return null;
  const m = str.trim().match(/^(\d+)(?:\.(\d{1,6}))?$/);
  if (!m) return null;
  const frac = (m[2] || "").padEnd(6, "0");
  return BigInt(m[1]) * 1000000n + BigInt(frac || "0");
}

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64decode(str) {
  const bin = atob(str.replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function isAddress(s) {
  return typeof s === "string" && /^0x[0-9a-fA-F]{40}$/.test(s);
}

function topicToAddress(topic) {
  return "0x" + topic.slice(-40).toLowerCase();
}

function padAddressTopic(address) {
  return "0x" + "0".repeat(24) + address.slice(2).toLowerCase();
}

function hexToNumber(hex) {
  return parseInt(hex, 16);
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  let failed = null;
  async function worker() {
    while (next < items.length && !failed) {
      const i = next++;
      try {
        results[i] = await fn(items[i], i);
      } catch (e) {
        failed = e;
        return;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed) throw failed;
  return results;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Base JSON-RPC with endpoint rotation
// ---------------------------------------------------------------------------

async function rpcCall(cfg, method, params, timeoutMs = RPC_TIMEOUT_MS) {
  const rpcs = cfg.rpcs;
  const start = Math.floor(Math.random() * rpcs.length);
  let lastErr = null;
  for (let i = 0; i < rpcs.length; i++) {
    const rpc = rpcs[(start + i) % rpcs.length];
    try {
      const res = await fetchWithTimeout(
        rpc,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        },
        timeoutMs
      );
      if (!res.ok) throw new Error(`RPC HTTP ${res.status} from ${rpc}`);
      const json = await res.json();
      if (json.error) throw new Error(`RPC error from ${rpc}: ${json.error.message || JSON.stringify(json.error)}`);
      return { result: json.result, rpc };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("all RPC endpoints failed");
}

async function getBlockTimestamp(cfg, blockHex) {
  const { result } = await rpcCall(cfg, "eth_getBlockByNumber", [blockHex, false]);
  if (!result || !result.timestamp) return null;
  return new Date(hexToNumber(result.timestamp) * 1000).toISOString();
}

function decodeTransferLog(log) {
  return {
    from: topicToAddress(log.topics[1]),
    to: topicToAddress(log.topics[2]),
    amountAtomic: BigInt(log.data).toString(),
    amountUsdc: formatAtomic(log.data),
    logIndex: hexToNumber(log.logIndex),
    txHash: log.transactionHash,
    blockNumber: hexToNumber(log.blockNumber),
  };
}

// ---------------------------------------------------------------------------
// Handler 1: USDC receipt verification
// ---------------------------------------------------------------------------

async function usdcReceipt(params, cfg) {
  const tx = params.get("tx") || "";
  if (!/^0x[0-9a-fA-F]{64}$/.test(tx)) {
    return { status: 400, body: { error: "tx must be a 0x-prefixed 64-hex transaction hash", charged: false } };
  }
  const expectedToRaw = params.get("to");
  const expectedTo = expectedToRaw ? expectedToRaw.toLowerCase() : null;
  if (expectedToRaw && !isAddress(expectedToRaw)) {
    return { status: 400, body: { error: "to must be a valid EVM address", charged: false } };
  }
  const amountRaw = params.get("amount");
  const expectedAmount = amountRaw ? parseUsdcToAtomic(amountRaw) : null;
  if (amountRaw && expectedAmount === null) {
    return { status: 400, body: { error: "amount must be a USDC decimal like 1.23 (max 6 decimals)", charged: false } };
  }
  const minConfRaw = params.get("minConfirmations");
  const minConfirmations = minConfRaw === null ? null : Number(minConfRaw);
  if (minConfRaw !== null && (!Number.isInteger(minConfirmations) || minConfirmations < 0)) {
    return { status: 400, body: { error: "minConfirmations must be a non-negative integer", charged: false } };
  }

  let receiptRes, txRes, latestRes;
  try {
    [receiptRes, txRes, latestRes] = await Promise.all([
      rpcCall(cfg, "eth_getTransactionReceipt", [tx]),
      rpcCall(cfg, "eth_getTransactionByHash", [tx]),
      rpcCall(cfg, "eth_blockNumber", []),
    ]);
  } catch (e) {
    return { status: 502, body: { error: "base_rpc_unavailable", detail: String(e.message || e), charged: false } };
  }

  const checkedAt = new Date().toISOString();
  const source = {
    rpc: receiptRes.rpc,
    chain: cfg.chainName,
    chainId: cfg.chainId,
    explorer: `${cfg.explorer}/tx/${tx}`,
  };
  const hasExpectations = Boolean(expectedTo || expectedAmount !== null || minConfirmations !== null);

  if (!receiptRes.result) {
    return {
      status: 200,
      body: {
        found: false,
        status: "pending_or_unknown",
        txHash: tx,
        txKnown: Boolean(txRes.result),
        note: txRes.result
          ? "Transaction is known but has no receipt yet (still pending)."
          : "No such transaction on this chain (wrong hash, wrong chain, or not yet propagated).",
        checks: hasExpectations ? { paymentMatch: false } : {},
        verdict: hasExpectations ? "mismatch" : "no_expectations_given",
        source,
        checkedAt,
      },
    };
  }

  const receipt = receiptRes.result;
  const status = receipt.status === "0x1" ? "success" : "reverted";
  const blockNumber = hexToNumber(receipt.blockNumber);
  const latest = hexToNumber(latestRes.result);
  const confirmations = Math.max(0, latest - blockNumber + 1);
  const transfers = (receipt.logs || [])
    .filter(
      (l) =>
        l.address.toLowerCase() === cfg.usdc.toLowerCase() &&
        l.topics && l.topics[0] === TRANSFER_TOPIC && l.topics.length >= 3
    )
    .map(decodeTransferLog)
    .map(({ from, to, amountUsdc, amountAtomic, logIndex }) => ({ from, to, amountUsdc, amountAtomic, logIndex }));
  const totalAtomic = transfers.reduce((acc, t) => acc + BigInt(t.amountAtomic), 0n);
  let blockTimeIso = null;
  try {
    blockTimeIso = await getBlockTimestamp(cfg, receipt.blockNumber);
  } catch {
    blockTimeIso = null;
  }

  const checks = { txSuccess: status === "success" };
  if (expectedTo || expectedAmount !== null) {
    checks.paymentMatch = transfers.some(
      (t) =>
        (!expectedTo || t.to === expectedTo) &&
        (expectedAmount === null || BigInt(t.amountAtomic) >= expectedAmount)
    );
    if (expectedTo) checks.expectedTo = expectedTo;
    if (expectedAmount !== null) checks.expectedAmountUsdc = formatAtomic(expectedAmount);
  }
  if (minConfirmations !== null) {
    checks.confirmationsOk = confirmations >= minConfirmations;
    checks.minConfirmations = minConfirmations;
  }
  const verdict = !hasExpectations
    ? "no_expectations_given"
    : Object.entries(checks)
          .filter(([k]) => k !== "expectedTo" && k !== "expectedAmountUsdc" && k !== "minConfirmations")
          .every(([, v]) => v === true)
      ? "match"
      : "mismatch";

  return {
    status: 200,
    body: {
      found: true,
      status,
      txHash: tx,
      blockNumber,
      blockTimeIso,
      confirmations,
      from: txRes.result ? txRes.result.from : receipt.from,
      to: txRes.result ? txRes.result.to : receipt.to,
      gasUsed: hexToNumber(receipt.gasUsed),
      transfers,
      usdcTransferCount: transfers.length,
      totalUsdcMoved: formatAtomic(totalAtomic),
      checks,
      verdict,
      ...(status === "reverted" ? { note: "Transaction reverted on-chain; no USDC moved." } : {}),
      source,
      checkedAt,
    },
  };
}

// ---------------------------------------------------------------------------
// Handler 2: web page summarization (extractive, no LLM)
// ---------------------------------------------------------------------------

// SSRF guard. Note: Workers/Node fetch cannot pin DNS resolution results, so a public
// hostname that resolves to a private IP (DNS rebinding) is a residual risk; redirects
// are re-validated hop by hop, and only ports 80/443 are allowed.
function validatePublicUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, error: "url is not a valid URL" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, error: "url must use http or https" };
  }
  if (u.port && u.port !== "80" && u.port !== "443") {
    return { ok: false, error: "url port must be 80 or 443" };
  }
  const host = u.hostname.toLowerCase();
  if (
    host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
    host.endsWith(".internal") || host.endsWith(".lan") || host.endsWith(".home")
  ) {
    return { ok: false, error: "url host is not a public host" };
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    const priv =
      a === 10 || a === 127 || a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      a >= 224;
    if (priv) return { ok: false, error: "url host is a private/reserved IP" };
  }
  if (host.includes(":")) {
    // IPv6 literal (URL.hostname strips brackets)
    const h = host;
    if (h === "::1" || h === "::" || h.startsWith("fe8") || h.startsWith("fe9") ||
        h.startsWith("fea") || h.startsWith("feb") || h.startsWith("fc") || h.startsWith("fd")) {
      return { ok: false, error: "url host is a private/reserved IP" };
    }
  }
  return { ok: true, url: u };
}

function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function stripTags(html) {
  return decodeEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function extractFromHtml(html) {
  const title = stripTags((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "") || null;
  const metaDesc =
    (html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i) || [])[1] ||
    (html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i) || [])[1] ||
    null;
  const linksCount = (html.match(/<a\s[^>]*href=/gi) || []).length;

  let body = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<head[\s\S]*?<\/head>/gi, " ");

  const headings = [];
  for (const m of body.matchAll(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/gi)) {
    const t = stripTags(m[1]);
    if (t) headings.push(t);
    if (headings.length >= 20) break;
  }

  const article = (body.match(/<article[^>]*>([\s\S]*?)<\/article>/i) || [])[1];
  const main = (body.match(/<main[^>]*>([\s\S]*?)<\/main>/i) || [])[1];
  const segment = article && article.length > 200 ? article : main && main.length > 200 ? main : body;

  const paragraphs = [];
  for (const m of segment.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)) {
    const t = stripTags(m[1]);
    if (t.length >= 20) paragraphs.push(t);
  }
  const text = paragraphs.length ? paragraphs.join("\n\n") : stripTags(segment);
  return {
    title,
    description: metaDesc ? decodeEntities(metaDesc) : null,
    headings,
    paragraphs,
    linksCount,
    text,
  };
}

const STOPWORDS = new Set(
  ("the a an and or but if then else of at by for with about into through after over between out against during without before under around among is are was were be been being have has had do does did will would shall should can could may might must i you he she it we they this that these those am an as to in on from not no yes so such than too very just also more most other some any each which who whom what when where why how all both few own same don should now".split(" "))
);

function tokenize(text) {
  const tokens = [];
  const lower = text.toLowerCase();
  for (const m of lower.matchAll(/[a-z][a-z'-]{2,}/g)) {
    const w = m[0].replace(/^[-']+|[-']+$/g, "");
    if (w.length >= 3 && !STOPWORDS.has(w)) tokens.push(w);
  }
  for (const m of text.matchAll(/[㐀-鿿]{2,}/g)) {
    const run = m[0];
    for (let i = 0; i + 1 < run.length; i++) tokens.push(run.slice(i, i + 2));
  }
  return tokens;
}

function splitSentences(text) {
  const flat = text.replace(/\s+/g, " ").trim();
  const parts = flat.match(/[^.!?。！？；;]+[.!?。！？；;]?/g) || [];
  return parts
    .map((s) => s.trim())
    .filter((s) => s.length >= 15 && /[a-zA-Z㐀-鿿]/.test(s));
}

function summarizeText(text) {
  const sentences = splitSentences(text);
  const freq = new Map();
  for (const t of tokenize(text)) freq.set(t, (freq.get(t) || 0) + 1);
  const scored = sentences.map((s, idx) => {
    const toks = tokenize(s);
    const score = toks.reduce((acc, t) => acc + (freq.get(t) || 0), 0) / Math.sqrt(toks.length + 1);
    return { s, idx, score };
  });
  const top = [...scored].sort((a, b) => b.score - a.score).slice(0, 5).sort((a, b) => a.idx - b.idx);
  const keywords = [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([w]) => w);
  const enWords = (text.match(/[a-zA-Z][a-zA-Z'-]*/g) || []).length;
  const cjkChars = (text.match(/[㐀-鿿]/g) || []).length;
  const wordCount = enWords + cjkChars;
  const readingTimeMinutes = Math.max(1, Math.round(enWords / 200 + cjkChars / 400));
  return {
    summary: top.map((t) => t.s).join(" "),
    keySentences: top.map((t) => t.s),
    keywords,
    wordCount,
    readingTimeMinutes,
    sentenceCount: sentences.length,
  };
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function readBodyCapped(res, capBytes) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const t = await res.text();
    return { text: t.slice(0, capBytes), truncated: t.length > capBytes };
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > capBytes) {
      truncated = true;
      const room = capBytes - (total - value.length);
      if (room > 0) chunks.push(value.slice(0, room));
      try { await reader.cancel(); } catch { /* ignore */ }
      break;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
  let off = 0;
  for (const c of chunks) { merged.set(c, off); off += c.length; }
  return { text: new TextDecoder().decode(merged), truncated };
}

async function summarize(params, cfg) {
  const rawUrl = params.get("url") || "";
  if (!rawUrl) return { status: 400, body: { error: "url query parameter is required", charged: false } };
  let v = validatePublicUrl(rawUrl);
  if (!v.ok) return { status: 400, body: { error: v.error, charged: false } };

  const deadline = Date.now() + 12000;
  let current = v.url;
  let res = null;
  let redirects = 0;
  try {
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("fetch timeout");
      res = await fetchWithTimeout(
        current.toString(),
        {
          redirect: "manual",
          headers: {
            "user-agent": "x402-seller/1.0 (+https://x402.org) page-summarizer",
            accept: "text/html, text/plain, text/markdown, application/json",
          },
        },
        remaining
      );
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get("location");
        if (!loc || redirects >= 3) {
          return { status: 502, body: { error: "upstream_redirect_failed", upstreamStatus: res.status, charged: false } };
        }
        const next = new URL(loc, current);
        v = validatePublicUrl(next.toString());
        if (!v.ok) return { status: 400, body: { error: `redirect target rejected: ${v.error}`, charged: false } };
        current = v.url;
        redirects++;
        continue;
      }
      break;
    }
  } catch (e) {
    return { status: 502, body: { error: "upstream_fetch_failed", detail: String(e.message || e), charged: false } };
  }

  if (!res.ok) {
    return { status: 502, body: { error: "upstream_http_error", upstreamStatus: res.status, charged: false } };
  }
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  const allowed = ["text/html", "text/plain", "text/markdown", "application/json", "application/xhtml+xml"];
  if (!allowed.some((t) => contentType.includes(t))) {
    return {
      status: 415,
      body: { error: "unsupported_content_type", contentType, note: "Only HTML, plain text, Markdown and JSON pages are summarized.", charged: false },
    };
  }

  let bodyText, truncated;
  try {
    ({ text: bodyText, truncated } = await readBodyCapped(res, 1500000));
  } catch (e) {
    return { status: 502, body: { error: "upstream_read_failed", detail: String(e.message || e), charged: false } };
  }

  let title = null, description = null, headings = [], paragraphs = [], linksCount = 0, text = "";
  if (contentType.includes("text/html") || contentType.includes("xhtml")) {
    ({ title, description, headings, paragraphs, linksCount, text } = extractFromHtml(bodyText));
  } else if (contentType.includes("application/json")) {
    text = bodyText;
    try {
      const parsed = JSON.parse(bodyText);
      title = typeof parsed.title === "string" ? parsed.title : null;
    } catch { /* keep raw text */ }
  } else {
    text = bodyText;
    const h = bodyText.match(/^#\s+(.+)$/m);
    title = h ? h[1].trim() : (bodyText.split("\n").find((l) => l.trim()) || "").trim().slice(0, 120) || null;
    paragraphs = bodyText.split(/\n\s*\n/).map((p) => p.trim()).filter((p) => p.length >= 20);
  }

  if (!text || text.trim().length < 30) {
    return { status: 502, body: { error: "upstream_empty_content", charged: false } };
  }

  const sum = summarizeText(text);
  return {
    status: 200,
    body: {
      url: current.toString(),
      title,
      description,
      summary: sum.summary,
      keySentences: sum.keySentences,
      headings,
      keywords: sum.keywords,
      firstParagraph: paragraphs[0] ? paragraphs[0].slice(0, 500) : null,
      wordCount: sum.wordCount,
      sentenceCount: sum.sentenceCount,
      readingTimeMinutes: sum.readingTimeMinutes,
      linksCount,
      truncated,
      redirects,
      contentHash: await sha256Hex(text),
      method: "extractive-tfidf-lite",
      source: { fetchedFrom: current.toString(), httpStatus: res.status, contentType },
      fetchedAt: new Date().toISOString(),
    },
  };
}

// ---------------------------------------------------------------------------
// Handler 3: address USDC flow (last N days)
// ---------------------------------------------------------------------------

const flowCache = new Map();

// JSON-RPC batch: many calls in one HTTP request. This keeps the 30-day log scan
// inside Cloudflare Workers' free-tier subrequest budget and is much faster than
// one HTTP request per eth_getLogs chunk. Falls back to single calls if an RPC
// rejects batch arrays.
async function rpcBatch(cfg, calls, deadline, rpcList) {
  const rpcs = rpcList && rpcList.length ? rpcList : cfg.rpcs;
  const BATCH_SIZE = 20;
  const results = new Array(calls.length);
  for (let off = 0; off < calls.length; off += BATCH_SIZE) {
    if (off > 0) await sleep(400); // pace slices to stay under free-RPC rate limits
    const slice = calls.slice(off, off + BATCH_SIZE);
    let done = false;
    let lastErr = null;
    // Up to 5 attempts across the RPC list, backing off on rate limits.
    for (let attempt = 0; attempt < 5 && !done; attempt++) {
      if (Date.now() > deadline) throw new Error("flow scan timeout");
      if (attempt > 0) await sleep(2000 * attempt);
      const rpc = rpcs[(off / BATCH_SIZE + attempt) % rpcs.length];
      try {
        const res = await fetchWithTimeout(
          rpc,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(slice.map((c, i) => ({ jsonrpc: "2.0", id: off + i, method: c.method, params: c.params }))),
          },
          Math.min(25000, Math.max(1000, deadline - Date.now()))
        );
        if (res.status === 429) throw new Error(`RPC rate limited (HTTP 429) from ${rpc}`);
        if (!res.ok) throw new Error(`RPC HTTP ${res.status} from ${rpc}`);
        const json = await res.json();
        if (!Array.isArray(json)) throw new Error(`RPC ${rpc} did not return a batch array`);
        for (const item of json) {
          if (item.error) throw new Error(`RPC batch error from ${rpc}: ${item.error.message || JSON.stringify(item.error)}`);
          results[item.id] = item.result;
        }
        done = true;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!done) {
      // Last resort: individual calls for this slice against the same RPC list.
      const singleCfg = { ...cfg, rpcs };
      for (let i = 0; i < slice.length; i++) {
        if (Date.now() > deadline) throw new Error("flow scan timeout");
        const { result } = await rpcCall(singleCfg, slice[i].method, slice[i].params, Math.min(10000, Math.max(1000, deadline - Date.now())));
        results[off + i] = result;
      }
      if (results.slice(off, off + slice.length).some((r) => r === undefined)) throw lastErr || new Error("batch failed");
    }
  }
  return results;
}

async function usdcFlow(params, cfg) {
  const addressRaw = params.get("address") || "";
  if (!isAddress(addressRaw)) {
    return { status: 400, body: { error: "address must be a valid EVM address", charged: false } };
  }
  const address = addressRaw.toLowerCase();
  const daysRaw = params.get("days");
  let days = daysRaw === null ? 30 : Number(daysRaw);
  if (!Number.isInteger(days) || days < 1) {
    return { status: 400, body: { error: "days must be an integer between 1 and 30", charged: false } };
  }
  const clampedDays = days > 30;
  if (clampedDays) days = 30;
  const limitRaw = params.get("limit");
  let limit = limitRaw === null ? 100 : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1) {
    return { status: 400, body: { error: "limit must be an integer between 1 and 200", charged: false } };
  }
  if (limit > 200) limit = 200;

  const cacheKey = `${cfg.chainId}:${address}:${days}`;
  const cached = flowCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) {
    return { status: 200, body: { ...cached.data, cached: true } };
  }

  let latest;
  try {
    const { result } = await rpcCall(cfg, "eth_blockNumber", []);
    latest = hexToNumber(result);
  } catch (e) {
    return { status: 502, body: { error: "base_rpc_unavailable", detail: String(e.message || e), charged: false } };
  }

  const fromBlock = Math.max(0, latest - days * 43200); // Base ~2s per block
  const chunks = [];
  for (let s = fromBlock; s <= latest; s += FLOW_CHUNK_BLOCKS) {
    chunks.push([s, Math.min(s + FLOW_CHUNK_BLOCKS - 1, latest)]);
  }

  const deadline = Date.now() + FLOW_DEADLINE_MS;
  const padded = padAddressTopic(address);
  const logCalls = [];
  for (const [s, e] of chunks) {
    const range = { fromBlock: "0x" + s.toString(16), toBlock: "0x" + e.toString(16) };
    logCalls.push({ method: "eth_getLogs", params: [{ address: cfg.usdc, topics: [TRANSFER_TOPIC, null, padded], ...range }] });
    logCalls.push({ method: "eth_getLogs", params: [{ address: cfg.usdc, topics: [TRANSFER_TOPIC, padded, null], ...range }] });
  }
  let logResults;
  try {
    logResults = await rpcBatch(cfg, logCalls, deadline, cfg.logRpcs);
  } catch (e) {
    return { status: 502, body: { error: "flow_scan_failed", detail: String(e.message || e), charged: false } };
  }

  const byKey = new Map();
  for (const logs of logResults) {
    for (const log of logs || []) {
      byKey.set(`${log.transactionHash}:${log.logIndex}`, decodeTransferLog(log));
    }
  }
  const all = [...byKey.values()];

  // Timestamps only for blocks that contain transfers (batched; failures degrade to null).
  const blockNums = [...new Set(all.map((t) => t.blockNumber))];
  const timeByBlock = new Map();
  if (blockNums.length) {
    try {
      const blocks = await rpcBatch(
        cfg,
        blockNums.map((bn) => ({ method: "eth_getBlockByNumber", params: ["0x" + bn.toString(16), false] })),
        deadline
      );
      blockNums.forEach((bn, i) => {
        const b = blocks[i];
        timeByBlock.set(bn, b && b.timestamp ? new Date(hexToNumber(b.timestamp) * 1000).toISOString() : null);
      });
    } catch {
      blockNums.forEach((bn) => timeByBlock.set(bn, null));
    }
  }

  let totalIn = 0n, totalOut = 0n;
  const counterparties = new Map();
  const transfers = all
    .map((t) => {
      const direction = t.from === address && t.to === address ? "self" : t.to === address ? "in" : "out";
      const amt = BigInt(t.amountAtomic);
      if (direction === "in" || direction === "self") totalIn += amt;
      if (direction === "out" || direction === "self") totalOut += amt;
      const cp = direction === "in" ? t.from : direction === "out" ? t.to : address;
      const rec = counterparties.get(cp) || { address: cp, inAtomic: 0n, outAtomic: 0n, count: 0 };
      if (direction === "in") rec.inAtomic += amt;
      if (direction === "out") rec.outAtomic += amt;
      rec.count++;
      counterparties.set(cp, rec);
      return {
        txHash: t.txHash,
        blockNumber: t.blockNumber,
        timeIso: timeByBlock.get(t.blockNumber) ?? null,
        direction,
        counterparty: cp,
        amountUsdc: t.amountUsdc,
        amountAtomic: t.amountAtomic,
        explorer: `${cfg.explorer}/tx/${t.txHash}`,
      };
    })
    .sort((a, b) => b.blockNumber - a.blockNumber);

  const topCounterparties = [...counterparties.values()]
    .sort((a, b) => Number((b.inAtomic + b.outAtomic) - (a.inAtomic + a.outAtomic)))
    .slice(0, 5)
    .map((r) => ({
      address: r.address,
      totalInUsdc: formatAtomic(r.inAtomic),
      totalOutUsdc: formatAtomic(r.outAtomic),
      transferCount: r.count,
    }));

  const data = {
    address,
    windowDays: days,
    ...(clampedDays ? { note: "days was clamped to the 30-day maximum" } : {}),
    fromBlock,
    toBlock: latest,
    scannedBlocks: latest - fromBlock + 1,
    coverage: "full",
    transferCount: transfers.length,
    totalInUsdc: formatAtomic(totalIn),
    totalOutUsdc: formatAtomic(totalOut),
    netUsdc: formatAtomic(totalIn - totalOut),
    uniqueCounterparties: counterparties.size,
    topCounterparties,
    transfers: transfers.slice(0, limit),
    transfersTruncated: transfers.length > limit,
    cached: false,
    source: { chain: cfg.chainName, chainId: cfg.chainId, asset: cfg.usdc, method: "eth_getLogs over Base public RPCs" },
    checkedAt: new Date().toISOString(),
  };
  if (flowCache.size >= 200) {
    // Bound memory: drop expired entries, then oldest ones.
    for (const [k, v] of flowCache) if (v.expires <= Date.now()) flowCache.delete(k);
    while (flowCache.size >= 200) flowCache.delete(flowCache.keys().next().value);
  }
  flowCache.set(cacheKey, { expires: Date.now() + FLOW_CACHE_MS, data });
  return { status: 200, body: data };
}

// ---------------------------------------------------------------------------
// Handler 4: payment verdict (decision-oriented receipt check)
// ---------------------------------------------------------------------------

function formatUnits(atomic, decimals) {
  const v = BigInt(atomic);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + whole.toString() + (frac ? "." + frac : "");
}

// Fetch JSON from a free public API; returns {ok, json} or {ok:false, error}. Never throws.
async function fetchJsonSafe(url, timeoutMs = 8000) {
  try {
    const res = await fetchWithTimeout(url, { headers: { accept: "application/json" } }, timeoutMs);
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true, json: await res.json() };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

async function paymentVerify(params, cfg) {
  const tx = params.get("tx") || "";
  if (!/^0x[0-9a-fA-F]{64}$/.test(tx)) {
    return { status: 400, body: { error: "tx must be a 0x-prefixed 64-hex transaction hash", charged: false } };
  }
  const expectedToRaw = params.get("to");
  if (expectedToRaw && !isAddress(expectedToRaw)) {
    return { status: 400, body: { error: "to must be a valid EVM address", charged: false } };
  }
  const expectedTo = expectedToRaw ? expectedToRaw.toLowerCase() : null;
  const amountRaw = params.get("amount");
  const expectedAmount = amountRaw ? parseUsdcToAtomic(amountRaw) : null;
  if (amountRaw && expectedAmount === null) {
    return { status: 400, body: { error: "amount must be a USDC decimal like 1.23 (max 6 decimals)", charged: false } };
  }
  const minConfRaw = params.get("minConfirmations");
  const minConfirmations = minConfRaw === null ? 1 : Number(minConfRaw);
  if (!Number.isInteger(minConfirmations) || minConfirmations < 0) {
    return { status: 400, body: { error: "minConfirmations must be a non-negative integer", charged: false } };
  }

  let receiptRes, txRes, latestRes;
  try {
    [receiptRes, txRes, latestRes] = await Promise.all([
      rpcCall(cfg, "eth_getTransactionReceipt", [tx]),
      rpcCall(cfg, "eth_getTransactionByHash", [tx]),
      rpcCall(cfg, "eth_blockNumber", []),
    ]);
  } catch (e) {
    return { status: 502, body: { error: "base_rpc_unavailable", detail: String(e.message || e), charged: false } };
  }

  const checkedAt = new Date().toISOString();
  const source = { rpc: receiptRes.rpc, chain: cfg.chainName, chainId: cfg.chainId, explorer: `${cfg.explorer}/tx/${tx}` };
  const expectations = {
    to: expectedTo,
    amountUsdc: expectedAmount !== null ? formatAtomic(expectedAmount) : null,
    minConfirmations,
  };

  if (!receiptRes.result) {
    const known = Boolean(txRes.result);
    return {
      status: 200,
      body: {
        verdict: known ? "pending" : "not_found",
        readyToRelease: false,
        txHash: tx,
        txKnown: known,
        confirmations: 0,
        expectations,
        note: known
          ? "Transaction is known but has no receipt yet (still pending)."
          : "No such transaction on this chain (wrong hash, wrong chain, or not yet propagated).",
        source,
        checkedAt,
      },
    };
  }

  const receipt = receiptRes.result;
  const status = receipt.status === "0x1" ? "success" : "reverted";
  const blockNumber = hexToNumber(receipt.blockNumber);
  const latest = hexToNumber(latestRes.result);
  const confirmations = Math.max(0, latest - blockNumber + 1);
  const confirmed = confirmations >= minConfirmations;
  const transfers = (receipt.logs || [])
    .filter(
      (l) =>
        l.address.toLowerCase() === cfg.usdc.toLowerCase() &&
        l.topics && l.topics[0] === TRANSFER_TOPIC && l.topics.length >= 3
    )
    .map(decodeTransferLog)
    .map(({ from, to, amountUsdc, amountAtomic, logIndex }) => ({ from, to, amountUsdc, amountAtomic, logIndex }));
  let blockTimeIso = null;
  try {
    blockTimeIso = await getBlockTimestamp(cfg, receipt.blockNumber);
  } catch {
    blockTimeIso = null;
  }

  const base = {
    txHash: tx,
    txStatus: status,
    blockNumber,
    blockTimeIso,
    confirmations,
    confirmed,
    expectations,
    transfers,
    source,
    checkedAt,
  };

  if (status === "reverted") {
    return { status: 200, body: { ...base, verdict: "reverted", readyToRelease: false, payer: null, receivedUsdc: "0", note: "Transaction reverted on-chain; no USDC moved." } };
  }
  if (!transfers.length) {
    return { status: 200, body: { ...base, verdict: "no_usdc_transfer", readyToRelease: false, payer: null, receivedUsdc: "0", note: "Transaction succeeded but contains no USDC transfer." } };
  }

  const matched = expectedTo ? transfers.filter((t) => t.to === expectedTo) : transfers;
  const received = matched.reduce((acc, t) => acc + BigInt(t.amountAtomic), 0n);
  const payer = matched.length ? matched[0].from : transfers[0].from;

  let verdict;
  let deltaUsdc = null;
  if (expectedTo && !matched.length) {
    verdict = "wrong_recipient";
  } else if (expectedAmount !== null) {
    if (received < expectedAmount) verdict = "underpaid";
    else if (received > expectedAmount) verdict = "overpaid";
    else verdict = "paid";
    deltaUsdc = formatAtomic(received - expectedAmount);
  } else {
    verdict = "paid";
  }
  const readyToRelease = (verdict === "paid" || verdict === "overpaid") && confirmed;

  return {
    status: 200,
    body: {
      ...base,
      verdict,
      readyToRelease,
      payer,
      receivedUsdc: formatAtomic(received),
      receivedAtomic: received.toString(),
      ...(deltaUsdc !== null ? { deltaUsdc } : {}),
      matchedTransfers: matched.length,
      ...(readyToRelease ? {} : { note: confirmed ? "Payment does not satisfy the given expectations." : `Awaiting confirmations: ${confirmations}/${minConfirmations}.` }),
    },
  };
}

// ---------------------------------------------------------------------------
// Handler 5: token safety check (DexScreener + GoPlus + Blockscout, all free)
// ---------------------------------------------------------------------------

const GOPLUS_CHAIN_ID = "8453"; // Base mainnet; token-safety is mainnet-only data.

async function tokenSafety(params, cfg) {
  const addressRaw = params.get("address") || "";
  if (!isAddress(addressRaw)) {
    return { status: 400, body: { error: "address must be a valid EVM token contract address", charged: false } };
  }
  const address = addressRaw.toLowerCase();
  if (cfg.chainId !== 8453) {
    return { status: 400, body: { error: "token-safety is only available on Base mainnet", charged: false } };
  }

  const [dex, goplus, scout] = await Promise.all([
    fetchJsonSafe(`https://api.dexscreener.com/latest/dex/tokens/${address}`, 9000),
    fetchJsonSafe(`https://api.gopluslabs.io/api/v1/token_security/${GOPLUS_CHAIN_ID}?contract_addresses=${address}`, 9000),
    fetchJsonSafe(`https://base.blockscout.com/api/v2/smart-contracts/${address}`, 7000),
  ]);

  const sources = {
    dexscreener: dex.ok ? "ok" : `unavailable (${dex.error})`,
    goplus: goplus.ok ? "ok" : `unavailable (${goplus.error})`,
    blockscout: scout.ok ? "ok" : `unavailable (${scout.error})`,
  };
  if (!dex.ok && !goplus.ok && !scout.ok) {
    return { status: 502, body: { error: "all_upstreams_unavailable", sources, charged: false } };
  }

  // --- DexScreener: market/liquidity signals ---
  let market = null;
  let topPair = null;
  if (dex.ok && dex.json && Array.isArray(dex.json.pairs)) {
    const pairs = dex.json.pairs.filter((p) => p.chainId === "base");
    if (pairs.length) {
      const totalLiquidityUsd = pairs.reduce((a, p) => a + (Number(p.liquidity && p.liquidity.usd) || 0), 0);
      topPair = [...pairs].sort((a, b) => (Number(b.liquidity && b.liquidity.usd) || 0) - (Number(a.liquidity && a.liquidity.usd) || 0))[0];
      market = {
        pairCount: pairs.length,
        totalLiquidityUsd: Math.round(totalLiquidityUsd * 100) / 100,
        topPair: {
          dexId: topPair.dexId || null,
          pairAddress: topPair.pairAddress || null,
          liquidityUsd: topPair.liquidity ? topPair.liquidity.usd ?? null : null,
          priceUsd: topPair.priceUsd ?? null,
          fdvUsd: topPair.fdv ?? null,
          volume24hUsd: topPair.volume ? topPair.volume.h24 ?? null : null,
          pairCreatedAt: topPair.pairCreatedAt ? new Date(topPair.pairCreatedAt).toISOString() : null,
          url: topPair.url || null,
        },
      };
    }
  }
  const tokenMeta =
    topPair && topPair.baseToken && String(topPair.baseToken.address || "").toLowerCase() === address
      ? { name: topPair.baseToken.name || null, symbol: topPair.baseToken.symbol || null }
      : null;

  // --- GoPlus: contract/holder security signals ---
  let security = null;
  let holders = null;
  if (goplus.ok && goplus.json && goplus.json.result) {
    const g = goplus.json.result[address] || goplus.json.result[addressRaw] || null;
    if (g) {
      const num = (v) => (v === undefined || v === null || v === "" ? null : Number(v));
      const bool = (v) => (v === undefined || v === null || v === "" ? null : String(v) === "1");
      const holderList = Array.isArray(g.holders) ? g.holders : [];
      const top10Percent = holderList.length
        ? Math.round(holderList.slice(0, 10).reduce((a, h) => a + (Number(h.percent) || 0), 0) * 10000) / 100
        : null;
      security = {
        isHoneypot: bool(g.is_honeypot),
        buyTaxPercent: num(g.buy_tax) !== null ? num(g.buy_tax) * 100 : null,
        sellTaxPercent: num(g.sell_tax) !== null ? num(g.sell_tax) * 100 : null,
        isOpenSource: bool(g.is_open_source),
        isProxy: bool(g.is_proxy),
        isMintable: bool(g.is_mintable),
        canTakeBackOwnership: bool(g.can_take_back_ownership),
        hiddenOwner: bool(g.hidden_owner),
        ownerCanChangeBalance: bool(g.owner_change_balance),
        selfDestruct: bool(g.selfdestruct),
        externalCall: bool(g.external_call),
        transferPausable: bool(g.transfer_pausable),
        isBlacklisted: bool(g.is_blacklisted),
        ownerAddress: g.owner_address || null,
        creatorAddress: g.creator_address || null,
      };
      holders = {
        holderCount: num(g.holder_count),
        top10HolderPercent: top10Percent,
        topHolderPercent: holderList.length ? Math.round((Number(holderList[0].percent) || 0) * 10000) / 100 : null,
        topHolders: holderList.slice(0, 5).map((h) => ({
          address: h.address,
          percent: Math.round((Number(h.percent) || 0) * 10000) / 100,
          isContract: String(h.is_contract) === "1",
          isLocked: String(h.is_locked) === "1",
        })),
      };
    }
  }

  // --- Blockscout: source verification (best effort) ---
  let contract = null;
  if (scout.ok && scout.json && typeof scout.json === "object") {
    contract = {
      isVerified: typeof scout.json.is_verified === "boolean" ? scout.json.is_verified : null,
      name: scout.json.name || null,
      isProxy: typeof scout.json.is_proxy === "boolean" ? scout.json.is_proxy : null,
    };
  }

  // --- Transparent rule-based score ---
  const flags = [];
  let score = 100;
  const deduct = (points, level, message) => {
    score -= points;
    flags.push({ level, message });
  };
  if (security) {
    if (security.isHoneypot) deduct(100, "critical", "GoPlus flags this token as a honeypot (buyers may be unable to sell).");
    if (security.ownerCanChangeBalance) deduct(25, "high", "Owner can change holder balances.");
    if (security.hiddenOwner) deduct(25, "high", "Hidden owner detected.");
    if (security.sellTaxPercent !== null && security.sellTaxPercent > 10) deduct(25, "high", `Sell tax is ${security.sellTaxPercent}%.`);
    else if (security.sellTaxPercent !== null && security.sellTaxPercent > 5) deduct(10, "medium", `Sell tax is ${security.sellTaxPercent}%.`);
    if (security.buyTaxPercent !== null && security.buyTaxPercent > 10) deduct(10, "medium", `Buy tax is ${security.buyTaxPercent}%.`);
    if (security.isOpenSource === false) deduct(10, "medium", "Contract source is not open/verified per GoPlus.");
    if (security.canTakeBackOwnership) deduct(10, "medium", "Ownership can be taken back by the deployer.");
    if (security.selfDestruct) deduct(10, "medium", "Contract contains selfdestruct.");
    if (security.transferPausable) deduct(10, "medium", "Transfers can be paused by the owner.");
    if (security.isProxy) deduct(4, "low", "Proxy contract: logic can be upgraded.");
    if (security.isMintable) deduct(4, "low", "Token is mintable: supply can increase.");
    if (security.externalCall) deduct(4, "low", "Contract makes external calls.");
  }
  if (holders) {
    if (holders.topHolderPercent !== null && holders.topHolderPercent > 50) deduct(25, "high", `Top holder controls ${holders.topHolderPercent}% of supply.`);
    else if (holders.topHolderPercent !== null && holders.topHolderPercent > 30) deduct(10, "medium", `Top holder controls ${holders.topHolderPercent}% of supply.`);
    if (holders.holderCount !== null && holders.holderCount < 100) deduct(4, "low", `Only ${holders.holderCount} holders.`);
  }
  if (market) {
    if (market.totalLiquidityUsd < 1000) deduct(25, "high", `Total DEX liquidity is only $${market.totalLiquidityUsd}.`);
    else if (market.totalLiquidityUsd < 10000) deduct(10, "medium", `Total DEX liquidity is $${market.totalLiquidityUsd}.`);
    const created = market.topPair && market.topPair.pairCreatedAt ? Date.parse(market.topPair.pairCreatedAt) : null;
    if (created && Date.now() - created < 24 * 3600 * 1000) deduct(4, "low", "Top trading pair is less than 24h old.");
  } else if (dex.ok) {
    deduct(10, "medium", "No Base DEX pair found on DexScreener (no visible market liquidity).");
  }
  if (contract && contract.isVerified === false) deduct(10, "medium", "Contract source is not verified on Blockscout.");
  score = Math.max(0, score);
  const riskLevel = score >= 80 ? "low" : score >= 50 ? "medium" : score >= 25 ? "high" : "critical";
  const partial = !dex.ok || !goplus.ok;

  return {
    status: 200,
    body: {
      address,
      token: tokenMeta,
      riskScore: score,
      riskLevel,
      flags,
      market,
      security,
      holders,
      contract,
      partialData: partial,
      sources,
      disclaimer: "Rule-based signals from public APIs (DexScreener, GoPlus, Blockscout). Not investment advice; a low score does not guarantee safety.",
      checkedAt: new Date().toISOString(),
    },
  };
}

// ---------------------------------------------------------------------------
// Handler 6: wallet profile (balances + recent USDC transfers)
// ---------------------------------------------------------------------------

async function walletProfile(params, cfg) {
  const addressRaw = params.get("address") || "";
  if (!isAddress(addressRaw)) {
    return { status: 400, body: { error: "address must be a valid EVM address", charged: false } };
  }
  const address = addressRaw.toLowerCase();
  const limitRaw = params.get("limit");
  let limit = limitRaw === null ? 10 : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1) {
    return { status: 400, body: { error: "limit must be an integer between 1 and 50", charged: false } };
  }
  if (limit > 50) limit = 50;

  const balanceOfData = "0x70a08231" + "0".repeat(24) + address.slice(2);
  let batch;
  try {
    batch = await rpcBatch(
      cfg,
      [
        { method: "eth_getBalance", params: [address, "latest"] },
        { method: "eth_call", params: [{ to: cfg.usdc, data: balanceOfData }, "latest"] },
        { method: "eth_getTransactionCount", params: [address, "latest"] },
        { method: "eth_getCode", params: [address, "latest"] },
        { method: "eth_blockNumber", params: [] },
      ],
      Date.now() + 30000
    );
  } catch (e) {
    return { status: 502, body: { error: "base_rpc_unavailable", detail: String(e.message || e), charged: false } };
  }
  const [ethBalHex, usdcBalHex, nonceHex, codeHex, latestHex] = batch;
  const latest = hexToNumber(latestHex);
  const isContract = Boolean(codeHex && codeHex !== "0x");

  // Recent USDC transfers: Blockscout first (fast), RPC log scan as fallback.
  let transfers = null;
  let transferSource = null;
  let scannedBlocks = null;
  if (cfg.chainId === 8453) {
    const scout = await fetchJsonSafe(
      `https://base.blockscout.com/api/v2/addresses/${address}/token-transfers?token=${cfg.usdc}&type=ERC-20`,
      8000
    );
    if (scout.ok && scout.json && Array.isArray(scout.json.items)) {
      transfers = scout.json.items.slice(0, limit).map((it) => {
        const from = (it.from && it.from.hash || "").toLowerCase();
        const to = (it.to && it.to.hash || "").toLowerCase();
        const amt = it.total && it.total.value ? it.total.value : "0";
        return {
          txHash: it.tx_hash || null,
          timeIso: it.timestamp || null,
          direction: from === address && to === address ? "self" : to === address ? "in" : "out",
          counterparty: to === address ? from : to,
          amountUsdc: formatAtomic(amt),
          amountAtomic: String(amt),
          explorer: it.tx_hash ? `${cfg.explorer}/tx/${it.tx_hash}` : null,
        };
      });
      transferSource = "blockscout";
    }
  }
  if (!transfers) {
    // Scan newest-first in 10k-block windows until enough transfers or ~7 days covered.
    const padded = padAddressTopic(address);
    const found = [];
    const deadline = Date.now() + 60000;
    const maxWindows = 30;
    let end = latest;
    try {
      for (let w = 0; w < maxWindows && found.length < limit && end >= 0; w++) {
        const start = Math.max(0, end - FLOW_CHUNK_BLOCKS + 1);
        const range = { fromBlock: "0x" + start.toString(16), toBlock: "0x" + end.toString(16) };
        const logs = await rpcBatch(
          cfg,
          [
            { method: "eth_getLogs", params: [{ address: cfg.usdc, topics: [TRANSFER_TOPIC, null, padded], ...range }] },
            { method: "eth_getLogs", params: [{ address: cfg.usdc, topics: [TRANSFER_TOPIC, padded, null], ...range }] },
          ],
          deadline,
          cfg.logRpcs
        );
        const seen = new Set(found.map((f) => `${f.txHash}:${f.logIndex}`));
        for (const arr of logs) {
          for (const log of arr || []) {
            const d = decodeTransferLog(log);
            const key = `${d.txHash}:${d.logIndex}`;
            if (seen.has(key)) continue;
            seen.add(key);
            found.push(d);
          }
        }
        scannedBlocks = latest - start + 1;
        end = start - 1;
      }
    } catch {
      // Degrade: balances still returned, transfers marked unavailable.
      transfers = null;
    }
    if (transfers === null && found.length) transfers = found;
    if (transfers === null && scannedBlocks !== null) transfers = found;
    if (Array.isArray(transfers)) {
      const top = transfers
        .sort((a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex)
        .slice(0, limit);
      const blockNums = [...new Set(top.map((t) => t.blockNumber))];
      const timeByBlock = new Map();
      if (blockNums.length) {
        try {
          const blocks = await rpcBatch(
            cfg,
            blockNums.map((bn) => ({ method: "eth_getBlockByNumber", params: ["0x" + bn.toString(16), false] })),
            deadline
          );
          blockNums.forEach((bn, i) => {
            const b = blocks[i];
            timeByBlock.set(bn, b && b.timestamp ? new Date(hexToNumber(b.timestamp) * 1000).toISOString() : null);
          });
        } catch {
          blockNums.forEach((bn) => timeByBlock.set(bn, null));
        }
      }
      transfers = top.map((t) => ({
        txHash: t.txHash,
        blockNumber: t.blockNumber,
        timeIso: timeByBlock.get(t.blockNumber) ?? null,
        direction: t.from === address && t.to === address ? "self" : t.to === address ? "in" : "out",
        counterparty: t.to === address ? t.from : t.to,
        amountUsdc: t.amountUsdc,
        amountAtomic: t.amountAtomic,
        explorer: `${cfg.explorer}/tx/${t.txHash}`,
      }));
      transferSource = "rpc_log_scan";
    }
  }

  return {
    status: 200,
    body: {
      address,
      isContract,
      ethBalance: formatUnits(BigInt(ethBalHex || "0x0"), 18),
      ethBalanceWei: BigInt(ethBalHex || "0x0").toString(),
      usdcBalance: formatAtomic(BigInt(usdcBalHex || "0x0")),
      usdcBalanceAtomic: BigInt(usdcBalHex || "0x0").toString(),
      txCount: hexToNumber(nonceHex || "0x0"),
      atBlock: latest,
      recentUsdcTransfers: transfers,
      transferSource,
      ...(scannedBlocks !== null ? { scannedBlocks } : {}),
      ...(transfers === null ? { note: "Recent-transfer lookup failed on all sources; balances above are still live." } : {}),
      source: { chain: cfg.chainName, chainId: cfg.chainId, asset: cfg.usdc },
      checkedAt: new Date().toISOString(),
    },
  };
}

// ---------------------------------------------------------------------------
// Routes & discovery metadata (single source of truth for prices)
// ---------------------------------------------------------------------------

const ROUTES = [
  {
    path: "/v1/usdc-receipt",
    operationId: "verify_usdc_receipt",
    priceAtomic: "10000",
    priceUsd: "0.01",
    description:
      "Verify a Base USDC transfer by transaction hash. Returns receipt status, confirmations, " +
      "every USDC Transfer in the transaction, and an optional match verdict against an expected " +
      "recipient/amount/minimum confirmations. Use it to confirm a payment actually landed before " +
      "releasing goods. Costs $0.01 USDC per call; invalid input is not charged.",
    params: [
      { name: "tx", required: true, description: "Base transaction hash (0x + 64 hex)", example: "0x0000000000000000000000000000000000000000000000000000000000000000" },
      { name: "to", required: false, description: "Expected USDC recipient address to match against", example: "0x93Be7f04DE2FD79379F910f598D13e16E5d8e867" },
      { name: "amount", required: false, description: "Expected minimum USDC amount as a decimal, e.g. 1.23", example: "0.002" },
      { name: "minConfirmations", required: false, description: "Minimum block confirmations required", example: "1" },
    ],
    handler: usdcReceipt,
    outputExample: {
      found: true, status: "success", txHash: "0xabc...", blockNumber: 65596817,
      blockTimeIso: "2026-12-03T14:50:00.000Z", confirmations: 12,
      transfers: [{ from: "0x111...", to: "0xfb63...", amountUsdc: "0.002", amountAtomic: "2000", logIndex: 3 }],
      usdcTransferCount: 1, totalUsdcMoved: "0.002",
      checks: { txSuccess: true, paymentMatch: true }, verdict: "match",
      source: { chain: "base", chainId: 8453 }, checkedAt: "2026-12-03T14:51:00.000Z",
    },
  },
  {
    path: "/v1/summarize",
    operationId: "summarize_url",
    priceAtomic: "10000",
    priceUsd: "0.01",
    description:
      "Fetch a public web page and return a structured extractive summary: title, description, " +
      "headings, top key sentences, keywords, word count and reading time, with the source URL and " +
      "a content hash. Deterministic, no LLM. HTML/text/Markdown/JSON only. Costs $0.01 USDC per " +
      "call; unreachable or unsupported pages are not charged.",
    params: [
      { name: "url", required: true, description: "Public http(s) URL to summarize", example: "https://example.com" },
    ],
    handler: summarize,
    outputExample: {
      url: "https://example.com/", title: "Example Domain", description: null,
      summary: "This domain is for use in documentation examples without needing permission.",
      keySentences: ["This domain is for use in documentation examples without needing permission."],
      headings: ["Example Domain"], keywords: ["domain", "documentation", "examples"],
      wordCount: 19, readingTimeMinutes: 1, linksCount: 1,
      contentHash: "sha256-hex", method: "extractive-tfidf-lite",
      source: { fetchedFrom: "https://example.com/", httpStatus: 200, contentType: "text/html" },
      fetchedAt: "2026-12-03T14:51:00.000Z",
    },
  },
  {
    path: "/v1/usdc-flow",
    operationId: "usdc_flow_report",
    priceAtomic: "10000",
    priceUsd: "0.01",
    description:
      "Report USDC inflows and outflows for a Base address over the last 1-30 days: totals in/out, " +
      "net flow, top counterparties, and the most recent transfers with timestamps and explorer " +
      "links. Built from on-chain Transfer logs. Costs $0.01 USDC per call; scan failures are not charged.",
    params: [
      { name: "address", required: true, description: "Base EVM address to report on", example: "0x93Be7f04DE2FD79379F910f598D13e16E5d8e867" },
      { name: "days", required: false, description: "Window in days, 1-30 (default 30)", example: "30" },
      { name: "limit", required: false, description: "Max transfers returned, 1-200 (default 100)", example: "100" },
    ],
    handler: usdcFlow,
    outputExample: {
      address: "0x93Be7f04DE2FD79379F910f598D13e16E5d8e867", windowDays: 30,
      fromBlock: 64300000, toBlock: 65596817, coverage: "full", transferCount: 2,
      totalInUsdc: "0.005", totalOutUsdc: "0", netUsdc: "0.005", uniqueCounterparties: 2,
      topCounterparties: [{ address: "0x111...", totalInUsdc: "0.003", totalOutUsdc: "0", transferCount: 1 }],
      transfers: [{ txHash: "0xabc...", blockNumber: 65596817, timeIso: "2026-12-03T14:50:00.000Z", direction: "in", counterparty: "0x111...", amountUsdc: "0.003", amountAtomic: "3000" }],
      source: { chain: "base", chainId: 8453 }, checkedAt: "2026-12-03T14:51:00.000Z",
    },
  },
  {
    path: "/v1/payment-verify",
    operationId: "verify_payment_verdict",
    l402: true,
    priceAtomic: "10000",
    priceUsd: "0.01",
    description:
      "Decision-oriented payment check for a Base USDC transaction: given a tx hash and optional " +
      "expected recipient, expected amount and minimum confirmations, returns a strict verdict " +
      "(paid / overpaid / underpaid / wrong_recipient / pending / reverted / not_found), the payer, " +
      "the amount received, the delta versus expected, and readyToRelease (true only when the payment " +
      "satisfies expectations and is confirmed). Built for agents that must decide whether to release " +
      "goods or services. Costs $0.01 USDC per call via x402, or the sats equivalent via L402 " +
      "(Lightning); invalid input is not charged.",
    params: [
      { name: "tx", required: true, description: "Base transaction hash (0x + 64 hex)", example: "0x0000000000000000000000000000000000000000000000000000000000000000" },
      { name: "to", required: false, description: "Expected USDC recipient address", example: "0x93Be7f04DE2FD79379F910f598D13e16E5d8e867" },
      { name: "amount", required: false, description: "Expected USDC amount as a decimal, e.g. 1.23", example: "0.01" },
      { name: "minConfirmations", required: false, description: "Confirmations required for readyToRelease (default 1)", example: "1" },
    ],
    handler: paymentVerify,
    outputExample: {
      verdict: "paid", readyToRelease: true, txHash: "0xabc...", txStatus: "success",
      blockNumber: 65596817, confirmations: 12, confirmed: true,
      expectations: { to: "0x93Be7f04DE2FD79379F910f598D13e16E5d8e867", amountUsdc: "0.01", minConfirmations: 1 },
      payer: "0x111...", receivedUsdc: "0.01", deltaUsdc: "0", matchedTransfers: 1,
      source: { chain: "base", chainId: 8453 }, checkedAt: "2026-12-08T03:40:00.000Z",
    },
  },
  {
    path: "/v1/token-safety",
    operationId: "token_safety_check",
    l402: true,
    priceAtomic: "10000",
    priceUsd: "0.01",
    description:
      "Safety-check a Base token contract before trading or accepting it as payment: DEX liquidity " +
      "and pair data (DexScreener), honeypot/tax/ownership signals and holder concentration (GoPlus), " +
      "and source-verification status (Blockscout), combined into a transparent rule-based risk score " +
      "(0-100) with explicit flags. Missing upstream fields are null, never invented. Costs $0.01 USDC " +
      "per call via x402, or the sats equivalent via L402 (Lightning); invalid input is not charged.",
    params: [
      { name: "address", required: true, description: "Base token contract address", example: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
    ],
    handler: tokenSafety,
    outputExample: {
      address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      token: { name: "USD Coin", symbol: "USDC" },
      riskScore: 96, riskLevel: "low", flags: [{ level: "low", message: "Proxy contract: logic can be upgraded." }],
      market: { pairCount: 120, totalLiquidityUsd: 50000000, topPair: { dexId: "uniswap", liquidityUsd: 20000000, priceUsd: "1.00" } },
      security: { isHoneypot: false, buyTaxPercent: 0, sellTaxPercent: 0, isOpenSource: true },
      holders: { holderCount: 12660220, top10HolderPercent: 30.1 },
      partialData: false, checkedAt: "2026-12-08T03:40:00.000Z",
    },
  },
  {
    path: "/v1/wallet-profile",
    operationId: "wallet_profile",
    l402: true,
    priceAtomic: "10000",
    priceUsd: "0.01",
    description:
      "Profile a Base address in one call: ETH and USDC balances, transaction count, contract-or-EOA " +
      "flag, and the most recent USDC transfers (direction, counterparty, amount, timestamp, explorer " +
      "link) from Blockscout with an on-chain log-scan fallback. Use it to sanity-check a counterparty " +
      "before paying or shipping. Costs $0.01 USDC per call via x402, or the sats equivalent via L402 " +
      "(Lightning); invalid input is not charged.",
    params: [
      { name: "address", required: true, description: "Base EVM address to profile", example: "0x93Be7f04DE2FD79379F910f598D13e16E5d8e867" },
      { name: "limit", required: false, description: "Max recent transfers returned, 1-50 (default 10)", example: "10" },
    ],
    handler: walletProfile,
    outputExample: {
      address: "0x93Be7f04DE2FD79379F910f598D13e16E5d8e867", isContract: false,
      ethBalance: "0.0123", usdcBalance: "1.5", txCount: 42, atBlock: 65596817,
      recentUsdcTransfers: [{ txHash: "0xabc...", timeIso: "2026-12-08T03:00:00.000Z", direction: "in", counterparty: "0x111...", amountUsdc: "0.01" }],
      transferSource: "blockscout", checkedAt: "2026-12-08T03:40:00.000Z",
    },
  },
];

function bazaarExtension(route) {
  const queryParams = {};
  const schemaProps = {};
  const required = [];
  for (const p of route.params) {
    queryParams[p.name] = { type: "string", required: p.required, description: p.description, example: p.example };
    schemaProps[p.name] = { type: "string" };
    if (p.required) required.push(p.name);
  }
  return {
    discoverable: true,
    info: {
      input: { type: "http", method: "GET", queryParams },
      output: { type: "json", example: route.outputExample },
    },
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        input: {
          type: "object",
          properties: {
            type: { type: "string", const: "http" },
            method: { type: "string", const: "GET" },
            queryParams: { type: "object", properties: schemaProps, required },
          },
          required: ["type", "method", "queryParams"],
        },
        output: {
          type: "object",
          properties: {
            type: { type: "string", const: "json" },
            example: { type: "object" },
          },
        },
      },
    },
  };
}

function buildRequirementsV2(cfg, route) {
  return {
    scheme: "exact",
    network: cfg.caip2,
    amount: route.priceAtomic,
    asset: cfg.usdc,
    payTo: cfg.payTo,
    maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
    extra: { name: cfg.usdcName, version: "2" },
  };
}

function buildRequirementsV1(cfg, route, resourceUrl) {
  return {
    scheme: "exact",
    network: cfg.v1Name,
    maxAmountRequired: route.priceAtomic,
    amount: route.priceAtomic,
    resource: resourceUrl,
    description: route.description,
    mimeType: "application/json",
    payTo: cfg.payTo,
    maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
    asset: cfg.usdc,
    extra: { name: cfg.usdcName, version: "2" },
  };
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, WWW-Authenticate",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "PAYMENT-SIGNATURE, X-PAYMENT, Authorization, Content-Type",
};

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function challengeResponse(cfg, route, baseUrl, error) {
  const resourceUrl = baseUrl + route.path;
  const v2 = buildRequirementsV2(cfg, route);
  const headerJson = {
    x402Version: 2,
    error,
    resource: { url: resourceUrl, description: route.description, mimeType: "application/json" },
    accepts: [v2],
    extensions: { bazaar: bazaarExtension(route) },
  };
  // Body carries both the v2 entry (first) and a v1 entry for legacy body-parsing clients.
  const bodyJson = { ...headerJson, accepts: [v2, buildRequirementsV1(cfg, route, resourceUrl)] };
  return new Response(JSON.stringify(bodyJson), {
    status: 402,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "PAYMENT-REQUIRED": b64encode(JSON.stringify(headerJson)),
      ...CORS_HEADERS,
    },
  });
}

// ---------------------------------------------------------------------------
// Rate limiting & replay guard (in-memory, best-effort per instance)
// ---------------------------------------------------------------------------

const rateBuckets = new Map();
const settledNonces = new Map();

function clientIp(request) {
  return (
    request.headers.get("cf-connecting-ip") ||
    (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    request.headers.get("x-client-ip") ||
    "unknown"
  );
}

function rateCheck(ip, kind) {
  const now = Date.now();
  if (rateBuckets.size > 10000) {
    for (const [k, v] of rateBuckets) if (now - v.windowStart >= RATE_WINDOW_MS) rateBuckets.delete(k);
  }
  let b = rateBuckets.get(ip);
  if (!b || now - b.windowStart >= RATE_WINDOW_MS) {
    b = { windowStart: now, requests: 0, paidExecutions: 0 };
    rateBuckets.set(ip, b);
  }
  if (kind === "request") {
    b.requests++;
    return b.requests <= RATE_MAX_REQUESTS;
  }
  b.paidExecutions++;
  return b.paidExecutions <= RATE_MAX_PAID_EXECUTIONS;
}

function nonceKeyOf(payload, cfg) {
  const auth = payload && payload.payload && payload.payload.authorization;
  if (!auth || !auth.from || !auth.nonce) return null;
  return `${cfg.caip2}:${String(auth.from).toLowerCase()}:${String(auth.nonce).toLowerCase()}`;
}

function nonceSeen(key) {
  if (!key) return false;
  const exp = settledNonces.get(key);
  if (!exp) return false;
  if (exp < Date.now()) {
    settledNonces.delete(key);
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Facilitator calls
// ---------------------------------------------------------------------------

async function facilitatorPost(cfg, path, body) {
  const res = await fetchWithTimeout(
    cfg.facilitator + path,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    FACILITATOR_TIMEOUT_MS
  );
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`facilitator ${path} returned non-JSON (HTTP ${res.status})`);
  }
  return json;
}

// ---------------------------------------------------------------------------
// L402 channel (Bitcoin Lightning via Coinos)
//
// Protocol (Lightning Labs bLIP-0026): an unpaid request to an L402-enabled route
// gets HTTP 402 with `WWW-Authenticate: L402 macaroon="<base64>", invoice="<bolt11>"`
// alongside the x402 terms. The buyer pays the invoice and retries with
// `Authorization: L402 <macaroon>:<preimage>`. The macaroon identifier commits to the
// invoice payment hash (66 bytes: u16 version 0 + 32B payment hash + 32B token id);
// verification is sha256(preimage) == paymentHash plus macaroon signature/caveats.
// We additionally double-confirm settlement with the Coinos API and enforce
// single-use credentials (one payment = one call) via a replay store (KV when bound,
// in-memory otherwise). A credential whose handler run fails stays usable until its
// expiry so the buyer can fix the request and retry without paying twice.
// ---------------------------------------------------------------------------

const L402_TIMEOUT_MS = 15000;
const L402_PRICE_CACHE_MS = 5 * 60 * 1000;

function hexToBytes(hex) {
  const clean = String(hex).replace(/^0x/i, "");
  if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function b64EncodeBytes(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64DecodeBytes(str) {
  const clean = String(str).replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = clean + "=".repeat((4 - (clean.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concatBytes(...parts) {
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function timingSafeEqualBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function sha256Bytes(data) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, dataBytes));
}

// Macaroon v1 packet serialization: 4-hex-char packet length (incl. the 4 chars),
// then "key value\n". Signature chain: HMAC(rootKey, identifier), then
// HMAC(prevSig, caveat) per first-party caveat.
function macaroonPacket(key, valueBytes) {
  const head = new TextEncoder().encode(key + " ");
  const len = 4 + head.length + valueBytes.length + 1;
  const lenHex = len.toString(16).padStart(4, "0");
  return concatBytes(new TextEncoder().encode(lenHex), head, valueBytes, new Uint8Array([10]));
}

async function mintMacaroon(cfg, { paymentHashHex, caveats, location }) {
  const paymentHash = hexToBytes(paymentHashHex);
  if (!paymentHash || paymentHash.length !== 32) throw new Error("invalid payment hash for macaroon");
  const tokenId = crypto.getRandomValues(new Uint8Array(32));
  const identifier = concatBytes(new Uint8Array([0, 0]), paymentHash, tokenId);
  const rootKey = hexToBytes(cfg.l402.macaroonKeyHex);
  let sig = await hmacSha256(rootKey, identifier);
  for (const caveat of caveats) sig = await hmacSha256(sig, new TextEncoder().encode(caveat));
  const parts = [macaroonPacket("location", new TextEncoder().encode(location || "x402-seller"))];
  parts.push(macaroonPacket("identifier", identifier));
  for (const caveat of caveats) parts.push(macaroonPacket("cid", new TextEncoder().encode(caveat)));
  parts.push(macaroonPacket("signature", sig));
  return b64EncodeBytes(concatBytes(...parts));
}

function parseMacaroon(b64) {
  let bytes;
  try {
    bytes = b64DecodeBytes(b64);
  } catch {
    return null;
  }
  const packets = [];
  let off = 0;
  while (off < bytes.length) {
    if (off + 4 > bytes.length) return null;
    const lenHex = new TextDecoder().decode(bytes.slice(off, off + 4));
    if (!/^[0-9a-fA-F]{4}$/.test(lenHex)) return null;
    const len = Number.parseInt(lenHex, 16);
    if (len < 6 || off + len > bytes.length) return null;
    const packet = bytes.slice(off + 4, off + len);
    if (packet[packet.length - 1] !== 10) return null;
    const body = packet.slice(0, -1);
    const space = body.indexOf(32);
    if (space <= 0) return null;
    packets.push({
      key: new TextDecoder().decode(body.slice(0, space)),
      value: body.slice(space + 1),
    });
    off += len;
  }
  const identifier = (packets.find((p) => p.key === "identifier") || {}).value;
  const signature = (packets.find((p) => p.key === "signature") || {}).value;
  const caveats = packets.filter((p) => p.key === "cid").map((p) => new TextDecoder().decode(p.value));
  if (!identifier || identifier.length !== 66 || !signature || signature.length !== 32) return null;
  const version = (identifier[0] << 8) | identifier[1];
  if (version !== 0) return null;
  return { identifier, signature, caveats, paymentHashHex: bytesToHex(identifier.slice(2, 34)) };
}

async function verifyMacaroon(cfg, b64) {
  const parsed = parseMacaroon(b64);
  if (!parsed) return { ok: false, error: "malformed macaroon" };
  const rootKey = hexToBytes(cfg.l402.macaroonKeyHex);
  let sig = await hmacSha256(rootKey, parsed.identifier);
  for (const caveat of parsed.caveats) sig = await hmacSha256(sig, new TextEncoder().encode(caveat));
  if (!timingSafeEqualBytes(sig, parsed.signature)) return { ok: false, error: "macaroon signature invalid" };
  const caveats = {};
  for (const c of parsed.caveats) {
    const eq = c.indexOf("=");
    if (eq > 0) caveats[c.slice(0, eq)] = c.slice(eq + 1);
  }
  return { ok: true, paymentHashHex: parsed.paymentHashHex, caveats };
}

function parseL402Credential(authHeader) {
  const m = String(authHeader || "").match(/^(?:L402|LSAT)\s+(\S+)$/i);
  if (!m) return null;
  const token = m[1];
  const idx = token.indexOf(":");
  if (idx <= 0 || idx === token.length - 1) return null;
  return { macaroon: token.slice(0, idx), preimage: token.slice(idx + 1) };
}

function parsePreimage(str) {
  const s = String(str || "").trim();
  if (/^[0-9a-fA-F]{64}$/.test(s)) return hexToBytes(s);
  try {
    const bytes = b64DecodeBytes(s);
    return bytes.length === 32 ? bytes : null;
  } catch {
    return null;
  }
}

// --- Coinos API client (https://coinos.io/api; docs: coinos.io/docs) ---

const coinosTokenCache = new Map();

async function coinosToken(cfg, forceRefresh = false) {
  if (cfg.l402.token) return cfg.l402.token;
  const cacheKey = `${cfg.l402.apiUrl}|${cfg.l402.username}`;
  const cached = coinosTokenCache.get(cacheKey);
  if (cached && !forceRefresh) return cached;
  const res = await fetchWithTimeout(
    cfg.l402.apiUrl + "/login",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: cfg.l402.username, password: cfg.l402.password }),
    },
    L402_TIMEOUT_MS
  );
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || !json.token) throw new Error(`coinos login failed (HTTP ${res.status})`);
  coinosTokenCache.set(cacheKey, json.token);
  return json.token;
}

async function coinosFetch(cfg, path, options = {}) {
  const attempt = async (token) =>
    fetchWithTimeout(
      cfg.l402.apiUrl + path,
      {
        ...options,
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(options.headers || {}),
        },
      },
      L402_TIMEOUT_MS
    );
  // Invoice fetch is public on Coinos; without API auth we call it unauthenticated.
  let res = await attempt(cfg.l402.hasApiAuth ? await coinosToken(cfg) : null);
  if (res.status === 401 && cfg.l402.hasApiAuth && !cfg.l402.token) res = await attempt(await coinosToken(cfg, true));
  const json = await res.json().catch(() => null);
  return { res, json };
}

async function coinosCreateInvoice(cfg, { amountSats, memo }) {
  const { res, json } = await coinosFetch(cfg, "/invoice", {
    method: "POST",
    body: JSON.stringify({
      invoice: { type: "lightning", amount: amountSats, memo, expiry: cfg.l402.invoiceExpirySec },
    }),
  });
  const bolt11 = json && (json.text || json.hash);
  const paymentHash = json && json.paymentHash;
  if (!res.ok || !bolt11 || !/^[0-9a-fA-F]{64}$/.test(String(paymentHash || ""))) {
    throw new Error(`coinos invoice creation failed (HTTP ${res.status})`);
  }
  return {
    invoiceId: json.id || null,
    bolt11: String(bolt11),
    paymentHashHex: String(paymentHash).toLowerCase(),
    amountSats: Number(json.amount) || amountSats,
  };
}

async function coinosGetInvoice(cfg, paymentHashHex, invoiceId) {
  // Fetch by invoice id first: verified live 2026-12-08 that Coinos serves
  // GET /invoice/<id> and /invoice/<bolt11> publicly, while a bare payment-hash
  // lookup is unreliable. Payment-hash lookup stays as a secondary attempt.
  const keys = [invoiceId, paymentHashHex].filter(Boolean);
  let lastStatus = 0;
  for (const key of keys) {
    const { res, json } = await coinosFetch(cfg, `/invoice/${encodeURIComponent(key)}`);
    lastStatus = res.status;
    if (res.ok && json) return json;
    if (res.status !== 404) break;
  }
  throw new Error(`coinos invoice lookup failed (HTTP ${lastStatus})`);
}

// LNURL-pay fallback minting (no Coinos credentials): resolve our lightning
// address, request an invoice from its callback, then read the invoice record
// back publicly to learn paymentHash/id/expiry. Verified live 2026-12-08
// against pencil@coinos.io (minSendable 1000 msat, commentAllowed 512).
const lnurlCallbackCache = new Map();

async function lnurlMintInvoice(cfg, { amountSats, memo }) {
  const addr = cfg.l402.lightningAddress;
  const at = addr.lastIndexOf("@");
  if (at <= 0) throw new Error("invalid lightning address for LNURL minting");
  const user = addr.slice(0, at);
  const domain = addr.slice(at + 1);
  let callback = cfg.l402.lnurlCallback
    ? { url: cfg.l402.lnurlCallback, minSendable: 1000, maxSendable: 100000000000 }
    : lnurlCallbackCache.get(addr);
  if (!callback) {
    const res = await fetchWithTimeout(`https://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`, {}, L402_TIMEOUT_MS);
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || json.tag !== "payRequest" || !json.callback) {
      throw new Error(`lnurlp resolve failed (HTTP ${res.status})`);
    }
    callback = { url: String(json.callback), minSendable: Number(json.minSendable || 0), maxSendable: Number(json.maxSendable || 0) };
    lnurlCallbackCache.set(addr, callback);
  }
  const amountMsat = amountSats * 1000;
  if (amountMsat < callback.minSendable || (callback.maxSendable && amountMsat > callback.maxSendable)) {
    throw new Error("amount outside LNURL sendable range");
  }
  const cbUrl = new URL(callback.url);
  cbUrl.searchParams.set("amount", String(amountMsat));
  if (memo) cbUrl.searchParams.set("comment", memo.slice(0, 512));
  const cbRes = await fetchWithTimeout(cbUrl.toString(), {}, L402_TIMEOUT_MS);
  const cbJson = await cbRes.json().catch(() => null);
  const bolt11 = cbJson && cbJson.pr;
  if (!cbRes.ok || !bolt11) throw new Error(`lnurl invoice request failed (HTTP ${cbRes.status})`);
  // Read the invoice record back (public) for paymentHash/id/expiry.
  const { res, json } = await coinosFetch(cfg, `/invoice/${encodeURIComponent(bolt11)}`);
  const paymentHash = json && json.paymentHash;
  if (!res.ok || !/^[0-9a-fA-F]{64}$/.test(String(paymentHash || ""))) {
    throw new Error(`lnurl invoice readback failed (HTTP ${res.status})`);
  }
  const createdMs = Number(json.created || Date.now());
  const expirySec = Number(json.expiry || 0);
  return {
    invoiceId: json.id || null,
    bolt11: String(bolt11),
    paymentHashHex: String(paymentHash).toLowerCase(),
    amountSats: Number(json.amount) || amountSats,
    expiryEpochSec: expirySec > 0 ? Math.floor(createdMs / 1000) + expirySec : Math.floor(Date.now() / 1000) + cfg.l402.invoiceExpirySec,
  };
}

// --- Pricing: 0.01 USD worth of sats at the live BTC price (min 10 sats) ---

let l402PriceCache = null;

async function l402PriceSats(cfg) {
  if (cfg.l402.priceSatsOverride) {
    return { sats: Math.max(cfg.l402.minSats, cfg.l402.priceSatsOverride), btcUsd: null, source: "fixed-override" };
  }
  const now = Date.now();
  if (l402PriceCache && l402PriceCache.url === cfg.l402.btcPriceUrl && now - l402PriceCache.at < L402_PRICE_CACHE_MS) {
    return l402PriceCache.value;
  }
  try {
    const res = await fetchWithTimeout(cfg.l402.btcPriceUrl, {}, 8000);
    const json = await res.json();
    const usd = Number(json && json.bitcoin && json.bitcoin.usd);
    if (!res.ok || !Number.isFinite(usd) || usd <= 0) throw new Error("bad price feed");
    const sats = Math.max(cfg.l402.minSats, Math.ceil((0.01 / usd) * 1e8));
    const value = { sats, btcUsd: usd, source: "coingecko" };
    l402PriceCache = { url: cfg.l402.btcPriceUrl, at: now, value };
    return value;
  } catch {
    if (l402PriceCache && l402PriceCache.url === cfg.l402.btcPriceUrl) return { ...l402PriceCache.value, source: "stale-cache" };
    return { sats: Math.max(cfg.l402.minSats, cfg.l402.fallbackSats), btcUsd: null, source: "fallback" };
  }
}

// --- Replay store: one payment hash buys exactly one successful call ---

const l402UsedMemory = new Map(); // paymentHashHex -> expiresAtMs

async function l402UsedHas(cfg, paymentHashHex) {
  if (cfg.l402Kv) return Boolean(await cfg.l402Kv.get(`l402:used:${paymentHashHex}`));
  const exp = l402UsedMemory.get(paymentHashHex);
  if (!exp) return false;
  if (exp < Date.now()) {
    l402UsedMemory.delete(paymentHashHex);
    return false;
  }
  return true;
}

async function l402UsedMark(cfg, paymentHashHex, ttlSec) {
  if (cfg.l402Kv) {
    await cfg.l402Kv.put(`l402:used:${paymentHashHex}`, "1", { expirationTtl: Math.max(60, ttlSec) });
    return;
  }
  if (l402UsedMemory.size > 10000) {
    const now = Date.now();
    for (const [k, v] of l402UsedMemory) if (v < now) l402UsedMemory.delete(k);
  }
  l402UsedMemory.set(paymentHashHex, Date.now() + ttlSec * 1000);
}

async function l402UsedUnmark(cfg, paymentHashHex) {
  if (cfg.l402Kv) {
    await cfg.l402Kv.delete(`l402:used:${paymentHashHex}`);
    return;
  }
  l402UsedMemory.delete(paymentHashHex);
}

// Sales attribution is best-effort bookkeeping. A KV outage or malformed
// existing counter must never change the result delivered to a paid buyer.
async function recordSale(cfg, route, { rail, payer = null, txHash = null }) {
  if (!cfg.l402Kv) return;
  try {
    const count = async (key) => {
      const raw = await cfg.l402Kv.get(key);
      const current = Number(raw);
      const next = Number.isSafeInteger(current) && current >= 0 ? current + 1 : 1;
      await cfg.l402Kv.put(key, String(next));
    };
    const endpointKey = `sales:${route.path}`;
    await count(`${endpointKey}:count`);
    await cfg.l402Kv.put(
      `${endpointKey}:last`,
      JSON.stringify({ ts: new Date().toISOString(), rail, payer: payer || null, txHash: txHash || null })
    );
    await count("sales:total:count");
  } catch {
    // Logging must not break a successful paid response.
  }
}

// --- Challenge construction ---

async function buildL402Terms(cfg, route, baseUrl) {
  const price = await l402PriceSats(cfg);
  const memo = `x402-seller L402 ${route.path}`;
  let invoice;
  let expiresAtSec;
  if (cfg.l402.hasApiAuth) {
    invoice = await coinosCreateInvoice(cfg, { amountSats: price.sats, memo });
    expiresAtSec = Math.floor(Date.now() / 1000) + cfg.l402.invoiceExpirySec;
  } else {
    invoice = await lnurlMintInvoice(cfg, { amountSats: price.sats, memo });
    // LNURL invoices carry their own (longer) expiry; bind the macaroon to it so
    // a paid invoice never outlives its credential.
    expiresAtSec = invoice.expiryEpochSec;
  }
  const caveats = [
    `endpoint=${route.path}`,
    `amount_sats=${invoice.amountSats}`,
    `expiry=${expiresAtSec}`,
    "uses=1",
  ];
  if (invoice.invoiceId) caveats.push(`invoice_id=${invoice.invoiceId}`);
  const location = (() => {
    try {
      return new URL(baseUrl).host;
    } catch {
      return "x402-seller";
    }
  })();
  const macaroon = await mintMacaroon(cfg, { paymentHashHex: invoice.paymentHashHex, caveats, location });
  return {
    macaroon,
    invoice: invoice.bolt11,
    paymentHash: invoice.paymentHashHex,
    invoiceId: invoice.invoiceId,
    amountSats: invoice.amountSats,
    btcUsd: price.btcUsd,
    priceSource: price.source,
    expiresAt: new Date(expiresAtSec * 1000).toISOString(),
  };
}

function l402BodyBlock(cfg, terms) {
  return {
    scheme: "L402",
    network: "bitcoin-lightning",
    macaroon: terms.macaroon,
    invoice: terms.invoice,
    paymentHash: terms.paymentHash,
    amountSats: terms.amountSats,
    priceUsd: "0.01",
    btcUsd: terms.btcUsd,
    priceSource: terms.priceSource,
    lightningAddress: cfg.l402.lightningAddress,
    expiresAt: terms.expiresAt,
    instructions:
      "Pay the BOLT11 invoice, then retry this request with header " +
      "Authorization: L402 <macaroon>:<preimage> (preimage as 64-char hex). " +
      "Each credential buys exactly one successful call and expires with the invoice.",
  };
}

function dualChallengeWithTerms(cfg, route, baseUrl, error, terms) {
  const resourceUrl = baseUrl + route.path;
  const v2 = buildRequirementsV2(cfg, route);
  const headerJson = {
    x402Version: 2,
    error,
    resource: { url: resourceUrl, description: route.description, mimeType: "application/json" },
    accepts: [v2],
    extensions: { bazaar: bazaarExtension(route) },
  };
  const bodyJson = {
    ...headerJson,
    accepts: [v2, buildRequirementsV1(cfg, route, resourceUrl)],
    l402: l402BodyBlock(cfg, terms),
  };
  return new Response(JSON.stringify(bodyJson), {
    status: 402,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "PAYMENT-REQUIRED": b64encode(JSON.stringify(headerJson)),
      "WWW-Authenticate": `L402 macaroon="${terms.macaroon}", invoice="${terms.invoice}"`,
      ...CORS_HEADERS,
    },
  });
}

async function dualChallengeResponse(cfg, route, baseUrl, error) {
  try {
    const terms = await buildL402Terms(cfg, route, baseUrl);
    return dualChallengeWithTerms(cfg, route, baseUrl, error, terms);
  } catch {
    // Lightning channel unavailable right now: fall back to the x402-only challenge
    // so the USDC path keeps working; note the degradation in the body.
    const res = challengeResponse(cfg, route, baseUrl, error);
    const body = await res.json();
    body.l402 = { scheme: "L402", available: false, reason: "lightning channel temporarily unavailable" };
    return new Response(JSON.stringify(body), { status: 402, headers: res.headers });
  }
}

// --- L402 paid handling: verify credential -> confirm settlement -> run handler ---

async function handleL402Paid(request, cfg, route, url, authHeader) {
  const baseUrl = baseUrlFor(request, cfg);
  const credential = parseL402Credential(authHeader);
  if (!credential) {
    return dualChallengeResponse(cfg, route, baseUrl, "malformed L402 credential: expected Authorization: L402 <macaroon>:<preimage>");
  }
  const verified = await verifyMacaroon(cfg, credential.macaroon);
  if (!verified.ok) {
    return dualChallengeResponse(cfg, route, baseUrl, `L402 credential rejected: ${verified.error}`);
  }
  const { paymentHashHex, caveats } = verified;
  if (caveats.endpoint !== route.path) {
    return dualChallengeResponse(cfg, route, baseUrl, "L402 credential rejected: macaroon is bound to a different endpoint");
  }
  const expirySec = Number.parseInt(caveats.expiry || "", 10);
  if (!Number.isSafeInteger(expirySec) || expirySec * 1000 <= Date.now()) {
    return dualChallengeResponse(cfg, route, baseUrl, "L402 credential rejected: macaroon expired");
  }
  const amountSats = Number.parseInt(caveats.amount_sats || "", 10);
  if (!Number.isSafeInteger(amountSats) || amountSats <= 0) {
    return dualChallengeResponse(cfg, route, baseUrl, "L402 credential rejected: bad amount caveat");
  }
  const preimage = parsePreimage(credential.preimage);
  if (!preimage || bytesToHex(await sha256Bytes(preimage)) !== paymentHashHex) {
    return dualChallengeResponse(cfg, route, baseUrl, "L402 credential rejected: preimage does not match the invoice payment hash");
  }
  if (await l402UsedHas(cfg, paymentHashHex)) {
    return jsonResponse({ error: "l402_credential_already_used", charged: false }, 409);
  }
  if (!rateCheck(clientIp(request), "paid")) {
    return jsonResponse({ error: "rate_limited", charged: false }, 429);
  }

  // Double-confirm settlement with Coinos: the preimage proves payment
  // cryptographically, the API check confirms our custodial balance was credited.
  let invoice;
  try {
    invoice = await coinosGetInvoice(cfg, paymentHashHex, caveats.invoice_id || null);
  } catch (e) {
    return jsonResponse({ error: "lightning_provider_unavailable", detail: String(e.message || e), charged: false }, 502);
  }
  const received = Number(invoice.received || 0);
  const invoiceAmount = Number(invoice.amount || 0);
  // Binding checks: the fetched invoice must be the one the macaroon commits to,
  // and (when the record names its owner) it must belong to our Coinos account.
  const invoicePaymentHash = String(invoice.paymentHash || "").toLowerCase();
  if (invoicePaymentHash && invoicePaymentHash !== paymentHashHex) {
    return dualChallengeResponse(cfg, route, baseUrl, "L402 credential rejected: invoice record does not match macaroon payment hash");
  }
  const invoiceOwner = invoice.user && invoice.user.username;
  if (invoiceOwner && String(invoiceOwner).toLowerCase() !== cfg.l402.username.toLowerCase()) {
    return dualChallengeResponse(cfg, route, baseUrl, "L402 credential rejected: invoice does not belong to this service");
  }
  if (invoiceAmount !== amountSats || received < amountSats) {
    // Re-issue the SAME challenge (same macaroon + invoice) so a buyer whose
    // payment is still settling can simply retry; do not mint a second invoice.
    const terms = {
      macaroon: credential.macaroon,
      invoice: String(invoice.text || invoice.hash || ""),
      paymentHash: paymentHashHex,
      invoiceId: invoice.id || caveats.invoice_id || null,
      amountSats,
      btcUsd: null,
      priceSource: "existing-invoice",
      expiresAt: new Date(expirySec * 1000).toISOString(),
    };
    return dualChallengeWithTerms(cfg, route, baseUrl, "lightning invoice not settled yet; pay it, then retry with the same credential", terms);
  }

  // Mark used before running the handler; unmark on handler failure so the buyer
  // can fix the request and retry with the same credential until expiry.
  const ttlSec = Math.max(60, expirySec - Math.floor(Date.now() / 1000));
  await l402UsedMark(cfg, paymentHashHex, ttlSec);
  let result;
  try {
    result = await route.handler(url.searchParams, cfg);
  } catch (e) {
    result = { status: 502, body: { error: "handler_failed", detail: String(e.message || e), charged: false } };
  }
  if (result.status >= 400) {
    await l402UsedUnmark(cfg, paymentHashHex);
    return jsonResponse({ ...result.body, charged: false, l402CredentialReusableUntil: new Date(expirySec * 1000).toISOString() }, result.status);
  }

  const body = {
    ...result.body,
    payment: {
      method: "l402",
      network: "bitcoin-lightning",
      amountSats,
      amountUsd: route.priceUsd,
      paymentHash: paymentHashHex,
      invoiceId: invoice.id || caveats.invoice_id || null,
      lightningAddress: cfg.l402.lightningAddress,
    },
  };
  await recordSale(cfg, route, { rail: "l402" });
  return jsonResponse(body, 200);
}

// ---------------------------------------------------------------------------
// Paid route handling: verify -> run handler -> settle -> deliver
// ---------------------------------------------------------------------------

async function handlePaid(request, cfg, route, url) {
  const baseUrl = baseUrlFor(request, cfg);
  const l402EnabledForRoute = Boolean(route.l402 && cfg.l402.enabled);
  const authHeader = request.headers.get("authorization") || "";
  if (l402EnabledForRoute && /^(?:L402|LSAT)\s+\S+/i.test(authHeader)) {
    return handleL402Paid(request, cfg, route, url, authHeader);
  }
  const sigHeader = request.headers.get("payment-signature");
  const xPayHeader = request.headers.get("x-payment");
  const raw = sigHeader || xPayHeader;
  if (!raw) {
    if (l402EnabledForRoute) {
      return dualChallengeResponse(
        cfg,
        route,
        baseUrl,
        "payment required: retry with x402 PAYMENT-SIGNATURE (USDC on Base) or L402 Authorization (Lightning sats)"
      );
    }
    return challengeResponse(cfg, route, baseUrl, "PAYMENT-SIGNATURE header is required");
  }
  const version = sigHeader ? 2 : 1;

  let payload;
  try {
    payload = JSON.parse(b64decode(raw));
    if (!payload || typeof payload !== "object") throw new Error("not an object");
  } catch {
    return challengeResponse(cfg, route, baseUrl, "malformed payment header: expected base64-encoded JSON payment payload");
  }

  const resourceUrl = baseUrl + route.path;
  const v2req = buildRequirementsV2(cfg, route);
  const v1req = buildRequirementsV1(cfg, route, resourceUrl);

  if (version === 2) {
    const acc = payload.accepted || {};
    const mismatch =
      acc.scheme !== v2req.scheme ||
      acc.network !== v2req.network ||
      String(acc.asset || "").toLowerCase() !== v2req.asset.toLowerCase() ||
      String(acc.payTo || "").toLowerCase() !== v2req.payTo.toLowerCase() ||
      String(acc.amount || "") !== v2req.amount;
    if (mismatch) {
      return challengeResponse(cfg, route, baseUrl, "payment does not match this route's requirements (scheme/network/asset/payTo/amount)");
    }
  } else {
    const auth = (payload.payload && payload.payload.authorization) || {};
    if (payload.scheme && payload.scheme !== "exact") {
      return challengeResponse(cfg, route, baseUrl, "unsupported payment scheme");
    }
    if (auth.to && String(auth.to).toLowerCase() !== cfg.payTo.toLowerCase()) {
      return challengeResponse(cfg, route, baseUrl, "payment authorization recipient does not match payTo");
    }
    if (auth.value !== undefined && String(auth.value) !== route.priceAtomic) {
      return challengeResponse(cfg, route, baseUrl, "payment authorization amount does not match price");
    }
  }

  const nKey = nonceKeyOf(payload, cfg);
  if (nonceSeen(nKey)) {
    return jsonResponse({ error: "payment_already_used", charged: false }, 409);
  }

  if (!rateCheck(clientIp(request), "paid")) {
    return jsonResponse({ error: "rate_limited", charged: false }, 429);
  }

  const facilitatorBody = {
    x402Version: version,
    paymentPayload: payload,
    paymentRequirements: version === 2 ? v2req : v1req,
  };

  let verified;
  try {
    verified = await facilitatorPost(cfg, "/verify", facilitatorBody);
  } catch (e) {
    return jsonResponse({ error: "facilitator_unavailable", detail: String(e.message || e), charged: false }, 502);
  }
  if (!verified || verified.isValid !== true) {
    return challengeResponse(cfg, route, baseUrl, (verified && verified.invalidReason) || "payment verification failed");
  }

  // Verified but not yet settled: run the handler. On handler failure the buyer is not charged.
  let result;
  try {
    result = await route.handler(url.searchParams, cfg);
  } catch (e) {
    result = { status: 502, body: { error: "handler_failed", detail: String(e.message || e), charged: false } };
  }
  if (result.status >= 400) {
    const body = { ...result.body, charged: false };
    return jsonResponse(body, result.status);
  }

  let settled;
  try {
    settled = await facilitatorPost(cfg, "/settle", facilitatorBody);
  } catch (e) {
    return jsonResponse({ error: "facilitator_unavailable", detail: String(e.message || e), charged: false }, 502);
  }
  if (!settled || settled.success !== true) {
    return challengeResponse(cfg, route, baseUrl, (settled && settled.errorReason) || "payment settlement failed");
  }

  if (nKey) settledNonces.set(nKey, Date.now() + NONCE_TTL_MS);
  const paymentHeader = b64encode(JSON.stringify(settled));
  const body = {
    ...result.body,
    payment: {
      transaction: settled.transaction || null,
      payer: settled.payer || null,
      network: settled.network || cfg.caip2,
      amountUsdc: route.priceUsd,
      explorer: settled.transaction ? `${cfg.explorer}/tx/${settled.transaction}` : null,
    },
  };
  await recordSale(cfg, route, {
    rail: "x402",
    payer: settled.payer || verified.payer || null,
    txHash: settled.transaction || settled.txHash || null,
  });
  return jsonResponse(body, 200, {
    "PAYMENT-RESPONSE": paymentHeader,
    "X-PAYMENT-RESPONSE": paymentHeader,
  });
}

// ---------------------------------------------------------------------------
// Free routes: info, health, OpenAPI, well-known, llms.txt
// ---------------------------------------------------------------------------

function serviceInfo(cfg, baseUrl, l402Price = null) {
  return {
    service: SERVICE.name,
    version: SERVICE.version,
    description: SERVICE.description,
    payment: {
      protocol: "x402",
      x402Version: 2,
      network: cfg.caip2,
      asset: cfg.usdc,
      assetSymbol: "USDC",
      payTo: cfg.payTo,
      facilitator: cfg.facilitator,
      note: "Call a paid route without payment to receive HTTP 402 with machine-readable terms (PAYMENT-REQUIRED header). Sign the exact USDC amount and retry with PAYMENT-SIGNATURE. Calls that fail on this service are not charged.",
    },
    l402: cfg.l402.enabled
      ? {
          protocol: "L402",
          network: "bitcoin-lightning",
          lightningAddress: cfg.l402.lightningAddress,
          priceUsd: "0.01",
          priceSats: l402Price ? l402Price.sats : null,
          btcUsd: l402Price ? l402Price.btcUsd : null,
          priceSource: l402Price ? l402Price.source : null,
          endpoints: ROUTES.filter((r) => r.l402).map((r) => r.path),
          note: "On L402 endpoints the 402 response also carries WWW-Authenticate: L402 macaroon/invoice. Pay the BOLT11 invoice and retry with Authorization: L402 <macaroon>:<preimage hex>. Each credential buys one successful call; a failed call leaves the credential reusable until expiry.",
        }
      : { protocol: "L402", enabled: false },
    endpoints: ROUTES.map((r) => ({
      method: "GET",
      path: r.path,
      url: baseUrl + r.path,
      priceUsd: r.priceUsd,
      paymentMethods: r.l402 && cfg.l402.enabled ? ["x402", "l402"] : ["x402"],
      ...(r.l402 && cfg.l402.enabled ? { priceSats: l402Price ? l402Price.sats : null } : {}),
      description: r.description,
      params: r.params,
    })),
    freeEndpoints: ["/", "/health", "/openapi.json", "/.well-known/x402", "/llms.txt"],
    checkedAt: new Date().toISOString(),
  };
}

function openApiDoc(cfg, baseUrl, l402Price = null) {
  const paths = {};
  for (const r of ROUTES) {
    const l402ForRoute = Boolean(r.l402 && cfg.l402.enabled);
    paths[r.path] = {
      get: {
        operationId: r.operationId,
        summary: r.description.split(". ")[0] + ".",
        description: r.description,
        "x-payment-info": {
          price: { mode: "fixed", currency: "USD", amount: r.priceUsd },
          protocols: [{ x402: {} }],
        },
        ...(l402ForRoute
          ? {
              "x-l402": {
                scheme: "L402",
                network: "bitcoin-lightning",
                priceUsd: r.priceUsd,
                priceSats: l402Price ? l402Price.sats : null,
                btcUsd: l402Price ? l402Price.btcUsd : null,
                lightningAddress: cfg.l402.lightningAddress,
                challengeHeader: 'WWW-Authenticate: L402 macaroon="<base64>", invoice="<bolt11>"',
                credentialHeader: "Authorization: L402 <macaroon>:<preimage hex>",
                singleUse: true,
              },
            }
          : {}),
        parameters: r.params.map((p) => ({
          name: p.name,
          in: "query",
          required: p.required,
          schema: { type: "string" },
          description: p.description,
          example: p.example,
        })),
        responses: {
          "200": { description: "Result (payment settled; PAYMENT-RESPONSE header carries the settlement transaction for x402)" },
          "400": { description: "Invalid input (not charged)" },
          "402": {
            description: l402ForRoute
              ? "Payment Required (x402 terms in the PAYMENT-REQUIRED header; L402 macaroon + Lightning invoice in the WWW-Authenticate header)"
              : "Payment Required (x402 terms in the PAYMENT-REQUIRED header)",
          },
          "409": { description: "Payment credential already used (not charged again)" },
          "502": { description: "Upstream/facilitator failure (not charged)" },
        },
      },
    };
  }
  paths["/health"] = { get: { operationId: "health", responses: { "200": { description: "OK (free)" } } } };
  paths["/"] = { get: { operationId: "service_info", responses: { "200": { description: "Service info (free)" } } } };
  return {
    openapi: "3.1.0",
    info: {
      title: "x402-seller — pay-per-call data services (x402 USDC + L402 Lightning)",
      version: SERVICE.version,
      description: SERVICE.description,
    },
    servers: [{ url: baseUrl }],
    paths,
  };
}

function llmsTxt(cfg, baseUrl, l402Price = null) {
  const lines = [
    "# x402-seller",
    "",
    SERVICE.description,
    "",
    `Payment (x402): x402 v2, USDC on Base (${cfg.caip2}), asset ${cfg.usdc}, payTo ${cfg.payTo}, facilitator ${cfg.facilitator}.`,
    "How to pay with x402: GET a paid route without payment -> HTTP 402 with PAYMENT-REQUIRED header (base64 JSON terms) -> sign the exact USDC EIP-3009 authorization -> retry with PAYMENT-SIGNATURE header -> 200 with PAYMENT-RESPONSE header. Failed calls are not charged.",
    "",
  ];
  if (cfg.l402.enabled) {
    lines.push(
      `Payment (L402): Bitcoin Lightning, ${l402Price ? l402Price.sats : "dynamic"} sats per call (= $0.01 at the live BTC price${l402Price && l402Price.btcUsd ? `, BTC $${l402Price.btcUsd}` : ""}), lightning address ${cfg.l402.lightningAddress}. L402 is accepted on: ${ROUTES.filter((r) => r.l402).map((r) => r.path).join(", ")}.`,
      "How to pay with L402: GET an L402 endpoint without payment -> HTTP 402 with WWW-Authenticate: L402 macaroon/invoice -> pay the BOLT11 invoice -> retry with Authorization: L402 <macaroon>:<preimage hex> -> 200. Each credential buys one successful call; a failed call leaves it reusable until expiry.",
      ""
    );
  }
  lines.push("## Paid endpoints", "");
  for (const r of ROUTES) {
    const l402Note = r.l402 && cfg.l402.enabled ? ` or ${l402Price ? l402Price.sats : "dynamic"} sats via L402` : "";
    lines.push(`### GET ${baseUrl}${r.path} — $${r.priceUsd} USDC${l402Note}`);
    lines.push(r.description);
    for (const p of r.params) {
      lines.push(`- query \`${p.name}\`${p.required ? " (required)" : " (optional)"}: ${p.description}. Example: ${p.example}`);
    }
    lines.push("");
  }
  lines.push("## Free endpoints", "", `- GET ${baseUrl}/health`, `- GET ${baseUrl}/openapi.json`, `- GET ${baseUrl}/.well-known/x402`, "");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

export async function handleRequest(request, env = {}) {
  const cfg = resolveConfig(env);
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (!rateCheck(clientIp(request), "request")) {
    return jsonResponse({ error: "rate_limited", charged: false }, 429);
  }

  const route = ROUTES.find((r) => r.path === path);
  const isFreePath = ["/", "/health", "/openapi.json", "/.well-known/x402", "/.well-known/x402.json", "/.well-known/x402-service.json", "/llms.txt"].includes(path);

  if (!route && !isFreePath) {
    return jsonResponse({ error: "not_found", charged: false, hint: "See /openapi.json for available routes." }, 404);
  }
  // HEAD is allowed on free routes (health checkers); paid routes are GET-only.
  const isHead = request.method === "HEAD";
  if (request.method !== "GET" && !(isHead && isFreePath)) {
    return jsonResponse({ error: "method_not_allowed", charged: false }, 405);
  }
  const finish = (res) =>
    isHead ? new Response(null, { status: res.status, headers: res.headers }) : res;

  const baseUrl = baseUrlFor(request, cfg);
  const l402Price = cfg.l402.enabled ? await l402PriceSats(cfg) : null;
  if (path === "/health") {
    return finish(jsonResponse({ ok: true, service: SERVICE.name, version: SERVICE.version, network: cfg.caip2, l402: cfg.l402.enabled, time: new Date().toISOString() }));
  }
  if (path === "/") return finish(jsonResponse(serviceInfo(cfg, baseUrl, l402Price)));
  if (path === "/openapi.json") return finish(jsonResponse(openApiDoc(cfg, baseUrl, l402Price)));
  if (path === "/.well-known/x402" || path === "/.well-known/x402.json") {
    return finish(jsonResponse({ version: 1, resources: ROUTES.map((r) => baseUrl + r.path) }));
  }
  if (path === "/.well-known/x402-service.json") {
    return finish(jsonResponse(serviceInfo(cfg, baseUrl, l402Price)));
  }
  if (path === "/llms.txt") {
    return finish(new Response(llmsTxt(cfg, baseUrl, l402Price), {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS },
    }));
  }

  return handlePaid(request, cfg, route, url);
}

export const _internals = {
  SERVICE,
  ROUTES,
  NETWORKS,
  resolveConfig,
  buildRequirementsV2,
  buildRequirementsV1,
  bazaarExtension,
  formatAtomic,
  parseUsdcToAtomic,
  validatePublicUrl,
  extractFromHtml,
  summarizeText,
  decodeTransferLog,
  rpcCall,
  handlers: { usdcReceipt, summarize, usdcFlow, paymentVerify, tokenSafety, walletProfile },
  formatUnits,
  b64encode,
  b64decode,
  l402: {
    mintMacaroon,
    parseMacaroon,
    verifyMacaroon,
    parseL402Credential,
    parsePreimage,
    l402PriceSats,
    buildL402Terms,
    coinosCreateInvoice,
    coinosGetInvoice,
    lnurlMintInvoice,
    hexToBytes,
    bytesToHex,
    sha256Bytes,
  },
};

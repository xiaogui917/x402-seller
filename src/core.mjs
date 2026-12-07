// x402-seller core: x402 v2 (with v1 compatibility) pay-per-call seller for Base USDC.
// Zero dependencies. Runs on Node 22 and Cloudflare Workers (Web-standard fetch/Request/Response).
// The server never holds a private key: a facilitator (PayAI by default) verifies and settles
// the buyer's EIP-3009 USDC authorization; funds land directly at PAY_TO.

const SERVICE = {
  name: "x402-seller",
  version: "1.1.0",
  description:
    "Pay-per-call Base USDC data services for AI agents: transaction receipt verification, " +
    "payment verdicts, token safety checks, wallet profiles, web page summarization, and address " +
    "USDC flow reports. Paid per call in USDC on Base via x402; no account, no API key. " +
    "Failed calls (4xx/5xx from this service) are not charged.",
};

const DEFAULT_PAY_TO = "0xfb6375c9b6fc6f94d9b33607dd91d1e594c0243b";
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
  return { ...net, payTo, facilitator, rpcs, logRpcs, publicBaseUrl };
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
      { name: "to", required: false, description: "Expected USDC recipient address to match against", example: "0xfb6375c9b6fc6f94d9b33607dd91d1e594c0243b" },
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
      { name: "address", required: true, description: "Base EVM address to report on", example: "0xfb6375c9b6fc6f94d9b33607dd91d1e594c0243b" },
      { name: "days", required: false, description: "Window in days, 1-30 (default 30)", example: "30" },
      { name: "limit", required: false, description: "Max transfers returned, 1-200 (default 100)", example: "100" },
    ],
    handler: usdcFlow,
    outputExample: {
      address: "0xfb6375c9b6fc6f94d9b33607dd91d1e594c0243b", windowDays: 30,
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
    priceAtomic: "10000",
    priceUsd: "0.01",
    description:
      "Decision-oriented payment check for a Base USDC transaction: given a tx hash and optional " +
      "expected recipient, expected amount and minimum confirmations, returns a strict verdict " +
      "(paid / overpaid / underpaid / wrong_recipient / pending / reverted / not_found), the payer, " +
      "the amount received, the delta versus expected, and readyToRelease (true only when the payment " +
      "satisfies expectations and is confirmed). Built for agents that must decide whether to release " +
      "goods or services. Costs $0.01 USDC per call; invalid input is not charged.",
    params: [
      { name: "tx", required: true, description: "Base transaction hash (0x + 64 hex)", example: "0x0000000000000000000000000000000000000000000000000000000000000000" },
      { name: "to", required: false, description: "Expected USDC recipient address", example: "0xfb6375c9b6fc6f94d9b33607dd91d1e594c0243b" },
      { name: "amount", required: false, description: "Expected USDC amount as a decimal, e.g. 1.23", example: "0.01" },
      { name: "minConfirmations", required: false, description: "Confirmations required for readyToRelease (default 1)", example: "1" },
    ],
    handler: paymentVerify,
    outputExample: {
      verdict: "paid", readyToRelease: true, txHash: "0xabc...", txStatus: "success",
      blockNumber: 65596817, confirmations: 12, confirmed: true,
      expectations: { to: "0xfb6375c9b6fc6f94d9b33607dd91d1e594c0243b", amountUsdc: "0.01", minConfirmations: 1 },
      payer: "0x111...", receivedUsdc: "0.01", deltaUsdc: "0", matchedTransfers: 1,
      source: { chain: "base", chainId: 8453 }, checkedAt: "2026-12-08T03:40:00.000Z",
    },
  },
  {
    path: "/v1/token-safety",
    operationId: "token_safety_check",
    priceAtomic: "10000",
    priceUsd: "0.01",
    description:
      "Safety-check a Base token contract before trading or accepting it as payment: DEX liquidity " +
      "and pair data (DexScreener), honeypot/tax/ownership signals and holder concentration (GoPlus), " +
      "and source-verification status (Blockscout), combined into a transparent rule-based risk score " +
      "(0-100) with explicit flags. Missing upstream fields are null, never invented. Costs $0.01 USDC " +
      "per call; invalid input is not charged.",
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
    priceAtomic: "10000",
    priceUsd: "0.01",
    description:
      "Profile a Base address in one call: ETH and USDC balances, transaction count, contract-or-EOA " +
      "flag, and the most recent USDC transfers (direction, counterparty, amount, timestamp, explorer " +
      "link) from Blockscout with an on-chain log-scan fallback. Use it to sanity-check a counterparty " +
      "before paying or shipping. Costs $0.01 USDC per call; invalid input is not charged.",
    params: [
      { name: "address", required: true, description: "Base EVM address to profile", example: "0xfb6375c9b6fc6f94d9b33607dd91d1e594c0243b" },
      { name: "limit", required: false, description: "Max recent transfers returned, 1-50 (default 10)", example: "10" },
    ],
    handler: walletProfile,
    outputExample: {
      address: "0xfb6375c9b6fc6f94d9b33607dd91d1e594c0243b", isContract: false,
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
  "access-control-expose-headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "PAYMENT-SIGNATURE, X-PAYMENT, Content-Type",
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
// Paid route handling: verify -> run handler -> settle -> deliver
// ---------------------------------------------------------------------------

async function handlePaid(request, cfg, route, url) {
  const baseUrl = baseUrlFor(request, cfg);
  const sigHeader = request.headers.get("payment-signature");
  const xPayHeader = request.headers.get("x-payment");
  const raw = sigHeader || xPayHeader;
  if (!raw) {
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
  return jsonResponse(body, 200, {
    "PAYMENT-RESPONSE": paymentHeader,
    "X-PAYMENT-RESPONSE": paymentHeader,
  });
}

// ---------------------------------------------------------------------------
// Free routes: info, health, OpenAPI, well-known, llms.txt
// ---------------------------------------------------------------------------

function serviceInfo(cfg, baseUrl) {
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
    endpoints: ROUTES.map((r) => ({
      method: "GET",
      path: r.path,
      url: baseUrl + r.path,
      priceUsd: r.priceUsd,
      description: r.description,
      params: r.params,
    })),
    freeEndpoints: ["/", "/health", "/openapi.json", "/.well-known/x402", "/llms.txt"],
    checkedAt: new Date().toISOString(),
  };
}

function openApiDoc(cfg, baseUrl) {
  const paths = {};
  for (const r of ROUTES) {
    paths[r.path] = {
      get: {
        operationId: r.operationId,
        summary: r.description.split(". ")[0] + ".",
        description: r.description,
        "x-payment-info": {
          price: { mode: "fixed", currency: "USD", amount: r.priceUsd },
          protocols: [{ x402: {} }],
        },
        parameters: r.params.map((p) => ({
          name: p.name,
          in: "query",
          required: p.required,
          schema: { type: "string" },
          description: p.description,
          example: p.example,
        })),
        responses: {
          "200": { description: "Result (payment settled; PAYMENT-RESPONSE header carries the settlement transaction)" },
          "400": { description: "Invalid input (not charged)" },
          "402": { description: "Payment Required (x402 terms in the PAYMENT-REQUIRED header)" },
          "502": { description: "Upstream/facilitator failure (not charged)" },
        },
      },
    };
  }
  paths["/health"] = { get: { operationId: "health", responses: { "200": { description: "OK (free)" } } } };
  paths["/"] = { get: { operationId: "service_info", responses: { "200": { description: "Service info (free)" } } } };
  return {
    openapi: "3.1.0",
    info: { title: "x402-seller — Base USDC pay-per-call data services", version: SERVICE.version, description: SERVICE.description },
    servers: [{ url: baseUrl }],
    paths,
  };
}

function llmsTxt(cfg, baseUrl) {
  const lines = [
    "# x402-seller",
    "",
    SERVICE.description,
    "",
    `Payment: x402 v2, USDC on Base (${cfg.caip2}), asset ${cfg.usdc}, payTo ${cfg.payTo}, facilitator ${cfg.facilitator}.`,
    "How to pay: GET a paid route without payment -> HTTP 402 with PAYMENT-REQUIRED header (base64 JSON terms) -> sign the exact USDC EIP-3009 authorization -> retry with PAYMENT-SIGNATURE header -> 200 with PAYMENT-RESPONSE header. Failed calls are not charged.",
    "",
    "## Paid endpoints",
    "",
  ];
  for (const r of ROUTES) {
    lines.push(`### GET ${baseUrl}${r.path} — $${r.priceUsd} USDC`);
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
  if (path === "/health") {
    return finish(jsonResponse({ ok: true, service: SERVICE.name, version: SERVICE.version, network: cfg.caip2, time: new Date().toISOString() }));
  }
  if (path === "/") return finish(jsonResponse(serviceInfo(cfg, baseUrl)));
  if (path === "/openapi.json") return finish(jsonResponse(openApiDoc(cfg, baseUrl)));
  if (path === "/.well-known/x402" || path === "/.well-known/x402.json") {
    return finish(jsonResponse({ version: 1, resources: ROUTES.map((r) => baseUrl + r.path) }));
  }
  if (path === "/.well-known/x402-service.json") {
    return finish(jsonResponse(serviceInfo(cfg, baseUrl)));
  }
  if (path === "/llms.txt") {
    return finish(new Response(llmsTxt(cfg, baseUrl), {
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
};

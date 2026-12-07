#!/usr/bin/env bash
# Submit the three paid endpoints to x402 directories after the public URL is live.
# Usage: scripts/submit-listings.sh https://your-public-host
# All submissions are free. Review each response; listings that enter a review
# queue (402index, PayAPI) need a later status check.
set -u
BASE="${1:-}"
if [ -z "$BASE" ]; then
  echo "usage: $0 https://your-public-host" >&2
  exit 1
fi
BASE="${BASE%/}"
EMAIL="fook@seek.li"

echo "== preflight: health + 402 probes =="
curl -s -o /dev/null -w "health HTTP %{http_code}\n" "$BASE/health"
for p in "/v1/usdc-receipt?tx=0x0000000000000000000000000000000000000000000000000000000000000000" "/v1/summarize?url=https://example.com" "/v1/usdc-flow?address=0xfb6375c9b6fc6f94d9b33607dd91d1e594c0243b" "/v1/payment-verify?tx=0x0000000000000000000000000000000000000000000000000000000000000000" "/v1/token-safety?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" "/v1/wallet-profile?address=0xfb6375c9b6fc6f94d9b33607dd91d1e594c0243b"; do
  curl -s -o /dev/null -w "402 probe $p -> HTTP %{http_code}\n" "$BASE$p"
done

echo "== 402index (POST /api/v1/register, one per endpoint) =="
curl -s -X POST https://402index.io/api/v1/register -H 'Content-Type: application/json' -d "{
  \"url\": \"$BASE/v1/usdc-receipt\",
  \"name\": \"Base USDC Receipt Verification\",
  \"protocol\": \"x402\",
  \"http_method\": \"GET\",
  \"description\": \"Verify a Base USDC transfer by tx hash: status, confirmations, transfers, match verdict vs expected recipient/amount.\",
  \"price_usd\": 0.01
}"; echo
curl -s -X POST https://402index.io/api/v1/register -H 'Content-Type: application/json' -d "{
  \"url\": \"$BASE/v1/summarize\",
  \"name\": \"Web Page Summarizer\",
  \"protocol\": \"x402\",
  \"http_method\": \"GET\",
  \"description\": \"Structured extractive summary of a public web page: title, key sentences, keywords, word count, content hash.\",
  \"price_usd\": 0.01
}"; echo
curl -s -X POST https://402index.io/api/v1/register -H 'Content-Type: application/json' -d "{
  \"url\": \"$BASE/v1/usdc-flow\",
  \"name\": \"Base Address USDC Flow Report\",
  \"protocol\": \"x402\",
  \"http_method\": \"GET\",
  \"description\": \"USDC inflows/outflows for a Base address over 1-30 days: totals, net flow, top counterparties, recent transfers.\",
  \"price_usd\": 0.01
}"; echo
curl -s -X POST https://402index.io/api/v1/register -H 'Content-Type: application/json' -d "{
  \"url\": \"$BASE/v1/payment-verify\",
  \"name\": \"Base USDC Payment Verdict\",
  \"protocol\": \"x402\",
  \"http_method\": \"GET\",
  \"description\": \"Decision-oriented payment check: verdict paid/underpaid/wrong_recipient/pending, payer, amount received, delta vs expected, readyToRelease flag.\",
  \"price_usd\": 0.01
}"; echo
curl -s -X POST https://402index.io/api/v1/register -H 'Content-Type: application/json' -d "{
  \"url\": \"$BASE/v1/token-safety\",
  \"name\": \"Base Token Safety Check\",
  \"protocol\": \"x402\",
  \"http_method\": \"GET\",
  \"description\": \"Token safety check: DEX liquidity, honeypot/tax/holder-concentration signals, source verification, rule-based risk score 0-100 with explicit flags.\",
  \"price_usd\": 0.01
}"; echo
curl -s -X POST https://402index.io/api/v1/register -H 'Content-Type: application/json' -d "{
  \"url\": \"$BASE/v1/wallet-profile\",
  \"name\": \"Base Wallet Profile\",
  \"protocol\": \"x402\",
  \"http_method\": \"GET\",
  \"description\": \"Wallet profile in one call: ETH/USDC balances, tx count, contract flag, recent USDC transfers with explorer links.\",
  \"price_usd\": 0.01
}"; echo

echo "== Agent402 (POST /api/index/register with origin) =="
curl -s -X POST https://agent402.tools/api/index/register -H 'Content-Type: application/json' -d "{\"origin\": \"$BASE\"}"; echo
echo "verify: curl \"https://agent402.tools/api/index?seller=$(echo "$BASE" | sed 's|https\?://||')\""

echo "== PayAPI Market (POST /api/agent/submit-listing, one per endpoint) =="
for p in "/v1/usdc-receipt?tx=0x0000000000000000000000000000000000000000000000000000000000000000" "/v1/summarize?url=https://example.com" "/v1/usdc-flow?address=0xfb6375c9b6fc6f94d9b33607dd91d1e594c0243b" "/v1/payment-verify?tx=0x0000000000000000000000000000000000000000000000000000000000000000" "/v1/token-safety?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" "/v1/wallet-profile?address=0xfb6375c9b6fc6f94d9b33607dd91d1e594c0243b"; do
  curl -s -X POST https://payapi.market/api/agent/submit-listing -H 'Content-Type: application/json' -d "{
    \"url\": \"$BASE$p\",
    \"email\": \"$EMAIL\"
  }"; echo
done

echo "== manual steps remaining =="
echo "1) x402scan: open https://www.x402scan.com/resources/register and submit origin $BASE"
echo "2) PayAI catalog: automatic after the first real settlement (PayAPI canary). Check discovery resources at https://facilitator.payai.network/discovery/resources"
echo "3) Re-check 402index review status and PayAPI catalogue visibility in 24-48h."

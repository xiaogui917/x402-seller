# x402-seller — 按次付费数据服务（x402 USDC + L402 闪电双通道）

给 AI agent 卖的按次付费 API，两个支付通道并行：

- **x402 通道**：x402 v2 协议（兼容 v1 客户端），Base 主网 USDC 结算，PayAI 免费
  facilitator 验证与上链。**本服务不持有任何私钥**，钱直接落到收款地址。
- **L402 通道**：Lightning Labs L402 协议（bLIP-0026），比特币闪电网络 sats 结算，
  经 Coinos 托管 API 开票与查账，收款闪电地址 `pencil@coinos.io`。三个数据核查端点
  （payment-verify / token-safety / wallet-profile）支持双通道，其余端点仅 x402。

买家无需账号、无需 API key：未付费请求先拿到 HTTP 402 + 机器可读价格（双通道端点
同时带 x402 的 `PAYMENT-REQUIRED` 与 L402 的 `WWW-Authenticate`），付款后重试即得结果。

收款地址：Base USDC `0xfb6375c9b6fc6f94d9b33607dd91d1e594c0243b`；闪电 `pencil@coinos.io`

## 端点与定价

| 端点 | 价格 | L402 | 参数 | 返回 |
|---|---|---|---|---|
| `GET /v1/usdc-receipt` | $0.01 | — | `tx` 必填；`to`、`amount`、`minConfirmations` 可选 | 交易状态、确认数、全部 USDC Transfer、期望匹配判定（verdict） |
| `GET /v1/summarize` | $0.01 | — | `url` 必填 | 网页抽取式摘要：标题、要点句、关键词、词数、阅读时长、内容哈希（不调 LLM） |
| `GET /v1/usdc-flow` | $0.01 | — | `address` 必填；`days` 1–30 默认 30；`limit` 1–200 默认 100 | 地址近 N 天 USDC 流入/流出汇总、净流向、Top 对手方、最近转账清单 |
| `GET /v1/payment-verify` | $0.01 | ✓ | `tx` 必填；`to`、`amount`、`minConfirmations`（默认 1）可选 | 决策型付款判定：verdict（paid/overpaid/underpaid/wrong_recipient/pending/reverted/not_found）、付款方、实收金额、与期望差额、readyToRelease |
| `GET /v1/token-safety` | $0.01 | ✓ | `address` 必填（Base 代币合约） | 代币安全核查：DexScreener 流动性、GoPlus 蜜罐/税率/持仓集中度、Blockscout 源码验证，规则化风险分 0–100 + 显式 flags；上游缺字段为 null |
| `GET /v1/wallet-profile` | $0.01 | ✓ | `address` 必填；`limit` 1–50 默认 10 | 钱包画像：ETH/USDC 余额、交易数、合约/EOA 标记、近期 USDC 转账（Blockscout 优先、RPC 日志扫描兜底） |

L402 定价：与 $0.01 等值的 sats，按 CoinGecko 实时 BTC 价折算向上取整、最低 10 sats
（2026-12-07 BTC $47,638 时为 21 sats），5 分钟缓存；价格源不可用时用兜底值
（`L402_FALLBACK_SATS`，默认 21）。可用 `L402_PRICE_SATS` 固定价覆盖。

免费端点：`GET /`（服务信息）、`GET /health`、`GET /openapi.json`（含 x-payment-info）、
`GET /.well-known/x402`、`GET /llms.txt`。

计费规则（x402，与官方中间件一致）：先 verify 支付签名 → 跑 handler → handler 成功才 settle。
handler 返回 4xx/5xx（参数错误、上游失败）时**不 settle，买家不付钱**，响应体带
`charged:false`。同一支付 nonce 重放回 409，不会重复扣款。

## L402 通道（闪电）

协议（Lightning Labs bLIP-0026）：双通道端点未付费时回 402，响应头同时带
`WWW-Authenticate: L402 macaroon="<base64>", invoice="<bolt11>"`，响应体 `l402` 字段给
机器可读的同等信息（金额 sats、BTC 折算价、过期时间、操作说明）。买家付发票后带
`Authorization: L402 <macaroon>:<preimage>`（preimage 为 64 位 hex，也接受 base64）重试。

服务端校验顺序：macaroon 签名链与 caveats（端点绑定、金额、过期）→
`sha256(preimage) == macaroon 内承诺的 payment hash` → 防重放（payment hash 一次性）→
Coinos API 查票双重确认（`received >= amount` 且票面金额与 caveat 一致、票主为本账号）→
跑 handler。凭证**单次有效**：handler 成功才消耗；handler 失败（4xx/5xx）不消耗，
买家可在过期前修正请求用同一凭证重试，不会重复付钱。未结算的票回同一挑战（不新开票），
等买家付完再试。macaroon 为标准 v1 序列化，identifier 66 字节（版本 0 + payment hash +
随机 token id），caveats 含 `endpoint`、`amount_sats`、`expiry`、`uses=1`、`invoice_id`。

开票两条路（自动选）：

1. **Coinos API（首选）**：`POST https://coinos.io/api/invoice`（`type:lightning`、
   `amount` sats、`memo` 含端点名、`expiry` 3600 秒），鉴权用只读 token
   （`COINOS_TOKEN`，可开票查账、不可提现）或账号密码登录换 JWT
   （`COINOS_USERNAME`/`COINOS_PASSWORD`）。票与凭证同为 1 小时过期，过期未付钱包侧自动失败。
2. **LNURL-pay 兜底（无凭据时）**：解析 `pencil@coinos.io` 的 LNURL 文档，经其 callback
   开票（comment 带端点名），再公开查票读回 payment hash/id/过期（2026-12-08 实测：
   LNURL 开票、按 id/bolt11 公开查票均可用，按裸 payment hash 查票不可靠，故查票优先 id）。
   LNURL 票过期 30 天，macaroon 绑同一过期，避免「已付款但凭证过期」。`L402_LNURL_FALLBACK=0` 可关。

防重放存储：绑了 KV（`L402_KV`）时用 KV（TTL 随凭证过期）；未绑时用进程内 Map
（与 x402 nonce 防重放同为单实例尽力而为，Worker 多实例下有小概率竞态窗口，绑 KV 后消除）。
L402 通道故障（Coinos 不可达等）时挑战自动降级为纯 x402，USDC 通道不受影响。

启用条件：`L402_MACAROON_KEY`（≥32 字节 hex，Worker secret 注入）+（`COINOS_TOKEN` 或
账号密码或 LNURL 兜底开启）。未启用时服务与纯 x402 版行为一致。轮换 macaroon 根密钥会
使未过期凭证失效（买家需重新付费），非必要不轮换。

## 本地运行与自测

```bash
node server.mjs            # Node >= 22，零依赖；PORT 环境变量改端口（默认 4021）
deno task start            # Deno 入口（deno.mjs），默认 http://localhost:8000
deno task check            # deno check deno.mjs
node --test test/test.mjs  # 43 个用例：402 形状、伪造签名被 facilitator 拒绝、六个 handler 真实数据、SSRF、L402 双通道全流程（stub Coinos/LNURL：挑战形状、伪造 preimage/篡改 macaroon/过期/跨端点拒绝、未结算重发同一挑战、付费交付+防重放、失败可重试、动态定价）
```

实测示例：

```bash
curl -i http://localhost:4021/health
# 200 {"ok":true,...}

curl -s -D - -o /dev/null "http://localhost:4021/v1/usdc-receipt?tx=0x0000000000000000000000000000000000000000000000000000000000000000" \
  | grep -i '^payment-required' | cut -d' ' -f2 | tr -d '\r' | base64 -d | python3 -m json.tool
# 402，解码后 accepts[0] = {scheme:"exact", network:"eip155:8453", amount:"10000",
#   asset:"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo:"0xfb6375...", extra:{name:"USD Coin",version:"2"}}
# 另含 extensions.bazaar 发现元数据（输入 schema + 示例输出），目录与 agent 靠它构造调用。

# 带伪造签名重试 -> facilitator /verify 拒绝，仍回 402，error=invalid_exact_evm_signature
```

## 部署（零成本：Deno Deploy 免费层）

### A. Deno Deploy（首选，当前部署路）

入口 `deno.mjs`（`Deno.serve` 直连 `src/core.mjs` 的 `handleRequest`，零依赖、无构建步）。
`deno.json` 已带 `deploy.runtime`（dynamic + entrypoint `deno.mjs`），从 GitHub 导入时
平台会直接读这份源码配置；`PUBLIC_BASE_URL` 不用设——core 在该变量缺失时自动用请求
origin（部署后的 deno.net 域名）拼 402 的 resource.url 与 OpenAPI servers。

步骤（浏览器操作）：

1. 先把本仓推到 GitHub 公开仓 `xiaogui917/x402-seller`（`git push -u origin main`）。
2. 打开 https://dash.deno.com → 登录（GitHub 账号）→ **New Project**（新版控制台里
   叫 **+ New App**）→ 选 GitHub 仓库 `xiaogui917/x402-seller` 导入。
3. 核对 app 配置（源码 `deno.json` 已预置，控制台若显示 Edit app config 就逐项对）：
   Framework preset 选 **No Preset**；Install command 与 Build command **留空**
   （零依赖、无构建）；Runtime 选 **Dynamic**，Entrypoint 填 `deno.mjs`。
4. 环境变量：x402 变量（`PAY_TO`、`FACILITATOR_URL`、`X402_NETWORK`、`PUBLIC_BASE_URL`）
   全部留空即可（默认值即生产配置）。启用 L402 需另加：
   `L402_MACAROON_KEY`（必填，hex 根密钥）+ `COINOS_TOKEN`（只读 token，首选）或
   `COINOS_USERNAME`/`COINOS_PASSWORD`；三者皆无时自动走 LNURL 兜底开票。
   不要绑卡、不要选付费档，免费层即可（页面若提示付费/绑卡立即停下）。
5. 点 **Create & Deploy**（或 Deploy），等构建完成拿到公网域名
   （形如 `https://x402-seller.<组织>.deno.net`），然后按下方「部署后必查」实测：
   `curl -i https://<域名>/health` 应 200；
   `curl -i "https://<域名>/v1/summarize?url=https://example.com"` 应 402。
6. 实测通过后跑上架脚本：`scripts/submit-listings.sh https://<域名>`（见「上架清单」）。
   之后每次 `git push` 到默认分支，Deno Deploy 会自动出新 revision 部署。

本地等价验证：`deno task check`（类型检查）与 `deno task start`（本地 8000 端口起服务）。

### B. Cloudflare Workers 免费层（备选）

```bash
npx wrangler deploy        # 用 wrangler.toml；首次需 wrangler login（免费账号，无需绑卡）
# 部署后把 wrangler.toml 里的 PUBLIC_BASE_URL 设为 workers.dev 域名再 deploy 一次
# L402 密钥以 secret 注入（值不入仓库）：
npx wrangler secret put L402_MACAROON_KEY
npx wrangler secret put COINOS_TOKEN   # 只读 token；无 token 时可省，走 LNURL 兜底
# L402 防重放 KV（免费层）：建 namespace 后把 id 填回 wrangler.toml 的 [[kv_namespaces]]
npx wrangler kv namespace create L402_KV
```

代码已按 Workers 子请求预算设计：30 天资金流扫描用 JSON-RPC 批量请求
（约 13 次批量 HTTP + 时间戳批量），单次付费调用总子请求约 15 次，低于免费层 50 次上限。

### C. Cloady（已停用，勿走）

Cloady 免费工作区额度已被 xray app 占满（0.5 vCPU / 1 GB 合计上限），新增本 app 会
触发 $4.25/月收费，已停用此路。`Dockerfile` + `server.mjs` 保留作自托管/其他容器
平台的备选入口，不再往 Cloady 部署。

### 部署后必查

1. `GET /health` 200（`l402:true` 表示闪电通道已启用）；六个付费端点未付费均 402 且 PAYMENT-REQUIRED 可解码、payTo/amount 正确。
2. 带伪造 PAYMENT-SIGNATURE 请求回 402 且 error 为 facilitator 的拒绝原因（如 invalid_exact_evm_signature）。
3. `/openapi.json` 的 servers 与价格和 402 一致；L402 端点带 `x-l402` 块。
4. L402（启用时）：双通道端点未付费响应带 `WWW-Authenticate: L402 macaroon/invoice`；
   用闪电钱包付一笔最小票后带 `Authorization: L402 <macaroon>:<preimage>` 应得 200，
   同一凭证重放回 409；伪造 preimage 回 402。Coinos 账户余额增加对应 sats。

## 上架清单（公网 URL 就绪后按顺序执行）

先把三个端点逐个注册到 402index、再注册 Agent402 与 PayAPI；脚本已备好：
`scripts/submit-listings.sh https://<公网域名>`（逐项打印响应，失败项按提示人工补）。

1. **402index**（免费，API 注册，URL 会被探活、人工审核；10 次/小时/IP）：
   `POST https://402index.io/api/v1/register`，body：
   `{"url":"https://<域名>/v1/usdc-receipt","name":"Base USDC Receipt Verification","protocol":"x402","http_method":"GET","description":"...","price_usd":0.01}`，三个端点各一条。
   注：即时通过需域名所有权验证，平台子域名（deno.net/workers.dev）做不了，会停在 pending review，等审核即可。
2. **Agent402**（免费，注册即探活、立即收录）：`POST https://agent402.tools/api/index/register`
   提交 origin（或到 https://agent402.tools/sell 粘贴 origin）。注册后用
   `GET https://agent402.tools/api/index?seller=<host>` 核对收录与 health。
3. **PayAPI Market**（免费，0% 抽成）：`POST https://payapi.market/api/agent/submit-listing`
   提交付费 URL + 联系邮箱（fook@seek.li），价格/钱包/网络由对方读我们的 402；
   或走 https://payapi.market/list 表单。审核通过后 PayAPI 会自掏腰包付一笔 ≤$0.10 的
   验证调用（canary）：这笔真实 settle 经 PayAI 完成，会同时触发 PayAI 目录自动收录
   （PayAI/CDP Bazaar 都没有提交入口，settle 即上架；我们走 PayAI，所以进 PayAI 目录，
   不进 CDP 目录）。我们三个端点价格均为 $0.01，在 canary 上限内（≤$0.10）。
4. **x402scan**（免费，网页表单）：https://www.x402scan.com/resources/register 填 origin，
   它读 /openapi.json 枚举资源；注册后核对 server 页价格与 OpenAPI 一致。
5. 上架后核对：PayAPI 目录搜索能搜到、Agent402 index health=1、402index 状态、
   PayAI 发现目录（facilitator.payai.network 的 discovery resources）出现我们的 resource URL。

**不自付种子单刷量**：CDP Bazaar 等目录靠真实 settle 收录，等 PayAPI canary 与真实买家即可。

## 成本与毛利（PayAI credits）

- PayAI 免注册免 key，每收款钱包 1000 免费 credits。2026-12-03 实测费率：
  Base exact（eip3009）每笔 settle = 1.50 credits = $0.0015（credit 价 $0.001）。
  1000 credits 约够 666 笔 settle。
- 毛利：售价 $0.01/笔（2026-12-05 大哥定版，此前 $0.002/$0.003），每笔毛利约 $0.0085
  （credits 耗尽后按 $0.0015/笔买 credits 计）。credits 耗尽后需买 credits 续命（PayAI 支持
  agent 程序化购买 credits 与 key，无需人工注册）；届时先报大哥再买（花钱须点头）。
- RPC：资金流扫描依赖能查宽跨度 eth_getLogs 的 RPC，默认 PublicNode（已实测支持
  10k 区块跨度批量查询；多数免费 RPC 把跨度限在 50–1000 块）。PublicNode 免费额度
  被打满时端点回 502 不扣款；量大后把 `BASE_LOG_RPC_URLS` 换成自有 RPC key 的端点。
- L402 毛利：售价 $0.01 等值 sats/笔，Coinos 收款无平台抽成（托管方路由费由付款方承担、
  内部转账免费）；无 facilitator credits 成本。sats 余额在 Coinos 托管账户，提现/兑换
  另行决定（托管风险自担，金额小）。BTC 价折算每 5 分钟刷新，极端波动时单笔偏差 <1 sat 量级。
- 托管：Deno Deploy 免费层（备选 Workers 免费层），零成本；Cloady 路已停（免费额度被 xray 占满、新增收费）。

## 安全与边界

- 无私钥、无助记词、不签名、不托管资金；只读公开链上数据与公开网页，不存用户数据。
- L402 密钥面：macaroon 根密钥与 Coinos token 只以部署平台 secret 注入，不入仓库；
  Coinos 只用只读 token（可开票查账、不可提现），即使泄露也不能转走余额；
  macaroon 签名与 preimage 校验全在服务端本地完成，Coinos 查票为第二重确认。
  未绑 KV 时防重放为单实例尽力而为（与 x402 nonce 同级），绑 KV 后跨实例一致。
- summarize 有 SSRF 防护：仅 http/https、仅 80/443 端口、拒绝 localhost/内网域名与
  私有 IP 字面量、重定向逐跳复检、12 秒超时、1.5 MB 上限、仅文本类 content-type。
  残余风险：域名解析到内网 IP 的 DNS rebinding 在 Workers/Node fetch 下无法钉死解析结果，
  部署在公网托管（无内网可打）时风险可控；不要把本服务部署到能访问内网元数据服务的环境。
- 限流：每 IP 120 请求/分钟、付费执行 30 次/分钟；支付 nonce 防重放 10 分钟。
- 金额全程 BigInt/字符串，无浮点算钱。

## 巡查成交

- 查收款地址 USDC 转入即成交证据：用本服务的 `/v1/usdc-flow?address=0xfb6375...&days=7`
  或 Basescan 看地址页；到账按 USDC 计入实收。
- L402 成交证据：Coinos 账户 sats 余额增加（`GET https://coinos.io/api/me` 带 token，
  或登录 coinos.io 看 pencil 账户）；到账按到账时 BTC 市价折 USDC 等值计入实收。
- 每日顺手查：公网 /health（l402 标志）、六个端点 402 探活、双通道端点
  WWW-Authenticate 探活、PayAPI/Agent402 收录状态、PayAI credits 余额
  （facilitator.payai.network/pricing 看费率，credits 余额以 PayAI 账户侧为准）。

## 配置

见 `.env.example`。核心变量：`PAY_TO`、`FACILITATOR_URL`、`PUBLIC_BASE_URL`、
`X402_NETWORK`（`eip155:84532` 切 Base Sepolia 测试网，facilitator 自动切 x402.org 测试网）、
`BASE_RPC_URLS`、`BASE_LOG_RPC_URLS`、`PORT`（仅 Node 入口 `server.mjs` 读，默认 4021；
Deno 入口不读 `PORT`，`Deno.serve` 默认 8000，Deno Deploy 自动路由）。
Deno Deploy 部署时 x402 变量全部可留空：默认值即生产配置，`PUBLIC_BASE_URL` 留空时
core 自动用请求 origin。

L402 变量：`L402_MACAROON_KEY`（必填才启用，≥32 字节 hex，以 secret 注入）、
`COINOS_TOKEN`（只读 token，首选）或 `COINOS_USERNAME`/`COINOS_PASSWORD`（登录换 JWT）、
`COINOS_API_URL`（默认 `https://coinos.io/api`）、`L402_PRICE_SATS`（固定价覆盖，留空走动态）、
`L402_FALLBACK_SATS`（默认 21）、`L402_BTC_PRICE_URL`、`L402_LIGHTNING_ADDRESS`
（默认 `pencil@coinos.io`）、`L402_LNURL_FALLBACK`（默认开，`0` 关）、
`L402_LNURL_CALLBACK`（预置 LNURL callback，跳过 well-known 解析）、
KV 绑定 `L402_KV`（Workers，防重放跨实例一致）。

# Nevermined Merchant Plans 方案设计 — 核实材料包（2026-12-08）

## A. 我方现状（x402-seller，代码 ~/workspace/agent-earn/x402-seller/，src/core.mjs v1.2.0）

- 线上：https://x402-seller.a005680xyz.workers.dev（Cloudflare Workers 免费层）；零依赖、单文件 core（Node 22 / Workers 双跑）；不持有任何私钥。
- 线上收款地址（state.md 2026-12-08 04:00 实测，commit c75f6b3）：Base USDC 自托管 `0x93Be7f04DE2FD79379F910f598D13e16E5d8e867`（下称 0x93Be）。注意：本地 wrangler.toml 仍写旧址 0xfb6375c9b6fc6f94d9b33607dd91d1e594c0243b（OKX 交易所充值址），与线上不一致——任何重新部署前必须先同步 PAY_TO，否则会把收款改回旧址。旧址弃用原因：交易所 0.01 USDC 最低入账会吞小额；自托管攒够再批量转交易所。
- 六个付费端点（全部 GET、全部 0.01 USDC/次 = 10000 atomic；priceAtomic 均为 "10000"）：
  1. /v1/usdc-receipt — Base USDC 交易收据核验（tx 必填；to/amount/minConfirmations 可选）。仅 x402。
  2. /v1/summarize — 公开网页抽取式摘要（url 必填；不调 LLM；SSRF 防护）。仅 x402。
  3. /v1/usdc-flow — 地址近 1–30 天 USDC 流向报告（address 必填；eth_getLogs 批量扫描，单次约 15 个子请求）。仅 x402。
  4. /v1/payment-verify — 决策型付款判定 verdict/readyToRelease（tx 必填）。x402 + L402 双通道。
  5. /v1/token-safety — Base 代币安全核查（DexScreener+GoPlus+Blockscout 规则分）。x402 + L402。
  6. /v1/wallet-profile — 钱包画像（余额/交易数/近期转账）。x402 + L402。
- 免费端点：/、/health、/openapi.json（含 x-payment-info）、/.well-known/x402、/llms.txt。
- 现行计费语义（与官方 x402 中间件一致）：先 verify 支付签名 → 跑 handler → handler 成功（200）才 settle；handler 返回 4xx/5xx 时不 settle、买家不付钱（响应带 charged:false）；支付 nonce 防重放（重放回 409，TTL 10 分钟）；限流每 IP 120 请求/分钟、付费执行 30 次/分钟；金额全程 BigInt/字符串。
- x402 通道：x402 v2（兼容 v1），scheme=exact（EIP-3009），Base 主网 eip155:8453，USDC 合约 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913；facilitator=PayAI（https://facilitator.payai.network），免注册免 key；每收款钱包 1000 免费 credits；2026-12-03 实测费率：Base exact 每笔 settle = 1.50 credits = $0.0015（credit 价 $0.001），1000 credits 约够 666 笔 settle；免费 credits 耗尽后按 $0.0015/笔计成本 → 现行单笔毛利约 $0.0085（售价 $0.01）。credits 耗尽后需买 credits（花钱须大哥点头）。
- L402 通道：Lightning（Coinos 托管，pencil@coinos.io），$0.01 等值 sats 动态定价（最低 10 sats）；凭证单次有效、handler 失败不消耗；防重放 KV（L402_KV 已绑定，state.md 04:00）；Coinos 收款无平台抽成（路由费付款方承担）。真实自付验收未做（待 Coinos 只读 token）。
- 上游成本：Base 公共 RPC（PublicNode 等免费）、DexScreener/GoPlus/Blockscout 免费 API、网页抓取；边际成本近零，主要约束是 Workers 免费层子请求预算（50/请求）与公共 RPC 限流；上游失败回 502 不扣款。
- 已上架发现面（state.md 04:00）：402index（pending review）、Agent402（已收录）、PayAPI（部分 live/审核中）、x402scan（已注册）；Nevermined Catalog 免费邮件评审已发（2026-12-08 03:58，fook@seek.li → info@nevermined.io，等回复、不保证）。
- 经营口径：累计实收 15.065 USDC 等值；单笔最低 0.01 USDC 等值红线（低于 0.01 仅同平台可累计到 0.1 再结算才考虑）；一周试运营口径指新渠道先以一周为试运营期、小额封顶、到期复盘再决定扩量。

## B. Nevermined 现行规则（官网一手核实，抓取于 2026-12-07 21:41 UTC）

### B1 定价（https://nevermined.ai/pricing/）
- Personal（个人）免费：可注册至多 20 agents、发布至多 10 个 payment plans；新账号送 2,000 catalog credits（买方侧目录额度，与卖方积分包无关）；卖方收款按结算额 1–2% 收费；无 setup fee、无最低消费、钱不动不收费。
- AI Services Catalog（买方侧订阅）：$20/月给 20,000 credits；$10 充值包可单买。与我方卖方方案无关，仅防混淆：这是买家买目录服务的额度，不是卖家积分包。
- Organization Starter：$50/月；20 agents、10 plans、1 seat；可发布 1 个 agent 到 AI Services Catalog；含卡登记/支出 mandate widgets、activity feed、organization wallet。
- Organization Premium：$250/月；100 agents、50 plans、5 seats、3 个 Catalog listings；含 analytics/webhooks，支持 Braintree+Stripe 结算。
- Organization Enterprise：$500/月；agents/plans/seats 不限、10 个 Catalog listings；含客户 CRM、实时活动流、每月 catalog credits。
- 三条收费线（官网 "Who pays what"）：①买家从 Nevermined 商家购买：买家零附加费（按标价付，卡/credits/checkout 均可）；②买家经 Router 买外部服务：买家在总价上加付 2%（所有 rail 同价、无档位无最低），商家收足报价 100%；③商家用 Nevermined 卖：稳定币 rail 1%、卡 rail 2%，从结算中扣；支付处理成本按成本透传（pass through at cost）；同一流程只收一侧费用、不双收。官网原话要点："What your agents charge is up to you: per call, per token, per outcome, or cost plus margin. Publish any model and we meter, enforce, and settle it."（定价自由，平台负责计量/执行/结算。）
- 组织档为月付、可随时取消；无 setup fee、无最低消费（组织档订阅费本身除外）。

### B2 组织档与 Catalog 上架（https://nevermined.ai/docs/solutions/organizations/plans-and-billing，Updated 2026-12-02）
- 三档组织均为 USD 月订阅、经 Stripe 收款（in-app Stripe checkout 创建组织；档间升降级在同一订阅内操作，升级按比例补差、降级下期抵扣）；实时价格以升级页显示为准（文档称 indicative）。
- Caps 表：Agents：Personal 20 / Starter 20 / Premium 100 / Enterprise 不限；Plans：10 / 10 / 50 / 不限；Team members：— / 1 / 5 / 不限；Catalog listings：Personal 无（—）/ Starter 1 / Premium 3 / Enterprise 10。超 caps 新建被拦；降级超限的已发布资源按最新优先自动下架。
- Lapsed（取消或付款失败）：数据保留但付费面锁定——不能新建 agents/plans，catalog publishing 等付费功能关闭；取消时在架 Catalog listings 一并下架；重订阅恢复组织但 listings 需重新提交验证。
- 组织订阅经 Stripe Tax 计税（2026-10-15 官方更新日志），实际扣款可能为 $50+税。

### B3 Catalog 上架规则（https://nevermined.ai/docs/products/catalog/ai-services）
- Catalog 只收录 Router 能直接付费的服务：按请求在链上报价的 x402 与 MPP 服务（无注册、无 API key、无订阅的按次服务）。我方标准 x402 端点天然符合该形态。
- 自助上架：须从付费组织（Starter 或以上）在 Nevermined app 发布已注册 agent（类别、endpoint、标题/描述/logo/tags 等展示信息）；协议与价格由平台从 endpoint 侧探测派生、所有权取自 agent，listing 不能虚报价格/运营者。
- 健康验证：上架前 monitor 探活 endpoint 确认真实响应才 Live；生命周期 Validating → Live / Action needed（24h 无健康响应不上架）/ Degraded（仍在架但探活失败，72h 无健康探活自动下架，窗口内恢复则还原）/ Removed。探活不付款（只证明 endpoint 应答）；另以付费调用质量计健康（细节页后续）。
- 另有 curated/ownerless 收录后 claim 路径（域名验证 claim、Official 徽章）与我方已走的邮件评审路（info@nevermined.io）属同一免费方向，结果不保证。

### B4 Payment Plans（Merchant Plans）机制（https://nevermined.ai/docs/api-reference/typescript/payment-plans，Updated 2026-11-12；https://nevermined.ai/docs/api-reference/cli/plans，Updated 2026-11-11）
- Plans API（payments.plans）：定义定价结构（fiat/crypto/ERC20/免费）、配置 credits 分配（fixed/dynamic/time-based）、注册 plan、关联 agent。
- Plan 类型：①Credits Plans：授予固定 credits 数，每次 agent 请求烧定额 credits（API 调用/LLM 查询/数据处理场景）；②Time Plans：固定时长不限次访问、期内不逐次扣 credits；③Trial Plans：免费、限时（credits 或时长），每用户只能买一次；④Pay-As-You-Go Plans：不预购 credits、每次请求付固定价（crypto 或 card，price config 不同）。
- Credits 配置：Fixed（固定授予+固定烧率）；Dynamic（单请求可变烧量、设 min/max 防滥用，PlanCreditsConfig 字段）；Time-Based/Expirable（durationSecs>0，例 2592000=30 天）；Non-Expirable（不过期）。
- 价格配置：ERC20 固定价（amounts 为最小单位，例 1000000=1 USDC@6 位小数；receivers 收款）；Native token；EURC；Fiat（Stripe）。Fiat 金额以 6 位小数单位计（10_000_000n=$10.00），服务端最低 $1.00（1_000_000n），更低报 BCK.PROTOCOL.0047。Card pay-as-you-go 单次价同样须 ≥$1.00，且不能经 checkout 购买（orderFiatPlan 报 BCK.STRIPE.0041），只能经 x402 card delegation 逐次扣卡。Crypto credits plan 的最低价在已读文档中未见明文（未核实，须 sandbox 实测）。
- 订购：Crypto 订购走链上交易——把 plan 价格转给 builder 钱包并给买家账户记 credits（协议合约执行）；Fiat 订购创建 Stripe PaymentIntent、买家以卡确认后记 credits。Plan 注册支持 --access-limit（plan 最多可被订购次数）；plan owner 可 mint credits / mint expirable credits 转给 receiver。
- 烧 credits：只能经 x402 facilitator 的 settle（POST /api/v1/x402/settle），无独立 redeem 端点（旧 CLI redeem-credits 已移除）；settle-permissions 对 agentRequestId 幂等——重放同一 id 返回同一 tx id、不重复烧。
- 卖方接入形态（https://nevermined.ai/docs/solutions/api-providers）：handler 三步——读 payment-signature 头 → 向 facilitator verify → 跑业务逻辑后 settle；Express/FastAPI 有 paymentMiddleware（一行配置，自动 verify/settle 与响应头）；其他栈走 raw HTTP（TypeScript/Python/HTTP 三路文档）。两种模式：vend-the-key（付费后发/续 API key，例 Exa $7、You.com $5）与 full metering（credits plan 逐次 verify/settle 烧 credits，例 Baselayer：$10 买 100 credits、每请求烧 10，卡每 10 次请求扣一次）。Personal 免费档可发布 20 agents/10 plans、客户数不限，无 org 功能（widgets/自动 agent 文档/analytics）。
- 买方侧：buyer 先 createDelegation（spendingLimitCents、durationSecs、provider、currency），再以 delegationId 调 getX402AccessToken(planId, agentId) 铸 access token；token 经 payment-signature 头呈现。买方支出受 mandate 上限/次数/过期约束、可即时撤销。

### B5 Facilitator 与 x402 扩展（https://nevermined.ai/docs/products/payments-facilitator/overview；https://nevermined.ai/docs/development-guide/nevermined-x402）
- Facilitator 环境：Sandbox https://facilitator.sandbox.nevermined.app（测试网）；Production https://facilitator.live.nevermined.app（主网）。API key 前缀 sandbox:→api.sandbox.nevermined.app、live:→api.live.nevermined.app，环境与 key 不匹配会 4xx（须严格对应）。
- 两协议同一计量：x402 与 MPP 共用同一 plan/credits/delegation；一请求烧 2 credits 与协议无关。买家 token 铸造：POST /api/v1/x402/permissions（x402）或 /api/v1/mpp/permissions（MPP），跨协议 token 被拒（protocol isolation）。
- x402 扩展两 scheme：nvm:erc4337（crypto，ERC-4337 Smart Accounts + session keys，EIP-712 签名 + UserOps：order 补 credits / burn 烧 credits / redeem）；nvm:card-delegation（fiat，Stripe PaymentIntent + credit burn）。文档 scheme 表网络示例为 eip155:84532（Base Sepolia，sandbox 示例）；live 为主网环境（Catalog feed 注明 live 服务在 mainnet 结算、sandbox 只 fund 测试网；live→Base mainnet 8453 见 Catalog onboarding 技能文档——属二手，live 网络 ID 以注册时 SDK/402 返回为准，标注待 sandbox→live 实测确认）。
- Facilitator 职责：verify 校验信封/签名/session key/plan 状态与订阅余额/UserOp 模拟（失败回 402 PAYMENT-FAILED）；settle 在服务器完成工作后执行（order 补购、burn 扣 credits、提交 UserOps、返回 tx hashes）。卖方流程：verifyPermissions（确认 token 能覆盖本次 charge、不烧）→ 跑 workload → settlePermissions（扣费/烧 credits、回 payment-response）。即：先验后做、成功后烧，与我方现行「失败不扣款」语义可对齐（卖方只在 handler 成功时调 settle）。
- 402 响应：payment-required 头（base64 JSON）含 schemes、plan/agent IDs、network、endpoint；我方现有 402 已带 accepts[] + bazaar 扩展，可并列追加 nvm scheme 条目（多 scheme 并列为 x402 标准形态；Nevermined 402 由 buildPaymentRequired(planId,{endpoint,scheme}) 生成——双 facilitator 并列 accepts 的互操作细节须 sandbox 实测）。

### B6 结算与到账口径（综合 B1/B4/B5）
- Crypto credits plan：买家订购时链上付款，plan 价格转入 builder 钱包（receivers），买家得 credits；后续每次调用经 facilitator settle 烧 credits（不再逐次转账）。平台费 1%（稳定币）「taken from settlement」——对 credits plan 的确切扣费时点（订购时一次性扣 vs 逐次烧时分摊）与 crypto 侧 processing pass-through 的具体构成（gas 是否另计），已读文档未逐项明文，标注未核实、须 sandbox 订购+烧一笔实测对账。
- Card 路：买家卡经 Stripe/Braintree/Visa 扣款，卖方 2% + processing at cost；卖方需 Stripe/Braintree 收款接入（onboarding 含身份验证的可能性高，我方红线下默认排除，见 C）。
- Router 路（Catalog 买家买我方标准 x402 端点）：买家总价 +2%，我方收足 0.01 报价，但我方仍逐次付 PayAI settle 成本（免费 credits 内为 0、耗尽后 $0.0015/次）。与 Merchant Plans 路是两条不同收费线，方案须分别测算。

## C. 红线与约束（大哥定，方案必须遵守）
- 零垫付/不押金/不质押、不 KYC、不冒充真人；花钱先报大哥定（本方案只设计、不注册、不花钱、不绑卡）；Starter 订阅费单列待大哥定。
- 钱包：只拿收款地址 0x93Be，不代管私钥/助记词；NVM_API_KEY 属平台凭据，须存 .secrets（600）+ Worker secret，不入仓库/聊天。
- 币种须有公开市价（USDC 符合）；单笔最低 0.01 USDC 等值（积分包按包计价，单包 ≥$1 天然满足；折算单次价跌破 0.01 的部分属批量折扣，须在方案中说明与红线的关系并封顶折扣）。
- 不托管用户资金过度承诺：积分包是买家预付、我方负交付义务；方案须封顶预付敞口（包大小/access-limit/试运营期）、写明 credits 有效期与停服/退款处置，不承诺无限期服务。
- 现行三通道（x402 exact / L402）继续并行，新增 Nevermined 通道不得造成重复收费或套利（同一请求只认一种支付证明；包内折算价与按次价的价差须有界且不可转卖套利）。
- 部署约束：Cloudflare Workers 免费层（子请求 50/请求上限；现行 usdc-flow 单次约 15 子请求）；代码零依赖风格优先（raw HTTP 接 facilitator 优于引入 SDK 依赖，SDK 仅作对照）；失败不扣款语义三通道一致。

## D. 未核实项清单（方案中必须显式标注、不得写成事实）
1. Crypto（ERC20）credits plan 的最低注册价（fiat $1 下限已核实；crypto 下限未见明文）。
2. 稳定币 1% 对 credits plan 的扣费时点与 crypto processing pass-through 构成（gas/其他）。
3. live 环境 nvm:erc4337 的确切 network 标识与 Base 主网 USDC 合约对接细节（以 SDK 注册返回为准）。
4. 双 facilitator（PayAI exact + Nevermined nvm:erc4337）同 402 accepts 并列的客户端互操作（买家 SDK 选 scheme 行为）。
5. Credits 可转让性/二级转卖限制（文档未明文；方案按不可转让设计并标注）。
6. 未用 credits 的退款政策（平台层与商家层均未核实；方案须自设处置条款并标注为我方政策、非平台承诺）。
7. Personal 账号注册方式细节（邮箱/OAuth、是否触发任何验证）——state.md 记「邮箱可注册」，注册当下复核。
8. Starter 实际扣款总额（$50 + Stripe Tax 税额，税率因地区而异，未核实）。
9. Catalog 邮件评审结果与时限（已发、等回复）。
10. Facilitator verify 端点的确切路径与请求/响应字段（settle=POST /api/v1/x402/settle 已核实；verify 路径以实施时 API Reference 为准）。

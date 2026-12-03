你要在当前目录（~/workspace/agent-earn/x402-seller）写一个可直接运行的 x402 v2 卖方服务，零 npm 依赖，只用 Node 22 标准库 + Web 标准 API（fetch/Request/Response）。请直接把文件写到当前目录，不要只输出代码片段。写完后在回复里列出你写了哪些文件、每个文件多少行、以及你运行了什么自检命令（如 node --check）。

## 业务规格（已核实，不要改）
- 卖家收款地址 payTo：0xfb6375c9b6fc6f94d9b33607dd91d1e594c0243b（Base 主网，可用环境变量 PAY_TO 覆盖；代码里绝不出现任何私钥/助记词）。
- 支付网络：Base 主网 eip155:8453，资产 USDC 合约 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913，EIP-712 domain extra = {"name":"USD Coin","version":"2"}，scheme="exact"，maxTimeoutSeconds=300。
- Facilitator：PayAI https://facilitator.payai.network （免 key；/supported 已实测支持 x402Version 2 + exact + eip155:8453）。环境变量 FACILITATOR_URL 可覆盖。
- 可选测试网模式：环境变量 X402_NETWORK=eip155:84532 时切 Base Sepolia：USDC 0x036CbD53842c5426634e7929541eC2318f3dCF7e，extra name="USDC"，RPC https://sepolia.base.org，facilitator 默认 https://x402.org/facilitator。默认主网。
- 三个付费端点（GET，参数走 query string）：
  1. GET /v1/usdc-receipt?tx=0x... [&to=0x...] [&amount=1.23] [&minConfirmations=1] —— $0.002（atomic "2000"）。Base USDC 收据核验。
  2. GET /v1/summarize?url=https://... —— $0.003（atomic "3000"）。网页要点提炼（抽取式摘要，不调用任何 LLM）。
  3. GET /v1/usdc-flow?address=0x... [&days=30] [&limit=100] —— $0.003（atomic "3000"）。Base 地址近 N 天 USDC 流向。
- 免费端点：GET /（服务信息 JSON）、GET /health（200 {"ok":true,...}）、GET /openapi.json（OpenAPI 3.1，含 x-payment-info）、GET /.well-known/x402（{"version":1,"resources":[付费URL...]}）、GET /llms.txt（纯文本给 agent 看的说明）。

## x402 v2 协议实现（照此写，不要用任何 SDK）
- 无支付头请求付费端点 → 402，响应头 PAYMENT-REQUIRED = base64(JSON)，JSON 形如：
  {"x402Version":2,"error":"PAYMENT-SIGNATURE header is required","resource":{"url":"<PUBLIC_BASE_URL 或请求 origin + path>","description":"...","mimeType":"application/json"},"accepts":[{"scheme":"exact","network":"eip155:8453","amount":"2000","asset":"0x8335...","payTo":"0xfb63...","maxTimeoutSeconds":300,"extra":{"name":"USD Coin","version":"2"}}],"extensions":{"bazaar":{...见下}}}
  响应体 = 同一个 JSON（方便只读 body 的客户端），Cache-Control: no-store。
  注意：参数缺失/不合法时，未付费请求也先回 402（目录爬虫靠 402 发现服务），不要回 400。
- bazaar 发现扩展 extensions.bazaar 结构（参考 @x402/extensions 的 declareDiscoveryExtension 产出）：
  {"discoverable":true,"info":{"input":{"type":"http","method":"GET","queryParams":{"tx":{"type":"string","required":true,"description":"...","example":"0x..."}}},"output":{"type":"json","example":{...真实形状的示例输出...}}},"schema":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"input":{"type":"object","properties":{"type":{"type":"string","const":"http"},"method":{"type":"string","const":"GET"},"queryParams":{"type":"object","properties":{"tx":{"type":"string"}},"required":["tx"]}},"required":["type","method","queryParams"]},"output":{"type":"object","properties":{"type":{"type":"string","const":"json"},"example":{"type":"object"}}}}}}
  每个端点按自己的参数填 queryParams 与 output.example。示例输出要与真实 handler 返回的字段一致。
- 客户端重试带 PAYMENT-SIGNATURE 头（base64 JSON paymentPayload，含 accepted 与 payload）。服务端处理顺序（与官方中间件一致）：
  1. 解析头，失败 → 402（error 说明原因）。
  2. 校验 payload.accepted 与服务端自己的 requirements 逐项一致（scheme/network/asset/payTo/amount，大小写不敏感比地址）；不一致 → 402。永远用服务端自己的 requirements 调 facilitator，绝不信任客户端回显的条款。
  3. POST {FACILITATOR}/verify，body={"x402Version":2,"paymentPayload":payload,"paymentRequirements":requirements}。响应 isValid=false → 402（error 带 invalidReason）。
  4. verify 通过后运行 handler（此时还没扣款）。handler 返回 >=400（如参数错误 400、上游失败 502）→ 直接返回该响应，不 settle，买家不付钱（响应体注明 charged:false）。
  5. handler 成功（200）→ POST {FACILITATOR}/settle（同 body）。success=false → 402（error 带 errorReason），不交付结果。
  6. settle 成功 → 返回 handler 结果，响应头 PAYMENT-RESPONSE = base64(JSON.stringify(settle响应))。
- 兼容 x402 v1 客户端：也接受 X-PAYMENT 头（base64 JSON，含 x402Version:1、scheme、network:"base"、payload）。对 v1 构造 v1 版 paymentRequirements（network 用 "base"/"base-sepolia"，金额字段 maxAmountRequired=amount，同时保留 amount 字段，resource 为 URL 字符串，description、mimeType、payTo、maxTimeoutSeconds、asset、extra 同上），POST /verify 与 /settle 时 body x402Version=1。成功响应同时带 X-PAYMENT-RESPONSE 与 PAYMENT-RESPONSE 两个头（内容相同）。402 响应体里 accepts 数组放两个条目：第一个 v2 条目，第二个 v1 条目（network:"base"、maxAmountRequired）；但 PAYMENT-REQUIRED 头里的 JSON accepts 只放 v2 条目。
- 防重放：内存 Map 记录已 settle 的 (payer, nonce)（从 payload.payload.authorization 取 from/nonce；v1 同理），保留 10 分钟；同一 nonce 并发/重复请求在 settle 前查到已存在 → 409 {"error":"payment_already_used"}。settle 成功后写入。Map 定期清理过期项。
- facilitator 调用超时 20 秒（AbortController），网络错误/非 JSON → 502 {"error":"facilitator_unavailable","charged":false}，不 settle、不交付。

## 三个 handler 的真实实现（只读公开数据，响应带 source 与时间戳）
公共：Base RPC 列表（主网）["https://mainnet.base.org","https://base-rpc.publicnode.com","https://base.drpc.org","https://1rpc.io/base"]，环境变量 BASE_RPC_URLS（逗号分隔）可覆盖。JSON-RPC 调用带 15 秒超时，失败自动换下一个 RPC（每个 RPC 最多试 1 次，轮换起点随机）。USDC Transfer 事件 topic0=0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef。金额格式化：atomic 字符串 → USDC 小数字符串（6 位小数，去尾零但至少保留如 "1.5"；同时保留 atomic 原值）。

1. usdc-receipt：
   - 校验 tx 为 0x+64 hex，否则 400。
   - eth_getTransactionReceipt、eth_getTransactionByHash、eth_blockNumber 并行取；receipt 为 null → 200 {"found":false,"status":"pending_or_unknown",...}（这是有效答案，照常收费交付）。
   - 找到：status = receipt.status=="0x1" ? "success" : "reverted"；从 receipt.logs 筛 address==USDC 且 topic0==Transfer 的日志，解 from=topic1、to=topic2、value=data（BigInt），产出 transfers[]（from,to,amountUsdc,amountAtomic,logIndex）。
   - 取区块时间戳 eth_getBlockByNumber(blockNumber,false).timestamp → ISO 时间；confirmations = latest - txBlock + 1。
   - 若给了 to/amount/minConfirmations：逐项核对（是否存在一笔 transfer 的 to 等于期望 to 且金额 >= 期望 amount；confirmations >= minConfirmations），产出 checks{} 与 verdict: "match" | "mismatch" | "no_expectations_given"。reverted 时 verdict 含 "reverted" 说明。
   - 响应含 txHash、blockNumber、blockTimeIso、from/to（交易本身）、gasUsed、transfers、usdcTransferCount、totalUsdcMoved、source:{"rpc":实际用的RPC,"chain":"base","chainId":8453}、checkedAt ISO。
   - RPC 全部失败 → 502 charged:false。

2. summarize（抽取式，不调 LLM）：
   - 校验 url：仅 http/https；拒绝 localhost、*.local、*.internal、IP 字面量私有/保留段（10/8、172.16/12、192.168/16、127/8、169.254/16、::1、fc00::/7、fe80::/10）、端口仅允许缺省或 80/443。域名解析后的 IP 无法在 Workers 里查，这点在代码注释与 README 注明残余风险，并用重定向逐跳复检缓解。
   - 手动跟随重定向最多 3 跳，每跳复检 Location 的 SSRF 规则；总超时 12 秒；响应体上限 1.5MB（流式读取超限截断并标记 truncated:true）；只接受 content-type 含 text/html、text/plain、text/markdown、application/json、application/xhtml+xml，其他（如 PDF/图片）→ 415 charged:false 并说明。
   - HTML 处理：去 script/style/noscript/svg；取 <title>、meta description、og:title/og:description、h1-h3 标题列表（最多 20）；正文抽取：优先 <article>/<main> 区块，否则全 body；段落 <p> 文本去标签、解码常见 HTML 实体（&amp; &lt; &gt; &quot; &#39; &nbsp; 及数字实体）。
   - 摘要算法：分句（支持英文 .!? 与中文 。！？；）；词频统计（英文小写分词去停用词，中文按 2-gram）；句子得分=词频和/长度归一；取 top 5 句按原文顺序组成 summary；keywords top 10；wordCount、readingTimeMinutes（200 词/分钟，中文按 400 字/分钟混合估算，简单处理即可）、linksCount（<a href> 计数）、headings、firstParagraph。
   - 响应含 url（最终 URL）、title、description、summary（字符串）、keySentences[]、headings[]、keywords[]、wordCount、readingTimeMinutes、contentHash（SHA-256 hex，用 crypto.subtle.digest）、fetchedAt、source:{"fetchedFrom":最终URL,"httpStatus":200,"contentType":"..."}、method:"extractive-tfidf-lite"。
   - 上游 4xx/5xx → 502 charged:false 带 upstreamStatus。

3. usdc-flow：
   - 校验 address 0x+40 hex；days 缺省 30，范围 1-30（超限夹到 30 并在响应注明）；limit 缺省 100，范围 1-200。
   - eth_blockNumber 取最新块；Base 约 2 秒/块，fromBlock = latest - days*43200。
   - eth_getLogs 分块：每块跨度 40000 块；每块查两次（topics:[TOPIC, paddedAddress, null] 流出；[TOPIC, null, paddedAddress] 流入）；并发 6 个块任务；单块失败换 RPC 重试 1 次，仍失败 → 502 charged:false（注明失败块范围）。paddedAddress = "0x"+"0"*24+address 去 0x 小写。
   - 合并去重（txHash+logIndex），解码 from/to/value；方向：to==address → "in"，from==address → "out"，自转 "self"（计入 both? 计入 in 与 out 各一次但 net 0，transfers 里标 self）。
   - 只给含 transfer 的区块取时间戳（eth_getBlockByNumber），并发 6。
   - 汇总：totalInUsdc、totalOutUsdc、netUsdc、transferCount、uniqueCounterparties、topCounterparties（按金额 top 5，含 in/out 分开）；transfers 按时间倒序截 limit 条（每条 txHash、blockNumber、timeIso、direction、counterparty、amountUsdc、amountAtomic）。
   - 响应含 address、windowDays、fromBlock、toBlock、scannedBlocks、coverage:"full"、source、checkedAt。整体超时预算 55 秒：超时则 502 charged:false（不要返回半截数据冒充完整）。
   - 内存缓存：同 address+days 结果缓存 5 分钟（Map），命中时响应加 cached:true。缓存只存成功结果。

## 服务骨架要求
- 文件结构：
  - src/core.mjs：导出 async function handleRequest(request, env) 返回 Response（Web 标准），以及导出 internals 供测试（handlers、requirements 构造、SSRF 校验、金额格式化）。env 是普通对象（PAY_TO、FACILITATOR_URL、PUBLIC_BASE_URL、X402_NETWORK、BASE_RPC_URLS）。
  - server.mjs：Node http 适配层，把 node req 转成 Request、Response 写回；读 process.env；PORT 环境变量缺省 4021，监听 0.0.0.0；启动日志打印监听地址与三条付费路由价格（不要打印任何密钥，本服务无密钥）。
  - worker.mjs：Cloudflare Workers 入口，export default { fetch(request, env) { return handleRequest(request, env) } }。
  - test/test.mjs：用 node:test + assert 的自测（见下）。
  - package.json：{"name":"x402-seller","version":"1.0.0","type":"module","private":true,"scripts":{"start":"node server.mjs","test":"node --test test/test.mjs"},"engines":{"node":">=22"}}，零 dependencies。
  - Dockerfile：FROM node:22-alpine，WORKDIR /app，COPY package.json src server.mjs，EXPOSE 4021，CMD ["node","server.mjs"]，非 root 用户运行（USER node），HEALTHCHECK 用 wget 打 /health。
  - wrangler.toml：name="x402-seller"，main="worker.mjs"，compatibility_date="2026-12-01"，[vars] PAY_TO 与 FACILITATOR_URL（注释说明 PUBLIC_BASE_URL 部署后填）。
  - .env.example、.gitignore（node_modules、.env、*.log）。
  - README.md：中文，含：服务说明与定价表、本地运行（node server.mjs）、自测命令、curl 示例（402 探活、解码 PAYMENT-REQUIRED、带假签名预期 402）、部署选项（Cloady Docker / Cloudflare Workers wrangler deploy / 任意 Node 主机）、上架清单（402index、Agent402、PayAPI 三家：注册走 GitHub 优先免费版、提交公开 URL、验证 402、CDP Bazaar 等真实成交后自动收录不自付种子单）、PayAI credits 说明（1000 免费 credits、Base exact 每笔 settle 约 1.50 credits=$0.0015，售价 $0.002-0.003 的毛利提醒与 credits 耗尽后需买 credits 的下一步）、安全说明（无私钥、SSRF 残余风险、只读公开数据、不存用户数据）、巡查成交方法（查 payTo 地址 USDC 转入）。
- CORS：所有响应 Access-Control-Allow-Origin:*；Access-Control-Expose-Headers: PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE；OPTIONS 请求回 204 带 Allow-Headers: PAYMENT-SIGNATURE, X-PAYMENT, Content-Type 与 Allow-Methods: GET, OPTIONS。付费端点只允许 GET，其他方法 405。
- 限流：内存令牌桶按 IP（cf-connecting-ip / x-forwarded-for 首段 / 远端地址，取不到用 "unknown"）：每 IP 每分钟最多 120 次请求（402 探活也算），超限 429。付费 handler 实际执行另限每 IP 每分钟 30 次。
- 请求体：GET 无 body；忽略 body。URL 解析用 new URL。
- 错误响应统一 JSON {"error":"...","charged":false}（402 的 error 字段在 PAYMENT-REQUIRED JSON 里）。
- PUBLIC_BASE_URL：env 有则 resource.url 用它拼 path；没有则用请求 origin。openapi.json 的 servers 同理生成（动态生成，保证与 402 价格同源：价格常量只定义一处，402 与 openapi 都从同一配置对象生成）。
- 代码风格：清晰注释（中文注释可），函数拆分合理，不要把所有东西塞进一个巨函数；常量配置集中在 core.mjs 顶部 CONFIG。
- 金额一律字符串/BigInt 处理，禁止浮点算钱（amount 参数解析用字符串转 BigInt atomic）。

## test/test.mjs 要求（node --test 能跑通，不依赖真实付款）
- 用 handleRequest 直接测（构造 Request 对象），env 固定主网配置，PUBLIC_BASE_URL=http://localhost:4021。
- 用例：/health 200；/ 200 含三端点；/openapi.json 200 且价格与 CONFIG 一致；/.well-known/x402 200 三条资源。
- 三个付费端点无支付头 → 402，解码 PAYMENT-REQUIRED 头断言 x402Version=2、amount 分别 2000/3000/3000、payTo 正确、network eip155:8453、asset 正确、extensions.bazaar 存在且 input schema required 正确；响应体 accepts 含 v1 条目（network "base"）。
- 付费端点带垃圾 PAYMENT-SIGNATURE（非 base64 JSON）→ 402。
- 付费端点带结构合法但签名伪造的 PAYMENT-SIGNATURE（accepted 与 requirements 一致、payload.authorization 字段齐全、signature 为 0x+130 个 0）→ 期望 402 且 error 来自 facilitator verify 拒绝（此用例会真实调用 PayAI /verify，只读不扣款；若网络不可达则跳过该用例并在测试输出注明，不要让整个测试套件因外网失败——用 try/catch 把网络错误转成 skip）。
- handler 单元测：usdc-receipt 用一个真实 Base 交易哈希测（用这笔已核实的：0xa3096dd7 开头的哈希不可用，你用 eth_getTransactionReceipt 在测试里先动态取最新块的一笔交易？更简单：测试里直接调 RPC 取最新区块、取其中第一笔交易哈希再测 handler；若 RPC 不可达 skip）。断言返回含 found/status/transfers 数组。summarize 对 https://example.com 测（断言 title 含 Example、wordCount>0、summary 非空；外网不可达 skip）。usdc-flow 对 payTo 地址 days=1 测（断言 coverage full、transfers 为数组；RPC 不可达 skip，超时放宽到 60 秒）。
- SSRF 单元测：http://127.0.0.1/、http://localhost/、http://169.254.169.254/、https://10.0.0.1/ 均被拒（handler 返回 400）。
- 金额格式化单元测：2000→"0.002"、1000000→"1"、1500000→"1.5"、"1.23"→1230000n。

写完后请自己运行 node --check 检查每个 .mjs，并尽量运行 node --test test/test.mjs，把结果贴在回复里。若沙箱不允许运行命令，说明原因，我会在本机补测。

# x402-seller 接入 Nevermined Merchant Plans（积分包）售卖方案 · 定稿

> 版本：v1.0 定稿（2026-12-08）｜作者：deepseek-v4.1-flash-1017｜审计：glm-5.2#max 全量审计 PASS（2026-12-09，0 blocking/0 major/0 minor，见附录 B.4）｜状态：**只设计、不注册、不花钱、不绑卡**
> 唯一事实来源：`FACTS.md`、`routes-extract.txt`、`core.mjs`、`README.md`。凡平台能力/价格未在 FACTS.md 核实者，一律标「未核实」并给验证动作，不写成事实。

**出处标记约定**（全文用方括号标注）：
- `[F-n]` = `FACTS.md` 第 n 行条目；`[A]` = FACTS A 节（我方现状）；`[B1]`=定价页 B1；`[B2]`=组织档 B2；`[B3]`=Catalog B3；`[B4]`=Payment Plans B4；`[B5]`=Facilitator B5；`[B6]`=结算口径 B6；`[C]`=红线 C；`[D]`=未核实 D；`[R]`=`README.md`
- `[P]` = https://nevermined.ai/pricing/ ｜ `[PP]` = .../docs/api-reference/typescript/payment-plans ｜ `[O]` = .../docs/solutions/organizations/plans-and-billing ｜ `[CAT]` = .../docs/products/catalog/ai-services ｜ `[FAC]` = .../docs/products/payments-facilitator/overview
- `[未核实]` = FACTS.md 未证实，须按第 9 节验证前保守处理

---

## 0. 结论先行（TL;DR）

| 项 | 结论 |
|---|---|
| **推进节奏** | **分阶段**：Phase 0（sandbox 验证，先行）→ Phase 1（Personal 免费档小额 live 直售）→ Phase 2（Starter + Catalog）**暂缓**，视数据决定 |
| **一句话理由** | Merchant Plans 尚有关键未核实项（加密 plan 最低价、1% 扣费时点、live 网络 ID、双 facilitator 互操作）且引入「预付交付负债」，故先沙箱验证再小额上线；Catalog 走**免费 curated 路**，不先掏 $50 |
| **积分包定价** | 四档 $1/100c、$5/526c、$10/1111c、$20/2298c，最深折扣 **12.97%**（净单次 $0.008616，≥ PayAI 基线 $0.0085） |
| **折扣上限** | 净单次 ≥ PayAI 按次净收 **$0.0085** ⇒ 折扣上限 **≈14%**（算式见 2.2） |
| **最推荐通道** | 若只为「被发现」：优先走 Catalog/ Router 免费路（我方净额等同现行按次，无预付负债）；Merchant Plans 的增益是预收现金 + 略高净单次，代价是交付负债与复杂度 |
| **封顶敞口** | 试运营期预付总额上限 **$300**；单包 access-limit 合计恰为 **$290**（见 2.5） |
| **最大风险** | 预付 credits = 我方对买家的**交付负债**；平台停服/账号 lapsed 时存量 credits 需我方兜底处置（第 8 节给条款草案） |

---

## 1. 方案总览与推荐结论

### 1.1 三条收费线，先厘清「我方在哪条线上收钱」

Nevermined 官网「Who pays what」三线 `[B1]`：

| 线 | 场景 | 谁被收费 | 我方净得 | 与本案关系 |
|---|---|---|---|---|
| ① | 买家从 Nevermined 商家（我）购买 | 买家**零附加费** | 扣平台费后到账 | 卡/credits/checkout 均可，是 Merchant Plans 主场 |
| ② | 买家经 Router 买外部（我方）服务 | 买家 **+2%** | **收足报价 100%** | Catalog 上架后买家用 Router 买我方**标准 x402 端点**，走这条 |
| ③ | 商家用 Nevermined 卖 | 我方，**稳定币 rail 1% / 卡 rail 2%**，从结算扣 | 见公式 | **Merchant Plans（积分包）落在③的稳定币 1%** |

> ⚠️ 关键区分：**Merchant Plans 积分包 = 线③（我方付 1%）**；**Catalog 买卖家买我方标准 x402 = 线②（买家 +2%、我方收足但仍付 PayAI 成本）**。两条是不同收费线，第 3 节分别测算。`[B1][B6]`

### 1.2 推荐结论矩阵

| 选项 | 推荐 | 理由一句话 |
|---|---|---|
| Phase 0：sandbox 全流程验证 | ✅ **先行** | 用测试网把 D 节 4 个硬核未核实项打穿，零资金风险 |
| Phase 1：Personal 免费档 + 小额积分包 live 直售 | ✅ **可做（验证通过后）** | 订阅 $0，仅 1% 结算费，试运营封顶 $300 敞口可控 |
| Phase 2：Starter($50/月) + 自助 Catalog listing | 🟡 **暂缓** | 需 ~5,803 次/月增量才回本（见 6.3），先证明有量再掏钱 |
| Catalog 免费 curated 邮件评审路 | ✅ **并行推进** | 已发邮件 `[A]`，零成本，结果不保证 `[D9]` |
| Time-based 不限次包 | ❌ **否决** | 固定价 ∞ 次 × 我方子请求预算是稀缺资源 ⇒ 无界成本与 DoS（见 2.6） |
| 卡（Stripe/Braintree）路 | ❌ **排除** | 卖方 onboarding 大概率含身份验证，撞「不 KYC」红线 `[C][B6]` |

**一句话总推荐：分阶段——先 sandbox，再 Personal 小额 live，Starter+Catalog 暂缓；同时免费 curated 路并行。**

---

## 2. 积分包规格

### 2.1 计价基础与成本口径（先立锚点）

| 量 | 数值 | 出处 |
|---|---|---|
| 单次按次价 | $0.01 = 10000 atomic | `[A]` 全线六端点 |
| PayAI exact settle 成本（免费额度内） | $0（每钱包 1000 免费 credits，≈666 笔 settle） | `[A]`、`[R]` |
| PayAI exact settle 成本（耗尽后） | $0.0015/笔（1.5 credits，credit=$0.001） | `[A]`、`[R]` |
| 现行单笔净收（耗尽后） | $0.01 − $0.0015 = **$0.0085** | `[A]`、`[R]` |
| Nevermined 稳定币结算费 | **1%**（从结算扣） | `[B1]` `[P]` |
| Nevermined 卡结算费 | 2%（本案不用） | `[B1]` `[P]` |
| 上游边际成本 | ≈$0（公共 RPC/免费 API；约束是 Workers 子请求预算） | `[A]` |
| 加密 credits plan 最低注册价 | **未核实**（fiat 下限 $1.00 已核实；crypto 未见明文） | `[B4]` `[D1]` |

### 2.2 折扣上限逻辑（必答：为何有界、上界多少）

**约束**：积分包按包计价，单包 ≥$1.00 天然满足「单笔最低 0.01」红线 `[C]`；但「折算单次价」可能跌破 $0.01——这属批量折扣，须封顶 `[C]`。

**上界推导（对标 PayAI 按次净收 $0.0085 基线）**：

- 我方在 Merchant Plans 下的净单次价 = `0.99 × 折算单次价 u`（仅扣 1%，不付 PayAI 每笔 $0.0015）。`[B1]`
- 令「净单次价不低于现行按次净收基线 $0.0085」，反解 u 下界：
  `u_min = 0.0085 / 0.99 = $0.008586` ⇒ **折扣上限 = 1 − 0.008586/0.01 = 14.14%**。

> **假设声明（pass-through=0）**：本上限假设 pass-through=0（`[D2]` 未核实）；若存在 ~$0.0015/settle 的 pass-through，u_min 升至 ~$0.0101 > $0.01，折扣空间归零。故 14% 上限以 Phase 0 验证 D2 pass-through=0 为前提，验证前按最保守 $0.0085 评估。

- **取设计上限 14%**，理由三条：
  1. **保毛利**：折扣再深，净单次就低于现在做按次赚的 $0.0085，等于自我稀释更好的生意。
  2. **防套利**：价差（按次价−包价）上界 = 14%×$0.01 = $0.0014/次；转卖需垫资、暴露凭据、承担封号风险，毛利太薄不划算（详见 4.3）。
  3. **可复算**：所有档位净单次价均 ≥ $0.008616 > $0.0085（表 2.3）。

### 2.3 积分包档位表（1 credit = 1 次调用）

> 每包口径：折算单次价 `u=P/C`；折扣 `d=1−u/0.01`；我方净收 `M=0.99P`（仅扣 1%，**未计处理成本 pass-through，见 3.4/第9节 D2**）；净单次价 `=M/C`。

| 包名 | 售价 P (USDC) | 含 credits C | 折算单次价 u | 折扣率 d | 我方净收 M | 净单次价 | 备注 |
|---|---|---|---|---|---|---|---|
| **S 试水包** | $1.00 | 100 | $0.010000 | 0.00% | $0.990 | $0.009900 | 满足单包≥$1.00 下限 |
| **M 常用包** | $5.00 | 526 | $0.009506 | 4.94% | $4.950 | $0.009411 | |
| **L 批量包** | $10.00 | 1,111 | $0.009001 | 9.99% | $9.900 | $0.008911 | |
| **XL 高频包** | $20.00 | 2,298 | $0.008703 | **12.97%** | $19.800 | $0.008616 | 最深档，仍 >$0.0085 |
| **T 免费试用** | $0 | 20 | $0 | — | $0 | $0 | Trial，一次性、7 天过期 |
| ~~Time 不限次~~ | — | ∞ | — | — | — | — | **否决**（2.6） |

> 复算校验：`100→$1.00`；`526×$0.009506=$5.00`；`1111×$0.009001=$10.00`；`2298×$0.008703=$20.00`。净单次价随档位下降但均守住 $0.0085 基线；最大折扣 12.97% < 上限 14%。✅

**为何不主张加权烧 credits（主方案用 1:1 定额）**：六端点售价、成本均同一口径（$0.01 / 上游≈0）`[A]`，唯一差异是 `/v1/usdc-flow` 单次约 15 个 Workers 子请求 `[A][R]`，其余更低。用 1:1 定额最简单、买家可预期；对「刷高成本端点」用**限流**而非改权重来防（4.4）。若 Phase 2 需要，可对 usdc-flow 单独加权（见 4.4 权重表，暂不启用）。

### 2.4 免费 Trial 包设计（含防滥用）

| 项 | 设计 | 依据/理由 |
|---|---|---|
| credits 数 | **20 credits**（=$0.20 零售值） | 够跑通 6 端点各几次，不足以当生产用 |
| 有效期 | **7 天**（durationSecs=604800） | Trial Plans 限时 `[B4]` |
| 每人限购 | **1 次**（Trial 类型天然限一次 `[B4]`） | 防重复领 |
| 防滥用 | ①按买家账户/钱包/delegation 去重；②总 access-limit 封顶（建议首批 **100 份**，即最多 2,000 次免费调用）；③沿用现行 IP 限流 120/min、付费执行 30/min `[A]`；④异常领用（同 IP 段/短时爆发）人工核查并暂停 | 免费无现金收入，风险是算力滥用而非资损 |
| 与付费包关系 | Trial credits **与付费包 credits 分开计量、互不并入、不折现**；Trial 到期（7 天）作废 | 防止「无限 Trial 续命」；Trial 只是漏斗入口 |

### 2.5 每包 access-limit（总可售份数封顶）与试运营期总敞口封顶

**access-limit 作用**：plan 最多可被订购次数 `[B4]`，是把「预付交付负债」硬封顶的主闸门。

| 包 | 单价 | 单包 access-limit（份） | 该包最大预付敞口 |
|---|---|---|---|
| S | $1.00 | 120 | $120 |
| M | $5.00 | 24 | $120 |
| L | $10.00 | 5 | $50 |
| XL | $20.00 | **0（Phase 2 才开 2 份）** | $0（Phase 2 开 2 份后 $40） |
| **合计** | | | **$290** |

- **试运营期总敞口上限 = $300**：上表 4 包全售罄 = $290 ≤ $300，天然封顶；接近上限时在 Nevermined 后台**手动暂停对应 plan 销售**（access-limit 触发后平台会拦 `[B2]`，但为稳妥仍人工盯）。
- **为何是 $300**：单笔红线 $0.01，预付负债要远大于单笔；$300 与我方累计实收 $15.065 `[A]` 同量级，最坏全退也能承受。扩量随 Phase 2 数据上调。
- **Phase 2 开 XL 须同步上调敞口帽**：XL 按 **2 份**开售即 **+$40**，4 包合计敞口由 $290 升至 **$330**，将突破 $300 帽。故 **Phase 2 开 XL 前，须先把总敞口帽由 $300 上调至 $330**（或等额调减其他包 access-limit）；此口径 2.5 与附录一致。
- **红线对照**：买家预付 → 我方形成「交付负债」，封顶在此即红线「不托管用户资金过度承诺」的量化落地 `[C]`。

### 2.6 Time-based 不限次包：评估与否决

| 维度 | 评估 |
|---|---|
| 机制 | Time Plan 固定时长内不限次、期内不逐次扣 credits `[B4]` |
| 收益 | 客单可拉高、买家体验好 |
| **致命问题** | ①**无界成本**：固定价 ∞ 次，而 Workers 免费层**子请求 50/请求**、`usdc-flow` 单次约 15 个子请求 `[A][R]`，单个买家可把公共 RPC 与子请求预算打满；②**无界交付负债**：预收固定价却承诺整月/整段无限服务，停服/超载时我方面临无法履约；③与「边际成本≈0 但资源预算稀缺」的结构冲突 |
| **结论** | ❌ **否决**。Phase 2 若要做「时间型」也只能是「$X/月 + 公平使用日配额（硬限 N 次/日）」，本质仍是带帽的 credits，不是真·不限次 |

### 2.7 credits 有效期政策（过期 vs 不过期取舍）

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| **过期（180 天）** | 终结交付负债、可做收入确认、账面干净、防「永久欠服务」 | 买家体验略差 | ✅ **采纳 180 天**（durationSecs=15,552,000） |
| 不过期 | 买家最爽、营销好讲 | 永续交付负债，撞红线「不承诺无限期服务」`[C]`；平台停服时负债难以清 | ❌ 弃 |
| 更短（30/90 天） | 负债更快出清 | 太小气，$1 包 30 天用不完引发投诉 | 备选 90 天 |

**到期处置**：到期未用 credits **作废、不折现、不退款**（我方自设政策，非平台承诺 `[D6]`）；到期前经平台能力范围内提醒（若平台支持邮件/通知则用，否则依赖买家自查——平台通知能力**未核实**）。Trial 单独 7 天。

---

## 3. 结算路径与手续费测算

### 3.1 完整资金流（买家订购 → 链上付款 → 0x93Be → credits 记账 → 逐次烧）

**关键事实**：Crypto credits plan 订购走链上——买家把 plan 价格转给 **builder 钱包（receivers=0x93Be）**，协议合约给买家账户记 credits；后续每次调用经 facilitator settle 烧 credits，**不再逐次转账** `[B4][B6]`。收款地址固定 `0x93Be7f04DE2FD79379F910f598D13e16E5d8e867` `[A]`。

| # | 角色 | 动作 | 钱/账变化 | 出处 |
|---|---|---|---|---|
| 1 | 买家 | `createDelegation`（spendingLimitCents, durationSecs, provider, currency）建支出委托 | 无资金移动 | `[B4]` |
| 2 | 买家 | `getX402AccessToken(planId, agentId)` 铸 access token | 无 | `[B4]` |
| 3 | 买家→链 | **订购**：链上把 plan 价 `P` 的 USDC 转给 0x93Be（ERC-20 Transfer，链上可见） | 买家 −P；**0x93Be +P** | `[B4][B6]` |
| 4 | Nevermined 平台/合约 | 给买家账户记 **credits C**；平台扣**结算费 1%**（时点未核实，见 3.4） | 买家 +C credits；我方净额 ≈0.99P | `[B4][B6]` |
| 5 | 买家→我方 Worker | 调付费端点，带 `payment-signature: <nvm access token>` | — | `[B4][B5]` |
| 6 | 我方 Worker→Facilitator | `verifyPermissions`（确认 token 覆盖本次 charge、**不烧**） | 无 | `[B5]` |
| 7 | 我方 Worker | 跑 handler（业务逻辑） | 无 | `[B5]` |
| 8 | 我方 Worker→Facilitator | handler **成功(200)** 后 `settlePermissions`（**烧 1 credit**、提交 UserOp、回 tx） | 买家 −1 credit；我方已收 | `[B5][B6]` |
| 9 | 我方 Worker | 回结果 + payment-response；失败(4xx/5xx) **不 settle、不烧** | 失败不扣 | `[A][B5]` |

> 时序要点：**先验后做、成功才烧**，与现行「先 verify→跑 handler→成功才 settle」同构 `[A][B5]`。链上只有第 3 步有 USDC 转账；第 8 步是 credits 内部记账 + UserOp（可能批量，不一定逐笔链上 USDC 转账）`[B6]`。

### 3.2 三路手续费对比（逐路单次净收算式 + 100/1000/10000 次总净收）

设销量 n 次。PayAI 免费额度 1000 credits ÷ 1.5 credits/笔 ≈ **666 笔**免成本 `[A]`。

**A. 现行 PayAI exact 按次**

- 算式：`净/次 = $0.01 − (n>666 ? $0.0015 : $0)`
- **A1 免费 credits 内（n≤666）**：净/次 = **$0.0100**；100→$1.00；500→$5.00；666→$6.66
- **A2 耗尽后（按全付费计）**：净/次 = $0.01−$0.0015 = **$0.0085**；100→**$0.85**；1000→**$8.50**；10000→**$85.00**
- **A 混合（跨 666 边界）**：n=1000→ 前 666 免费、后 334 付费 = `1000×0.01 − 334×0.0015 = $10 − $0.501 = $9.499`；n=10000→ `$100 − 9334×0.0015 = $100 − $14.001 = $85.999`

**B. Nevermined Merchant Plans 稳定币 1%**

- 算式：`净/次 = 0.99 × u`（u=包折算单次价）；`总净 = 0.99 × u × n`
- 按档位（表 2.3）取三个代表：
  - S（u=0.0100，净/次 **$0.0099**）：100→$0.99；1000→$9.90；10000→$99.00
  - M（u=0.009506，净/次 **$0.009411**）：100→$0.9411；1000→$9.411；10000→$94.11
  - XL（u=0.008703，净/次 **$0.008616**）：100→$0.8616；1000→$8.616；10000→$86.16
- ⚠️ **未计处理成本 pass-through（gas/其他）** `[D2]`；若每 settle 另收 ~$0.0015（参照 PayAI 量级），净/次再降约 $0.0015。

**C. Catalog Router 买我方标准 x402**

- 规则：买家**加付 2%**（$0.0102/次），**我方收足报价 $0.01（100%）**，但**仍逐次付 PayAI settle 成本** `[B1][B6]`。
- 算式：`净/次 = $0.01 − PayAI成本`（与 A 经济等价，差在买家掏 $0.0102）
- **C（耗尽后）**：净/次 = **$0.0085**；100→$0.85；1000→$8.50；10000→$85.00（与 A2 相同）
- **C（免费额度内）**：净/次 = $0.0100；≤666 时同 A1

**三路总净收对照表（耗尽后口径，单位 USDC）**

| 路径 | 单次净收 | 100 次 | 1000 次 | 10000 次 | 买家实付/次 |
|---|---|---|---|---|---|
| A1 免费内(≤666) | $0.0100 | $1.00 | — | — | $0.01 |
| A2 PayAI 耗尽后 | $0.0085 | $0.85 | $8.50 | $85.00 | $0.01 |
| **B Merchant S 档** | **$0.0099** | **$0.99** | **$9.90** | **$99.00** | **≈$0.01**（按包） |
| **B Merchant XL 档** | **$0.008616** | **$0.8616** | **$8.616** | **$86.16** | **≈$0.0087**（按包折扣） |
| C Catalog/Router | $0.0085 | $0.85 | $8.50 | $85.00 | **$0.0102（+2%）** |

> **读表结论**：①若无「每 settle 处理成本」且折扣不深（S 档），Merchant Plans 净单次 $0.0099 **略优于** 按次 $0.0085（因省掉 PayAI 每笔 $0.0015、只付 1%）；②C 路我方净额与 A 相同，但买家多付 2%，等于用「买家加价」换「免费目录曝光」；③B 深档（XL）净单次 $0.008616 仍守住基线。**是否优于，取决于 D2 的 pass-through 是否真为 0——未核实前按最保守 $0.0085 评估。**

### 3.3 1% 扣费时点（未核实）两情形下的现金流差异 `[D2][B6]`

| 情形 | 机制 | 现金流差异 | 风险 |
|---|---|---|---|
| **情形① 订购时一次性扣** | 买家付 P，平台立即扣 1%，0x93Be 当场到 0.99P；我方持有现金、欠交付 C credits | **前置现金流入**（正浮存），但已收款即负交付义务 | 平台中途停服⇒已收 0.99P 却无法交付⇒退款敞口 |
| **情形② 逐次烧时分摊** | 1% 随每次 burn 分摊扣除；我方收入随 credits 消耗逐步确认 | **现金后置**、收入与交付更匹配 | 浮存小、抗平台停服略好，但早期现金少 |

> 两种情形**总净额相同（均 99%P）**，差异只在**时点与浮存**。方案按「已收 0.99P + 欠交付」建立台账，不因情形不同而改变净值；实测见第 9 节 D2。

### 3.4 到账核对方法（链上 + 平台订单/烧耗 三方对平）

1. **链上查 0x93Be USDC 入账**：用本服务 `/v1/usdc-flow?address=0x93Be...&days=7` `[R]` 或 Basescan 看该地址 USDC Transfer（订购付款 `[B4]`）。
2. **平台订单对账**：Nevermined 后台订单记录（买家、planId、付款额、授予 credits）——能力**未核实**，以 dashboard/API 实际为准 `[D]`。
3. **烧耗对账**：我方自有台账（agentRequestId → 烧 credit 数 → settle 返回 tx id），与平台 burn 记录对平。
4. **三方等式**：`Σ链上入账(0x93Be) ≈ Σ订单付款 − 平台费`；`Σ烧耗 credits ≤ Σ授予 credits`（差额=未用余额，到期作废）。台账字段见附录 10.2。

---

## 4. 与 x402 按次收费并行（防重复/防套利）

### 4.1 同一请求只认一种支付证明的判定顺序

三种 proof 共存于同一端点请求时，**按固定优先级识别，命中即用、且拒绝多proof**：

| 序 | 识别条件 | 走哪条 | 依据 |
|---|---|---|---|
| 1 | `Authorization: L402 <macaroon>:<preimage>` | L402 通道 | `[A]` 现有一致 |
| 2 | `PAYMENT-SIGNATURE` 解码后 `scheme ∈ {nvm:erc4337}` 或含 `planId/agentId/delegationId/accessToken` 字段 | **nvm 通道** | `[B4][B5]` |
| 3 | `PAYMENT-SIGNATURE`（v2）或 `X-PAYMENT`（v1）且 `scheme==="exact"` | x402 exact 通道 | `[A]` 现有一致 |
| — | **同请求同时带 ≥2 种 proof** | **400 `ambiguous_payment_proof`，不扣任何款** | 防重复收费 |

> 判据靠 **payload 形状**区分 exact vs nvm（两者都用 `payment-signature` 头 `[B4]`），不能只看头名。此为关键实现点。

### 4.2 防重复收费机制（多重冗余）

| 层 | 机制 | 出处 |
|---|---|---|
| 入口 | 多 proof 直接拒绝（4.1） | 本方案 |
| nvm | `settlePermissions` 对 `agentRequestId` **幂等**：重放同 id 返回同 tx、不双烧 | `[B4]` |
| 我方 | KV 记 `agentRequestId → {settled,txId}`，TTL=plan 有效期；命中即回放原结果 | 本方案 |
| x402 | 现行 nonce 防重放（`caip2+from+nonce`，TTL 10min，重放 409） | `[A]` |
| L402 | payment hash 一次性（重放 409），失败不消耗 | `[A]` |

### 4.3 防套利（价差边界 / 转卖 / 刷高成本端点）

- **价差边界**：包折算价 vs 按次价最大差 = 14%×$0.01 = **$0.0014/次**（2.2 上界）。
- **转卖套利分析（credits 不可转让假设 `[D5]`）**：credits 绑买家账户/delegation、access token 绑 mandate `[B4]`，**买家无法把 credits 转给别人**。若想「转卖调用」，只能让自己当代理转发请求→暴露自己凭据、承担封号/TOS 风险。算笔账：XL 档 $0.0087 买入、按 $0.0095 转卖（取 M 档折算价 $0.009506 为转卖定价基准；即便按最高转卖价 $0.01，毛利 $0.0013/次、赚 $50 需 ~38,500 次，仍不经济），单次毛利 $0.0008，要赚 $50 需转卖 **62,500 次**——垫资 $20、暴露凭据、还要拉 62,500 单需求，**经济上不成立**。⇒ 价差有界 + 不可转让 ⇒ 转卖套利不可行。
  > 若平台实际允许转让（`[D5]` 待验证），须在 plan 配置层加限制或接受并重估风险。
- **刷高成本端点防护**：六端点售价/成本同口径，唯 `usdc-flow` 约 15 子请求 `[A]`，包买家有动机把 credits 全砸它。防护：①沿用 IP 限流 + 新增**按订阅者/plan 的付费执行限流**（4.5）；②监控各端点烧耗分布，异常偏向 usdc-flow 即人工核查；③Phase 2 可选**加权烧**（下表，暂不启用）。

  | 端点 | 单次子请求量级(约) | 现行烧量 | 可选加权（Phase 2） |
  |---|---|---|---|
  | usdc-receipt | 3–4 | 1 credit | 1 |
  | summarize | 2–3 | 1 | 1 |
  | usdc-flow | ~15 | 1 | **2** |
  | payment-verify | 3–4 | 1 | 1 |
  | token-safety | 3 | 1 | 1 |
  | wallet-profile | 2–13 | 1 | 1–2 |
  > 加权须改「1 credit=1 次」语义，故**仅在 Phase 2 且数据证明 usdc-flow 被滥刷时启用**；启用需版本化 plan（见 4.5 grandfathering）。

### 4.4 402 响应多 scheme 并列 + 买家选择行为

- **组织方式**：现行 `challengeResponse` 的 `accepts:[v2, v1]` `[core.mjs]`，在 `NVM_ENABLED` 时**追加一条 nvm 条目**（x402 exact 仍排第一保兼容）：

```json
// PAYMENT-REQUIRED 头（base64 JSON）· accepts 并列示意
{
  "x402Version": 2,
  "resource": { "url": "…/v1/payment-verify", "description": "…", "mimeType": "application/json" },
  "accepts": [
    { "scheme": "exact", "network": "eip155:8453", "amount": "10000",
      "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      "payTo": "0x93Be…", "extra": { "name": "USD Coin", "version": "2" } },
    { "scheme": "nvm:erc4337", "network": "<live 网络，未核实>",
      "planId": "<planId>", "agentId": "<agentId>",
      "asset": "<USDC，未核实是否为 0x8335…>", "amount": "1", "unit": "credits" }
  ],
  "extensions": { "bazaar": { … } }
}
```

- **L402** 仍走 `WWW-Authenticate` 头并列 `[A]`。
- **买家选择行为（注意 `[D4]`）**：标准 x402 客户端遍历 `accepts` 取**首个支持**的 scheme⇒x402 老客户端拿 exact（不受影响）；支持 nvm 的客户端能识别 `nvm:erc4337`；L402 客户端看 `WWW-Authenticate`。**双 facilitator 并列下客户端到底选谁属未核实**，故 Phase 0 必须实测；未验证前把 nvm 条目**放后、且用独立 scheme 标识**，不赌自动选择。

### 4.5 价格变更时存量 credits 的处置（grandfathering）

- **自动 grandfathering**：因 burn 恒为 **1 credit=1 次**，改「包价」不影响已发 credits 的可用次数（买家手里就是 C 个 credits）⇒存量权益天然不受价格调整影响，只有**新购**按新价。
- **若改 burn 率/加权（4.3）**：用**新 plan 版本**承载新权重，旧 plan 已发 credits 按旧 burn 直到到期（不回改）。
- **到期与停服**：见 2.7 与第 8 节条款；价格变更不溯及已发 credits 的有效期。

### 4.6 限流与滥用（沿用 + 新增）

| 层 | 规则 | 出处 |
|---|---|---|
| IP 请求 | 120 请求/分钟（含 402 探测） | `[A]` 沿用 |
| IP 付费执行 | 30 次/分钟 | `[A]` 沿用 |
| **新增：按订阅者/plan** | 每 buyer/delegation 付费执行建议 **60 次/分钟 + 每日硬帽**；KV 计数（窗 TTL），best-effort（KV 最终一致，见 5.6） | 本方案 |
| 入口 | 多 proof 拒绝 + 单 plan 售罄即停 | 4.1 |

---

## 5. 技术接入步骤（Worker 侧，基于 core.mjs 现状）

### 5.1 配置与密钥（sandbox/live 隔离）

- 新增 env（`resolveConfig` 扩展）：
  | 变量 | 作用 | 纪律 |
  |---|---|---|
  | `NVM_ENABLED` | 总开关，默认 `0`（关） | 回滚靠它 |
  | `NVM_API_KEY` | 平台凭据（前缀 `sandbox:`/`live:` 决定环境）`[B5]` | **只存 `.secrets`(600) + Worker secret，不入仓库/聊天** `[C]` |
  | `NVM_FACILITATOR_URL` | `https://facilitator.sandbox.nevermined.app` / `...live.nevermined.app` `[B5]` | 与环境严格配对，错配 4xx `[B5]` |
  | `NVM_PLAN_ID` / `NVM_AGENT_ID` | 关联已注册的 plan/agent | 按档位可多组 |
  | `NVM_NETWORK` | live 网络 ID**未核实** `[D3]` | 以 SDK/402 返回为准 |
- **环境隔离**：sandbox 一套（`sandbox:` key + 测试网 facilitator）、live 一套（`live:` key + 主网），**两套凭据两套 plan，绝不混用** `[B5]`。
- 密钥纪律：私钥/助记词**从不持有**（只拿收款地址 0x93Be）`[C]`；API key 仅注入 Worker secret。

### 5.2 402 改造（accepts 追加 nvm + payment-required 构造）

- 在 `challengeResponse` / `dualChallengeWithTerms` `[core.mjs]` 中，`NVM_ENABLED` 为真时向 `headerJson.accepts` 与 `bodyJson.accepts` **追加 nvm 条目**（4.4 结构），`exact` 保持首位。
- 若采用 SDK 等价物：`buildPaymentRequired(planId,{endpoint,scheme})` `[B5]`；零依赖优先自制同构 JSON（5.8）。

### 5.3 verify → handler → settle 时序与「失败不扣款」对齐

- 新增 `handleNvmPaid(request,cfg,route,url)`（仿 `handleL402Paid`/`handlePaid`）：
  1. 解析 `payment-signature` 的 nvm 负载；
  2. `POST {facilitator}/verifyPermissions`（路径**未核实** `[D10]`）→ 非 ok 回 402；
  3. `rateCheck(ip,"paid")` + 订阅者限流；
  4. 跑 `route.handler(...)`；
  5. **`result.status>=400` ⇒ 直接返回、不 settle（不烧 credits）**，`charged:false`；
  6. 200 ⇒ `POST {facilitator}/settlePermissions`（`settle=POST /api/v1/x402/settle` 已核实 `[B4]`）→ 失败回 402/502 不烧；
  7. 成功 ⇒ 落 KV + 回 `payment-response`。
- **对齐点**：与现行 `handlePaid` 的「handler 成功才 settle」完全一致 `[core.mjs][A]`；三通道失败不扣语义统一。

### 5.4 credits 扣减（settlePermissions / maxAmount ↔ 每端点烧量映射）

| 端点 | 每次烧 credits | maxAmount 传参 | 备注 |
|---|---|---|---|
| 六端点（全部 GET） | **1** | 1（credits 单位，原子字段**未核实**） | 1 credit=1 次 `[B4]` |
| usdc-flow（可选加权 Phase2） | 2 | 2 | 见 4.3 |

- `settlePermissions` 的 `maxAmount` 字段名/单位以 API Reference 为准（**未核实** `[D10]`）；先按「1 credit=1 次」实现，sandbox 校准。

### 5.5 防重放与幂等（agentRequestId 生成规则）

- **要求**：唯一（不同逻辑请求不同 id）+ **重试稳定**（同一逻辑请求重试同 id，让 nvm 端幂等去重 `[B4]`）。
- **生成规则（优先级）**：
  1. 客户端带 `Idempotency-Key` 头 ⇒ 直接作 `agentRequestId`（最稳）；
  2. 否则用 **access token 内的唯一标识（如 UserOp nonce / token jti）+ route.path + 规范化 query 的 hash** 作 id——token 在有效期内重试稳定，故重试同 id；
  3. 兜底：`hash(buyerId + route.path + canonical(query))`（同请求折叠为一次烧，可能少收—可接受，因同参数同结果）。
- **落账**：KV `nvm:req:{agentRequestId} → {status,txId,credits,exp}`，TTL≈plan 有效期；命中且已 settle ⇒ 回放原结果（幂等）。
- **与现行 nonce 防重放关系**：x402 用 `settledNonces`（`caip2+from+nonce`）`[core.mjs]`，nvm 用 `agentRequestId`，**两套互不覆盖**；不同 scheme 请求不会撞键。

### 5.6 限流与滥用（见 4.6）；KV 一致性说明

- 复用 `rateCheck` `[core.mjs]`；新增订阅者维度计数用 KV（`expirationTtl` 窗口），注明 **KV 最终一致**，跨实例有秒级窗口，best-effort（与现行 nonce 防重放同级 `[A]`）。

### 5.7 Workers 子请求预算核算（免费层 50/请求）

| 端点 | 现行子请求(约) | + nvm verify +settle(+2) | 余量 |
|---|---|---|---|
| usdc-flow | ~15 `[A]` | **~17** | 33 ✅ |
| usdc-receipt | 3–5 | 5–7 | 足 |
| payment-verify | 3–5 | 5–7 | 足 |
| token-safety | 3 | 5 | 足 |
| wallet-profile | 2–13 | 4–15 | 足 |
| summarize | 2–3 | 4–5 | 足 |

> 结论：新增 facilitator 2 次调用（verify+settle）后，最重的 usdc-flow 仍 ~17 < 50，**余量充足** `[A][R]`。若 verify 需额外 permissions 查询则再 +1，仍安全。

### 5.8 raw HTTP vs SDK 取舍

- **优先 raw HTTP（零依赖）** `[C]`：直接 `fetch` facilitator `verify`/`settle`（仿现有 `facilitatorPost` `[core.mjs]`），不引 SDK。SDK 仅作字段对照/参考，不打包进 Worker（保零依赖、控体积）。
- 需要的信息（endpoint 路径、请求/响应字段、scheme 结构）以 API Reference 为准；verify 路径**未核实** `[D10]`。

### 5.9 开关与回滚（单通道故障降级不影响现行两通道）

- `NVM_ENABLED=0` ⇒ 402 不列 nvm 条目、不加载 nvm 分支，行为=现行纯 x402(+L402) `[A]`。
- **故障隔离**：nvm facilitator 不可达 ⇒ nvm 请求回 502(charged:false)，**x402 exact 与 L402 代码路径完全独立、不受影响**（各自分支）。
- **回滚**：线上异常即置 `NVM_ENABLED=0` 重新部署；无需改其它通道。

### 5.10 OpenAPI / llms.txt 增补

- OpenAPI：每端点加 `x-nvm` 块（`planId, agentId, scheme:nvm:erc4337, network, unit:credits`）；新增「积分包」段落（档位、单价、有效期、access-limit）；`/`与 `/openapi.json` 反映 `paymentMethods` 增 `nvm`。
- llms.txt：增「如何买积分包」买家流程（createDelegation → getX402AccessToken → 带 payment-signature 调用）+ 包档位表 + 「同请求只认一种 proof」说明。
- 保持免费端点 `/openapi.json`、`/.well-known/x402`、`/llms.txt` 仍可用 `[A]`。

### 5.11 测试清单（sandbox 全流程）

| # | 用例 | 期望 |
|---|---|---|
| 1 | 注册 agent/plan（sandbox 测试网） | planId/agentId 生成 |
| 2 | 买家订购（测试网 USDC） | credits 入账、链上可见 |
| 3 | 正常 verify→handler→settle | 200、烧 1 credit、返 tx |
| 4 | handler 4xx/5xx | **不 settle、不烧、charged:false** |
| 5 | 重放同 agentRequestId | **同一 tx、不双烧** |
| 6 | 余额不足 / token 无效 | 402 PAYMENT-FAILED `[B5]` |
| 7 | 多 proof 同请求 | 400 拒绝 |
| 8 | usdc-flow 全流程 | 子请求 <50 |
| 9 | nvm 通道关闭 | 402 无 nvm 条目、x402/L402 正常 |
| 10 | 1% 扣费对账（订购+烧一笔） | 实测 D2 时点与净值 |

---

## 6. 上架步骤与成本清单

### 6.1 分阶段（步骤 / 耗时 / 产出）

| 阶段 | 步骤 | 耗时(估) | 产出 |
|---|---|---|---|
| **Phase 0 sandbox 验证** | ①开 sandbox 账号拿 `sandbox:` key `[B5]`；②注册测试 agent+plan；③6 端点接 nvm 分支；④跑 5.11 测试清单；⑤实测 D1/D2/D3/D4/D10 | 3–5 人日 | 验证报告，确认 D 项 |
| **Phase 1 Personal 免费档 live 直售** | ①开 Personal（$0，邮箱注册，细节未核实 `[D7]`）；②注册 live plan（S/M/L，access-limit 见附录）；③receivers=0x93Be、同步 PAY_TO（重要！见 6.5）；④软启动、一周试运营（第 7 节） | 2–3 人日 + 7 天观察 | 首个 live 成交、试运营复盘 |
| **Phase 2 Starter + Catalog（暂缓）** | ①付 $50/月（**待大哥定**）+税；②app 发布 agent 到 Catalog（1 listing）；③monitor 探活过 Live；④可选 XL 档；⑤视数据决定 | 2–4 人日 | Catalog listing、扩量决策 |

### 6.2 成本表（逐项：固定/变动/一次性）

| 项 | 类型 | 金额 | 出处 | 备注 |
|---|---|---|---|---|
| Personal 订阅 | 固定 | **$0** | `[B1]` | 无 setup、无最低 `[B1]` |
| 平台结算费（稳定币） | **变动** | **1% × 结算额** | `[B1]` `[P]` | 从结算扣；时点未核实 `[D2]` |
| 处理成本 pass-through | 变动 | at cost（**未核实**，可能含 gas） | `[B1][B6][D2]` | 保守另行预留 |
| PayAI settle（仅 Catalog/Router 路） | 变动 | 免费内 $0 / 耗尽 $0.0015/次 | `[A]` | Merchant Plans 路**不走** PayAI |
| RPC / 上游 API | 变动 | ≈$0（公共免费） | `[A]` | 量大换自有 RPC key |
| 托管 | 固定 | $0（Workers/Deno 免费层） | `[A][R]` | |
| **Starter 订阅** | 固定 | **$50/月 + 税（单列「待大哥定」）** | `[B1][B2][D8]` | 2026-10-15 起 Stripe Tax `[B2]` |
| 工程一次性投入 | 一次性 | 人力（5.1 全量接入） | — | 约 7–10 人日 |
| 注册/GitCode/邮箱 | 一次性 | $0 | `[A]` | |

### 6.3 Starter 盈亏平衡测算（$50/月需多少增量调用覆盖）

**公式**：`平衡调用数/月 = 月费 ÷ 净单次价`。`[B1]`

| 净单次价口径 | 平衡调用数/月 | 说明 |
|---|---|---|
| S 档 $0.0099 | **≈5,051** | 最好情形 |
| M 档 $0.009411 | ≈5,313 | |
| L 档 $0.008911 | ≈5,611 | |
| XL 档 $0.008616（全精度 $0.0086162） | ≈5,803 | 全精度口径：50÷0.0086162=5,803.0（与显示值 0.008616 的 5,803.2 亦一致） |
| PayAI 基线 $0.0085 | **≈5,882** | 最保守 |
| 含 10% 税 $55 @ $0.0085 | ≈6,471 | 税未核实 `[D8]` |

> 即：**每月至少多卖 ~5,000–6,500 次调用**才抵得过 $50 订阅（约 **170–220 次/天**）。若无法证明有这个增量，Starter **不值**——这是「Phase 2 暂缓」的量化依据。**敏感性**：净单次越低、税越高，所需调用越多；若 Catalog listing 本身带来 ≥ 此量的新增需求，才成立。

### 6.4 Premium / Enterprise 为何不需要

- 我们只需 **1 个 Catalog listing + ≤10 plans/agents**：Starter 就给了（1 listing / 20 agents / 10 plans）`[B2]`。
- Premium $250 多的是 analytics/webhooks/3 listings/**卡结算(Stripe/Braintree)** `[B1][B2]`——卡路撞不 KYC 红线 `[C]`，analytics 暂不需要。
- Enterprise $500 是 10 listings/CRM/实时流，完全超配。⇒ **两者均不需要**。

### 6.5 Catalog 免费路 vs 付费路取舍 + 注册动作清单

| 路 | 成本 | 把握 | 关键约束 |
|---|---|---|---|
| **免费 curated / 邮件评审** | $0 | **不保证** `[D9]`，已发邮件等回复 `[A]`；ownerless claim 需**域名验证**，而 workers.dev/deno.net 子域名做不了域名所有权验证 `[R][B3]` | 结果不确定 |
| **付费 Starter 自助上架** | $50/月+税 | 确定（1 listing，monitor 探活过 Live）`[B3]` | 需先证明有量（6.3） |

**取舍**：Phase 1 先走免费路试水（零成本、看能不能不花钱拿到曝光）；**只有**免费路无果且数据证明有量时，才进 Phase 2 付费。

**注册动作清单（仅设计，不执行）** `[C]`：
1. **账号**：开 Nevermined Personal（邮箱/OAuth，细节注册时复核 `[D7]`）；产出：账号。
2. **API key**：生成 `sandbox:` 与 `live:` 两把 `[B5]`；存 `.secrets`(600)+Worker secret。
3. **builder 钱包 = 0x93Be**：`receivers` 填 `0x93Be7f04DE2FD79379F910f598D13e16E5d8e867` `[A]`；**只填地址，不交私钥**。
4. **两套注册**：sandbox（测试网）先注册 agent+plan；验证通过后 live（主网）再注册一套 `[B5]`。
5. **⚠️ 部署前必同步 PAY_TO**：本地 `wrangler.toml` 仍是旧址 `0xfb6375…`，线上是 0x93Be；**任何重部署前先改 PAY_TO=0x93Be**，否则收款被打回旧址 `[A]`。

---

## 7. 一周试运营计划

### 7.1 日程

| 天 | 动作 | 对账/检查 |
|---|---|---|
| D1–D2 | **sandbox**：跑通 5.11 全部用例；实测 D1/D2/D3/D4/D10 | 记录 verify/settle 字段、1% 时点、网络 ID |
| D3 | **live 软启动**（Personal）：只开 S/M 两档、低 access-limit | 首笔真实订购核对到账 |
| D4–D6 | 观察真实买家；每日对账 | 链上入账 vs 订单 vs 烧耗三方对平 |
| D7 | **决策门**（见 7.4） | 汇总指标、定扩量/维持/关停 |

### 7.2 封顶参数（试运营硬帽）

| 参数 | 值 | 出处 |
|---|---|---|
| 预付总额上限 | **$300** | 2.5 |
| 单包 access-limit | S120 / M24 / L5 / XL0 | 2.5 |
| Trial 总份数 | ≤100 | 2.4 |
| 每订阅者付费执行 | 60/min + 日帽 | 4.6 |
| IP 限流 | 120/min、付费 30/min | `[A]` |

### 7.3 成功/失败指标与阈值

| 指标 | 定义 | 成功阈值 | 失败阈值 |
|---|---|---|---|
| 订单数 | 7 天成功订购笔数 | ≥5 | 0 |
| 烧耗率 | 已烧 credits ÷ 已授 credits | ≥30%（有真实使用） | <10%（买了不用=尝鲜失败） |
| 失败不扣率 | handler 失败且未扣 ÷ 失败总数 | **=100%** | <100%（严重） |
| 单次净收 | 实际净收 ÷ 已烧次数 | ≥$0.0085 | <$0.0085 |
| 异常率 | 402/409/502 占比、重复扣款数 | 重复扣款=0、502<5% | 重复扣款>0 即红色 |
| 对账差异 | 链上入账 vs 订单差 | ≤费用误差 | 明显不符即停 |

### 7.4 第 7 天决策门 + kill switch

- **扩量**（进 Phase 2）：订单≥5 且烧耗率≥30% 且单次净收≥$0.0085 且零重复扣款 ⇒ 考虑 Starter（且增量可覆盖 6.3 的 ~5,803/月）。
- **维持**：有单但量小 ⇒ 继续 Personal，不上 Starter。
- **关停**：重复扣款>0 / 对账严重不平 / 平台故障不可控 ⇒ 关。
- **Starter 是否值得判据**：`预计月增量 × 净单次价 ≥ $50(+税)`（6.3）成立则值得，否则不值。
- **kill switch 操作**：①置 `NVM_ENABLED=0` 重新部署（5.9）；②Nevermined 后台暂停 plan 销售；③通知已购买家并按第 8 节条款处置未用 credits（honor 或按政策处理）。

---

## 8. 风险与红线合规（逐条对照）

| 红线/风险 | 对照结论 | 落地措施 |
|---|---|---|
| **零垫付** | ✅ 满足 | 我方不预付任何资金；买家预付形成**我方交付负债**，封顶 $300 并披露（第7/8节）；平台若要求押金/充值/垫 gas⇒属「花钱」须大哥定且与零垫付冲突，**视为验证闸门**（`[D2]` 若真收 gas 需评估） |
| **不 KYC** | ✅ 满足 | 走 **crypto-only** `nvm:erc4337` `[B5]`，避开 Stripe/Braintree 卖方 onboarding（其大概率含身份验证 `[C][B6]`）；**卡路排除**（同因 + 2% 费）`[B1]` |
| **不托管过度承诺** | ✅ 满足（自设条款） | 见下方条款草案：180 天有效期、停服处置、未用 credits 不退款；不承诺无限期服务 `[C]` |
| **私钥/凭据安全** | ✅ 满足 | 只持收款地址 0x93Be、不持私钥 `[C]`；`NVM_API_KEY` 存 `.secrets`(600)+Worker secret，不入仓库/聊天 `[C]`；sandbox/live 两把 key 分环境 `[B5]` |
| **平台风险**（停服/改费率/账号 lapsed） | ⚠️ 有残余风险 | lapsed 时付费面锁定、在架 listings 下架 `[B2]`；我方**封顶敞口（$300）**+条款披露「credits 依赖 Nevermined 平台可用性」；停服则按政策（下方）处理未用 credits；改费率只影响新购 |
| **合规提示**（预付消费者权益/税务） | 📌 需大哥知悉 | 预付 credits 涉**递延收入/未赚收入**确认、可能的消费者权益；仅标注**需大哥知悉**，不给法律结论 `[C]` |
| **红线：单笔最低 0.01 等值** | ✅ 一致 | 包价 ≥$1.00（=100×下限）；折算单次价最低 $0.008703（XL）属**批量折扣**，已封顶 ≤14% 折扣、净单次守住 $0.0085（2.2/2.3）；「单笔交易」是整包（≥$1）满足红线 `[C]` |

**条款草案（自设政策，非平台承诺 `[D6]`）**：
1. **有效期**：本积分包 credits 自购买之日起 **180 天**内有效，到期未用自动失效、不予折现/退款；Trial 7 天。
2. **停服处置**：若本服务因故停止或 Nevermined 平台不可用导致 credits 无法继续使用，我方将（a）在能力范围内提供等值替代交付（如改为等价 x402 直连额度），或（b）按**未用 credits 比例**在封顶敞口内退款；二者择一，以届时公告为准。
3. **不承诺无限期**：本服务不承诺无限期可用；credits 是预付消费额度，非储值/理财/可转让资产。
4. **不可转让**：credits 绑购买者账户，不可转让、不可兑换现金（假设，`[D5]` 待验）。

---

## 9. 未核实项与验证动作表（FACTS D 节 10 项）

| # | 未核实项 | 验证方法 | 验证前**保守处理** |
|---|---|---|---|
| D1 | 加密(ERC20) credits plan 最低注册价 | sandbox 以 amount=1_000_000 注册，再试更低看报错 | 最小包定 **$1.00(=1_000_000)**，对齐 fiat $1 下限 `[B4]`，不试探更低 |
| D2 | 稳定币 1% 扣费时点 + processing pass-through 构成(gas) | sandbox 订购+烧 1 笔，比对 0x93Be 实收 vs 订单额、费用行、gas | 净值按 **0.99P** 建模，另预留处理成本；不对外承诺净值；按两种时点各记台账 |
| D3 | live `nvm:erc4337` network ID + Base 主网 USDC 合约对接 | live 注册后读 SDK/402 返回的 network/asset | Phase0/1 先 sandbox/小额 live，**确认网络后再扩量**；文档不写死网络 |
| D4 | 双 facilitator(PayAI exact + nvm) 同 402 accepts 互操作 | sandbox 让客户端打含两 scheme 的 402，观察选谁 | nvm 条目**放后**、独立 scheme 标识；**不赌自动选择**，必要时拆端点/加 scheme 提示 |
| D5 | credits 可转让性/二级转卖 | 查文档/问平台 + 试转移 | 按**不可转让**设计；若可转让，重估套利风险并加限 |
| D6 | 未用 credits 退款政策(平台/商家) | 平台层查询 + 自设 | **自设条款**（第8节）并标注为我方政策 |
| D7 | Personal 注册方式细节(邮箱/OAuth/是否验证) | 注册当下复核 | 按邮箱/OAuth 预演，不假设无验证 |
| D8 | Starter 实际扣款(税后) | 结账页看地区税额 | 预算 **$50+~10%**，平衡表做敏感性(6.3) |
| D9 | Catalog 邮件评审结果与时限 | 等 info@nevermined.io 回复 `[A]` | **不把免费 listing 写进必达里程碑** |
| D10 | Facilitator verify 端点确切路径/字段 | 实施时以 API Reference 为准 | verify 调用放 `NVM_ENABLED` 后，sandbox 先 mock/校准 |

---

## 10. 附录

### 10.1 各 plan 注册参数草案（具体数值）

> `receivers` 全部 = `["0x93Be7f04DE2FD79379F910f598D13e16E5d8e867"]`；ERC20 amounts 为最小单位（6 位小数，`1_000_000`=$1.00）`[B4]`。burn 恒为 **1 credit/次**。

| 包 | price-config.amounts | credits-config 授予 | 烧率 | 有效期 durationSecs | access-limit | 类型 |
|---|---|---|---|---|---|---|
| S | `1_000_000` ($1) | 100 | 1/次 | 15,552,000 (180d) | **120** | Credits(Fixed, Expirable) |
| M | `5_000_000` ($5) | 526 | 1/次 | 15,552,000 | **24** | Credits(Fixed, Expirable) |
| L | `10_000_000` ($10) | 1,111 | 1/次 | 15,552,000 | **5** | Credits(Fixed, Expirable) |
| XL（Phase2） | `20_000_000` ($20) | 2,298 | 1/次 | 15,552,000 | 0→2（开 2 份即 +$40，须先把总敞口帽 $300 上调至 $330） | Credits(Fixed, Expirable) |
| Trial | 免费($0) | 20 | 1/次 | 604,800 (7d) | 总 100 份 | Trial(Fixed, Expirable) |

> 合计预付敞口 = 120×$1 + 24×$5 + 5×$10 = **$290**（≤$300 帽，2.5）；Phase 2 若开 XL **2 份**（+$40）则合计 **$330**，须先把总敞口帽由 $300 上调至 $330（2.5）。`Dynamic`(可变烧)与 `Time`(不限次)均**不采用**（2.6）。plan 关联 agentId `[B4]`。

### 10.2 对账台账字段设计（订单/烧耗/链上入账 三方对平）

| 台账 | 字段 | 来源 |
|---|---|---|
| **订单表** `orders` | orderId, buyerId, planId, packName, priceAtomic, creditsGranted, payTxHash, paidAt, feeDeducted, netReceived, feeTiming(订购时/分摊), status | 平台后台 + 链上 |
| **烧耗表** `burns` | agentRequestId, orderId/buyerId, endpoint, creditsBurned, settleTxId, burnedAt, httpStatus, idempotencyKey | 我方 KV/日志 + facilitator |
| **链上入账表** `chainIn` | txHash, from, to(0x93Be), amountAtomic, blockNumber, timeIso | `/v1/usdc-flow` 或 Basescan `[R]` |
| **对平视图** | ①`ΣchainIn ≈ Σorders.paid − fee`；②`Σburns.creditsBurned ≤ Σorders.creditsGranted`；③差额=未用余额(到期作废)；④`orders.payTxHash ∈ chainIn` 且金额一致 | 三方交叉 |

### 10.3 术语对照（防混淆：catalog credits vs plan credits）

| 术语 | 含义 | 归谁 | 来源 |
|---|---|---|---|
| **catalog credits** | 买家侧「AI Services Catalog」订阅额度：注册送 2,000、$20/月=20,000、$10 充值包 | **买家**用 | `[B1]` |
| **plan credits** | **我方 Merchant Plan 积分包**授予买家的 credits（本方案卖的） | 买我包者 | `[B4]` |
| `nvm:erc4337` | 加密支付 x402 扩展 scheme（ERC-4337 智能账户+session key） | 协议/通道 | `[B5]` |
| `nvm:card-delegation` | 卡支付 scheme（Stripe PaymentIntent），**本案不用** | — | `[B5]` |
| 线①/②/③ | ①买家向商家买(零附加费)/②买家经 Router(+2%)/③商家用平台卖(1%/2%) | — | `[B1]` |

> **再次强调**：`catalog credits`（买家买目录服务的额度）与 `plan credits`（我方积分包）是两回事，切勿混用——前者与卖方方案无关 `[B1]`。

---

### 附：本文所有关键数字复算一览（可逐格核对）

| 数字 | 算式 | 结果 |
|---|---|---|
| S 净单次 | 0.99×$1.00/100 | $0.009900 |
| M 净单次 | 0.99×$5.00/526 | $0.009411 |
| L 净单次 | 0.99×$10.00/1111 | $0.008911 |
| XL 净单次 | 0.99×$20.00/2298 | $0.008616 |
| 折扣上限 | 1 − (0.0085/0.99)/0.01 | 14.14% |
| PayAI 免费笔数 | 1000÷1.5 | ≈666 |
| A 混合 总净(1万次) | 10000×0.01 − 9334×0.0015 | $85.999≈$86.00 |
| A2 总净(1万次) | 10000×0.0085 | $85.00 |
| Starter 平衡(最保守) | 50÷0.0085 | ≈5,882 次/月 |
| 预付敞口 | 120×1+24×5+5×10 | $290 |

---

## 修订记录（v1.0 定稿相对 DESIGN-DRAFT v0.1）

| # | 位置 | 改前 | 改后 |
|---|---|---|---|
| Minor-1 | 附录「关键数字复算一览」 | `A2 总净(1万次) \| 10000×0.01 − 9334×0.0015 \| $86.00`（标签 A2 与混合算式不符，与三路表矛盾） | 拆为两条：`A 混合 总净(1万次) \| 10000×0.01 − 9334×0.0015 \| $85.999≈$86.00`；`A2 总净(1万次) \| 10000×0.0085 \| $85.00` |
| Minor-4 | 2.2 节折扣上限推导后 | 仅述「仅扣 1%，不付 PayAI 每笔 $0.0015」，未声明 pass-through=0 假设 | 补「本上限假设 pass-through=0（[D2] 未核实）；若存在 ~$0.0015/settle 的 pass-through，u_min 升至 ~$0.0101 > $0.01，折扣空间归零。故 14% 上限以 Phase 0 验证 D2 pass-through=0 为前提，验证前按最保守 $0.0085 评估。」 |
| Minor-3 | 4.3 节转卖价 $0.0095 处 | 未说明 $0.0095 选取理由 | 补「（取 M 档折算价 $0.009506 为转卖定价基准；即便按最高转卖价 $0.01，毛利 $0.0013/次、赚 $50 需 ~38,500 次，仍不经济）」 |
| Minor-2 | 6.3 节盈亏平衡表 XL 行 | `XL 档 $0.008616 \| ≈5,803`（审计建议改 ≈5,805） | 复核发现审计 Minor-2 算式笔误：50÷0.008616 = **5,803.2**（非报告所写 5,805.4），全精度 50÷0.0086162 = 5,803.0；故**保留数学正确的 ≈5,803**，并在净单次价列标注全精度 $0.0086162（满足「如保留全精度须标注」）；正文 TL;DR 与 7.4 节「~5,800」同步对齐为「~5,803」。未采用 5,805，以免引入与显示值不符的新舍入不一致。 |
| 新增-5（Trial 可执行性） | 2.4 节「与付费包关系」 | 「Trial credits 不叠加、不折现、不并入付费包；到期作废；购买付费包后 Trial 立即失效」 | 「Trial credits 与付费包 credits 分开计量、互不并入、不折现；Trial 到期（7 天）作废」，删除「立即失效」承诺 |
| 新增-6（XL 开售与敞口帽） | 2.5 节与附录 10.1 | 2.5 XL 行「0（Phase 2 才开）」；附录「0→2」；均未说明突破 $300 帽 | 2.5 XL 行「0（Phase 2 才开 2 份）」+ 新增 bullet「开 2 份即 +$40，合计敞口 $290→$330，须先把总敞口帽由 $300 上调至 $330（或等额调减其他包 access-limit）」；附录同步「0→2（开 2 份即 +$40，须先把总敞口帽 $300 上调至 $330）」及合计行补 $330 |


---

## 附录 B：审计状态与会话记录（2026-12-08 06:25 HKT 编排方补记）

> 本附录为编排方（小智子代理）补记，优先级高于文首版本行中「审计：glm-5.2」的简写。按大哥 2026-12-08 纠正「容器思考一律最高（#max variant）」：default 会话产出须经 max 会话复核才算数。

### B.1 会话与 variant 清单（华为云长久容器，/root/nvm-design/）

| # | 会话 | 模型 / variant | 产出 | 状态 |
|---|---|---|---|---|
| 1 | 设计初稿 | deepseek-v4.1-flash-1017 / default（未带 #max） | DESIGN-DRAFT.md（45,352 B） | 已完成；default 产出，待 max 复核 |
| 2 | 首审 | glm-5.2 / default | AUDIT-1.md：PASS-WITH-FIXES，0 blocking / 0 major / 4 minor | 已完成；default 产出，不算数，仅作修复输入 |
| 3 | 修复定稿 | deepseek-v4.1-flash-1017 / default | DESIGN-FINAL.md（即本文正文） | 已完成；default 产出，待 max 复核 |
| 4 | 复审（原计划） | glm-5.2 / default | 无（运行中被编排方按纠正指令终止，PID 3645，产出丢弃） | 已中断重启 |
| 5 | max 全量审计（首跑） | glm-5.2#max | 无（运行中容器免费模型额度 429 耗尽中断：「当日免费模型 Token 额度已用完，每日零点刷新」） | 中断，已由 #6 补跑完成 |
| 6 | max 全量审计（补跑） | glm-5.2#max | AUDIT-MAX.md（2026-12-09 00:48 HKT，容器会话 ses_da979d856ffeMeEAKI0C4xDVKp）：**PASS，0 blocking / 0 major / 0 minor** | **已完成，max 通过** |

### B.2 首审结论（default，仅过程记录）

glm-5.2 首审八维度全过（定价自洽、手续费测算、结算可行性、技术接入、并行防套利、红线合规、完整性、未核实标注），4 条 minor：①附录「A2 总净」标签与算式不匹配；②Starter 盈亏平衡 XL 行舍入（审计称应为 5,805）；③转卖价 $0.0095 选取理由未说明；④2.2 节未显式声明 pass-through=0 假设。编排方另加 2 条一致性修复：⑤Trial「购买付费包后立即失效」无平台机制支撑；⑥XL Phase 2 开售突破 $300 敞口帽未写清。

### B.3 修复落实核对（编排方本地复算，非 max 复核）

编排方逐条 grep + 独立复算核对 DESIGN-FINAL（2026-12-08 06:20 HKT），6 处均已落实：

- Minor-1：附录已拆两条——`A 混合 总净(1万次) | 10000×0.01−9334×0.0015 | $85.999≈$86.00`、`A2 总净(1万次) | 10000×0.0085 | $85.00` ✅
- Minor-4：2.2 节已补假设声明（pass-through=0；若 ~$0.0015/settle 则 u_min≈$0.0101、折扣空间归零；14% 上限以 Phase 0 验证为前提）✅
- Minor-3：4.3 节已补「取 M 档 $0.009506 为基准；即便 $0.01 转卖需 ~38,500 次仍不经济」✅
- Minor-2：**审计算式笔误，修复方纠正成立**——编排方复算 `50÷0.008616=5,803.16`、`50÷(19.8/2298)=5,803.03`，故 ≈5,803 数学正确，首审所写 5,805.4 为误算；定稿保留 5,803 并标注全精度 $0.0086162，TL;DR/6.3/7.4 三处口径一致 ✅
- 新增-5：2.4 节已改为「分开计量、互不并入、不折现；到期作废」，删除「立即失效」✅
- 新增-6：2.5 与附录 10.1 均已写明「开 XL 2 份 +$40，须先把总敞口帽 $300 上调至 $330」✅
- 抽查复算全过：`5/526=0.009506`、`10/1111=0.009001`、`20/2298=0.008703`、`u_min=0.0085/0.99=0.008586`（上限 14.14%）、`A 混合 10000 次 = $85.999`、`50/0.0099≈5,051`、`50/0.0085≈5,882`。

### B.4 max 复核状态与下一步

**max 复核已通过（2026-12-09 00:48 HKT 补跑完成）**：容器免费模型额度零点刷新后，按原提示词（容器 `/root/nvm-design/PROMPT-AUDIT-MAX.md`，`opencode run --model local/glm-5.2#max --format json --auto --title nvm-audit-max`）重跑 glm-5.2#max 全量审计（会话 ses_da979d856ffeMeEAKI0C4xDVKp，9 步），产出 AUDIT-MAX.md：**结论 PASS，0 blocking / 0 major / 0 minor**。八维度（定价自洽、手续费测算、结算可行性、技术接入、并行防套利、红线合规、完整性、修复落实与回归）全部独立复算通过；6 处修复逐条核落实；max 独立复算确认首审 Minor-2 的「50÷0.008616=5,805.4」为算术误（正确 5,803.2），定稿保留 ≈5,803 正确。因 max 审计零问题，无需 deepseek#max 修复与复审。**本文正文自此按 max 口径算最终定稿生效**（D1–D10 未核实项的 Phase 0 验证与 Starter $50 决策闸门仍按正文执行，不因审计通过而跳过）。审计报告本地存档：`~/workspace/goals/ai-agent-hashn/hidden_files/container-max-audit-1209/AUDIT-MAX-20261209.md`。

（历史记录）max 首跑曾于 2026-12-08 运行约 13 分钟后因容器免费模型当日 Token 额度耗尽（网关 429，code 42901）中断、未产出报告，按 429 硬停规则未重试，待零点刷新后由本节补跑完成。

### B.5 核实出处速览（正文 [B1]–[B6] 展开）

- 定价/费率：https://nevermined.ai/pricing/（2026-12-07 21:41 UTC 抓取）——Personal 免费 20 agents/10 plans；Starter $50/月（1 个 Catalog listing）；Premium $250/月；Enterprise $500/月；商家稳定币 1%/卡 2%（从结算扣，处理成本按成本透传）；买家从 Nevermined 商家购买零附加费；Router 外部服务买家 +2%、商家收足。
- 组织档 caps/计费：https://nevermined.ai/docs/solutions/organizations/plans-and-billing（Updated 2026-12-02）——Catalog listings：Personal 无 / Starter 1 / Premium 3 / Enterprise 10；USD 月订阅经 Stripe，实时价以升级页为准；取消后 listings 下架。
- Plans 机制：https://nevermined.ai/docs/api-reference/typescript/payment-plans 与 /docs/api-reference/cli/plans——Credits/Time/Trial/PAYG 四类；fiat 最低 $1.00（BCK.PROTOCOL.0047）；burn 唯一路径 POST /api/v1/x402/settle；settle 对 agentRequestId 幂等；access-limit 支持。
- Facilitator/x402：https://nevermined.ai/docs/products/payments-facilitator/overview 与 /docs/development-guide/nevermined-x402——sandbox/live 双环境；nvm:erc4337 / nvm:card-delegation；verify 不烧、成功后 settle 烧。
- Catalog 上架：https://nevermined.ai/docs/products/catalog/ai-services——自助上架须付费组织（Starter+）、健康探活通过才 Live、72h 无健康探活自动下架；只收 x402/MPP 按次报价服务。
- 我方现状：`src/core.mjs`（v1.2.0，六端点各 10000 atomic=$0.01）、README（PayAI 1.50 credits/笔=$0.0015、1000 免费 credits≈666 笔）、state.md 2026-12-08 04:00（线上 PAY_TO=0x93Be7f04DE2FD79379F910f598D13e16E5d8e867；本地 wrangler.toml 旧址未同步，重新部署前须先改）。

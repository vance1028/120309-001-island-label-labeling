# 离岛便民寄送：错标召回与双端预约纠正服务（Node.js，零外部依赖）

为“预约寄送箱件临时贴复用电子签 + 随包纸签”的现场做本地收寄与错标纠正：
录换签、实物清点、领取、归还/代办、封存、名单装载与离线同步、退款与补寄、
船期锁定/半途交接/停船分支、每日三账核对，并给出“一件已退、另一件丢失、
两个柜台重新联网后，下一位收件人实际能领到什么”的可解释裁决。

- 运行时：Node.js `>=24 <25`（本机验证 v24.22.2），无第三方依赖。
- 合成资料：根目录 `inputs.json`（题述原始一套站点/船期/错标关系）与
  `profiles/contention.json`（换一套站点、船期、错标关系：单备用件争抢、
  撕破纸签、双柜台离线三分类、停船转合规）。
- 所有业务事实走**追加式事件/台账**：旧实领、旧赔付清单、旧绑定永不改写；
  纠正只追加更正记录。传输收讫（HTTP 202 / `received`）只证明字节到达，
  实物与业务进度以 handover、count、sync 分类、承诺状态等记录为准。

## 快速开始

```bash
npm test                 # node --test：22 个用例（含原有终端契约 2 个）
npm run scenario         # 依次跑两套剧本，打印中文结算报告并做 69 项不变量核验
npm run scenario:canonical      # 只跑 inputs.json（33 项核验）
npm run scenario:contention     # 只跑 profiles/contention.json（36 项核验）
npm run scenario -- --json      # 机器可读 JSON（单档案输出对象，多档案输出数组）

# 设备资料终端（原有，分页 observations + /receipt 收讫）
node tools/local-site.mjs inputs.json [端口]
npm run terminal

# 业务纠正 HTTP 服务（加载同一套资料，第二个参数可选端口，0=系统分配）
node tools/correction-service.mjs inputs.json [端口]
npm run serve
```

两个服务启动后首行都输出 `{"port":<端口>}`（端口为 0 时是实际端口）。
完整演练报告存档见 [`docs/scenario-report.txt`](docs/scenario-report.txt)，
核心裁决见 [`docs/RESOLUTION.md`](docs/RESOLUTION.md)。

## 目录

```
inputs.json                     原始合成现场资料（终端与纠正服务共用）
profiles/contention.json        第二套演练资料（争抢/离线/停船分支）
tools/local-site.mjs            设备资料终端：/observations 游标分页、POST /receipt
tools/correction-service.mjs    本地收寄与错标纠正 HTTP 服务
tools/run-scenario.mjs          两套端到端剧本 CLI（含不变量核验、中文报告/JSON）
src/domain.mjs                  领域核心：CorrectionEngine（规则、台账、裁决读模型）
src/counter.mjs                 CounterNode：可独立离线运行的柜台节点（整份/条目名单）
src/report.mjs                  中文结算报告格式化
src/scenarios.mjs               两套可执行剧本（测试与 CLI 共用）
test/local-site.test.mjs        原有终端契约测试（必须保持通过）
test/domain.test.mjs            17 个领域规则用例
test/scenarios.test.mjs         两套剧本的端到端断言
test/http-service.test.mjs      纠正服务 HTTP 全链路与错误码
docs/scenario-report.txt        最近一次两套剧本的完整报告
docs/RESOLUTION.md               canonical 场景的结论与余额/份额说明
```

## 现场资料口径（与 `inputs.json` 字段对应）

`reads` 仅为射频目击，`scope` 区分 `pack`（封装台）与 `queue`（候件区）；
文件数组是**到达次序**，`at` 是同一套合成分钟——边界两份 K 读数必须按
时间窗回到纸签、封箱绑定和柜台实物记录并案，不能按数组顺序“读到即交付”。

- `bindings`：封装时实物/纸签/电子签的合成绑定，`active:[起,止]` 为生效窗。
  同一电子签（如 K）可在不同窗口顺序绑定不同包裹（从回收外筐拆下复用）。
  **无源标识只有存在现场绑定且时刻落在窗口内才对包裹生效**；无绑定标签（J、Z9）
  的读数不产生任何交付效力。
- `orders`：原预约与替换单（`replaces`）。替换单 `status:"accepted"` 即
  “补寄约定已通知并获客户接受”；`item` 为指定具名替件。
- `handover`：`collected`/`returned` 是柜台实物事实（谁实际持货的权威记录）。
- `stock`：可用于替件的实物批号；无 `site` 时由 `exchanges.staged.site` 补站。
  `pool:"dock-job"` 是码头具名作业件，不进入预约通用备池。
- `desks`/`manifests`：柜台模式 `whole-manifest`（老柜台，只能整份装名单）
  与 `entry`（新柜台，按条目换名单）。manifest 的 `kind:"received"` 只表示
  收到版本，`"active"` 或显式 `activateManifest` 才是实启；老柜台遇到只有
  `revoked` 增量的版本会拒绝启用（`WHOLE_LIST_REQUIRED`），必须由客服下发
  含完整 `issued` 的整份新版本。
- `ferries`：演练船期（`depart`/`arrive`）；`exchanges` 的 `latest` 是
  通用补寄的最迟出发船次。
- `refunds`：赔付账户 `max` 授权额度、`paid` 已真实支付；余额与下一笔具体
  可退份额由台账推导。

## 核心业务规则（引擎强制）

1. **并案而非读到即交付**：`mergeBoundaryReads` 把同标签边界读数分为
   `seal-witness`（落在绑定窗且在封装台）、`stale-reused-tag`（两绑定窗之间
   的旧签候件目击）、`unbound-passive`（无绑定），并串联纸签→预约→handover。
2. **双端独立复核**：海岛终端与陆端打包台用不同 `endpoint` 分别
   `submitReview`；两端齐备后案件为 `dual-submitted`，并案后由线上客服
   `verifyCase`。送回点 `issueReturnDirection` 可（且在剧本中）先于线上核错
   下达给原实领人。
3. **实物持有只随事实移动**：领取/归还/交接/清点驱动 custody 链；
   已在另一收件人手中的件，其他单 `collect` 抛 `ITEM_IN_RECIPIENT_HOLD`；
   同一单同一物无归还的重复领取抛 `ALREADY_HANDED`。错标后只能由原实领人
   `returnItem(mode:'self'|'agent')` 主动归还或接受代办，系统重新对上号
   不能让另一人拿同一件。
4. **替换份额与承诺保护**：每份原预约默认 1 次免费替换（`policy.freeReplacements`），
   已 accepted/fulfilled 的替换消耗份额，超额新建免费替换抛
   `REPLACEMENT_QUOTA_EXHAUSTED`（显式 `charged:true` 可办收费替换）。
   已通知并接受且指定具名实物的承诺（如 A1→S、C2→BK-1）锁定该批号；
   其他单强分抛 `PROMISE_PROTECTED`；未经客户同意的同级顶替抛
   `DESIGNATED_SUBSTITUTION_REQUIRES_CONSENT`，凭 `customerConsent:true`
   留痕变更才允许。通用请求在同级空闲库存中按同站/船期可行性分配；
   无货返回 `NO_AVAILABLE_STOCK`，可 `joinWaitlist`（带 ETA/下一船次），
   并由 `refundAccountView` 给出立即退款的具体份额。
5. **离线柜台与回连三分类**：`CounterNode` 不依赖中心引擎，装载本机已启用
   名单后可离线 `collect`/`reject`/`returnItem`/`recordWithoutFinalReceipt`；
   回连 `syncCounter` 把动作分为 `collected`、`returned`、`rejected`、
   `unreceipted` 与 `duplicates`，按 `(desk,order,item,at,kind)` 指纹与
   现场 handover/清点互证，不重复落实物账；客户端 `clientId` 幂等。
6. **清账闸口**：柜台未 `settleCounter`（离线动作未回连结清）时，客服
   `csIssuePromise` 对同一柜台的同票/同物件/同赔付额度发可兑现承诺抛
   `COUNTER_UNSETTLED`；清账后对已有实领事实的旧票再发抛
   `TARGET_ALREADY_SETTLED`——撤销回执不改变当时照单交过货。
7. **赔付与实物追回可拆开**：`refund` 只在账户余额内支付具名 `shareId`，
   超额抛 `REFUND_EXCEEDS_BALANCE`；种子已付份额与后续支付全部保留，
   `refundAccountView` 给出 `cap/paid/balance` 和 `*-NEXT-<余额>` 具体份额。
8. **船期作业闭环**：`lockTransfer` 只能在 `depart` 前锁定具名件
   （晚于出发抛 `SAILING_CLOSED`）；`recordHandoff` 必须带交接回执号，
   支持 dock/midway/arrival 三段；`closeSailing` 把无交接的锁定件标为
   `missed-sailing`，随后 `returnToWaiting`（退回码头待运）或
   `transferCompliance`（转合规柜台）。
9. **每日三账核对**：`dailyReconcile` 汇总码头待转/在途箱、柜台在途权益
   （承诺与已实领）、客服费用台账；`receivableFor(order)` 输出该收件人
   此刻可领候选、不可领阻挡（含持有人/丢失/无备用件+退款份额+等候位）
   与他人受保护件，即“下一位收件人实际能领到什么”的裁决。

## HTTP 服务

`POST /api/command` 统一入口：

```json
{ "method": "syncCounter", "args": { "desk": "island", "at": 23, "actions": [ ] } }
```

允许的 method 即 `CorrectionEngine` 的公开命令（见
`tools/correction-service.mjs` 的 `ALLOWED_COMMANDS`）：
`submitReview, mergeBoundaryReads, verifyCase, issueReturnDirection, recordCount,
recordLabelSwap, seal, receiveManifest, activateManifest, syncCounter, settleCounter,
csIssuePromise, collect, returnItem, createReplacement, allocateReplacement,
notifyPromise, acceptPromise, substituteDesignated, joinWaitlist, openCompensation,
refund, lockTransfer, recordHandoff, closeSailing, returnToWaiting,
transferCompliance, dailyReconcile`。

业务规则冲突返回 HTTP 409 与 `{ok:false,error:{code,message,details}}`
（如 `COUNTER_UNSETTLED`、`PROMISE_PROTECTED`、`REFUND_EXCEEDS_BALANCE`、
`WHOLE_LIST_REQUIRED`、`SAILING_CLOSED`）；报文错误 400；未知地址 404。

只读接口：`GET /api/health`、`GET /api/settlement?at=`、
`GET /api/receivable/:order?at=`、`GET /api/reconcile?at=`、`GET /api/audit`
（追加式事件流）。

设备资料终端 `tools/local-site.mjs` 的原契约不变：
`GET /observations?stream=reads&cursor=0&size=50`（size 1–100，返回
`{records,next,complete}`，重复 cursor 不推进设备动作）；
`POST /receipt` 收 `{id,payload}`，先在终端 stdout 输出 `{received:wire}`
再回 `202 {id,kind:"received"}`。

## 换一套资料办理

服务与剧本都以资料文件为参数：复制 `profiles/contention.json` 的结构
（`desks/reads/bindings/papers/orders/handover/stock/manifests/ferries/
exchanges/refunds`，可加 `policy` 与 `scenario`），然后：

```bash
node tools/run-scenario.mjs ./my-site.json
node tools/correction-service.mjs ./my-site.json 8080
```

`scenario` 字段为 `"contention"` 时剧本按争抢/离线/停船分支编排，
缺省按 canonical 编排；领域引擎本身不依赖具体站点 id。

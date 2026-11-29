# 家事调解探视的分段约定、保护期与交接回执

社区调解站的文书适用表、场地、监督员和签到台源记录。编号均为合成标识。

## 本地运行

使用 Node.js 22.23.4 与 npm。项目使用 Node.js 标准库。

```sh
npm ci --offline
npm test
npm start
```

启动入口是本地合作方演练服务，默认监听 `127.0.0.1:8080`，可通过 `PORT` 更改端口。
测试会实际请求合作方接口，并核对各来源记录间的标识与时间。所有资料均为合成数据。

## 业务资料

- [`authority.json`](fixtures/authority.json) 记录经调解站确认的有效文书。role 区分双方和代接人；scopes 是某人可执行的动作。
- [`spaces.json`](fixtures/spaces.json) 记录接待室的两个入口。隔离入口与等待区按侧分派。supervisors 为可用监督员和其服务时间段。
- [`offers.json`](fixtures/offers.json) 记录家事调解时确认的提议版本。transferMode 区分双方直接交接与经代理；入口归属只对相应侧和值班员可见。
- [`consents.json`](fixtures/consents.json) 记录双方真实确认的提议资料。actor 引用文书中的一方；确认只对其签过的提议版本有证据效力。

## 对端接口

`GET /health` 返回对端运行状态。`GET /feeds/{source}` 返回 `{ records: [...] }`。数组是源端报送顺序，业务发生时间以记录字段为准。

- `protection-register` 提供字段 `notice`、`case`、`contactBetween`、`mode`、`receivedAt`、`effectiveAt`、`endsAt`、`state`。
- `door-slips` 提供字段 `slip`、`visit`、`entrance`、`actor`、`action`、`occurredAt`、`receivedAt`。

`POST /exchange/{source}` 接收 JSON 中的 `op` 和 `ref`，对应外部操作与流水。单个流水的连续请求逐次读取该流水的回执，之后重复返回最后一条。对端重启会重置本地回放位置。其他字段可随请求传给本地对端。回执的业务状态以正文为准，响应码仅表明本次交互。

| 来源 | op | ref | 业务含义 |
| --- | --- | --- | --- |
| `desk` | `status` | `V1` | 查询已有签到和现场接续记录 |

## 调解站后端

调解站只负责把**已经确认的探视安排**落实到见面，不判断监护权。服务在 `src/` 下，仅使用 Node 标准库：

- `time.mjs`：时段与时间线工具。`date + HH:MM` 按 UTC 解释；门条保留 `occurredAt`（实际发生）与 `receivedAt`（报送）两个时刻，历史一律按实际发生时间排序，晚报只打 `lateReported` 标记。
- `store.mjs`：内存仓储，启动装载四份 fixtures，运行时登记的文书、提议、确认、通知、门条和现场动作追加在同一集合。
- `domain.mjs`：纯业务判定（不碰 HTTP）。
- `partner-client.mjs`：接入合作方 feeds 与 desk 回放。
- `server.mjs` / `index.mjs`：HTTP 应用与启动入口。

```sh
# 终端 1：合作方对端（默认 8080）
npm start
# 终端 2：调解站（默认 8090，PARTNER_URL 指向对端）
npm run start:station
```

身份以请求头 `x-actor` 表示（合成环境）。调解员为 `mediator-1`，监督员工号见 `spaces.json`，当事人/代理见 `authority.json`。评估时刻可用 `at`（ISO 时间）在 body 或 `?at=` 中给出；不给定时确认按安排当日、看板按各自安排当日评估。

### 关键规则落地

1. **版本与确认效力**：每次改动生成新版本。只改监督员姓名（`diffOffers` 判定 `supervisorOnly`）时面谈承诺未变，双方对旧版本的确认以 `carried` 延续；一旦改动时间、交接地点或由谁接送（`commitmentChanged`），受影响双方状态变 `missing`，必须对新版本重新确认。确认只对本人签过的版本有证据效力。
2. **放行八项检查**（`evaluateVisit`，任一不过即不发可到场通知）：确认完整、会面室开放、独立签到口（`separate` 房间两侧入口必须不同）、指定监督员全程当班、监督员跨家庭不双预订、会面室不双预订、与现行保护通知相容、既往不相容交接已核实。
3. **保护通知**：`active` 且在 `effectiveAt..endsAt` 内才有效，范围按 `contactBetween` 与 `mode` 限定。`direct` 通知下双方直接交接不相容；经已批准代理、且代理未被点名、授权仍有效时可继续。通知对未发生交接即时生效；撤回不恢复已取消的同意，也不保留/恢复已占用会面室。
4. **补录与待核实**：通知生效后发生的不相容交接标 `pending-verification`，核实结论出来前同一家庭的下一次会面被 `prior-handoff-verified` 拦住，不因补录而洗白；工作人员也不能在保护变更后直接把会面标完成。
5. **现场接续**：签到后的下一步只能是单独等候 `wait-separated`、批准代理接回 `proxy-pickup`、取消 `cancel` 或完成 `complete`，每个门条都带明确 `nextStep`。
6. **隐私隔离**：当事人预约视图只含自己的入口、自己的站方联系人和中性受阻文案，不含对方入口、住址、联系方式或代理身份；两侧入口归属只在值班员看板出现。

### 主要接口

| 方法与路径 | 角色 | 用途 |
| --- | --- | --- |
| `POST /authority` | 调解员 | 登记生效文书、范围（scopes）与有权确认的人 |
| `POST /visits/:visit/offer` | 调解员 | 登记候选时段新版本，返回差异字段与需重新确认方 |
| `POST /visits/:visit/confirmations` | 双方 | 分别确认指定版本，返回各方证据状态 |
| `POST /visits/:visit/withdrawal` | 双方 | 撤回本人确认（不影响他人确认与房间占用） |
| `GET /visits/:visit/appointment` | 当事人 | 自己可见的预约（入口、站方联系人、中性放行原因） |
| `GET /staff/board` | 值班员 | 我负责的段、别人接妥的段、待确认方与拦截项 |
| `GET|POST /visits/:visit/evaluation` | 值班员 | 八项检查的放行判定 |
| `POST /protection/notices` | 联络方/调解员 | 提交保护通知，即时重算所有安排 |
| `POST /protection/notices/:notice/end` | 站方 | 撤回通知（不恢复任何同意或占用） |
| `POST /door-slips` | 值班员 | 补录门条（按 occurredAt 解释历史） |
| `POST /door-slips/:slip/verification` | 调解员 | 给不相容交接下核实结论 |
| `POST /visits/:visit/site-actions` | 值班员 | 登记单独等候/代理接回/取消/完成 |
| `GET /visits/:visit/timeline` | 值班员 | 真实交接或中止经过（含晚报与待核实标记） |
| `POST /visits/:visit/continuation` | 调解员 | 延续同一安排的下一次办理（需重新确认） |
| `POST /integration/sync` | 值班员 | 从合作方拉取保护登记与门条 |
| `POST /integration/desk-status` | 值班员 | 逐次读取合作方 desk 流水回执 |

## 测试

```sh
npm test
```

- `test/data.test.mjs`、`test/partner.test.mjs`：原有资料一致性与对端协议。
- `test/domain.test.mjs`：确认延续/重签、双预订、保护相容性、晚报待核实、隐私视图。
- `test/api.test.mjs`：HTTP 权限、路由、合作方接入与 desk 回放。
- `test/e2e.test.mjs`：登记→双方确认→放行→通知阻断→现场接续→延续办理的完整流程。

所有个人与文书标识均为合成资料。


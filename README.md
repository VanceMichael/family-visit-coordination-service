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

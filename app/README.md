# Job Radar — 多来源职位发现

一个本地跑的多来源职位聚合器。零依赖（Node 24 自带 fetch / WebSocket / node:sqlite），
一个命令起服务，浏览器打开就有界面。

```
node app/server.mjs --port 8787
# http://127.0.0.1:8787
```

## 现在能干什么

- 一个关键词，同时查 6 个来源，按公司+职位+地点去重后合并
- 每个来源独立状态：成功/失败/耗时/命中数，失败不影响其他来源
- 结果落 SQLite（`app/data/jobs.db`），下次搜索能标出"新岗位"
- JobsDB 走你自己的 Chrome（CDP），遇到 Cloudflare 就**停下来让你手动过**，不硬刚

## 来源

| id | 站点 | 区域 | 方式 | 说明 |
|---|---|---|---|---|
| `jobsdb` | JobsDB | HK | 浏览器 (CDP) | 搜索页公开，登录态可选；有验证页就交给用户 |
| `boss` | Boss直聘 | CN | 浏览器 (CDP) | **必须登录**（手机号+实名）；未登录只回 needsHuman，不猜数据 |
| `unitree` | 宇树科技 | CN | 公开 JSON | `api.unitree.com/website/job/list`，杭州为主 |
| `tencent` | 腾讯招聘 | CN | 公开 JSON | `careers.tencent.com` Query API |
| `meituan` | 美团招聘 | CN | 公开 JSON | `zhaopin.meituan.com` 职位列表 API |
| `greenhouse` | Greenhouse | Global | 公开 JSON | 按 `config.json` 里的公司列表逐个拉 |
| `ashby` | Ashby | Global | 公开 JSON | 同上，按 org 列表 |
| `lever` | Lever | Global | 公开 JSON | 真实公司大多迁走了，默认留一个 demo board 保形状 |

加公司不用写代码：改 `app/config.json` 里的 `greenhouse.companies` / `ashby.orgs`。

## 投递 + 记账（JobsDB quick apply）

有 JobsDB 岗位的行会多一个「投递」按钮。点开是确认弹窗，显示**将要向雇主声明的答案**，
然后两个动作：

- **试填（不提交）** — 走完整个漏斗，停在 `/apply/review`，绝不点 Submit
- **确认提交** — 点 Submit，结果写账

每次尝试都追加进 `applications` 表，设计见 [docs/LEDGER.md](docs/LEDGER.md)。
最新一次是 `submitted` 或 `already-applied` 的岗位会被拒绝重复投递（`force: true` 可覆盖）；
试填同样算一次活跃尝试。

投递需要浏览器里已登录 JobsDB。没登录会返回 `login-required`，界面弹横幅提示去登录。
Cloudflare 验证同样交给用户，代码不尝试通过。

| 环境变量 | 用途 | 默认 |
|---|---|---|
| `JOBSDB_SKILL_DIR` | `jobsdb-apply-skill` 检出目录（提供 funnel 与答案表） | `<workspace>/_ext/jobsdb-apply-skill` |
| `JOBSDB_SHOTS` | 投递截图目录 | `app/data/shots` |
| `WINDOW_MCP_CDP` | 浏览器 CDP 地址 | `http://127.0.0.1:9222` |
| `WINDOW_MCP_CHROME` | Chrome/Edge 路径 | 自动探测 |

## 加一个来源

1. 写 `app/adapters/<id>.mjs`，默认导出：

```js
export default {
  id: 'foo',
  label: 'Foo',
  region: 'HK',
  kind: 'api',          // 'api' | 'browser'
  note: '一句话说明，鼠标悬停在来源上会显示',
  async search(q, { limit, cdp }) {
    return [{ sourceId, title, company, location, salary, url, posted, description, requisitionId }];
  },
};
```

2. 在 `app/server.mjs` 顶部的 `ADAPTERS` 里加一行 import。
3. `kind: 'browser'` 的适配器可以用 `cdp.withTab()` / `cdp.navigate()`；
   遇到验证页返回 `{ jobs: [], needsHuman: { reason, url } }`。

## 去重

`lib/normalize.mjs` 的 fingerprint = `sha1(norm(company) | norm(title) | norm(location))`。

- 同一个岗位出现在两个来源 → 合并成一个 cluster，行上显示多个来源徽标
- 已知局限：中英文标题（`AI Engineer` vs `AI工程师`）不会合并；下一步应该用
  `requisition_id` 做强 key，再退化到 fingerprint

数据模型是三层：`postings`（N 条来源记录）→ `clusters`（1 个逻辑岗位）→
`applications`（0..1 个活跃申请，见 [docs/LEDGER.md](docs/LEDGER.md)）。

## Cloudflare 策略

**不绕。** `jobsdb` 适配器只做一次导航；看到挑战页就返回 `needsHuman`，界面顶部出现
黄色横幅和一个「打开浏览器窗口」按钮。用户在窗口里手动通过，再点搜索即可。
这样既不会把账号/IP 往风控里送，也不会让自动化在后台空转。

## 数据

`app/data/jobs.db`（SQLite，WAL）：

- `clusters(fingerprint, title, company, location, first_seen, last_seen)`
- `postings(id, source, source_id, cluster, title, ..., requisition_id, first_seen, last_seen)`
- `applications(id, fingerprint, source, job_id, mode, status, path, steps, answers, screenshot, error, at)`
- `runs(at, query, sources, found, fresh)`

删掉这个文件就是重置。

## 还没做

- 只支持 JobsDB 一个执行器；其余来源仍只做发现
- Profile / 问卷答案仍在 `jobsdb-apply-skill` 里，未改成按用户生成
- 跨语言去重、`requisition_id` 强 key
- 定时抓取 / 增量告警 / 投递节奏限制

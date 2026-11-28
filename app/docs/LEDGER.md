# 记账（Ledger）设计

投递是不可逆的外部动作。**重复投递比不投更糟**：同一个 HR 收到三份同样的申请，
轻则忽略，重则拉黑。所以记账不是附属功能，是投递功能的一半。

## 一、数据模型：一次尝试一行，只追加

```sql
CREATE TABLE applications (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  fingerprint TEXT NOT NULL,   -- 指向 clusters
  source      TEXT NOT NULL,   -- jobsdb | (未来) greenhouse | boss ...
  job_id      TEXT,            -- 该站点的原始岗位 id
  mode        TEXT NOT NULL,   -- dry-run | submit
  status      TEXT NOT NULL,   -- 见状态机
  path        TEXT,            -- 结束时停在哪个页面
  steps       TEXT,            -- JSON：漏斗走了哪几步
  answers     TEXT,            -- JSON：当时向雇主声明了什么
  screenshot  TEXT,            -- 生效证据
  error       TEXT,            -- 失败原因 / 诊断
  at          TEXT NOT NULL
);
CREATE INDEX idx_apps_fp ON applications(fingerprint, id DESC);
```

三个刻意的选择：

1. **只追加，不改行**。重试就是插一行，历史全部保留。"最新一行"才是当前状态。
   改行会让"为什么又投了一次"永远查不清。
2. **`answers` 存快照**。答案表会变（换工作、调薪资），但"当时声明了什么"必须可追溯。
   这是唯一能回答"我有没有对这家公司说过 30K"的证据。
3. **`screenshot` 存路径**。提交成功页/Review 页的截图，是本地唯一能自证的凭据。

## 二、状态机

| status | 含义 | 算"活跃"（阻止再次投递） |
|---|---|---|
| `review` | 填完了，停在 Review 页（试填） | ✅ |
| `submitted` | 已提交，到成功页 | ✅ |
| `already-applied` | 站点自己说"你已投过" | ✅ |
| `login-required` | 被弹到登录页 | ❌ |
| `challenge` | Cloudflare 验证页 | ❌ |
| `expired` | 岗位已下架 | ❌ |
| `external` | 跳到外部 ATS | ❌ |
| `blocked` | 漏斗卡住（有必填项没答） | ❌ |
| `error` | 脚本/网络异常 | ❌ |

规则：**最新的那行如果是活跃状态，就拒绝再投**，除非显式 `force`。

## 三、三条铁律

1. **站点是最终真相。**
   本地记着"没投过"，但岗位页写着 `You applied on 19 Nov 2026` —— 以站点为准，
   记成 `already-applied`。本地账本可能被删、被回滚、在另一台机器上。

2. **试填也记账。**
   `dry-run` 写 `mode: 'dry-run'` + `status: 'review'`，同样会挡住重复投递，
   因为"填到一半"同样是状态。想重跑要显式重试。

3. **失败不吞掉。**
   每次失败都要落一行，带 `error` 和 (如果有) `diagnose`。否则你永远不知道
   某个岗位上你试过三次都没成功。

## 四、查询接口

```
GET  /api/applications                  → 最近 200 条 + 按状态统计
GET  /api/applications?fingerprint=xxx  → 该岗位的最新状态 + 全部历史
POST /api/apply {fingerprint, submit}   → 执行并写账
POST /api/apply {fingerprint, force:true} → 覆盖活跃状态（慎用）
```

界面上每个岗位行显示最新状态徽标：已投递 / 已到 review / 需登录 / 需过验证 / 已过期。

## 五、为"以后加平台"留的口子

- `source` 字段已经是通用的：`jobsdb`，以后 `greenhouse`、`boss` 直接复用同一张表。
- `mode` 留了扩展位：Boss 那类聊天投递会写 `mode: 'contact'`、`status: 'contacted'`。
- `fingerprint` 是跨站去重的锚点：同一个岗位在 JobsDB 投过，换到别家也应被挡住。
- 唯一索引现在只按 `fingerprint` 查最新，未来要加 `(fingerprint, source)` 的唯一约束时，
  历史行不会被破坏（因为只追加）。

## 六、现在没做的

- **跨站去重还没生效**：目前只有一个执行器，`fingerprint` 的跨站价值还没被用到。
- **没有导出**：想把账本导出成 CSV 只能说还没做。
- **没有"投递节奏"限制**：一天投 80 家会触发平台风控，这个要等第二个平台时再加。

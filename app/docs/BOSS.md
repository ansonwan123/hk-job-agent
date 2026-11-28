# Boss 直聘：实测笔记

2026-11-25，香港网络，Chrome 157，已登录账号（深圳，query=AI / 大模型）。

## 一、没有 HTTP 之路

```
GET /wapi/zpgeek/search/joblist.json
→ {"code":37,"message":"您的环境存在异常."}
```

搜索 API 要一个页面 JS 生成的 `__zp_stoken__`。硬算 = 绕风控，本项目不做。

## 二、未登录看不到职位

`/web/geek/jobs?query=...` 未登录时渲染：

> 没有更多职位，尝试登录查看全部职位 ｜ 立即登录

所以 Boss 跟 JobsDB 不同：**连搜索都要登录**。适配器在未登录时返回
`needsHuman: login-required`，不猜数据。

## 三、登录后的搜索 DOM（已验证）

```
li.job-card-box
  └─ .job-info
       ├─ .job-title > a.job-name[href=/job_detail/<id>.html] + span.job-salary
       └─ ul.tag-list > li            (经验 / 学历)
  └─ .job-card-footer
       ├─ a.boss-info > span.boss-name
       └─ span.company-location       (深圳·南山区·科技园)
```

**坑：列表页薪资被字体混淆。** 截图显示 `15-30K`，但 `innerText` 是 `-K`——
数字用自定义字体渲染。详情页是正常文本。适配器因此只在薪资里含真实数字时保留。

实测：`AI` → 11 条，`大模型` → 15 条，约 1.8 s。

## 四、打招呼（= 投递）

详情页按钮：

```html
<a class="btn btn-startchat" href="javascript:;">立即沟通</a>
```

点击后 **Boss 自己发一条固定招呼语**，不需要你输入：

> 您好，对您发布的大模型推理加速工程师很感兴趣，希望您可以看到我的简历😊

时间、送达状态都在会话里（`送达`）。也就是说：

- **一步就能触达**：点 `.btn-startchat`，会话自动创建
- **自定义招呼语要额外一步**：在聊天页输入框打字 + Enter，Boss 的默认消息已经在前面了
- 输入框提示：`按Enter键发送，按Ctrl+Enter键换行`
- 之后 HR 才可能回；回不回不可控

## 五、一个技术坑：聊天页 `Runtime.evaluate` 会挂

对 `/web/geek/chat` 执行 `Runtime.evaluate`（连 `1+1`）都会超时——该 SPA 的
执行上下文在导航中反复销毁，求值请求永远不返回。

绕法（已验证可行）：

- 页面状态用 **HTTP `/json/list`** 读（URL 变化 = 已跳到聊天页）
- 交互用 **`Input.dispatchMouseEvent` / `Input.insertText`**（按坐标），不依赖执行上下文
- 截图照常（`Page.captureScreenshot`）

## 六、账本怎么记

同一张 `applications` 表，只是字段不同：

| 字段 | JobsDB | Boss |
|---|---|---|
| `source` | `jobsdb` | `boss` |
| `mode` | `dry-run` / `submit` | `contact` |
| `status` | `review` / `submitted` | `contacted` |
| `answers` | 问卷答案快照 | 发出的招呼语 |
| `path` | `/apply/review` | `/web/geek/chat` |

`contacted` **不**阻止再次联系同一岗位（真人已经知道你了，再点只会重复发同一句）。

## 七、执行器（已实现并跑通）

`app/lib/contact.mjs` + `POST /api/contact`：

1. 打开岗位详情，等 `.btn-startchat`（详情页 `Runtime.evaluate` 正常）
2. `el.click()`
3. **不看页面**，轮询 `/json/list` 等 `/web/geek/chat` 出现——因为聊天页求值会挂
4. 截一张会话图，写账本（`mode=contact`、`status=contacted`）

实测：**5.35 s** 完成一次触达（戴盟机器人「AI领军人才」），账本 `today=2/15`。

日限额在 `config.json` 的 `boss.dailyCap`（默认 15）。计数只算 `status=contacted` 的行——
失败/需登录/需验证不占额度。同一岗位已 `contacted` 时默认拒绝重发（`force: true` 才覆盖）。

### 发简历按钮：存在，但是灰的

聊天框工具栏有 `发简历 / 换电话 / 换微信`，但 `发简历` 是**禁用状态**（颜色明显浅）：

> 详情页同时提示「完善在线简历 / 新增附件简历」

也就是说：**先把在线简历补完整，这个按钮才能点**。补完之后它是弹窗选简历还是直接发，
还没验证（灰按钮点了没反应）。

## 八、风险


- 打招呼有日限额，超了降权/封号；具体数字官方没有公布，建议先按 10–20 条/天
- 账号需要手机号 + 实名；被封成本高
- 默认招呼语是模板，HR 一眼能看出；要有效果必须补一句基于 CV 的话

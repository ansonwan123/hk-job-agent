---
name: "cn-company-careers"
description: "大陆科技公司官网职位发现：先用 CDP 抓 XHR 找接口，再按 公开JSON/SSR/同源API/DOM 四态处理；含宇树已验证适配器与华为、智元、大疆、小米、字节的实测状态。"
whenToUse: "用户要查大陆科技公司（宇树、智元、华为、大疆、小米、字节等）官网的社招/校招 AI 岗位，或要为某家公司写招聘站适配器、判断\"为什么抓不到这家公司的岗位\"时。"
metadata:
  managed: true
  source: "model"
---

# 大陆科技公司官网职位（ATS 式）

目标：查 Unitree / AgiBot / 华为 / 大疆 / 小米这类公司的**官网社招/校招**，拿 AI 岗位。
这些公司不用 Workday/Greenhouse，各家用各家的系统，所以这里给的是**发现方法 + 已验证的适配器**，
不是一份万能接口。

先记住结论：**先抓请求，再写代码。** 90% 的官网职位列表都能在浏览器里发一个 XHR 拿到，
硬啃 HTML 是下策。

---

## 0. 先试更省事的入口（按顺序）

1. **Boss 直聘** → 见 `boss-zhipin-jobs` skill。大厂（含宇树、智元）在上面都有官方号，
   而且不用一家一家适配。
2. **腾讯 / 美团** → 公开 JSON API，已在 job-radar 里跑通。
3. 才轮到**官网直连**（本 skill）。

官网的价值：岗位更全（尤其校招/实习）、不经过第三方、有时能拿到薪资区间。

---

## 1. 发现方法：在浏览器里抓 XHR（15 分钟，通吃）

不要先看 JS bundle，直接用 CDP 的 Network 域捕获请求：

```js
// discover.mjs —— 打开页面，收集所有 XHR/Fetch URL
const CDP = 'http://127.0.0.1:9222';
const url = process.argv[2];

const pages = (await (await fetch(`${CDP}/json/list`)).json()).filter(t => t.type === 'page');
const tab = pages.find(t => !/^(about:|chrome:)/.test(t.url)) || pages[0];
await fetch(`${CDP}/json/activate/${tab.id}`).catch(() => {});   // 关键：前台，否则求值会被节流

const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r));
let id = 1; const pending = new Map(); const xhr = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.method === 'Network.requestWillBeSent' && ['XHR', 'Fetch'].includes(m.params.type)) {
    xhr.push(m.params.request.url);
  }
  const p = pending.get(m.id); if (p) { pending.delete(m.id); p(m.result); }
});
const send = (method, params = {}) => new Promise(res => {
  const i = id++; pending.set(i, res);
  ws.send(JSON.stringify({ id: i, method, params }));
});

await send('Network.enable');
await send('Page.enable');
await send('Page.navigate', { url });
await new Promise(r => setTimeout(r, 9000));      // 等首屏 + 懒加载

console.log([...new Set(xhr)].filter(u => /job|position|recruit|career|api/i.test(u)).join('\n'));
process.exit(0);
```

跑 `node discover.mjs https://www.unitree.com/position/` 会直接吐出来：

```
https://api.unitree.com/website/job/list?perPage=50
```

**这就是最省力的一步**——拿到 URL 之后先 `curl` 一下，能直接返回 JSON 就不要开浏览器。

---

## 2. 拿到 URL 之后的四种形态

| 形态 | 特征 | 处理 |
|---|---|---|
| **A. 公开 GET JSON** | `curl` 直接 200 + JSON | 写 API 适配器（最快、最稳） |
| **B. 同源 API 但带 WAF** | 带 Referer/UA 仍 403 | 在页面里 `fetch()`（同源带 cookie），或退回 DOM |
| **C. SSR 内嵌数据** | HTML 里有 `__NUXT__` / `__NEXT_DATA__` | 直接正则抠 JSON，不用浏览器 |
| **D. 纯前端渲染** | HTML 只有壳 | 浏览器渲染后读 DOM |

判断顺序：A → C → B → D。越靠前越便宜。

---

## 3. 已验证的公司状态（2026-11，香港网络）

| 公司 | 招聘站 | 形态 | 状态 |
|---|---|---|---|
| **宇树 Unitree** | unitree.com/position | **A：公开 GET JSON** | ✅ 可直接查，26 个岗位 |
| 华为 Huawei | career.huawei.com/cn/social-recruitment | B：网关 + WAF | ⚠️ 抓到 `/reccampportal/services/portal/portalpub/getJob/newHr/page/...`，但非浏览器 403，连页面内 `fetch` 也 403（路径可能还带签名）；**只能读 DOM** |
| 智元 AgiBot | agibot.com | 无公开职位板 | ❌ 官网只有 Technology/Research/About/Store/Contact；Moka 账号已关停；实际走 Boss / 猎聘 |
| 大疆 DJI | careers.dji.com → apply.careers.dji.com（Moka 白标） | Moka | ⚠️ 营销站可读（Next.js），投递域从香港超时，未验证 |
| 小米 Xiaomi | hr.xiaomi.com/campus | 纯前端 | ⚠️ 页面能渲染，校招路由没抓到岗位 API（只抓到新闻列表） |
| 字节 ByteDance | jobs.bytedance.com | 自建 API | ⚠️ 页面能开，搜索 API 拒绝非浏览器请求（要签名头） |

**这张表最重要的一行是 AgiBot**：不是每家公司都有官网职位板。没有的时候，
正确做法是回退到 Boss，而不是硬啃一个不存在的接口。

---

## 4. 可直接用的适配器（宇树）

`GET https://api.unitree.com/website/job/list?perPage=50`

返回：`{ code:100, data:{ count, items:[...] } }`，字段：

| 字段 | 含义 |
|---|---|
| `id` | 岗位 id，详情页 `https://www.unitree.com/cn/position/<id>/` |
| `title` / `salary` | 标题 / `20-40`（原样，别猜单位） |
| `cityId` | `0571`=杭州、`010`=北京、`021`=上海、`0755`=深圳… |
| `duty` / `ability` | 职责 / 要求（长文本） |
| `postTime` | `2026/06/01` |

```js
const r = await fetch('https://api.unitree.com/website/job/list?perPage=50', {
  headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000),
});
const items = (await r.json()).data.items;
const ai = items.filter(j => /AI|算法|大模型|具身|机器人|强化学习/.test(j.title + j.duty));
```

job-radar 里已经有 `app/adapters/unitree.mjs`，实测 `AI` 关键词 6 条、439ms。

---

## 5. 坑

- **403 不是没接口**：华为对非浏览器 TLS 指纹直接 403，换 UA/Referer 没用。
  这类只能浏览器渲染后读 DOM，或者在页面上下文里发同源请求（还要看有没有签名参数）。
- **子域会单独挂**：`careers.dji.com` 能开，`apply.careers.dji.com` 超时——投递域和营销域常常是两套。
- **SSR 数据别当 API 用**：`__NUXT__` 是首屏快照，翻页/筛选还是走 XHR。
- **中文岗位名用词不统一**：`具⾝智能`（注意是兼容汉字 U+2F9D 之类）和 `具身智能` 字面不同，
  关键词匹配要宽松；正则里别写死。
- **别高频轮询官网**：企业站没有公开限流文档，按"每小时个位数"来。

---

## 6. 验收清单

- [ ] `discover.mjs <careersUrl>` 能吐出候选 API
- [ ] 候选 URL 用 `curl` 直接 200 且是 JSON → 走形态 A
- [ ] 拿不到就标记该公司的形态（B/C/D），别假装有 API
- [ ] 适配器返回统一字段：`sourceId/title/company/location/salary/url/posted/description`
- [ ] 没有官网板子的公司 → 明确写"回退 Boss"，不要编接口

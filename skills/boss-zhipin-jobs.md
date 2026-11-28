---
name: "boss-zhipin-jobs"
description: "Boss直聘 (zhipin.com) 职位发现与打招呼：无 HTTP 路、必须登录态真浏览器、列表薪资字体混淆、聊天页/后台标签页 evaluate 会超时。含可直接运行的 CDP 脚本与全部选择器。"
whenToUse: "用户要在 Boss直聘 上找工作、筛选职位、批量打招呼（联系 HR），或者要修/扩展这套自动化时。也用于判断\"为什么直接抓 zhipin.com 拿不到数据\"。"
metadata:
  managed: true
  source: "model"
---

# Boss 直聘：搜索 + 打招呼

Boss 的自动化只有一条路：**驱动用户自己已登录的 Chrome**。没有 HTTP 路，没有匿名路。
本 skill 记录实测过的 URL、DOM、坑和绕法，照做即可复现。

所有结论来自 2026-11 的实跑（香港网络、Chrome 157、已登录账号、深圳城市码）。

---

## 0. 四个硬事实（先读，避免走错路）

1. **搜索 API 拒绝非浏览器客户端**
   `GET https://www.zhipin.com/wapi/zpgeek/search/joblist.json?...`
   → `{"code":37,"message":"您的环境存在异常."}`
   它要页面 JS 生成的 `__zp_stoken__`。**不要去算/伪造**——那就是绕风控。

2. **未登录连搜索结果都不给**
   `/web/geek/jobs?query=AI` 未登录只渲染：
   > 没有更多职位，尝试登录查看全部职位 ｜ 立即登录

3. **列表页薪资是字体混淆的**
   截图显示 `15-30K`，`innerText` 取出来是 `-K`（数字用自定义字体渲染）。
   详情页是正常文本。所以列表里的薪资**只在含真实数字时保留**，否则丢掉。

4. **`Runtime.evaluate` 有两个会超时的场景**
   - 聊天页 `/web/geek/chat`：连 `1+1` 都不返回（SPA 上下文反复销毁）。
     聊天页只能靠 `/json/list` + `Input.*` 事件。
   - **后台标签页**：用 `PUT /json/new` 新开的标签页在后台会被 Chrome 节流，
     求值可能永远不返回。
     **对策：不要新开标签页，复用当前前台标签页**，并在导航前
     `GET /json/activate/<targetId>` 把它切到前台。

---

## 1. 前置检查（30 秒，缺一不可）

```bash
# ① CDP 端口活着吗
curl -s http://127.0.0.1:9222/json/version | head -c 120

# ② 有页面吗（顺便看标题）
curl -s http://127.0.0.1:9222/json/list | grep -o '"url": "[^"]*"' | head
```

没有浏览器就起一个（独立 profile，别碰用户日常资料）：

```bash
# Windows
"C:\Program Files\Google\Chrome\Application\chrome.exe" \
  --remote-debugging-port=9222 \
  --user-data-dir=C:\path\to\boss-profile \
  --no-first-run about:blank
# macOS: /Applications/Google Chrome.app/Contents/MacOS/Google Chrome 加同样参数
```

然后在那个窗口里**人工登录一次**（手机号+验证码 / 扫码，需要 +86 号）。
登录态保存在 profile 目录，之后不用再登。

**遇验证码/滑块：停下来让用户手动过，不要尝试破解。**

---

## 2. 搜索

### URL

```
https://www.zhipin.com/web/geek/jobs?query=<关键词>&city=<城市码>
```

城市码：深圳 `101280600`（默认）、北京 `101010100`、上海 `101020100`、
广州 `101280100`、杭州 `101210100`。

### DOM（已实测）

```html
<li class="job-card-box">
  <div class="job-info">
    <div class="job-title">
      <a class="job-name" href="/job_detail/<id>.html">职位名</a>
      <span class="job-salary">15-30K</span>     <!-- innerText 里数字会丢 -->
    </div>
    <ul class="tag-list"><li>经验不限</li><li>学历不限</li></ul>
  </div>
  <div class="job-card-footer">
    <a class="boss-info" href="/gongsi/xxx.html">
      <span class="boss-name">公司名</span>
    </a>
    <span class="company-location">深圳·南山区·科技园</span>
  </div>
</li>
```

| 字段 | 选择器 | 注意 |
|---|---|---|
| id | `a.job-name` 的 href 里 `/job_detail/([^.?]+)` | 去掉 `.html` |
| 标题 | `.job-name` | |
| 公司 | `.boss-name` | **不是** HR 姓名 |
| 区域 | `.company-location` | |
| 标签 | `.tag-list li` | 经验 / 学历 |
| 薪资 | `.job-salary` | 含数字才保留，否则丢 |

---

## 3. 打招呼（Boss 的"投递"）

没有表单，动作是**发一条消息**：

```html
<!-- 岗位详情页 -->
<a class="btn btn-startchat" href="javascript:;">立即沟通</a>
```

点击后 **Boss 自动发一条固定模板**（不需要你输入）：

> 您好，对您发布的大模型推理加速工程师很感兴趣，希望您可以看到我的简历😊

会话出现在 `/web/geek/chat`，状态「送达」。

**成功判定**：不要读聊天页（会挂）。轮询
`http://127.0.0.1:9222/json/list`，等到某个 target 的 URL 含 `/web/geek/chat` 即成功。

**自定义话术**是第二步：聊天框输入 + Enter（提示「按Enter键发送，按Ctrl+Enter键换行」）。
本 skill 不做——默认模板已经能触达。

**`发简历` 按钮**在聊天工具栏里，但在线简历不完整时是**禁用（灰）**的，
详情页会同时提示「完善在线简历 / 新增附件简历」。简历补完之前别指望它能点。

---

## 4. 可复现脚本（零依赖，Node 20+）

保存为 `boss.mjs`：

```bash
node boss.mjs search "大模型"
node boss.mjs search "AI" 101010100        # 指定城市码
node boss.mjs contact https://www.zhipin.com/job_detail/<id>.html
```

```js
// boss.mjs — Node 20+（用全局 fetch / WebSocket）
const CDP = (process.env.CDP || 'http://127.0.0.1:9222').replace(/\/+$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const http = async (p, init) => (await fetch(CDP + p, init)).json();
const listTabs = async () => (await http('/json/list')).filter((t) => t.type === 'page');

async function attach(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', () => rej(new Error('ws refused')));
  });
  let id = 1;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    clearTimeout(p.timer);
    m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
  });
  const send = (method, params = {}, ms = 20000) =>
    new Promise((res, rej) => {
      const i = id++;
      const timer = setTimeout(() => { pending.delete(i); rej(new Error('timeout ' + method)); }, ms);
      pending.set(i, { res, rej, timer });
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  const evaluate = async (expr, ms = 25000) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true }, ms);
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
        return r.result?.value;
      } catch (e) {
        if (attempt === 2) throw e;
        await sleep(1500);
      }
    }
  };
  return { ws, send, evaluate, close: () => ws.close() };
}

/** 复用一个前台标签页：新开的后台标签页会被节流，求值超时 */
async function reuseTab() {
  const pages = await listTabs();
  const tab = pages.find((t) => !/^(about:|chrome:)/.test(t.url)) || pages[0];
  if (!tab) throw new Error('no page tab; start Chrome with --remote-debugging-port');
  await fetch(`${CDP}/json/activate/${tab.id}`).catch(() => {});
  return tab;
}

async function openPage(url) {
  const tab = await reuseTab();
  const s = await attach(tab.webSocketDebuggerUrl);
  await s.send('Page.enable', {}, 10000);
  await s.send('Page.navigate', { url }, 15000);
  await sleep(6000);
  return s;
}

const EXTRACT = `(() => {
  const out = [];
  for (const c of document.querySelectorAll('.job-card-box')) {
    const a = c.querySelector('a.job-name');
    const href = a && a.getAttribute('href');
    const m = href && href.match(/job_detail\\/([^.?]+?)(?:\\.html)?(?:\\?|$)/);
    const pick = (s) => { const e = c.querySelector(s); return e ? (e.innerText || '').trim() : ''; };
    const sal = pick('.job-salary');
    out.push({
      id: m ? m[1] : '', title: pick('.job-name'), company: pick('.boss-name'),
      area: pick('.company-location'), salary: /[0-9]/.test(sal) ? sal : '',
      tags: [...c.querySelectorAll('.tag-list li')].map((x) => x.innerText.trim()).join(' · '),
      url: href ? new URL(href, location.origin).toString() : '',
    });
  }
  return out;
})()`;

async function search(q, city = '101280600') {
  const s = await openPage(`https://www.zhipin.com/web/geek/jobs?query=${encodeURIComponent(q)}&city=${city}`);
  const probe = await s.evaluate(`(() => ({
    cards: document.querySelectorAll('.job-card-box').length,
    login: /立即登录|扫码登录/.test((document.body ? document.body.innerText : '').slice(0, 500)),
  }))()`);
  if (probe.login && probe.cards === 0) { s.close(); throw new Error('NOT LOGGED IN — log in in that Chrome window first'); }
  const rows = await s.evaluate(EXTRACT);
  s.close();
  return rows;
}

async function contact(jobUrl) {
  const s = await openPage(jobUrl);
  const has = await s.evaluate("!!document.querySelector('.btn-startchat')");
  if (!has) { s.close(); throw new Error('no .btn-startchat — not logged in, expired, or page changed'); }
  await s.evaluate("document.querySelector('.btn-startchat').click()");
  s.close();
  // 聊天页不要读，等 /json/list 里出现 /web/geek/chat
  for (let i = 0; i < 25; i++) {
    await sleep(800);
    const hit = (await listTabs()).find((t) => t.url.includes('/web/geek/chat'));
    if (hit) return { ok: true, chatUrl: hit.url };
  }
  return { ok: false, error: 'no chat tab appeared after clicking' };
}

const [cmd, arg, city] = process.argv.slice(2);
if (cmd === 'search') {
  console.log(JSON.stringify(await search(arg, city), null, 2));
  process.exit(0);
}
if (cmd === 'contact') {
  console.log(JSON.stringify(await contact(arg), null, 2));
  process.exit(0);
}
console.log('usage: node boss.mjs search "<q>" [cityCode] | node boss.mjs contact <jobUrl>');
```

---

## 5. 故障对照表

| 现象 | 原因 | 处理 |
|---|---|---|
| `code:37 您的环境存在异常` | 没有 `__zp_stoken__` | 别调 API，走浏览器 |
| 搜索页只有"立即登录" | 未登录 | 在窗口里登录一次 |
| **`timeout Runtime.evaluate`（新标签页）** | 后台标签页被节流 | 复用前台标签页 + `/json/activate` |
| `Runtime.evaluate` 超时（聊天页） | SPA 上下文销毁 | 不读聊天页，用 `/json/list` |
| `.btn-startchat` 找不到 | 未登录 / 下架 / 改版 | 先截图看页面 |
| 点了没反应 | 已沟通过，按钮变"继续沟通" | 检查按钮文案 |
| 薪资是 `-K` | 列表字体混淆 | 丢掉，或去详情页读 |
| 频繁操作后出验证 | 风控 | 停手，让用户手动过 |

---

## 6. 限额与纪律

- **每天 10–20 条**打招呼起步，观察账号状态再加。Boss 的日限/降权规则没有公开文档；
  超了是**渐进降权**，不是立刻封。
- 同一岗位**不要重复点**：会把同一条模板再发一遍。
- 招呼语是平台固定模板，HR 一眼看得出。要有效果必须之后补一句基于 CV 的话（人工环节）。
- 不要绕验证码、不要伪造 `__zp_stoken__`、不要用 stealth 指纹。
- 账号要手机号 + 实名，封号成本高。

---

## 7. 验收清单

- [ ] `search "大模型"` 返回 >0 条，含 title/company/area/url
- [ ] 换城市码结果不同（证明参数生效）
- [ ] `contact <jobUrl>` 返回 `{ok:true, chatUrl:'.../web/geek/chat'}`
- [ ] 聊天页第一条是 Boss 固定模板，状态「送达」
- [ ] 记下 jobId + 时间 + 结果（`contacted`），用于防重复

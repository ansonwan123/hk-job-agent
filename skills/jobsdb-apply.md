---
name: "jobsdb-apply"
description: "JobsDB (hk.jobsdb.com) 搜索与投递：SPA+Cloudflare 处理、单次求值跑完 apply funnel、问卷答案表、外部 ATS 识别与去重账本。含零依赖 CDP 脚本。"
whenToUse: "用户要在 JobsDB（香港）搜索职位、投递或试填，或要修/复现这套投递自动化时。也用于排查\"为什么 apply 页停在某一步/为什么被 Cloudflare 挡\"。"
metadata:
  managed: true
  source: "model"
---

# JobsDB (hk.jobsdb.com)：搜索 + 投递

JobsDB 是 SPA + Cloudflare。搜索页可以匿名读；**投递必须登录**。
所有动作都在用户自己的 Chrome 里做（CDP），不绕验证。

实测环境：2026-11，香港网络，Chrome 157，已登录账号。

---

## 0. 四个事实

1. **搜索不用登录，投递要登录。** 未登录访问 `/job/<id>/apply` 会弹到登录页。
2. **Cloudflare 会拦。** 表现是「正在執行安全驗證 / 驗證你是人類」。
   **停下来让用户点一下**，不要尝试绕过；人工过一次后通常能撑几十分钟到几小时。
3. **不是所有岗位都能站内投。** `/job/<id>/apply` 可能 302 到外部 ATS
   （Oracle、efinancialcareers、Workday…），那是另一套，别硬投。
4. **站点自己会告诉你投过没有**：岗位页/申请页出现 `You applied on 19 Nov 2026`。

---

## 1. 前置检查

```bash
curl -s http://127.0.0.1:9222/json/version | head -c 120      # CDP 活着吗
curl -s http://127.0.0.1:9222/json/list | grep -o '"url": "[^"]*"' | head
```

登录态：在浏览器里打开 `https://hk.jobsdb.com/`，右上角能看到名字/`C` 头像就是登录了。

**登录态怎么来**：Chrome 在运行时无法事后挂 CDP，cookie 还被锁（`esentutl` 要备份权限）。
实际做法是**用独立 profile 启动**，在其中人工登录一次：

```bash
chrome.exe --remote-debugging-port=9222 --user-data-dir=C:\path\jobsdb-profile
```

（Auth0 的 token 存在 localStorage 里，profile 拷过来通常也能用，但别指望 cookies。）

---

## 2. 搜索

### URL

```
https://hk.jobsdb.com/jobs?keywords=<urlencoded>
```

会 302 到 `https://hk.jobsdb.com/<KEYWORD>-jobs`（SEO 路径），两者都能用。

### DOM（已实测）

```html
<article>
  <a data-automation="jobTitle" href="/job/96003045?...">AI Software Engineer</a>
  <a data-automation="jobCompany" href="/companies/...">Novos Technology Limited</a>
  <span data-automation="jobLocation">Southern District</span>
  <span data-automation="jobSalary">$20,000 – $30,000 per month</span>
  <span data-automation="jobListingDate">2h ago</span>
</article>
```

提取：

```js
[...document.querySelectorAll('article')].map(a => {
  const pick = (s) => { const e = a.querySelector(`[data-automation="${s}"]`); return e ? e.innerText.trim() : ''; };
  const href = (a.querySelector('a[data-automation="jobTitle"]') || {}).href || '';
  const id = (href.match(/\/job\/(\d+)/) || [])[1] || '';
  return { id, title: pick('jobTitle'), company: pick('jobCompany'),
           location: pick('jobLocation'), salary: pick('jobSalary'), posted: pick('jobListingDate'),
           url: href };
}).filter(x => x.id);
```

一页约 30 条。

---

## 3. 投递（apply funnel）

### 路径

```
/job/<id>/apply → (role-requirements) → /apply/profile → /apply/review → /apply/success
```

**不是每个岗位都有 `role-requirements`**（有的直接从第一步跳到 profile），
所以每一步之后都要重新读 `location.pathname`，按当前页面决定下一个动作。

### 关键手法：整个漏斗塞进一次求值

每次 CDP 往返都要等页面 settle（~2s），四次点击就是四倍时间。
页面自己的 router 会在同一次 JS 上下文里完成跳转，所以用一个 async IIFE：

```js
const steps = [];
let c = btn(/^Continue/);
if (c) { c.click(); steps.push('continue:first'); await sleep(1800); }

if (location.pathname.includes('role-requirements')) {
  fillStandard();
  await sleep(400);
  btn(/^Continue/)?.click(); steps.push('continue:questionnaire'); await sleep(1800);
}
if (location.pathname.includes('profile')) {
  btn(/^Continue/)?.click(); steps.push('continue:profile'); await sleep(2200);
}
if (location.pathname.includes('review') && DO_SUBMIT) {
  btn(/Submit application/i)?.click(); steps.push('submit'); await sleep(2600);
}
return { path: location.pathname, steps };
```

`btn(re)` = 可见的 `button` 里文案匹配的最后一个。

### 问卷答案（以实测那套为例）

JobsDB 的问题集合随岗位变化，但常见 6 个：

| 问题 | 用什么匹配 |
|---|---|
| 编程语言 | 勾 `label` 文本 = JavaScript / Python … |
| Right to work | 优先用选项 id（`HK_Q_3217_V_4_A_3319` = HK permanent resident），失败再按文本 |
| Expected salary | `select`，按 **可见文本** 选（`$30K`） |
| Years experience | `select`，按文本 `1 year` |
| 是否做过 ML 相关 | 默认 `Yes` |
| 语言 | 勾 Mandarin / English / Cantonese |

**按可见文本匹配比内部 id 稳**（id 会随问卷版本变），只有 right-to-work / salary 这种
选项 id 稳定的才写死。

> ⚠️ 这些是**向雇主声明的事实**。默认值只适合特定人设（HK PR / 1 年 / $30K / 硕士），
> 换人必须改，否则就是替用户造假。

### 成功判定

- 试填：`path` 落在 `/apply/review`（或 `/apply/success`）
- 提交：`path` 以 `/apply/success` 结尾

不满足就给诊断：哪些 radio group 没选、哪些 select 为空、哪些 checkbox 没勾。

---

## 4. 可跑脚本（搜索 + 试填）

保存 `jobsdb.mjs`，`node jobsdb.mjs search "AI"` / `node jobsdb.mjs dry 96003045`。

```js
// jobsdb.mjs —— Node 20+，复用前台标签页（新开的后台标签页会被节流）
const CDP = (process.env.CDP || 'http://127.0.0.1:9222').replace(/\/+$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listTabs = async () => (await (await fetch(CDP + '/json/list')).json()).filter((t) => t.type === 'page');

async function session() {
  const pages = await listTabs();
  const tab = pages.find((t) => !/^(about:|chrome:)/.test(t.url)) || pages[0];
  await fetch(`${CDP}/json/activate/${tab.id}`).catch(() => {});
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
  let id = 1;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
    const p = pending.get(m.id); if (!p) return;
    pending.delete(m.id); clearTimeout(p.timer);
    m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
  });
  const send = (method, params = {}, ms = 25000) => new Promise((res, rej) => {
    const i = id++;
    const timer = setTimeout(() => { pending.delete(i); rej(new Error('timeout ' + method)); }, ms);
    pending.set(i, { res, rej, timer });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const evaluate = async (expr, ms = 30000) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, ms);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  };
  await send('Page.enable');
  return { send, evaluate, close: () => ws.close() };
}

const PROBE = `(() => {
  const t = document.body ? document.body.innerText : '';
  return { path: location.pathname, host: location.host,
    challenge: /安全驗證|Just a moment|正在執行/i.test(t + ' ' + document.title),
    login: /\\/(login|signin)/i.test(location.pathname) || /Sign in to/i.test(t.slice(0, 400)),
    expired: /no longer advertised/i.test(t),
    already: /You applied on/i.test(t),
    continueBtn: [...document.querySelectorAll('button')].some(b => /^Continue/i.test(b.innerText.trim())),
  };
})()`;

async function open(url) {
  const s = await session();
  await s.send('Page.navigate', { url }, 20000);
  for (let i = 0; i < 20; i++) { await sleep(800); try { const p = await s.evaluate(PROBE); if (p.challenge || p.continueBtn || p.login) return { s, p }; } catch {} }
  return { s, p: await s.evaluate(PROBE) };
}

const EXTRACT = `(() => [...document.querySelectorAll('article')].map(a => {
  const pick = (n) => { const e = a.querySelector('[data-automation="' + n + '"]'); return e ? e.innerText.trim() : ''; };
  const href = (a.querySelector('a[data-automation="jobTitle"]') || {}).href || '';
  return { id: (href.match(/\\/job\\/(\\d+)/) || [])[1] || '', title: pick('jobTitle'),
           company: pick('jobCompany'), location: pick('jobLocation'),
           salary: pick('jobSalary'), url: href };
}).filter(x => x.id))()`;

const FUNNEL = `(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const btn = (re) => [...document.querySelectorAll('button')]
    .filter(b => re.test(b.innerText.trim()) && b.offsetParent !== null).pop();
  const pickLabel = (txt) => {
    const l = [...document.querySelectorAll('label')].find(x => x.innerText.trim() === txt);
    if (l) { const i = document.getElementById(l.getAttribute('for')); if (i) { i.click(); i.checked = true; i.dispatchEvent(new Event('change', { bubbles: true })); } }
  };
  const pickOption = (select, txt) => {
    const o = [...select.options].find(x => x.textContent.trim() === txt);
    if (o) { select.value = o.value; select.dispatchEvent(new Event('change', { bubbles: true })); }
  };
  const steps = [];
  const c = btn(/^Continue/);
  if (c) { c.click(); steps.push('first'); await sleep(1800); }
  if (location.pathname.includes('role-requirements')) {
    for (const t of ['JavaScript', 'Python']) pickLabel(t);
    for (const t of ['Mandarin', 'English', 'Cantonese']) pickLabel(t);
    for (const s of document.querySelectorAll('select')) {
      if (!s.value) { pickOption(s, '1 year'); }
      if (!s.value) { pickOption(s, '$30K'); }
    }
    // 其余 radio 组默认选 Yes
    const groups = [...new Set([...document.querySelectorAll('input[type=radio]')].map(r => r.name))];
    for (const g of groups) {
      const all = [...document.querySelectorAll('input[name="' + g + '"]')];
      if (all.some(r => r.checked)) continue;
      const yes = all.find(r => { const l = document.querySelector('label[for="' + r.id + '"]'); return l && /^Yes$/i.test(l.innerText.trim()); });
      (yes || all[0]).click();
    }
    await sleep(400);
    btn(/^Continue/)?.click(); steps.push('questionnaire'); await sleep(1800);
  }
  if (location.pathname.includes('profile')) { btn(/^Continue/)?.click(); steps.push('profile'); await sleep(2200); }
  return { path: location.pathname, steps };
})()`;

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'search') {
  const { s, p } = await open(`https://hk.jobsdb.com/jobs?keywords=${encodeURIComponent(arg)}`);
  if (p.challenge) { s.close(); throw new Error('CLOUDFLARE — 让用户手动过一次'); }
  const rows = await s.evaluate(EXTRACT);
  s.close();
  console.log(JSON.stringify(rows, null, 2));
  process.exit(0);
}
if (cmd === 'dry') {
  const { s, p } = await open(`https://hk.jobsdb.com/job/${arg}/apply`);
  if (p.challenge) { s.close(); throw new Error('CLOUDFLARE — 让用户手动过一次'); }
  if (p.login) { s.close(); throw new Error('LOGIN REQUIRED'); }
  if (p.expired) { s.close(); throw new Error('EXPIRED'); }
  if (p.already) { s.close(); throw new Error('ALREADY APPLIED'); }
  const out = await s.evaluate(FUNNEL);
  s.close();
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}
console.log('usage: node jobsdb.mjs search "AI" | node jobsdb.mjs dry <jobId>');
```

> 试填只走到 `/apply/review` 就停，**不会点 Submit**。要真投，把 `FUNNEL` 末尾加一段
> `if (location.pathname.includes('review')) { btn(/Submit application/i).click(); await sleep(2600); }`，
> 并自己承担后果。

---

## 5. 坑

| 现象 | 原因 | 处理 |
|---|---|---|
| 一直「驗證你是人類」 | Cloudflare clearance 过期 | 让用户点一下；别连续重试 |
| 搜索 0 条、正文是"Just a moment" | 同上 | 同上 |
| `Continue` 找不到 | 跳到登录页 / 岗位过期 / 外部 ATS | 先读 `location.host`，不是 hk.jobsdb.com 就是外部 |
| 再跑一次 `steps: []` 就到 review | 站点保留了 in-progress application | 正常，会 resume |
| 试填后再投没反应 | 账本/站点都记成已投 | 试填也算一次尝试，要显式重试 |
| 薪资/年限没选中 | 选项文本变了（`1 year` vs `1 Year`） | 放宽匹配，或改成 id |
| 整页求值超时 | 新开的后台标签页被节流 | 复用前台标签页 + `/json/activate` |

---

## 6. 账本（防重复投递）

一次尝试一行，只追加：

```
fingerprint | source | job_id | mode(dry-run|submit) | status | path | answers | screenshot | at
```

规则：
- 最新一行是 `submitted` / `already-applied` / `review` → **拒绝再投**（除非 force）
- 站点是最终真相：本地没记录但页面写 `You applied on ...` → 记 `already-applied`
- `answers` 存快照：以后能证明"当时向他声明了什么"

---

## 7. 验收清单

- [ ] `search "AI"` 返回 >0 条，id/title/company 非空
- [ ] 换关键词结果不同，且 URL 落到 `/<KEYWORD>-jobs`
- [ ] `dry <id>` 停在 `/apply/review`，问卷没有未答项
- [ ] 同一个 id 再跑一次 → 站点 resume 到 review（不是报错）
- [ ] 外部 ATS 的岗位被识别为 external，不点任何按钮
- [ ] 账本里能看到这一次（mode=dry-run / status=review）

# hk-job-agent

**An agent application for job hunting.** A model sits in the middle: it decides
which sites to search, in which language, and which results are worth keeping.
The site adapters and the CDP apply engine are just its hands.

The original JobsDB apply engine (`apply.js` + `lib/`, 150+ verified submissions)
is still here and is now one of the tools the agent can call.

---

## Quick start (agent app)

```bash
node bin/hk-job-agent.mjs doctor      # node / chrome / key / CDP 逐项检查
node bin/hk-job-agent.mjs key sk-...  # DeepSeek 或任意 OpenAI 兼容 key
node bin/hk-job-agent.mjs start       # http://127.0.0.1:8787
```

界面上两个入口：

- **搜索** — 关键词直查（快、确定）
- **AI 搜索** — 一句话交给模型，它自己决定查哪个站、用什么词、保留哪些，并写出筛选理由

来源：JobsDB（HK）、Boss直聘、宇树、腾讯、美团、Greenhouse、Ashby、Lever。
JobsDB/Boss 走浏览器 CDP；其余是公开 JSON。

### 挂到 agent harness 里

```bash
node bin/hk-job-agent.mjs mcp
```

打印 MCP server 的启动参数和一段可直接安装的 bundle patch。装好后你的 agent
多出 `search_jobs / saved_jobs / apply_job / contact_job / ledger / list_skills / read_skill`
这些工具，并且能读到随包分发的三份实测文档：

| skill | 内容 |
|---|---|
| `skills/boss-zhipin-jobs.md` | 选择器、字体混淆的薪资、聊天页会挂、打招呼流程 |
| `skills/jobsdb-apply.md` | apply funnel、问卷答案、Cloudflare 交接、外部 ATS 识别 |
| `skills/cn-company-careers.md` | 用 CDP 抓 XHR 找一家公司的招聘接口（宇树已通） |

### 省不掉的前置

- **Node ≥ 22.5**（用了 `node:sqlite`）
- **Chrome**：JobsDB/Boss 需要一个开了 `--remote-debugging-port` 的窗口，服务会自动拉起
- **登录**：在那个窗口里登一次；Boss 要 +86 手机号 + 实名
- **Cloudflare**：JobsDB 出验证时服务等 2 分钟，点完自动继续
- **key**：只有"内置模型"模式需要；用 harness 的模型则不需要

数据全在本机 `app/data/jobs.db`（岗位、来源记录、投递账本）。

---

## 原先的 CDP apply engine

An autonomous job-application agent for **JobsDB** (Hong Kong). It scrapes postings,
screens them against a candidate profile, and submits applications through the
**Chrome DevTools Protocol** against a Chromium you are already logged into.

No Puppeteer, no Playwright, no browser-stealth patching — just a WebSocket to
Chrome and the site's own DOM.

> **Status:** the CDP apply engine (`apply.js` + `lib/`) is the current, working
> path and has driven 150+ verified submissions on `hk.jobsdb.com`. The Python
> pipeline is an older email-based flow, kept because its screening and
> tracking modules are still useful. See [Two paths](#two-paths).

---

## How it works

```
                    ┌──────────────────────────┐
  search pages ───► │  screen                  │  title filter, quick-apply,
  /ai-jobs?page=N   │  (evaluate_*.py / rules) │  experience ceiling, salary band
                    └────────────┬─────────────┘
                                 │ shortlist
                                 ▼
                    ┌──────────────────────────┐
  Chromium :9222 ─► │  apply.js                │  navigate → fill → submit
  (logged in)       │  lib/apply-flow.js       │  one page evaluation per job
                    │  lib/cdp-client.js       │
                    └────────────┬─────────────┘
                                 │
                                 ▼
                          applications.json   (ledger)
```

### The apply funnel

JobsDB's quick-apply path is a multi-step SPA route:

```
/job/<id>/apply  →  /apply/role-requirements  →  /apply/profile  →  /apply/review  →  /apply/success
```

Not every posting has every step — many skip `role-requirements` entirely. So the
driver **re-reads `location.pathname` after each click** instead of assuming an
order, and clicks whatever `Continue` is present.

The whole funnel runs in **one** `Runtime.evaluate` call rather than one call per
click. Each CDP round-trip needs a navigation settle, so four clicks would cost
roughly four times the wall clock. Because the page's own router handles each
transition, an async IIFE can await a fixed settle and keep going in the same
JS context:

```js
const steps = [];
let c = btn(/^Continue/);
if (c) { c.click(); await sleep(1800); }

if (location.pathname.includes('role-requirements')) {
  fillStandard();                 // salary, years, education, languages, tooling
  await sleep(400);
  btn(/^Continue/)?.click(); await sleep(1800);
}
if (location.pathname.includes('profile')) {
  btn(/^Continue/)?.click(); await sleep(2200);
}
if (location.pathname.includes('review')) {
  btn(/Submit application/i)?.click(); await sleep(2600);
}
return { path: location.pathname, steps };
```

Success is `path` ending in `/apply/success`. Anything else means a required
question is unanswered — `lib/apply-flow.js` exports a `buildDiagnoseScript()`
that reports the exact unanswered radio groups, empty selects, and unchecked
boxes so you can extend the answer table.

### Questionnaire answers

Employer questionnaires are the hard part: every company asks something slightly
different. `lib/apply-flow.js` keeps an `ANSWERS` table:

| Question | Answer used |
| --- | --- |
| Right to work | HK SAR permanent resident |
| Expected salary | HK$30,000 |
| Years of experience | `1 year` |
| Education | Masters or equivalent (HKQF 6) |
| Languages | Mandarin, English, Cantonese |
| Programming | Python, JavaScript, Node.js, TypeScript |
| Databases | MySQL, PostgreSQL, SQLite |
| Everything else | `Yes` |

Selects are matched by **visible option text** (stable) rather than internal ids
(unstable across postings). Only the right-to-work and salary questions use
explicit option ids, because those two are consistent.

**These defaults describe one specific candidate.** Change `ANSWERS` to match
your own profile before running anything.

---

## Two paths

**1. CDP apply engine (current).** `apply.js` + `lib/`. Submits directly on
JobsDB using your logged-in browser session. This is the maintained path.

**2. Python email pipeline (older).** `run_hk_job_agent.py` discovers leads via a
search API, renders a cover letter from `templates/application-email.en.md`, and
emails a PDF CV over SMTP. `job_scraper.py`, `evaluate_*.py`, `process_*.py`, and
`tracking.py` are its supporting modules. Its relevance is the **screening
logic**, not the sending. It is not wired to the CDP path.

`jobsdb_automator.js`, `jobsdb_auto.js`, and `jobsdb_resume.js` are earlier
standalone CDP scripts superseded by `apply.js`. They are kept for reference.

---

## Requirements

- Node.js 18+ (uses global `fetch`)
- Python 3.10+ (only for the legacy pipeline)
- Chromium/Chrome reachable over CDP on port 9222

## Install

```bash
git clone https://github.com/<you>/hk-job-agent.git
cd hk-job-agent
npm install

# Python pipeline only
python3 -m pip install -r requirements.txt
```

## Configure

```bash
cp candidate-profile.example.json candidate-profile.json   # then edit
cp config.example.json config.json                         # python path only
```

Personal data is read from files that are **git-ignored on purpose**:

- `candidate-profile.json` — name, email, phone, education, CV evidence
- `config.json` — recipient address, CV path, salary/experience thresholds

Nothing secret belongs in the repo. SMTP credentials come from environment
variables (`EMAIL_SENDER`, `EMAIL_SMTP_PASSWORD`), never from config files.

## Run

### 1. Start Chromium with remote debugging

```bash
/snap/bin/chromium --no-sandbox \
  --remote-debugging-port=9222 \
  --user-data-dir="$HOME/openclaw-browser-profile" \
  --disable-gpu
```

Log into JobsDB **once** in that profile. The session persists in the user-data
directory, which is what lets the agent apply without handling credentials.

### 2. Verify the connection

```bash
curl -s http://127.0.0.1:9222/json | head -c 300
```

### 3. Apply

```bash
# one job, no submission — stop at the review page
node apply.js 95783288 --dry-run

# one job, for real
node apply.js 95783288

# a queue, capped, with a gap between jobs
node apply.js --file queue.example.json --limit 10 --gap 2000
```

Flags:

| Flag | Meaning |
| --- | --- |
| `--file <path>` | JSON queue: `{"jobs":[{"id":"...","title":"..."}]}` |
| `--dry-run` | Fill everything, stop before **Submit application** |
| `--limit <n>` | Cap how many jobs this run processes |
| `--gap <ms>` | Pause between jobs (default 1500) |

Already-applied ids are skipped automatically via `applications.json`.

### 4. Screening (legacy pipeline)

```bash
python3 job_scraper.py                 # collect postings into send-queue.json
python3 evaluate_leads_v2.py           # score against the profile
python3 run_hk_job_agent.py --no-send  # render letters without sending
```

### 5. Ledger

`apply.js` writes `applications.json`:

```json
{
  "applied": {
    "95783288": {
      "title": "System Analyst (AI Application)",
      "url": "https://hk.jobsdb.com/job/95783288/apply",
      "at": "2026-11-09T12:36:00.000Z",
      "dryRun": true,
      "steps": ["continue:first", "continue:questionnaire", "continue:profile"]
    }
  },
  "failed": {}
}
```

`failed` entries carry a `diagnose` block naming exactly what blocked the funnel.

---

## Screening rules

The filters used by the Python modules, roughly in order:

- **Title** must not contain `senior`, `principal`, `lead`, `manager`, `head`,
  `director`, `architect`, `project manager`.
- **Quick apply** must be available — external-apply postings are skipped.

  **External postings are never attempted.** When a posting's apply link leaves
  `hk.jobsdb.com`, the run stops before filling anything, records the state
  `external`, and tells the user why: every employer site has its own flow, so
  the tool cannot promise the form will go through. They are also excluded from
  later batch runs, so a rerun does not waste time on them.
- **Experience ceiling** (default 1 year, tolerated to 3) parsed out of the body.
- **Salary band** HK$25,000–35,000 when a figure is actually listed.
- **At least one skill overlap** with the profile.
- Rejects blacklisted keywords: `unpaid`, `commission only`, `internship`.

Matching is done on the **headline title only**. Screening the whole page body
produces false positives, because company blurbs frequently contain the word
"senior" for unrelated reasons.

---

## Configuration reference

`config.example.json` (Python path):

| Key | Purpose |
| --- | --- |
| `searchKeywords` | Queries fed to the scraper |
| `platformOrder` | `jobsdb`, `ctgoodjobs` |
| `maxPagesPerKeyword` | Crawl depth per query |
| `draftOnly` | Render letters but never send |
| `minSalaryHkd` / `maxSalaryHkd` | Salary band |
| `maxRequiredExperienceYears` | Experience ceiling |
| `minSkillOverlap` | Required skill matches |
| `disallowedTitleKeywords` | Title blocklist |
| `sendRatePerMinute` | SMTP throttle |

---

## Legal and ethical notes

This is a **personal-use automation tool**. Before you run it against a real
account:

- **JobsDB's terms of service** almost certainly prohibit automated submissions.
  Using this can get your account restricted or banned. That risk is yours.
- **Automated applications are lower quality** than hand-written ones. Mass
  submitting to roles you do not want wastes recruiters' time and reflects badly
  on you. Use `--dry-run` and review before submitting at volume.
- **Never fabricate** a candidate profile, CV claim, work-authorisation status, or
  salary expectation. The questionnaire answers above are asserted to employers
  as fact.
- Keep your browser profile and `candidate-profile.json` private. They contain
  personal data that is not in this repo for a reason.

The authors provide this software for educational purposes and accept no
liability for account bans, misrepresentation, or any other consequence of use.

---

## Layout

```
apply.js                    CDP apply CLI — the main entry point
lib/apply-flow.js           questionnaire answers + in-page funnel script
lib/cdp-client.js           minimal CDP client (ws only)
jobsdb_automator.js         legacy standalone CDP scraper/apply script
jobsdb_auto.js              legacy variant
jobsdb_resume.js            legacy resume-from-checkpoint variant
job_scraper.py              keyword-cycle scraper -> send-queue.json
evaluate_leads_v2.py        primary screening/scoring
evaluate_final.py           screening variant
evaluate_jobs.py            screening variant
evaluate_leads.py           screening variant
process_jobs.py             queue processing
process_all_jobs.py         batch queue processing
generate_batch_jobs.py      synthetic batch generator (testing)
generate_more_jobs.py       synthetic batch generator (testing)
tracking.py                 ledger helpers for sent/rejected
run_hk_job_agent.py         email pipeline: discover -> render -> send
profile.schema.json         JSON Schema for candidate-profile.json
sources.hk.yaml             search source definitions
templates/                  cover-letter template
```

All paths resolve from `JOB_AGENT_HOME`, defaulting to the directory containing
each script:

```bash
export JOB_AGENT_HOME=/path/to/your/state-dir
```

## License

MIT — see [LICENSE](LICENSE).

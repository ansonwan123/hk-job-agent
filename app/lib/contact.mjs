/**
 * Boss 直聘 contact executor.
 *
 * The action is a single click on `.btn-startchat`; Boss then creates the
 * conversation and sends its own fixed greeting ("您好，对您发布的大模型…很感兴趣…").
 * Custom text would be a second step in the chat UI, which is out of scope here.
 *
 * The chat page never answers Runtime.evaluate (its context is torn down on every
 * transition), so success is detected by watching /json/list for a /web/geek/chat
 * tab — no page evaluation after the click.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = process.env.JOBSDB_SHOTS || join(HERE, '..', 'data', 'shots');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function contactJob({ cdp, jobId, jobUrl }) {
  const before = new Set(((await cdp.probe()).tabs || []).map((t) => t.id));

  const clicked = await cdp.withTab(async (session) => {
    const hit = await cdp.navigate(
      session,
      jobUrl,
      async (s) => {
        const st = await s.evaluate(`(() => {
          const t = document.body ? document.body.innerText : '';
          return {
            url: location.href,
            hasChat: !!document.querySelector('.btn-startchat'),
            login: /登录\\/注册|扫码登录/.test(t.slice(0, 400)),
            challenge: /安全验证|拖动滑块|请完成验证/.test(t.slice(0, 400)),
          };
        })()`);
        if (st.challenge) return { challenge: true };
        if (st.hasChat) return { ready: true };
        if (st.login) return { login: true };
        return null;
      },
      { timeoutMs: 20000 }
    );

    if (!hit) return { state: 'error', error: 'job page showed neither chat button nor login' };
    if (hit.challenge) return { state: 'challenge' };
    if (hit.login) return { state: 'login-required' };

    const res = await session.evaluate(`(() => {
      const el = document.querySelector('.btn-startchat');
      if (!el) return { clicked: false };
      const text = (el.innerText || '').trim();
      // 已经有对话时按钮变成「继续沟通」——这时候点不会新建会话，也不算失败
      if (/继续沟通|已沟通/.test(text)) return { clicked: false, already: true, text };
      el.click();
      return { clicked: true, text };
    })()`);
    if (res.already) return { state: 'already-contacted', note: res.text };
    return res.clicked ? { state: 'clicked' } : { state: 'error', error: 'click failed' };
  });

  if (clicked.state !== 'clicked') return clicked;

  // Wait for the chat to show up: a new tab, the same tab navigating, or an
  // inline modal that explains why nothing happened (limit, verification, ...).
  const deadline = Date.now() + 20000;
  let lastModal = null;
  while (Date.now() < deadline) {
    await sleep(900);
    const tabs = (await cdp.probe()).tabs || [];
    const chat = tabs.find((t) => t.url.includes('/web/geek/chat'));
    if (chat) {
      let screenshot = null;
      try {
        mkdirSync(SHOTS, { recursive: true });
        screenshot = `${jobId}-chat-${Date.now()}.png`;
        await cdp.captureTarget(chat.id, join(SHOTS, screenshot), writeFileSync);
      } catch {
        screenshot = null;
      }
      return { state: 'contacted', path: '/web/geek/chat', chatUrl: chat.url, screenshot, isNewTab: !before.has(chat.id) };
    }
    if (tabs.some((t) => t.url.includes('/web/user'))) {
      return { state: 'login-required', path: '/web/user' };
    }

    // No chat tab: the conversation may still have started in place. Boss often
    // skips the chat tab and shows a "完善在线简历" dialog instead, while the
    // button flips from 立即沟通 to 继续沟通 - which means the greeting went out.
    const jobTab = tabs.find((t) => t.url.includes('zhipin.com') && !t.url.includes('/web/geek/chat'));
    if (jobTab) {
      try {
        const info = await cdp.evaluateTarget(
          jobTab.id,
          `(() => {
            const el = document.querySelector('.btn-startchat');
            const t = document.body ? document.body.innerText : '';
            return {
              url: location.href,
              btn: el ? (el.innerText || '').trim() : '',
              resume: /完善在线简历|上传简历|新增附件简历/.test(t),
              limit: (t.match(/(今日[^\\n]{0,16}上限|操作[^\\n]{0,8}频繁|请完成验证|安全验证|请先登录)/) || [])[0] || null,
            };
          })()`,
          6000
        );
        if (info && info.url && info.url.includes('/web/geek/chat')) {
          return { state: 'contacted', path: '/web/geek/chat', isNewTab: false };
        }
        if (info && /继续沟通|已沟通/.test(info.btn)) {
          return { state: 'contacted', path: 'in-page chat', needsResume: Boolean(info.resume) };
        }
        if (info && info.limit) lastModal = info.limit;
        // 「完善在线简历」是每个职位页都有的常驻提示，不是失败信号，不能据此判失败
      } catch {
        /* the page may be tearing down */
      }
    }
  }
  return lastModal
    ? { state: 'blocked', error: `clicked, but Boss showed: ${lastModal}` }
    : { state: 'unknown', error: 'no chat tab appeared and the button did not change' };
}

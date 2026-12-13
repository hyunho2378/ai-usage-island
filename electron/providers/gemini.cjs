// Gemini: gemini.google.com/usage 화면이 쓰는 요청으로 5시간, 주간 한도를 읽는다.
// 요청 형식은 오픈소스 CodexBar 의 gemini-web 플러그인(MIT)을 참고했다.
const { HttpError, fetchText, parseJson, clampPct } = require('./common.cjs');

const BASE = 'https://gemini.google.com';
// 구글이 Gemini 웹을 새로 배포할 때마다 조회 서명이 바뀐다. 아래 값은 마지막으로 확인한 값이고,
// 평소에는 사용량 화면이 쓰는 스크립트에서 현재 서명을 직접 읽어 온다.
const FALLBACK_SIGNATURE = '2/5lDNmBrHIZkSoin7wYb4bP/STTnKMgWgTsrorauoKeg=';
const VARIABLES = JSON.stringify({
  g1Request: { entrypoints: ['GEMINI_USAGE_SETTINGS_UPGRADE_BANNER'] },
  workspaceRequest: { recommendationsForSurfaceRequests: [] },
});
const TIER = { TIER1: 'Pro', TIER2: 'Ultra' };

let cachedSignature = '';

function urlFor(signature) {
  return (
    `${BASE}/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery` +
    `?query_signature=${encodeURIComponent(signature)}&variables=${encodeURIComponent(VARIABLES)}`
  );
}

// 사용량 화면 페이지에서 스크립트 주소를 찾고, 그 스크립트 안의 UsagePageQuery 서명을 읽는다.
async function discoverSignature(ctx) {
  const page = await fetchText(ctx, `${BASE}/usage`, { headers: { accept: 'text/html' } });
  const asset = /https:\/\/www\.gstatic\.com\/[^"'\s\\]*UsagePageSurface[^"'\s\\]*\.js/.exec(page.text);
  if (!asset) return '';
  const js = await fetchText(ctx, asset[0], { headers: { accept: '*/*' } });
  const m = /id:`(2\/[A-Za-z0-9+/_=-]+)`[\s\S]{0,300}?name:`UsagePageQuery`/.exec(js.text);
  return m ? m[1] : '';
}

// 응답 안 어디에 있든 사용률이 들어 있는 getUsageInfo 를 찾는다. 구글이 중간 이름(별칭)을 바꿔도 읽힌다.
function findUsageInfo(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return null;
  const info = node.getUsageInfo;
  if (info && Array.isArray(info.pools) && info.pools.some((p) => p && typeof p.percentageUsed === 'number')) return info;
  for (const key of Object.keys(node)) {
    const found = findUsageInfo(node[key], depth + 1);
    if (found) return found;
  }
  return null;
}

async function request(ctx, signature) {
  const r = await fetchText(ctx, urlFor(signature), { headers: { accept: 'application/json', referer: `${BASE}/usage` } });
  if (r.status === 401 || r.status === 403 || /^\s*</.test(r.text)) throw new HttpError(r.status || 401, 'auth');
  if (r.status >= 400) throw new HttpError(r.status, 'server');
  const results = parseJson(r.text);
  const list = Array.isArray(results) ? results : [results];
  const data = list.map((x) => x && x.data).find((d) => d && Object.prototype.hasOwnProperty.call(d, 'viewer'));
  // data 가 비어 있고 errors 만 있으면 서명이 낡은 것이다.
  if (!data) throw new HttpError(200, 'stale');
  if (!data.viewer) throw new HttpError(200, 'auth');
  const info = findUsageInfo(data.viewer);
  if (!info) throw new HttpError(200, 'empty');
  return info;
}

async function usageInfo(ctx) {
  const tried = new Set();
  const attempt = async (signature) => {
    if (!signature || tried.has(signature)) return null;
    tried.add(signature);
    try {
      const info = await request(ctx, signature);
      cachedSignature = signature;
      return info;
    } catch (e) {
      if (e && e.kind === 'stale') return null;
      throw e;
    }
  };
  let info = await attempt(cachedSignature);
  if (!info) {
    let fresh = '';
    try {
      fresh = await discoverSignature(ctx);
    } catch {
      // 못 찾으면 마지막으로 확인한 값으로 시도한다
    }
    info = (await attempt(fresh)) || (await attempt(FALLBACK_SIGNATURE));
  }
  if (!info) throw new HttpError(200, 'parse');
  return info;
}

function pool(info, type, label, kind) {
  const p = info.pools.find((x) => x && x.poolType === type);
  if (!p || typeof p.percentageUsed !== 'number') return null;
  return { label, kind, pct: clampPct(p.percentageUsed * 100), resetsAt: (p.gxu && p.gxu.windowRefreshesAt) || null };
}

// 계정 이메일: 구글 계정 목록 주소에서 첫 번째 계정을 읽고, 안 되면 로그인 창 화면에서 찾는다.
async function identify(ctx) {
  await usageInfo(ctx);
  let email = '';
  try {
    const r = await fetchText(ctx, 'https://accounts.google.com/ListAccounts?json=standard&source=ChromiumBrowser', {
      headers: { accept: 'application/json' },
    });
    const m = r.text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    if (m) email = m[0];
  } catch {
    // 아래 방법으로 다시 찾는다
  }
  if (!email && ctx.loginWindow && !ctx.loginWindow.isDestroyed()) {
    try {
      const html = await ctx.loginWindow.webContents.executeJavaScript('document.body ? document.body.innerHTML : ""');
      const m = html.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
      if (m) email = m[0];
    } catch {
      // 이메일을 못 읽어도 계정은 추가한다
    }
  }
  return { email };
}

async function fetchUsage(ctx) {
  const info = await usageInfo(ctx);
  const usage = {
    primary: pool(info, 'GXU_FIVE_HOURLY', '5시간', 'session'),
    secondary: pool(info, 'GXU_WEEKLY', '주간', 'week'),
  };
  if (!usage.primary && !usage.secondary) throw new HttpError(200, 'empty');
  return { plan: TIER[info.subscriptionTier] || '', usage };
}

module.exports = {
  id: 'gemini',
  name: 'Gemini',
  loginUrl: `https://accounts.google.com/ServiceLogin?continue=${encodeURIComponent(`${BASE}/usage`)}`,
  isSignedIn: async (ctx) => {
    const cookies = await ctx.ses.cookies.get({ domain: 'google.com' });
    return cookies.some((c) => c.name === 'SID' || c.name === '__Secure-1PSID');
  },
  identify,
  fetchUsage,
  noAccessHint: '이 Google 계정에는 Gemini 사용 한도 정보가 없어요.',
};

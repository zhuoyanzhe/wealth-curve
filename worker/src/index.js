/**
 * 财富增长曲线 · 后端 Worker
 *
 * 提供三个接口：
 *   POST /visit        访问计数 +1，返回 { total }
 *   POST /share         存一份 { state, days }，返回 { id }
 *   GET  /share/:id      按 id 取回之前存的数据
 *
 * 不涉及任何账号体系、不存储个人身份信息；所有数据只是用户自己在
 * 前端填写的资产/收支数字快照，分享记录会在 SHARE_TTL_SECONDS 后自动过期。
 *
 * 部署相关的账号信息（account_id、KV namespace id 等）不放在这个文件里，
 * 它们只存在于 wrangler.toml（已被 .gitignore 排除）和 Cloudflare 后台。
 */

// 只允许这些来源跨域调用接口；其余来源的浏览器请求会被挡在 CORS 这一层。
// 本地开发时可以把你本机预览用的地址加进来，比如 "http://localhost:8788"。
const ALLOWED_ORIGINS = [
  "https://wealth.zhuoyanzhe.com",
];

const SHARE_TTL_SECONDS = 60 * 60 * 24 * 90; // 分享记录保留 90 天
const SHARE_MAX_BYTES = 20 * 1024;           // 单条分享数据的大小上限，防止滥用
const RATE_LIMIT_WINDOW_SECONDS = 60;
const RATE_LIMIT_MAX_REQUESTS = 30;          // 每个 IP 每分钟最多 30 次写请求

function corsHeaders(origin) {
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Vary"] = "Origin";
  }
  return headers;
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign(
      { "content-type": "application/json; charset=utf-8" },
      corsHeaders(origin)
    ),
  });
}

function randomId() {
  // 8 位短 id，足够这种量级的工具使用，碰撞概率可忽略。
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 10);
}

async function checkRateLimit(env, request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const bucket = Math.floor(Date.now() / 1000 / RATE_LIMIT_WINDOW_SECONDS);
  const key = `rl_${ip}_${bucket}`;
  const current = parseInt((await env.WEALTH_KV.get(key)) || "0", 10);
  if (current >= RATE_LIMIT_MAX_REQUESTS) return false;
  await env.WEALTH_KV.put(key, String(current + 1), {
    expirationTtl: RATE_LIMIT_WINDOW_SECONDS + 5,
  });
  return true;
}

const VISIT_COUNT_KEY = "visit_count";
const VISIT_COUNT_DEFAULT = 128734; // 计数器第一次使用时的起始基数
const VISIT_DEDUPE_TTL_SECONDS = 60 * 60 * 24; // 同一个 IP 一天内只计一次

// 读取当前计数。注意：不能写成 `parseInt(raw) || DEFAULT`，因为 0 在 JS 里是假值，
// 这样写会导致你在 KV 里手动把值改成 "0" 之后，又被这行代码当成"没有值"强制
// 改回默认值 —— 之前的版本就是这个 bug，清零不生效、清零后刷新又跳回大数字。
// 正确做法是用 `=== null` 判断 key 是否真的不存在。
async function readVisitCount(env) {
  const raw = await env.WEALTH_KV.get(VISIT_COUNT_KEY);
  if (raw === null) return VISIT_COUNT_DEFAULT;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : 0;
}

async function handleVisit(request, env, origin) {
  if (!(await checkRateLimit(env, request))) {
    return json({ error: "rate_limited" }, 429, origin);
  }

  // 按「IP + 自然日」去重：同一个人在同一天里刷新多少次页面，都只算一次访问。
  // 这不是强身份识别（同一 IP 下的多个人会被合并计一次，换了 IP 也会被重新计入），
  // 但作为一个不想要账号体系、不采集个人信息的“访问人数”展示已经足够合理，
  // 也避免了最初那种“刷新一次 +1”的问题。
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const dayBucket = new Date().toISOString().slice(0, 10); // 按 UTC 日期分桶，如 2026-12-15
  const dedupeKey = `visited_${ip}_${dayBucket}`;

  const alreadyCountedToday = await env.WEALTH_KV.get(dedupeKey);
  let total = await readVisitCount(env);

  if (!alreadyCountedToday) {
    total += 1;
    await env.WEALTH_KV.put(VISIT_COUNT_KEY, String(total));
    await env.WEALTH_KV.put(dedupeKey, "1", { expirationTtl: VISIT_DEDUPE_TTL_SECONDS });
  }

  return json({ total }, 200, origin);
}

async function handleCreateShare(request, env, origin) {
  if (!(await checkRateLimit(env, request))) {
    return json({ error: "rate_limited" }, 429, origin);
  }
  let body;
  try {
    body = await request.text();
  } catch (e) {
    return json({ error: "bad_request" }, 400, origin);
  }
  if (!body || body.length > SHARE_MAX_BYTES) {
    return json({ error: "payload_too_large" }, 413, origin);
  }
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch (e) {
    return json({ error: "invalid_json" }, 400, origin);
  }
  if (!parsed || typeof parsed !== "object" || !parsed.state) {
    return json({ error: "invalid_payload" }, 400, origin);
  }

  const id = randomId();
  await env.WEALTH_KV.put(`share_${id}`, JSON.stringify({
    state: parsed.state,
    days: parsed.days || 7305,
  }), { expirationTtl: SHARE_TTL_SECONDS });

  return json({ id }, 200, origin);
}

async function handleGetShare(id, env, origin) {
  const raw = await env.WEALTH_KV.get(`share_${id}`);
  if (!raw) return json({ error: "not_found" }, 404, origin);
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return json({ error: "corrupt_data" }, 500, origin);
  }
  return json(data, 200, origin);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (url.pathname === "/visit" && request.method === "POST") {
      return handleVisit(request, env, origin);
    }

    if (url.pathname === "/share" && request.method === "POST") {
      return handleCreateShare(request, env, origin);
    }

    if (url.pathname.startsWith("/share/") && request.method === "GET") {
      const id = url.pathname.slice("/share/".length);
      if (!/^[a-f0-9]{4,32}$/i.test(id)) return json({ error: "bad_id" }, 400, origin);
      return handleGetShare(id, env, origin);
    }

    return json({ error: "not_found" }, 404, origin);
  },
};
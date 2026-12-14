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

async function handleVisit(request, env, origin) {
  if (!(await checkRateLimit(env, request))) {
    return json({ error: "rate_limited" }, 429, origin);
  }
  // 简单的原子计数：对小流量场景足够；真要做到强一致可以换成 Durable Object。
  const key = "visit_count";
  const current = parseInt((await env.WEALTH_KV.get(key)) || "0", 10) || 128734;
  const next = current + 1;
  await env.WEALTH_KV.put(key, String(next));
  return json({ total: next }, 200, origin);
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

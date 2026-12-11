/**
 * ============================================================================
 * Supabase Lifecycle Worker — 狐狸版 (Fox Edition)
 * ============================================================================
 *
 * 用途
 *   通过 Cloudflare Workers Cron Triggers，按「若干天一轮 × 多个波次」的
 *   编排向 Supabase 项目发送保活请求。相比绵羊版，它把调度策略完全交给
 *   使用者的 JSON 配置：几轮一次、几波、每波并发几个、间隔多久、
 *   打哪个接口、要不要随机时刻、要不要随机出口标识，全部可定义。
 *
 * 与绵羊版的区别
 *   绵羊版：固定每天 2 次，无状态，2 个必填变量，可能救不回来。
 *   狐狸版：任意轮次与波次编排，配置正确可以稳定维持活动；
 *           配置错误则要么完全不生效，要么因为请求形态异常被对方风控。
 *
 * 无状态设计
 *   本 Worker 不依赖 KV / Durable Object / D1。
 *   每一轮的起始时刻由「轮次索引 + 种子」确定性推导，每个波次的绝对时刻
 *   再对齐到 60 秒网格。Cron 每分钟触发一次，只有当「当前分钟」恰好等于
 *   某个波次的对齐时刻时才执行，因此不存在重复执行，也不需要在任何地方
 *   记录「这一波跑过没有」。代价是：Cron 若延迟跨过该分钟，这一波会被跳过，
 *   下一轮继续，不会补跑（补跑需要持久化状态，与零依赖目标冲突）。
 *
 * 运行时
 *   Cloudflare Workers，ES Module 格式，纯 JavaScript，无 npm 依赖。
 *   Cron 间隔固定为每分钟一次。
 *
 * 许可
 *   MIT。免责声明见文末与工程内 README.md / DISCLAIMER.md。
 * ============================================================================
 */

const META = Object.freeze({
  edition: 'fox',
  editionLabel: '狐狸版',
  editionTagline: '多波次编排 · 配置驱动',
  version: '1.0.0',
  build: '2026-12-11',
  productName: 'Supabase Lifecycle Worker',
});

/* -------------------------------------------------------------------------- */
/* 常量                                                                        */
/* -------------------------------------------------------------------------- */

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Cron 粒度：每分钟一次。波次时刻会对齐到这个网格。 */
const TICK_SECONDS = 60;
const TICK_MS = TICK_SECONDS * 1000;

/** 轮次计的起点。固定常量，保证不同部署之间轮次编号一致。 */
const EPOCH_ZERO_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

const CONFIG_VERSION = 1;
const MAX_CYCLE_DAYS = 30;
const MIN_CYCLE_DAYS = 1;
const MAX_CYCLE_JITTER_MINUTES = 1440;
const MAX_WAVES = 32;
const MAX_REQUESTS_PER_WAVE = 16;
const MAX_TOTAL_REQUESTS_PER_CYCLE = 64;
const MAX_CONCURRENCY = 8;
const MAX_WAVE_GAP_MS = 60000;
const MAX_WAVE_JITTER_SECONDS = 45;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 25000;

/** 单次 Cron 执行的墙钟预算，超出后放弃剩余请求，避免拖爆执行窗口。 */
const EXECUTION_BUDGET_MS = 24000;

const DEFAULT_SEED = 'supabase-lifecycle-worker';
const DEFAULT_TIMEOUT_MS = 10000;

const ALLOWED_METHODS = Object.freeze(['GET', 'HEAD', 'POST', 'OPTIONS']);

/**
 * 默认 User-Agent 池。随机化时从中取一条，模拟常见浏览器。
 * 使用者可通过 config.userAgentPool 覆盖。
 */
const DEFAULT_USER_AGENT_POOL = Object.freeze([
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
]);

/* -------------------------------------------------------------------------- */
/* 基础工具                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * FNV-1a 32 位哈希。
 * @param {string} input
 * @returns {number}
 */
function fnv1a(input) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * mulberry32 伪随机数发生器。
 * @param {string} seedText
 * @returns {() => number}
 */
function createPrng(seedText) {
  let state = fnv1a(seedText) || 0x9e3779b9;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 读取环境变量。
 * @param {Record<string, unknown>} env
 * @param {string} key
 * @param {string} fallback
 * @returns {string}
 */
function readEnv(env, key, fallback) {
  const source = env && typeof env === 'object' ? env[key] : undefined;
  if (typeof source !== 'string') {
    return typeof fallback === 'string' ? fallback : '';
  }
  const trimmed = source.trim();
  return trimmed.length > 0 ? trimmed : typeof fallback === 'string' ? fallback : '';
}

/**
 * 读取布尔环境变量。
 * @param {Record<string, unknown>} env
 * @param {string} key
 * @param {boolean} fallback
 * @returns {boolean}
 */
function readBoolEnv(env, key, fallback) {
  const raw = readEnv(env, key, '');
  if (raw === '') {
    return fallback;
  }
  const normalized = raw.toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false;
  }
  return fallback;
}

/**
 * 读取整数环境变量并夹取。
 * @param {Record<string, unknown>} env
 * @param {string} key
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function readIntEnv(env, key, fallback, min, max) {
  const raw = readEnv(env, key, '');
  if (raw === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, parsed));
}

/**
 * 两位补零。
 * @param {number} value
 * @returns {string}
 */
function pad2(value) {
  return String(value).padStart(2, '0');
}

/**
 * 格式化本地时钟。
 * @param {number} epochMs
 * @param {number} offsetMinutes
 * @returns {string}
 */
function formatClock(epochMs, offsetMinutes) {
  const shifted = new Date(epochMs + offsetMinutes * MINUTE_MS);
  return `${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}:${pad2(
    shifted.getUTCSeconds(),
  )}`;
}

/**
 * 格式化本地日期。
 * @param {number} epochMs
 * @param {number} offsetMinutes
 * @returns {string}
 */
function formatDate(epochMs, offsetMinutes) {
  const shifted = new Date(epochMs + offsetMinutes * MINUTE_MS);
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(
    shifted.getUTCDate(),
  )}`;
}

/**
 * 格式化时长。
 * @param {number} totalSeconds
 * @returns {string}
 */
function formatDuration(totalSeconds) {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) {
    return '0 秒';
  }
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = Math.floor(totalSeconds % 60);
  const parts = [];
  if (days > 0) {
    parts.push(`${days} 天`);
  }
  if (hours > 0) {
    parts.push(`${hours} 小时`);
  }
  if (minutes > 0) {
    parts.push(`${minutes} 分`);
  }
  if (parts.length === 0) {
    parts.push(`${seconds} 秒`);
  }
  return parts.join(' ');
}

/**
 * 结构化日志。
 * @param {string} level
 * @param {string} event
 * @param {Record<string, unknown>} fields
 */
function logEvent(level, event, fields) {
  const payload = Object.assign(
    {
      ts: new Date().toISOString(),
      level,
      event,
      edition: META.edition,
      version: META.version,
    },
    fields || {},
  );
  const line = JSON.stringify(payload);
  if (level === 'error') {
    console.error(line);
    return;
  }
  if (level === 'warn') {
    console.warn(line);
    return;
  }
  console.log(line);
}

/**
 * 常量时间字符串比较。
 * @param {string} left
 * @param {string} right
 * @returns {boolean}
 */
function safeEqual(left, right) {
  const a = typeof left === 'string' ? left : '';
  const b = typeof right === 'string' ? right : '';
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let index = 0; index < length; index += 1) {
    diff |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
  }
  return diff === 0;
}

/**
 * 密钥脱敏。
 * @param {string} secret
 * @returns {string}
 */
function maskSecret(secret) {
  if (!secret) {
    return '未设置';
  }
  if (secret.length <= 8) {
    return `${secret.slice(0, 2)}***（长度 ${secret.length}）`;
  }
  return `${secret.slice(0, 4)}${'*'.repeat(Math.min(12, secret.length - 4))}（长度 ${secret.length}）`;
}

/**
 * HTML 转义。
 * @param {unknown} value
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 休眠。
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise(function resolver(resolve) {
    setTimeout(resolve, ms);
  });
}

/* -------------------------------------------------------------------------- */
/* 随机化工具                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * 生成一个公网可路由的 IPv4 地址，跳过全部保留段。
 * 注意：这只是「请求头层面的标识」，它不会改变 Cloudflare 的真实出口 IP。
 * @param {() => number} random
 * @returns {string} 失败时返回空串
 */
function randomPublicIpv4(random) {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const a = 1 + Math.floor(random() * 223);
    const b = Math.floor(random() * 256);
    const c = Math.floor(random() * 256);
    const d = 1 + Math.floor(random() * 254);

    if (a === 10) {
      continue;
    }
    if (a === 127) {
      continue;
    }
    if (a === 0) {
      continue;
    }
    if (a === 100 && b >= 64 && b <= 127) {
      continue;
    }
    if (a === 169 && b === 254) {
      continue;
    }
    if (a === 172 && b >= 16 && b <= 31) {
      continue;
    }
    if (a === 192 && b === 168) {
      continue;
    }
    if (a === 192 && b === 0 && c === 0) {
      continue;
    }
    if (a === 192 && b === 0 && c === 2) {
      continue;
    }
    if (a === 198 && (b === 18 || b === 19)) {
      continue;
    }
    if (a === 198 && b === 51 && c === 100) {
      continue;
    }
    if (a === 203 && b === 0 && c === 113) {
      continue;
    }
    if (a === 255) {
      continue;
    }
    if (a >= 240) {
      continue;
    }

    return `${a}.${b}.${c}.${d}`;
  }
  return '';
}

/**
 * 从 UA 池中随机取一条。
 * @param {string[]} pool
 * @param {() => number} random
 * @returns {string}
 */
function pickUserAgent(pool, random) {
  if (!Array.isArray(pool) || pool.length === 0) {
    return DEFAULT_USER_AGENT_POOL[0];
  }
  const index = Math.floor(random() * pool.length) % pool.length;
  return pool[index];
}

/* -------------------------------------------------------------------------- */
/* 配置解析                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 判断出站主机是否被允许。
 * @param {string} hostname
 * @param {boolean} allowCustomHost
 * @returns {boolean}
 */
function isAllowedTargetHost(hostname, allowCustomHost) {
  const host = String(hostname || '').toLowerCase();
  if (host.length === 0) {
    return false;
  }
  if (host === 'supabase.co' || host.endsWith('.supabase.co')) {
    return true;
  }
  if (
    allowCustomHost &&
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)
  ) {
    return true;
  }
  return false;
}

/**
 * 归一化 Supabase 项目 URL。
 * @param {string} raw
 * @returns {{ ok: boolean, baseUrl: string, host: string, error: string, autoPrefixed: boolean }}
 */
function normalizeProjectUrl(raw) {
  const value = String(raw || '').trim();
  if (value === '') {
    return { ok: false, baseUrl: '', host: '', error: '未设置 SUPABASE_URL', autoPrefixed: false };
  }
  let candidate = value;
  let autoPrefixed = false;
  const declaredScheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(candidate);
  if (declaredScheme) {
    const scheme = declaredScheme[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      return {
        ok: false,
        baseUrl: '',
        host: '',
        error: `SUPABASE_URL 的协议必须是 https，收到 ${scheme}`,
        autoPrefixed: false,
      };
    }
  }
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate}`;
    autoPrefixed = true;
  }
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch (error) {
    return {
      ok: false,
      baseUrl: '',
      host: '',
      error: 'SUPABASE_URL 不是合法的 URL',
      autoPrefixed,
    };
  }
  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      baseUrl: '',
      host: '',
      error: 'SUPABASE_URL 必须使用 https 协议',
      autoPrefixed,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      baseUrl: '',
      host: '',
      error: 'SUPABASE_URL 不允许包含用户名或密码',
      autoPrefixed,
    };
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return {
    ok: true,
    baseUrl: `${parsed.protocol}//${parsed.host}${normalizedPath}`,
    host: parsed.hostname,
    error: '',
    autoPrefixed,
  };
}

/**
 * 校验单条请求定义。
 * @param {unknown} raw
 * @param {{ errors: string[], warnings: string[] }} sink
 * @param {string} waveId
 * @param {number} index
 * @returns {null | {
 *   name: string,
 *   method: string,
 *   path: string,
 *   body: string | null,
 *   headers: Record<string, string>,
 *   timeoutMs: number,
 * }}
 */
function parseRequestDefinition(raw, sink, waveId, index) {
  const label = `${waveId}.requests[${index}]`;

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    sink.errors.push(`${label} 必须是对象`);
    return null;
  }

  const name = typeof raw.name === 'string' && raw.name.trim() !== ''
    ? raw.name.trim()
    : `request-${index + 1}`;

  const methodRaw = typeof raw.method === 'string' ? raw.method.trim().toUpperCase() : 'GET';
  if (!ALLOWED_METHODS.includes(methodRaw)) {
    sink.errors.push(
      `${label} 的 method 只允许 ${ALLOWED_METHODS.join(' / ')}，收到 ${methodRaw}`,
    );
    return null;
  }

  if (typeof raw.path !== 'string' || raw.path.trim() === '') {
    sink.errors.push(`${label} 缺少 path`);
    return null;
  }
  const path = raw.path.trim();
  if (!path.startsWith('/')) {
    sink.errors.push(`${label} 的 path 必须以 / 开头`);
    return null;
  }
  if (path.startsWith('//')) {
    sink.errors.push(`${label} 的 path 不允许以 // 开头`);
    return null;
  }
  if (path.includes('://')) {
    sink.errors.push(`${label} 的 path 不允许包含完整 URL`);
    return null;
  }

  let body = null;
  if (raw.body !== undefined && raw.body !== null) {
    if (methodRaw !== 'POST') {
      sink.warnings.push(`${label} 在 ${methodRaw} 方法下携带了 body，将被忽略`);
    } else if (typeof raw.body === 'string') {
      body = raw.body;
    } else if (typeof raw.body === 'object') {
      try {
        body = JSON.stringify(raw.body);
      } catch (error) {
        sink.errors.push(`${label} 的 body 无法序列化为 JSON`);
        return null;
      }
    } else {
      sink.errors.push(`${label} 的 body 只能是对象或字符串`);
      return null;
    }
  }

  const headers = {};
  if (raw.headers !== undefined && raw.headers !== null) {
    if (typeof raw.headers !== 'object' || Array.isArray(raw.headers)) {
      sink.errors.push(`${label} 的 headers 必须是对象`);
      return null;
    }
    const keys = Object.keys(raw.headers);
    for (let keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
      const key = keys[keyIndex];
      const value = raw.headers[key];
      if (typeof value !== 'string') {
        sink.errors.push(`${label}.headers.${key} 的值必须是字符串`);
        return null;
      }
      const lowered = key.toLowerCase();
      if (lowered === 'host' || lowered === 'content-length' || lowered === 'connection') {
        sink.warnings.push(`${label}.headers.${key} 属于被运行时接管的头部，将被忽略`);
        continue;
      }
      if (lowered === 'apikey' || lowered === 'authorization') {
        sink.warnings.push(
          `${label}.headers.${key} 会覆盖环境变量中的密钥，请确认这是有意为之`,
        );
      }
      headers[key] = value;
    }
  }

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (raw.timeoutMs !== undefined) {
    const parsedTimeout = Number(raw.timeoutMs);
    if (!Number.isFinite(parsedTimeout)) {
      sink.errors.push(`${label}.timeoutMs 必须是数字`);
      return null;
    }
    timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(parsedTimeout)));
    if (timeoutMs !== parsedTimeout) {
      sink.warnings.push(`${label}.timeoutMs 已夹取到 ${timeoutMs}ms`);
    }
  }

  return { name, method: methodRaw, path, body, headers, timeoutMs };
}

/**
 * 校验单个波次。
 * @param {unknown} raw
 * @param {{ errors: string[], warnings: string[] }} sink
 * @param {number} index
 * @param {number} cycleSeconds
 * @returns {null | {
 *   id: string,
 *   offsetSeconds: number,
 *   concurrency: number,
 *   gapMs: number,
 *   jitterSeconds: number,
 *   requests: Array<ReturnType<typeof parseRequestDefinition>>,
 * }}
 */
function parseWaveDefinition(raw, sink, index, cycleSeconds) {
  const label = `waves[${index}]`;

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    sink.errors.push(`${label} 必须是对象`);
    return null;
  }

  const id = typeof raw.id === 'string' && raw.id.trim() !== ''
    ? raw.id.trim().slice(0, 48)
    : `wave-${index + 1}`;

  let offsetSeconds = 0;
  if (raw.offsetSeconds !== undefined) {
    const parsedOffset = Number(raw.offsetSeconds);
    if (!Number.isFinite(parsedOffset)) {
      sink.errors.push(`${label}.offsetSeconds 必须是数字`);
      return null;
    }
    if (parsedOffset < 0) {
      sink.errors.push(`${label}.offsetSeconds 不允许为负`);
      return null;
    }
    if (parsedOffset >= cycleSeconds) {
      sink.errors.push(
        `${label}.offsetSeconds=${parsedOffset} 超出单轮长度 ${cycleSeconds} 秒`,
      );
      return null;
    }
    const aligned = Math.round(parsedOffset / TICK_SECONDS) * TICK_SECONDS;
    if (aligned !== parsedOffset) {
      sink.warnings.push(
        `${label}.offsetSeconds=${parsedOffset} 不是 ${TICK_SECONDS} 的倍数，已对齐到 ${aligned}`,
      );
    }
    offsetSeconds = aligned;
  }

  let concurrency = 1;
  if (raw.concurrency !== undefined) {
    const parsedConcurrency = Number(raw.concurrency);
    if (!Number.isFinite(parsedConcurrency)) {
      sink.errors.push(`${label}.concurrency 必须是数字`);
      return null;
    }
    concurrency = Math.min(MAX_CONCURRENCY, Math.max(1, Math.round(parsedConcurrency)));
    if (concurrency !== parsedConcurrency) {
      sink.warnings.push(`${label}.concurrency 已夹取到 ${concurrency}`);
    }
  }

  let gapMs = 0;
  if (raw.gapMs !== undefined) {
    const parsedGap = Number(raw.gapMs);
    if (!Number.isFinite(parsedGap)) {
      sink.errors.push(`${label}.gapMs 必须是数字`);
      return null;
    }
    gapMs = Math.min(MAX_WAVE_GAP_MS, Math.max(0, Math.round(parsedGap)));
    if (gapMs !== parsedGap) {
      sink.warnings.push(`${label}.gapMs 已夹取到 ${gapMs}`);
    }
  }

  let jitterSeconds = 0;
  if (raw.jitterSeconds !== undefined) {
    const parsedJitter = Number(raw.jitterSeconds);
    if (!Number.isFinite(parsedJitter)) {
      sink.errors.push(`${label}.jitterSeconds 必须是数字`);
      return null;
    }
    jitterSeconds = Math.min(
      MAX_WAVE_JITTER_SECONDS,
      Math.max(0, Math.round(parsedJitter)),
    );
    if (jitterSeconds !== parsedJitter) {
      sink.warnings.push(`${label}.jitterSeconds 已夹取到 ${jitterSeconds}`);
    }
  }

  if (!Array.isArray(raw.requests) || raw.requests.length === 0) {
    sink.errors.push(`${label}.requests 必须是非空数组`);
    return null;
  }
  if (raw.requests.length > MAX_REQUESTS_PER_WAVE) {
    sink.errors.push(
      `${label}.requests 数量 ${raw.requests.length} 超过上限 ${MAX_REQUESTS_PER_WAVE}`,
    );
    return null;
  }

  const requests = [];
  for (let requestIndex = 0; requestIndex < raw.requests.length; requestIndex += 1) {
    const parsed = parseRequestDefinition(raw.requests[requestIndex], sink, id, requestIndex);
    if (!parsed) {
      return null;
    }
    requests.push(parsed);
  }

  return { id, offsetSeconds, concurrency, gapMs, jitterSeconds, requests };
}

/**
 * 解析并严格校验 FOX_CONFIG。
 * 任何一处不合法都会让 config 变为 null，Worker 进入「不执行」状态，官网展示原因。
 * 这是刻意的：配置错误的狐狸版要么无效，要么被对端判为异常，静默运行更危险。
 * @param {string} rawText
 * @param {{ seed: string, userAgentPool: string[], allowCustomHost: boolean }} options
 * @returns {{
 *   config: null | {
 *     cycleDays: number,
 *     cycleSeconds: number,
 *     cycleJitterMinutes: number,
 *     randomizeIp: boolean,
 *     randomizeUserAgent: boolean,
 *     seed: string,
 *     userAgentPool: string[],
 *     waves: Array<ReturnType<typeof parseWaveDefinition>>,
 *     totalRequests: number,
 *     maxOffsetSeconds: number,
 *   },
 *   errors: string[],
 *   warnings: string[],
 * }}
 */
function parseFoxConfig(rawText, options) {
  const errors = [];
  const warnings = [];
  const sink = { errors, warnings };

  if (typeof rawText !== 'string' || rawText.trim() === '') {
    errors.push('未设置 FOX_CONFIG。狐狸版必须提供 JSON 配置才能工作');
    return { config: null, errors, warnings };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    errors.push(`FOX_CONFIG 不是合法 JSON：${String(error && error.message ? error.message : error)}`);
    return { config: null, errors, warnings };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    errors.push('FOX_CONFIG 顶层必须是对象');
    return { config: null, errors, warnings };
  }

  if (Number(parsed.version) !== CONFIG_VERSION) {
    errors.push(`version 必须为 ${CONFIG_VERSION}`);
  }

  const cycleDays = Number(parsed.cycleDays);
  if (!Number.isFinite(cycleDays) || !Number.isInteger(cycleDays)) {
    errors.push('cycleDays 必须是整数');
  } else if (cycleDays < MIN_CYCLE_DAYS || cycleDays > MAX_CYCLE_DAYS) {
    errors.push(`cycleDays 必须在 ${MIN_CYCLE_DAYS}..${MAX_CYCLE_DAYS} 之间`);
  }

  let cycleJitterMinutes = 0;
  if (parsed.cycleJitterMinutes !== undefined) {
    const parsedJitter = Number(parsed.cycleJitterMinutes);
    if (!Number.isFinite(parsedJitter) || parsedJitter < 0) {
      errors.push('cycleJitterMinutes 必须是非负数字');
    } else {
      cycleJitterMinutes = Math.min(MAX_CYCLE_JITTER_MINUTES, Math.round(parsedJitter));
      if (cycleJitterMinutes !== parsedJitter) {
        warnings.push(`cycleJitterMinutes 已夹取到 ${cycleJitterMinutes}`);
      }
    }
  }

  const randomizeIp = parsed.randomizeIp === true;
  const randomizeUserAgent = parsed.randomizeUserAgent !== false;

  if (randomizeIp) {
    warnings.push(
      'randomizeIp 已开启：会在请求头写入随机的 X-Forwarded-For / X-Real-IP。这不会改变 Cloudflare 的真实出口 IP，且可能被对端风控识别为伪造来源',
    );
  }

  if (errors.length > 0) {
    return { config: null, errors, warnings };
  }

  const cycleSeconds = cycleDays * 86400;

  if (!Array.isArray(parsed.waves) || parsed.waves.length === 0) {
    errors.push('waves 必须是非空数组');
    return { config: null, errors, warnings };
  }
  if (parsed.waves.length > MAX_WAVES) {
    errors.push(`waves 数量 ${parsed.waves.length} 超过上限 ${MAX_WAVES}`);
    return { config: null, errors, warnings };
  }

  const waves = [];
  for (let index = 0; index < parsed.waves.length; index += 1) {
    const wave = parseWaveDefinition(parsed.waves[index], sink, index, cycleSeconds);
    if (!wave) {
      return { config: null, errors, warnings };
    }
    waves.push(wave);
  }

  let totalRequests = 0;
  for (let index = 0; index < waves.length; index += 1) {
    totalRequests += waves[index].requests.length;
  }
  if (totalRequests > MAX_TOTAL_REQUESTS_PER_CYCLE) {
    errors.push(
      `单轮总请求数 ${totalRequests} 超过上限 ${MAX_TOTAL_REQUESTS_PER_CYCLE}，请减少波次或每波请求数`,
    );
    return { config: null, errors, warnings };
  }

  const offsetSet = new Map();
  for (let index = 0; index < waves.length; index += 1) {
    const wave = waves[index];
    if (offsetSet.has(wave.offsetSeconds)) {
      errors.push(
        `波次 ${wave.id} 与 ${offsetSet.get(
          wave.offsetSeconds,
        )} 对齐后落在同一分钟（offsetSeconds=${wave.offsetSeconds}）。同一分钟的多个波次无法区分先后，请把它们分开至少 ${TICK_SECONDS} 秒`,
      );
      return { config: null, errors, warnings };
    }
    offsetSet.set(wave.offsetSeconds, wave.id);
  }

  waves.sort(function sorter(left, right) {
    return left.offsetSeconds - right.offsetSeconds;
  });

  let maxOffsetSeconds = 0;
  for (let index = 0; index < waves.length; index += 1) {
    if (waves[index].offsetSeconds > maxOffsetSeconds) {
      maxOffsetSeconds = waves[index].offsetSeconds;
    }
  }

  if (maxOffsetSeconds + cycleJitterMinutes * 60 >= cycleSeconds) {
    errors.push(
      `最后一波（offsetSeconds=${maxOffsetSeconds}）叠加轮次抖动（${cycleJitterMinutes} 分钟）后会越过本轮边界，请缩短周期抖动或前移波次`,
    );
    return { config: null, errors, warnings };
  }

  const touchesDatabase = waves.some(function anyWave(wave) {
    return wave.requests.some(function anyRequest(request) {
      return (
        /^\/rest\/v1\/[A-Za-z_][A-Za-z0-9_]*/.test(request.path) ||
        /^\/rest\/v1\/rpc\//.test(request.path) ||
        /^\/graphql\/v1/.test(request.path)
      );
    });
  });
  if (!touchesDatabase) {
    warnings.push(
      '没有任何请求命中 /rest/v1/<表> 、/rest/v1/rpc/<函数> 或 /graphql/v1，无法确认会触达 Postgres。只打 /storage/v1 或健康检查端点通常不计入活动',
    );
  }

  return {
    config: {
      cycleDays,
      cycleSeconds,
      cycleJitterMinutes,
      randomizeIp,
      randomizeUserAgent,
      seed: options.seed,
      userAgentPool: options.userAgentPool,
      waves,
      totalRequests,
      maxOffsetSeconds,
    },
    errors,
    warnings,
  };
}

/**
 * 解析全部运行时配置。
 * @param {Record<string, unknown>} env
 * @returns {{
 *   ok: boolean,
 *   errors: string[],
 *   warnings: string[],
 *   baseUrl: string,
 *   targetHost: string,
 *   anonKey: string,
 *   timeoutMs: number,
 *   dryRun: boolean,
 *   timezoneOffsetMinutes: number,
 *   allowCustomHost: boolean,
 *   seed: string,
 *   userAgentPool: string[],
 *   fox: ReturnType<typeof parseFoxConfig>,
 * }}
 */
function resolveFoxConfig(env) {
  const errors = [];
  const warnings = [];

  const allowCustomHost = readBoolEnv(env, 'ALLOW_CUSTOM_HOST', false);
  const urlResult = normalizeProjectUrl(readEnv(env, 'SUPABASE_URL', ''));
  if (!urlResult.ok) {
    errors.push(urlResult.error);
  }
  if (urlResult.autoPrefixed && urlResult.ok) {
    warnings.push('SUPABASE_URL 未带协议，已自动补全为 https://');
  }
  if (urlResult.ok && !isAllowedTargetHost(urlResult.host, allowCustomHost)) {
    errors.push(
      `出站目标 ${urlResult.host} 不在允许列表内。若使用自建域名，请显式设置 ALLOW_CUSTOM_HOST=true`,
    );
  }

  const anonKey = readEnv(env, 'SUPABASE_ANON_KEY', '');
  if (anonKey === '') {
    warnings.push(
      '未设置 SUPABASE_ANON_KEY：不带 apikey 的请求会在 Supabase 网关层被拒绝，不会产生数据库活动',
    );
  }

  const seed = readEnv(env, 'RANDOM_SEED', DEFAULT_SEED);

  let userAgentPool = DEFAULT_USER_AGENT_POOL.slice();
  const rawPool = readEnv(env, 'USER_AGENT_POOL', '');
  if (rawPool !== '') {
    const candidates = rawPool
      .split('\n')
      .map(function trimLine(line) {
        return line.trim();
      })
      .filter(function keepLine(line) {
        return line.length > 0;
      });
    if (candidates.length === 0) {
      warnings.push('USER_AGENT_POOL 内容为空，已回退到内置 UA 池');
    } else {
      userAgentPool = candidates.slice(0, 32);
    }
  }

  const fox = parseFoxConfig(readEnv(env, 'FOX_CONFIG', ''), {
    seed,
    userAgentPool,
    allowCustomHost,
  });
  for (let index = 0; index < fox.errors.length; index += 1) {
    errors.push(fox.errors[index]);
  }
  for (let index = 0; index < fox.warnings.length; index += 1) {
    warnings.push(fox.warnings[index]);
  }

  return {
    ok: errors.length === 0 && fox.config !== null,
    errors,
    warnings,
    baseUrl: urlResult.baseUrl,
    targetHost: urlResult.host,
    anonKey,
    timeoutMs: readIntEnv(env, 'REQUEST_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    dryRun: readBoolEnv(env, 'DRY_RUN', false),
    timezoneOffsetMinutes: readIntEnv(env, 'TIMEZONE_OFFSET_MINUTES', 0, -840, 840),
    allowCustomHost,
    seed,
    userAgentPool,
    fox,
  };
}

/* -------------------------------------------------------------------------- */
/* 调度计算                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 计算当前所处的轮次，以及本轮每个波次的绝对时刻。
 * @param {NonNullable<ReturnType<typeof parseFoxConfig>['config']>} config
 * @param {number} nowMs
 * @returns {{
 *   index: number,
 *   baseMs: number,
 *   startMs: number,
 *   jitterMs: number,
 *   waves: Array<{ id: string, offsetSeconds: number, targetMs: number, tick: number }>,
 * }}
 */
function computeRound(config, nowMs) {
  const periodMs = config.cycleDays * DAY_MS;
  const index = Math.floor((nowMs - EPOCH_ZERO_MS) / periodMs);
  const baseMs = EPOCH_ZERO_MS + index * periodMs;

  let jitterMs = 0;
  if (config.cycleJitterMinutes > 0) {
    const random = createPrng(`${config.seed}|fox|round|${index}`);
    jitterMs = Math.floor(random() * config.cycleJitterMinutes * MINUTE_MS);
  }

  const startMs = baseMs + jitterMs;
  const waves = config.waves.map(function toWave(wave) {
    const targetMs = startMs + wave.offsetSeconds * 1000;
    return {
      id: wave.id,
      offsetSeconds: wave.offsetSeconds,
      targetMs,
      tick: Math.floor(targetMs / TICK_MS),
    };
  });

  return { index, baseMs, startMs, jitterMs, waves };
}

/**
 * 汇总接下来若干个波次的执行时刻，用于官网展示。
 * @param {NonNullable<ReturnType<typeof parseFoxConfig>['config']>} config
 * @param {number} nowMs
 * @param {number} limit
 * @returns {Array<{ id: string, atMs: number, roundIndex: number, offsetSeconds: number }>}
 */
function listUpcoming(config, nowMs, limit) {
  const items = [];
  const periodMs = config.cycleDays * DAY_MS;
  const roundsToScan = Math.min(8, Math.max(2, Math.ceil(limit / config.waves.length) + 1));
  const currentRound = computeRound(config, nowMs);

  for (let step = 0; step < roundsToScan; step += 1) {
    const round = computeRound(config, currentRound.baseMs + step * periodMs);
    for (let index = 0; index < round.waves.length; index += 1) {
      const wave = round.waves[index];
      if (wave.targetMs > nowMs) {
        items.push({
          id: wave.id,
          atMs: wave.targetMs,
          roundIndex: round.index,
          offsetSeconds: wave.offsetSeconds,
        });
      }
    }
  }

  items.sort(function sorter(left, right) {
    return left.atMs - right.atMs;
  });

  return items.slice(0, limit);
}

/* -------------------------------------------------------------------------- */
/* 请求执行                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 执行单条请求定义。
 * @param {NonNullable<ReturnType<typeof parseRequestDefinition>>} request
 * @param {{
 *   baseUrl: string,
 *   anonKey: string,
 *   timeoutMs: number,
 *   dryRun: boolean,
 *   randomizeIp: boolean,
 *   randomizeUserAgent: boolean,
 *   userAgentPool: string[],
 *   random: () => number,
 *   waveId: string,
 * }} context
 * @returns {Promise<{
 *   name: string,
 *   method: string,
 *   path: string,
 *   ok: boolean,
 *   status: number,
 *   durationMs: number,
 *   error: string,
 *   sample: string,
 *   ipHint: string,
 * }>}
 */
async function executeRequest(request, context) {
  const startedAt = Date.now();
  const targetUrl = `${context.baseUrl}${request.path}`;

  const headers = {
    accept: 'application/json',
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'user-agent': context.randomizeUserAgent
      ? pickUserAgent(context.userAgentPool, context.random)
      : context.userAgentPool[0],
  };

  if (context.anonKey !== '') {
    headers.apikey = context.anonKey;
    headers.authorization = `Bearer ${context.anonKey}`;
  }

  let ipHint = '';
  if (context.randomizeIp) {
    const ip = randomPublicIpv4(context.random);
    if (ip !== '') {
      headers['x-forwarded-for'] = ip;
      headers['x-real-ip'] = ip;
      headers['true-client-ip'] = ip;
      ipHint = ip;
    }
  }

  const overrideKeys = Object.keys(request.headers);
  for (let index = 0; index < overrideKeys.length; index += 1) {
    const key = overrideKeys[index];
    headers[key] = request.headers[key];
  }

  if (request.body !== null) {
    headers['content-type'] = headers['content-type'] || 'application/json';
  }

  if (context.dryRun) {
    logEvent('info', 'fox.request.dry_run', {
      wave: context.waveId,
      name: request.name,
      method: request.method,
      url: targetUrl,
      ipHint,
    });
    return {
      name: request.name,
      method: request.method,
      path: request.path,
      ok: true,
      status: 0,
      durationMs: 0,
      error: '',
      sample: 'dry-run: 请求未真正发出',
      ipHint,
    };
  }

  const controller = new AbortController();
  const effectiveTimeout = Math.min(request.timeoutMs, context.timeoutMs);
  const timeoutHandle = setTimeout(function abortNow() {
    controller.abort();
  }, effectiveTimeout);

  try {
    const init = {
      method: request.method,
      headers,
      redirect: 'follow',
      signal: controller.signal,
    };
    if (request.body !== null) {
      init.body = request.body;
    }

    const response = await fetch(targetUrl, init);
    let sample = '';
    try {
      const raw = await response.text();
      sample = raw.slice(0, 200);
    } catch (readError) {
      sample = `响应体读取失败：${String(readError && readError.message)}`;
    }

    const durationMs = Date.now() - startedAt;
    const ok = response.status >= 200 && response.status < 300;

    logEvent(ok ? 'info' : 'warn', 'fox.request.completed', {
      wave: context.waveId,
      name: request.name,
      method: request.method,
      status: response.status,
      durationMs,
      ok,
      ipHint,
      sample: sample.slice(0, 100),
    });

    return {
      name: request.name,
      method: request.method,
      path: request.path,
      ok,
      status: response.status,
      durationMs,
      error: ok ? '' : `HTTP ${response.status}`,
      sample,
      ipHint,
    };
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    const isAbort = error && (error.name === 'AbortError' || error.name === 'TimeoutError');
    const message = isAbort
      ? `请求超时（${effectiveTimeout}ms）`
      : `请求异常：${String(error && error.message ? error.message : error)}`;

    logEvent('error', 'fox.request.failed', {
      wave: context.waveId,
      name: request.name,
      method: request.method,
      durationMs,
      isAbort,
      ipHint,
      message,
    });

    return {
      name: request.name,
      method: request.method,
      path: request.path,
      ok: false,
      status: 0,
      durationMs,
      error: message,
      sample: '',
      ipHint,
    };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

/**
 * 执行一个波次：按 concurrency 起 N 个消费协程，共享一个请求队列。
 * @param {NonNullable<ReturnType<typeof parseWaveDefinition>>} wave
 * @param {Record<string, unknown>} baseContext
 * @param {number} deadlineMs
 * @returns {Promise<Array<Awaited<ReturnType<typeof executeRequest>>>>}
 */
async function runWave(wave, baseContext, deadlineMs) {
  if (wave.jitterSeconds > 0) {
    const random = createPrng(`${baseContext.seed}|wave|${baseContext.roundIndex}|${wave.id}`);
    const delayMs = Math.floor(random() * wave.jitterSeconds * 1000);
    if (delayMs > 0 && Date.now() + delayMs < deadlineMs) {
      logEvent('info', 'fox.wave.jitter', { wave: wave.id, delayMs });
      await sleep(delayMs);
    }
  }

  const queue = wave.requests.slice();
  const results = [];
  const workerCount = Math.max(1, Math.min(wave.concurrency, queue.length));
  const random = createPrng(
    `${baseContext.seed}|fox|${baseContext.roundIndex}|${wave.id}|${baseContext.nowTick}`,
  );

  const context = Object.assign({}, baseContext, {
    random,
    waveId: wave.id,
  });

  const workers = [];
  for (let slot = 0; slot < workerCount; slot += 1) {
    workers.push(
      (async function consume() {
        while (queue.length > 0) {
          if (Date.now() >= deadlineMs) {
            logEvent('warn', 'fox.wave.budget_exhausted', {
              wave: wave.id,
              remaining: queue.length,
            });
            return;
          }
          const request = queue.shift();
          const result = await executeRequest(request, context);
          results.push(result);
          if (wave.gapMs > 0 && queue.length > 0) {
            const remainingBudget = deadlineMs - Date.now();
            if (remainingBudget <= wave.gapMs) {
              return;
            }
            await sleep(wave.gapMs);
          }
        }
      })(),
    );
  }

  await Promise.all(workers);

  const okCount = results.filter(function isOk(item) {
    return item.ok;
  }).length;

  logEvent(okCount === results.length ? 'info' : 'warn', 'fox.wave.completed', {
    wave: wave.id,
    total: results.length,
    okCount,
    concurrency: workerCount,
  });

  return results;
}

/**
 * 解析本次 Cron 的计划执行时刻。
 * 优先使用事件自带的 scheduledTime：同一次 Cron 事件被重复投递时它保持不变，
 * 因此判定结果稳定；字段缺失或非法时回退到当前时间。
 * @param {{ scheduledTime?: number }} controller
 * @returns {number}
 */
function resolveScheduledTime(controller) {
  const candidate =
    controller && typeof controller === 'object' ? controller.scheduledTime : undefined;
  if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
    return Math.floor(candidate);
  }
  return Date.now();
}

/**
 * Cron 主流程。
 * @param {{ cron?: string, scheduledTime?: number }} controller
 * @param {Record<string, unknown>} env
 * @returns {Promise<Record<string, unknown>>}
 */
async function handleScheduled(controller, env) {
  const nowMs = resolveScheduledTime(controller);
  const cron = controller && typeof controller.cron === 'string' ? controller.cron : '';
  const config = resolveFoxConfig(env);

  if (!config.ok || config.fox.config === null) {
    logEvent('error', 'fox.config_invalid', {
      cron,
      errors: config.errors,
    });
    return { ok: false, reason: 'config_invalid', errors: config.errors };
  }

  const foxConfig = config.fox.config;
  const nowTick = Math.floor(nowMs / TICK_MS);
  const round = computeRound(foxConfig, nowMs);

  const hits = round.waves.filter(function matcher(wave) {
    return wave.tick === nowTick;
  });

  if (hits.length === 0) {
    logEvent('info', 'fox.skip', {
      cron,
      tick: nowTick,
      roundIndex: round.index,
      roundStart: new Date(round.startMs).toISOString(),
    });
    return {
      ok: true,
      reason: 'no_wave_due',
      tick: nowTick,
      roundIndex: round.index,
    };
  }

  const deadlineMs = nowMs + EXECUTION_BUDGET_MS;
  const baseContext = {
    baseUrl: config.baseUrl,
    anonKey: config.anonKey,
    timeoutMs: config.timeoutMs,
    dryRun: config.dryRun,
    randomizeIp: foxConfig.randomizeIp,
    randomizeUserAgent: foxConfig.randomizeUserAgent,
    userAgentPool: foxConfig.userAgentPool,
    seed: config.seed,
    roundIndex: round.index,
    nowTick,
  };

  const waveResults = [];
  for (let index = 0; index < hits.length; index += 1) {
    const waveId = hits[index].id;
    const definition = foxConfig.waves.find(function finder(wave) {
      return wave.id === waveId;
    });
    if (!definition) {
      continue;
    }
    if (Date.now() >= deadlineMs) {
      logEvent('warn', 'fox.schedule.budget_exhausted', { wave: waveId });
      break;
    }
    const results = await runWave(definition, baseContext, deadlineMs);
    waveResults.push({
      wave: waveId,
      total: results.length,
      okCount: results.filter(function isOk(item) {
        return item.ok;
      }).length,
    });
  }

  logEvent('info', 'fox.schedule.executed', {
    cron,
    tick: nowTick,
    roundIndex: round.index,
    waves: waveResults,
  });

  return {
    ok: true,
    reason: 'executed',
    tick: nowTick,
    roundIndex: round.index,
    waves: waveResults,
  };
}

/* -------------------------------------------------------------------------- */
/* 状态汇总                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 构建 /status.json 载荷。
 * @param {Record<string, unknown>} env
 * @param {number} nowMs
 * @returns {Record<string, unknown>}
 */
function buildStatusPayload(env, nowMs) {
  const config = resolveFoxConfig(env);
  const foxConfig = config.fox.config;

  let schedule = null;
  if (foxConfig) {
    const round = computeRound(foxConfig, nowMs);
    const upcoming = listUpcoming(foxConfig, nowMs, 6);
    schedule = {
      roundIndex: round.index,
      roundStartMs: round.startMs,
      roundStartLocal: `${formatDate(round.startMs, config.timezoneOffsetMinutes)} ${formatClock(
        round.startMs,
        config.timezoneOffsetMinutes,
      )}`,
      jitterMinutes: Math.floor(round.jitterMs / MINUTE_MS),
      waves: round.waves.map(function toItem(wave) {
        return {
          id: wave.id,
          offsetSeconds: wave.offsetSeconds,
          targetMs: wave.targetMs,
          local: `${formatDate(wave.targetMs, config.timezoneOffsetMinutes)} ${formatClock(
            wave.targetMs,
            config.timezoneOffsetMinutes,
          )}`,
          passed: wave.tick < Math.floor(nowMs / TICK_MS),
        };
      }),
      upcoming: upcoming.map(function toItem(item) {
        return {
          id: item.id,
          atMs: item.atMs,
          local: `${formatDate(item.atMs, config.timezoneOffsetMinutes)} ${formatClock(
            item.atMs,
            config.timezoneOffsetMinutes,
          )}`,
          inSeconds: Math.max(0, Math.floor((item.atMs - nowMs) / 1000)),
          roundIndex: item.roundIndex,
        };
      }),
    };
  }

  return {
    product: META.productName,
    edition: META.edition,
    editionLabel: META.editionLabel,
    version: META.version,
    build: META.build,
    now: new Date(nowMs).toISOString(),
    config: {
      valid: config.ok,
      errors: config.errors,
      warnings: config.warnings,
      targetHost: config.targetHost,
      hasAnonKey: config.anonKey !== '',
      anonKeyMasked: maskSecret(config.anonKey),
      dryRun: config.dryRun,
      timezoneOffsetMinutes: config.timezoneOffsetMinutes,
      seedFingerprint: fnv1a(config.seed).toString(16).padStart(8, '0'),
      cycleDays: foxConfig ? foxConfig.cycleDays : null,
      cycleJitterMinutes: foxConfig ? foxConfig.cycleJitterMinutes : null,
      randomizeIp: foxConfig ? foxConfig.randomizeIp : null,
      randomizeUserAgent: foxConfig ? foxConfig.randomizeUserAgent : null,
      totalRequests: foxConfig ? foxConfig.totalRequests : null,
      waves: foxConfig
        ? foxConfig.waves.map(function toSummary(wave) {
            return {
              id: wave.id,
              offsetSeconds: wave.offsetSeconds,
              concurrency: wave.concurrency,
              gapMs: wave.gapMs,
              jitterSeconds: wave.jitterSeconds,
              requests: wave.requests.map(function toRequest(request) {
                return { name: request.name, method: request.method, path: request.path };
              }),
            };
          })
        : null,
    },
    schedule,
    disclaimer:
      '本工具仅降低免费项目被自动暂停的概率，不构成对 Supabase 服务条款的豁免，也不保证生效。',
  };
}

/* -------------------------------------------------------------------------- */
/* HTTP 响应工具                                                               */
/* -------------------------------------------------------------------------- */

/**
 * JSON 响应。
 * @param {unknown} payload
 * @param {number} status
 * @returns {Response}
 */
function jsonResponse(payload, status) {
  return new Response(JSON.stringify(payload, null, 2), {
    status: typeof status === 'number' ? status : 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

/**
 * HTML 响应。
 * @param {string} html
 * @param {number} status
 * @returns {Response}
 */
function htmlResponse(html, status) {
  return new Response(html, {
    status: typeof status === 'number' ? status : 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });
}

/* -------------------------------------------------------------------------- */
/* 官网页面                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 渲染官网页面。
 * @param {Record<string, unknown>} env
 * @param {number} nowMs
 * @returns {string}
 */
function renderLanding(env, nowMs) {
  const config = resolveFoxConfig(env);
  const status = buildStatusPayload(env, nowMs);
  const foxConfig = config.fox.config;
  const schedule = status.schedule;

  const healthLabel = config.ok ? '配置可用' : '配置不可用';
  const healthClass = config.ok ? 'badge badge-ok' : 'badge badge-bad';

  const errorItems =
    config.errors.length > 0
      ? config.errors
          .map(function toItem(text) {
            return `<li>${escapeHtml(text)}</li>`;
          })
          .join('')
      : '<li class="dim">无错误</li>';

  const warningItems =
    config.warnings.length > 0
      ? config.warnings
          .map(function toItem(text) {
            return `<li>${escapeHtml(text)}</li>`;
          })
          .join('')
      : '<li class="dim">无告警</li>';

  const waveRows = foxConfig
    ? foxConfig.waves
        .map(function toRow(wave, index) {
          const requestList = wave.requests
            .map(function toRequest(request) {
              return `<div class="req"><span class="method">${escapeHtml(
                request.method,
              )}</span><span class="path mono">${escapeHtml(request.path)}</span></div>`;
            })
            .join('');
          const minuteLabel = `+${Math.round(wave.offsetSeconds / 60)} 分钟`;
          return `<tr>
            <td><span class="widx">${index + 1}</span></td>
            <td><div class="wname">${escapeHtml(wave.id)}</div><div class="dim small mono">${escapeHtml(
            minuteLabel,
          )}（${wave.offsetSeconds}s）</div></td>
            <td class="mono">${wave.concurrency}</td>
            <td class="mono">${wave.gapMs > 0 ? `${wave.gapMs}ms` : '—'}</td>
            <td class="mono">${wave.jitterSeconds > 0 ? `0–${wave.jitterSeconds}s` : '关闭'}</td>
            <td>${requestList}</td>
          </tr>`;
        })
        .join('')
    : '<tr><td colspan="6" class="dim">配置不可用，无法展开波次</td></tr>';

  const timelineItems =
    schedule && schedule.waves.length > 0
      ? schedule.waves
          .map(function toItem(wave, index) {
            const stateClass = wave.passed ? 'dot dot-done' : 'dot dot-pending';
            return `<div class="tl-item">
              <span class="${stateClass}"></span>
              <div class="tl-body">
                <div class="tl-title">${escapeHtml(wave.id)}</div>
                <div class="tl-meta mono dim">${escapeHtml(wave.local)}</div>
              </div>
              <span class="tl-tag">${wave.passed ? '本轮已过' : '待执行'}</span>
            </div>`;
          })
          .join('')
      : '<div class="dim">暂无排期</div>';

  const upcomingRows =
    schedule && schedule.upcoming.length > 0
      ? schedule.upcoming
          .map(function toRow(item, index) {
            return `<tr>
              <td class="mono dim">${index + 1}</td>
              <td>${escapeHtml(item.id)}</td>
              <td class="mono">${escapeHtml(item.local)}</td>
              <td class="mono dim">${escapeHtml(formatDuration(item.inSeconds))}后</td>
            </tr>`;
          })
          .join('')
      : '<tr><td colspan="4" class="dim">暂无计划</td></tr>';

  const nextRunText =
    schedule && schedule.upcoming.length > 0
      ? `${schedule.upcoming[0].local}（${formatDuration(schedule.upcoming[0].inSeconds)}后）`
      : '不可用';

  const configSample = `{
  "version": 1,
  "cycleDays": 3,
  "cycleJitterMinutes": 90,
  "randomizeIp": false,
  "randomizeUserAgent": true,
  "waves": [
    {
      "id": "opening",
      "offsetSeconds": 0,
      "concurrency": 2,
      "requests": [
        { "name": "storage", "method": "GET", "path": "/storage/v1/bucket" },
        { "name": "rest-table", "method": "GET", "path": "/rest/v1/keepalive?select=*&limit=1" }
      ]
    },
    {
      "id": "followup",
      "offsetSeconds": 300,
      "concurrency": 1,
      "gapMs": 8000,
      "requests": [
        { "name": "rpc-heartbeat", "method": "POST", "path": "/rest/v1/rpc/heartbeat", "body": {} },
        { "name": "rest-table", "method": "GET", "path": "/rest/v1/keepalive?select=*&limit=1" }
      ]
    }
  ]
}`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>${escapeHtml(META.productName)} · ${escapeHtml(META.editionLabel)}</title>
<style>
  :root {
    --bg: #0a0710;
    --card: rgba(255, 255, 255, 0.035);
    --card-line: rgba(255, 255, 255, 0.085);
    --text: #ece9f6;
    --text-dim: #9a94ad;
    --text-faint: #66607a;
    --accent: #b98bff;
    --accent-2: #ff9f6b;
    --accent-soft: rgba(185, 139, 255, 0.13);
    --danger: #ff7a7a;
    --danger-soft: rgba(255, 122, 122, 0.12);
    --warn: #ffc861;
    --warn-soft: rgba(255, 200, 97, 0.12);
    --ok: #4ee6a8;
    --radius: 16px;
    --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    background:
      radial-gradient(1100px 560px at 8% -12%, rgba(185, 139, 255, 0.16), transparent 62%),
      radial-gradient(900px 480px at 96% 2%, rgba(255, 159, 107, 0.12), transparent 64%),
      var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB",
      "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif;
    font-size: 15px; line-height: 1.7; -webkit-font-smoothing: antialiased; min-height: 100vh;
  }
  .wrap { max-width: 1120px; margin: 0 auto; padding: 32px 22px 80px; }
  header.bar {
    display: flex; align-items: center; justify-content: space-between; gap: 16px;
    flex-wrap: wrap; padding-bottom: 26px; border-bottom: 1px solid var(--card-line);
  }
  .brand { display: flex; align-items: center; gap: 12px; }
  .mark {
    width: 36px; height: 36px; border-radius: 11px;
    background: linear-gradient(135deg, var(--accent), var(--accent-2));
    display: grid; place-items: center; font-weight: 700; font-size: 15px; color: #180d24;
    box-shadow: 0 6px 22px rgba(185, 139, 255, 0.32);
  }
  .brand-text { display: flex; flex-direction: column; line-height: 1.25; }
  .brand-text strong { font-size: 15px; letter-spacing: 0.2px; }
  .brand-text span { font-size: 12px; color: var(--text-faint); }
  .badge {
    display: inline-flex; align-items: center; gap: 7px; padding: 5px 12px;
    border-radius: 999px; font-size: 12px; font-weight: 600; border: 1px solid transparent;
  }
  .badge::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  .badge-ok { color: var(--ok); background: rgba(78, 230, 168, 0.12); border-color: rgba(78, 230, 168, 0.3); }
  .badge-bad { color: var(--danger); background: var(--danger-soft); border-color: rgba(255, 122, 122, 0.3); }

  section.hero { padding: 56px 0 40px; }
  h1 { font-size: clamp(28px, 4.6vw, 44px); line-height: 1.18; margin: 0 0 16px; letter-spacing: -0.8px; font-weight: 700; }
  h1 .grad {
    background: linear-gradient(100deg, var(--accent) 0%, #ff7ad9 48%, var(--accent-2) 100%);
    -webkit-background-clip: text; background-clip: text; color: transparent;
  }
  .lede { color: var(--text-dim); font-size: 16px; max-width: 700px; margin: 0; }

  .grid { display: grid; gap: 16px; }
  .grid-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .grid-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  @media (max-width: 900px) { .grid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  @media (max-width: 560px) { .grid-4, .grid-2 { grid-template-columns: 1fr; } }

  .card {
    background: var(--card); border: 1px solid var(--card-line);
    border-radius: var(--radius); padding: 20px 20px 18px; backdrop-filter: blur(8px);
  }
  .card .label { font-size: 11px; letter-spacing: 1.1px; text-transform: uppercase; color: var(--text-faint); margin-bottom: 10px; font-weight: 600; }
  .card .value { font-size: 19px; font-weight: 650; letter-spacing: -0.2px; word-break: break-word; }
  .card .hint { font-size: 12.5px; color: var(--text-dim); margin-top: 6px; }

  h2 { font-size: 17px; margin: 44px 0 14px; letter-spacing: -0.2px; }
  h2 .idx { color: var(--text-faint); font-family: var(--mono); font-size: 13px; margin-right: 9px; }
  p { color: var(--text-dim); margin: 0 0 12px; }
  .mono { font-family: var(--mono); font-size: 13px; }
  .dim { color: var(--text-faint); }
  .small { font-size: 11.5px; }

  table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
  th, td { text-align: left; padding: 11px 12px; border-bottom: 1px solid var(--card-line); vertical-align: top; }
  th { color: var(--text-faint); font-weight: 600; font-size: 11.5px; letter-spacing: 0.8px; text-transform: uppercase; }
  tr:last-child td { border-bottom: none; }

  ul.plain { list-style: none; margin: 0; padding: 0; }
  ul.plain li { position: relative; padding-left: 18px; margin-bottom: 8px; font-size: 13.5px; color: var(--text-dim); }
  ul.plain li::before { content: ""; position: absolute; left: 2px; top: 10px; width: 5px; height: 5px; border-radius: 50%; background: var(--text-faint); }
  ul.plain.warn li::before { background: var(--warn); }
  ul.plain.err li::before { background: var(--danger); }

  pre {
    background: #0b0813; border: 1px solid var(--card-line); border-radius: 12px;
    padding: 16px 18px; overflow-x: auto; margin: 0 0 14px;
    font-family: var(--mono); font-size: 12.5px; line-height: 1.75; color: #cfc7e2;
  }
  code.inline {
    font-family: var(--mono); font-size: 12.5px; background: rgba(255,255,255,0.06);
    padding: 2px 6px; border-radius: 5px; color: #ded6f0;
  }

  .widx {
    display: inline-grid; place-items: center; width: 22px; height: 22px; border-radius: 7px;
    background: var(--accent-soft); color: var(--accent); font-size: 11.5px; font-weight: 700;
  }
  .wname { font-weight: 620; }

  .req { display: flex; gap: 8px; align-items: baseline; margin-bottom: 4px; flex-wrap: wrap; }
  .req:last-child { margin-bottom: 0; }
  .method {
    font-family: var(--mono); font-size: 10.5px; font-weight: 700; letter-spacing: 0.4px;
    color: var(--accent-2); background: rgba(255, 159, 107, 0.12);
    padding: 1px 7px; border-radius: 5px; flex-shrink: 0;
  }
  .path { color: var(--text-dim); font-size: 12.5px; word-break: break-all; }

  .timeline { display: flex; flex-direction: column; gap: 2px; }
  .tl-item {
    display: flex; align-items: center; gap: 12px; padding: 11px 14px;
    border-radius: 11px; transition: background 0.15s ease;
  }
  .tl-item:hover { background: rgba(255,255,255,0.03); }
  .dot { width: 9px; height: 9px; border-radius: 50%; flex-shrink: 0; }
  .dot-done { background: var(--text-faint); }
  .dot-pending { background: var(--accent); box-shadow: 0 0 0 4px rgba(185,139,255,0.16); }
  .tl-body { flex: 1; min-width: 0; }
  .tl-title { font-size: 13.5px; font-weight: 600; }
  .tl-meta { font-size: 11.5px; }
  .tl-tag { font-size: 11px; color: var(--text-faint); flex-shrink: 0; }

  button.ghost {
    appearance: none; border: 1px solid var(--card-line); background: rgba(255, 255, 255, 0.04);
    color: var(--text); font: inherit; font-size: 12.5px; font-weight: 600;
    padding: 7px 14px; border-radius: 9px; cursor: pointer; transition: all 0.16s ease;
  }
  button.ghost:hover { background: rgba(255, 255, 255, 0.09); border-color: rgba(255, 255, 255, 0.18); }
  button.ghost:active { transform: translateY(1px); }

  .notice {
    border: 1px solid rgba(255, 200, 97, 0.26); background: var(--warn-soft);
    border-radius: 12px; padding: 16px 18px; font-size: 13px; color: #eae0c9;
  }
  .notice strong { color: var(--warn); font-weight: 650; }

  .danger-box {
    border: 1px solid rgba(255, 122, 122, 0.26); background: var(--danger-soft);
    border-radius: 12px; padding: 16px 18px; font-size: 13px; color: #f0d5d5;
  }
  .danger-box strong { color: var(--danger); font-weight: 650; }

  footer {
    margin-top: 56px; padding-top: 22px; border-top: 1px solid var(--card-line);
    display: flex; justify-content: space-between; gap: 14px; flex-wrap: wrap;
    font-size: 12px; color: var(--text-faint);
  }
</style>
</head>
<body>
<div class="wrap">
  <header class="bar">
    <div class="brand">
      <div class="mark">F</div>
      <div class="brand-text">
        <strong>${escapeHtml(META.productName)}</strong>
        <span>${escapeHtml(META.editionLabel)} · v${escapeHtml(META.version)}</span>
      </div>
    </div>
    <span class="${healthClass}">${escapeHtml(healthLabel)}</span>
  </header>

  <section class="hero">
    <h1>几轮一次、几波、怎么打，<br /><span class="grad">全部写在 JSON 里</span>。</h1>
    <p class="lede">
      狐狸版把调度策略完整外置：轮次周期、随机抖动、波次数量、每波并发度、请求间隔、目标路径、是否随机出口标识，
      全部由 <code class="inline">FOX_CONFIG</code> 决定。每一轮的起始时刻由轮次索引确定性推导，波次对齐到 60 秒网格，
      因此无需任何持久化即可做到不重复、可预测、可复现。
    </p>
  </section>

  <div class="grid grid-4">
    <div class="card">
      <div class="label">轮次周期</div>
      <div class="value">${foxConfig ? `${foxConfig.cycleDays} 天` : '—'}</div>
      <div class="hint">${foxConfig ? `抖动 ±${foxConfig.cycleJitterMinutes} 分钟` : '配置不可用'}</div>
    </div>
    <div class="card">
      <div class="label">波次 / 请求数</div>
      <div class="value">${foxConfig ? `${foxConfig.waves.length} 波 · ${foxConfig.totalRequests} 次` : '—'}</div>
      <div class="hint">单轮总请求上限 ${MAX_TOTAL_REQUESTS_PER_CYCLE}</div>
    </div>
    <div class="card">
      <div class="label">下次执行</div>
      <div class="value" style="font-size:15px;">${escapeHtml(nextRunText)}</div>
      <div class="hint">UTC 偏移 ${config.timezoneOffsetMinutes} 分钟</div>
    </div>
    <div class="card">
      <div class="label">出口标识</div>
      <div class="value" style="font-size:15px;color:${foxConfig && foxConfig.randomizeIp ? 'var(--warn)' : 'var(--text)'};">${foxConfig && foxConfig.randomizeIp ? '随机 IP 头' : '真实出口'}</div>
      <div class="hint">UA：${foxConfig && foxConfig.randomizeUserAgent ? '随机轮换' : '固定值'}</div>
    </div>
  </div>

  <h2><span class="idx">01</span>配置检查</h2>
  <div class="grid grid-2">
    <div class="card">
      <div class="label">错误（会阻止执行）</div>
      <ul class="plain err">${errorItems}</ul>
    </div>
    <div class="card">
      <div class="label">告警（不阻止执行）</div>
      <ul class="plain warn">${warningItems}</ul>
    </div>
  </div>

  <h2><span class="idx">02</span>波次编排</h2>
  <div class="card" style="padding:6px 8px;">
    <table>
      <thead>
        <tr><th>#</th><th>波次</th><th>并发</th><th>间隔</th><th>随机延迟</th><th>请求</th></tr>
      </thead>
      <tbody>${waveRows}</tbody>
    </table>
  </div>

  <h2><span class="idx">03</span>本轮时间线</h2>
  <div class="card">
    <div class="timeline">${timelineItems}</div>
  </div>

  <h2><span class="idx">04</span>后续计划</h2>
  <div class="card" style="padding:6px 8px;">
    <table>
      <thead><tr><th>#</th><th>波次</th><th>本地时间</th><th>倒计时</th></tr></thead>
      <tbody>${upcomingRows}</tbody>
    </table>
  </div>

  <h2><span class="idx">05</span>配置模板</h2>
  <div class="card">
    <div style="display:flex;justify-content:flex-end;margin-bottom:10px;">
      <button class="ghost" data-sample="fox" type="button">复制模板</button>
    </div>
    <pre id="sample-fox">${escapeHtml(configSample)}</pre>
    <p class="small dim" style="margin:0;">
      把这段 JSON 原样粘进环境变量 <code class="inline">FOX_CONFIG</code>。offsetSeconds 必须是 60 的倍数，否则会被自动对齐并产生告警；
      两个波次对齐后撞到同一分钟会直接报错，因为无法保证先后顺序。
    </p>
  </div>

  <h2><span class="idx">06</span>字段说明</h2>
  <div class="card" style="padding:6px 8px;">
    <table>
      <thead><tr><th>字段</th><th>范围</th><th>作用</th></tr></thead>
      <tbody>
        <tr><td class="mono">cycleDays</td><td class="mono dim">1–30</td><td>多少天跑一轮</td></tr>
        <tr><td class="mono">cycleJitterMinutes</td><td class="mono dim">0–1440</td><td>每轮起点在本轮内随机后移的幅度，0 表示关闭随机</td></tr>
        <tr><td class="mono">randomizeIp</td><td class="mono dim">true / false</td><td>写入随机 X-Forwarded-For / X-Real-IP / True-Client-IP</td></tr>
        <tr><td class="mono">randomizeUserAgent</td><td class="mono dim">true / false</td><td>从 UA 池随机挑一条，默认开启</td></tr>
        <tr><td class="mono">waves[].offsetSeconds</td><td class="mono dim">0 – 周期秒数</td><td>相对本轮起点的时间偏移，必须对齐到 60 秒</td></tr>
        <tr><td class="mono">waves[].concurrency</td><td class="mono dim">1–8</td><td>该波最多同时在途的请求数</td></tr>
        <tr><td class="mono">waves[].gapMs</td><td class="mono dim">0–60000</td><td>同一协程内两次请求之间的停顿</td></tr>
        <tr><td class="mono">waves[].jitterSeconds</td><td class="mono dim">0–45</td><td>波次启动前的随机延迟，让同一分钟内的请求不必绝对同时</td></tr>
        <tr><td class="mono">requests[].method</td><td class="mono dim">GET / HEAD / POST / OPTIONS</td><td>只允许只读方法与 POST，避免误改数据</td></tr>
        <tr><td class="mono">requests[].path</td><td class="mono dim">以 / 开头</td><td>如 /rest/v1/表?select=*&amp;limit=1 或 /rest/v1/rpc/函数</td></tr>
        <tr><td class="mono">requests[].timeoutMs</td><td class="mono dim">1000–25000</td><td>单条请求超时</td></tr>
      </tbody>
    </table>
  </div>

  <h2><span class="idx">07</span>部署步骤</h2>
  <div class="card">
    <ul class="plain">
      <li>Cloudflare Dashboard 新建 Worker，全文粘贴 <code class="inline">worker-fox.js</code> 并部署。</li>
      <li>在 <code class="inline">Settings → Variables and Secrets</code> 添加 <code class="inline">SUPABASE_URL</code>，值为 <code class="inline">your-project-ref.supabase.co</code>（不带协议会自动补 https）。</li>
      <li>添加 <code class="inline">SUPABASE_ANON_KEY</code>，取自项目 Settings → API 的 anon public key。</li>
      <li>添加 <code class="inline">FOX_CONFIG</code>，粘贴上面第 05 节的 JSON（或在本地改好后粘贴）。密钥类变量请使用 <code class="inline">Secret</code> 类型。</li>
      <li>在 <code class="inline">Settings → Triggers → Cron Triggers</code> 添加 <code class="inline">* * * * *</code>。狐狸版必须每分钟触发，否则波次会整段错过。</li>
      <li>先设 <code class="inline">DRY_RUN=true</code> 观察日志里的目标 URL 是否符合预期，确认无误后改回 false。</li>
    </ul>
  </div>

  <h2><span class="idx">08</span>关于「随机 IP」的实情</h2>
  <div class="danger-box">
    <strong>它改不了真实出口 IP。</strong>
    Cloudflare Workers 的出站请求由 Cloudflare 网络代理，源地址固定属于 Cloudflare 的地址段，你在代码里写的任何 IP 头都不会改变这一事实。
    开启 randomizeIp 只是往请求头里塞一个随机值，可能被 Supabase 边缘或上游 WAF 判为来源伪造，反而提高被风控的概率。
    所以默认关闭。它的合理用途是让日志和采样「看起来不那么像机器人」，而不是绕过任何基于 IP 的限制。
  </div>

  <h2><span class="idx">09</span>关于「SQL 接口」的实情</h2>
  <p>
    Supabase 不对外提供任意 SQL 执行端点。<code class="inline">/rest/v1/</code> 是 PostgREST 的 REST 映射，
    <code class="inline">/rest/v1/rpc/&lt;函数名&gt;</code> 调用的是你预先在数据库里创建的 Postgres 函数。
    想通过 Worker 触发一次真正的 SQL，正确做法是在数据库里建一个 <code class="inline">security definer</code> 的
    <code class="inline">keepalive()</code> 函数（内部执行 <code class="inline">SELECT 1</code> 或读一行表），
    再让配置里的请求打 <code class="inline">/rest/v1/rpc/keepalive</code>。直接打 <code class="inline">/rest/v1/</code> 根路径只证明网关在线。
  </p>

  <h2><span class="idx">10</span>已知边界与风险</h2>
  <div class="notice">
    <strong>配置正确能续命，配置错误会两头落空。</strong>
    阈值调得过高（波次太密、请求太频）会被 Supabase 或上游边缘判为异常流量，触发 429 甚至封禁来源；
    调得过低（每轮只打健康检查）则根本不计入活动，项目照旧被暂停。
    官方从未公开「低活动」的具体阈值，本工具无法给出保证值。要彻底消除暂停风险，唯一确定的做法是升级到 Pro 计划。
  </div>

  <h2><span class="idx">11</span>免责声明</h2>
  <p>
    本 Worker 是一个通用 HTTP 调度器，仅向使用者自己拥有或已获授权的 Supabase 项目发送请求。
    使用者需自行确认其行为符合 Supabase 服务条款、可接受使用政策及所在地法律法规。
    因配置不当、请求频率过高、伪造请求头、绕过配额限制等行为导致的项目封禁、账号风控、IP 拦截、数据丢失或任何间接损失，
    由使用者自行承担全部责任。作者不对可用性、时效性、合规性作出任何明示或默示担保。
  </p>

  <footer>
    <span>${escapeHtml(META.productName)} · ${escapeHtml(META.editionLabel)} · v${escapeHtml(META.version)}</span>
    <span>构建于 ${escapeHtml(META.build)} · 无状态调度 · 无第三方依赖</span>
  </footer>
</div>
<script>
  (function () {
    var toast = null;
    function ensureToast() {
      if (toast) { return toast; }
      toast = document.createElement('div');
      toast.style.position = 'fixed';
      toast.style.left = '50%';
      toast.style.bottom = '34px';
      toast.style.transform = 'translate(-50%, 16px)';
      toast.style.background = '#150f20';
      toast.style.border = '1px solid rgba(185, 139, 255, 0.4)';
      toast.style.color = '#ece9f6';
      toast.style.fontSize = '13px';
      toast.style.padding = '11px 20px';
      toast.style.borderRadius = '11px';
      toast.style.boxShadow = '0 16px 44px rgba(0,0,0,0.6)';
      toast.style.opacity = '0';
      toast.style.transition = 'opacity 0.2s ease, transform 0.2s ease';
      toast.style.pointerEvents = 'none';
      toast.style.zIndex = '99';
      document.body.appendChild(toast);
      return toast;
    }
    function showToast(message) {
      var node = ensureToast();
      node.textContent = message;
      node.style.opacity = '1';
      node.style.transform = 'translate(-50%, 0)';
      if (node._timer) { clearTimeout(node._timer); }
      node._timer = setTimeout(function () {
        node.style.opacity = '0';
        node.style.transform = 'translate(-50%, 16px)';
      }, 2200);
    }
    document.addEventListener('click', function (event) {
      var target = event.target;
      if (!target || target.tagName !== 'BUTTON' || !target.hasAttribute('data-sample')) { return; }
      var pre = document.getElementById('sample-fox');
      if (!pre) { return; }
      var text = pre.textContent || '';
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          showToast('配置模板已复制');
        }).catch(function () {
          showToast('复制失败，请手动选取文本');
        });
        return;
      }
      showToast('当前环境不支持自动复制');
    });
  })();
</script>
</body>
</html>`;
}

/* -------------------------------------------------------------------------- */
/* 路由                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * 手动触发。可选指定 ?wave=波次ID 只跑某个波次。
 * @param {URL} url
 * @param {Record<string, unknown>} env
 * @returns {Promise<Response>}
 */
async function handleManualRun(url, env) {
  const expected = readEnv(env, 'TRIGGER_TOKEN', '');
  if (expected === '') {
    return jsonResponse(
      {
        ok: false,
        error: 'trigger_disabled',
        message: '未设置 TRIGGER_TOKEN，手动触发接口处于关闭状态',
      },
      403,
    );
  }
  const provided = url.searchParams.get('token') || '';
  if (!safeEqual(provided, expected)) {
    logEvent('warn', 'fox.manual.unauthorized', { hasToken: provided !== '' });
    return jsonResponse({ ok: false, error: 'unauthorized' }, 401);
  }

  const config = resolveFoxConfig(env);
  if (!config.ok || config.fox.config === null) {
    return jsonResponse(
      { ok: false, error: 'config_invalid', errors: config.errors, warnings: config.warnings },
      400,
    );
  }

  const foxConfig = config.fox.config;
  const requestedWave = url.searchParams.get('wave');
  const targets = requestedWave
    ? foxConfig.waves.filter(function matcher(wave) {
        return wave.id === requestedWave;
      })
    : foxConfig.waves.slice(0, 1);

  if (targets.length === 0) {
    return jsonResponse(
      {
        ok: false,
        error: 'wave_not_found',
        available: foxConfig.waves.map(function toId(wave) {
          return wave.id;
        }),
      },
      404,
    );
  }

  const nowMs = Date.now();
  const deadlineMs = nowMs + EXECUTION_BUDGET_MS;
  const baseContext = {
    baseUrl: config.baseUrl,
    anonKey: config.anonKey,
    timeoutMs: config.timeoutMs,
    dryRun: config.dryRun,
    randomizeIp: foxConfig.randomizeIp,
    randomizeUserAgent: foxConfig.randomizeUserAgent,
    userAgentPool: foxConfig.userAgentPool,
    seed: config.seed,
    roundIndex: -1,
    nowTick: Math.floor(nowMs / TICK_MS),
  };

  const output = [];
  for (let index = 0; index < targets.length; index += 1) {
    const results = await runWave(targets[index], baseContext, deadlineMs);
    output.push({
      wave: targets[index].id,
      results: results.map(function toItem(item) {
        return {
          name: item.name,
          method: item.method,
          path: item.path,
          ok: item.ok,
          status: item.status,
          durationMs: item.durationMs,
          error: item.error,
          sample: item.sample,
        };
      }),
    });
  }

  const allOk = output.every(function checkWave(wave) {
    return wave.results.every(function checkItem(item) {
      return item.ok;
    });
  });

  return jsonResponse(
    {
      ok: allOk,
      reason: 'manual',
      at: new Date(nowMs).toISOString(),
      waves: output,
    },
    allOk ? 200 : 502,
  );
}

export default {
  /**
   * HTTP 入口。
   * @param {Request} request
   * @param {Record<string, unknown>} env
   * @param {{ waitUntil: (promise: Promise<unknown>) => void }} context
   * @returns {Promise<Response>}
   */
  async fetch(request, env, context) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          allow: 'GET, HEAD, OPTIONS',
          'cache-control': 'no-store',
        },
      });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405);
    }

    if (path === '/' || path === '/index.html' || path === '/dashboard') {
      return htmlResponse(renderLanding(env, Date.now()));
    }

    if (path === '/healthz') {
      return jsonResponse({ ok: true, edition: META.edition, version: META.version }, 200);
    }

    if (path === '/status.json') {
      return jsonResponse(buildStatusPayload(env, Date.now()), 200);
    }

    if (path === '/run') {
      return handleManualRun(url, env);
    }

    return jsonResponse(
      {
        ok: false,
        error: 'not_found',
        message: '可用路径：/（官网）、/healthz、/status.json、/run?token=…&wave=…',
      },
      404,
    );
  },

  /**
   * Cron 入口。每分钟触发一次。
   * @param {{ cron?: string, scheduledTime?: number }} controller
   * @param {Record<string, unknown>} env
   * @param {{ waitUntil: (promise: Promise<unknown>) => void }} context
   * @returns {Promise<void>}
   */
  async scheduled(controller, env, context) {
    const task = handleScheduled(controller, env).catch(function onFailure(error) {
      logEvent('error', 'fox.schedule.unhandled', {
        message: String(error && error.message ? error.message : error),
        stack: String(error && error.stack ? error.stack : ''),
      });
    });
    if (context && typeof context.waitUntil === 'function') {
      context.waitUntil(task);
    }
    return task;
  },
};
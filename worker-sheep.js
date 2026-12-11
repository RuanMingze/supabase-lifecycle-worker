/**
 * ============================================================================
 * Supabase Lifecycle Worker — 绵羊版 (Sheep Edition)
 * ============================================================================
 *
 * 用途
 *   通过 Cloudflare Workers Cron Triggers 向一个 Supabase 免费版项目发送
 *   低频保活请求，降低项目因「7 天低活动」被自动暂停的概率。
 *
 * 设计约束（为什么是「绵羊」）
 *   1. 每天只发 2 次请求，时间随机，两次在环上至少相隔 6 小时，不会重叠。
 *   2. 完全无状态：不依赖 KV / Durable Object / D1。随机时刻由「日期 + 种子」
 *      做确定性哈希推导，任何一个 Worker 实例在任意时刻都能算出同一组目标时刻，
 *      因此无需存储去重标记，天然幂等。
 *   3. 换取的是：部署成本接近零，配置只有 2 个必填项。
 *      代价是：请求密度低，如果 Supabase 的判定阈值高于每天 2 次真实数据库
 *      查询，这个版本救不回来。这是刻意的取舍，不是缺陷。
 *
 * 运行时
 *   Cloudflare Workers，ES Module 格式，纯 JavaScript，无 npm 依赖。
 *   兼容免费套餐（Cron 每分钟触发额度足够，本脚本 Cron 间隔为 5 分钟）。
 *
 * 许可
 *   MIT。免责声明见文末与工程内 README.md / DISCLAIMER.md。
 * ============================================================================
 */

const META = Object.freeze({
  edition: 'sheep',
  editionLabel: '绵羊版',
  editionTagline: '低频、无状态、零依赖',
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

/** Cron 触发粒度：5 分钟一格，每天 288 格。必须与 wrangler 中 crons 一致。 */
const SLOT_MINUTES = 5;
const SLOT_MS = SLOT_MINUTES * MINUTE_MS;
const SLOTS_PER_DAY = DAY_MS / SLOT_MS;

/** 两次请求在一天环上的最小间隔（格）。72 格 = 6 小时。 */
const MIN_GAP_SLOTS = 72;

/** 每轮请求数量。绵羊版固定为 2，不开放配置。 */
const SLOT_COUNT = 2;

const DEFAULT_TIMEOUT_MS = 12000;
const MAX_TIMEOUT_MS = 25000;
const MAX_TIMEOUT_BUDGET_MS = 40000;

const DEFAULT_SEED = 'supabase-lifecycle-worker';
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/* -------------------------------------------------------------------------- */
/* 基础工具                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * FNV-1a 32 位哈希。用于把「日期 + 种子」压成一个稳定的整数。
 * @param {string} input
 * @returns {number} 32 位无符号整数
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
 * mulberry32 伪随机数发生器。同一 seed 必然产出同一序列。
 * @param {string} seedText
 * @returns {() => number} 返回 [0, 1) 区间的浮点数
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
 * 读取环境变量并归一化为字符串。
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
 * 解析布尔型环境变量。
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
 * 解析整数型环境变量并夹取到区间。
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
 * 正规模 288 等取模，避免负数取模得到负值。
 * @param {number} value
 * @param {number} modulus
 * @returns {number}
 */
function positiveModulo(value, modulus) {
  return ((value % modulus) + modulus) % modulus;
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
 * 按固定时区偏移格式化时间戳。
 * @param {number} epochMs
 * @param {number} offsetMinutes
 * @returns {string}
 */
function formatClock(epochMs, offsetMinutes) {
  const shifted = new Date(epochMs + offsetMinutes * MINUTE_MS);
  const hours = shifted.getUTCHours();
  const minutes = shifted.getUTCMinutes();
  const seconds = shifted.getUTCSeconds();
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
}

/**
 * 按固定时区偏移格式化日期。
 * @param {number} epochMs
 * @param {number} offsetMinutes
 * @returns {string}
 */
function formatDate(epochMs, offsetMinutes) {
  const shifted = new Date(epochMs + offsetMinutes * MINUTE_MS);
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
}

/**
 * 把秒数格式化为人类可读的时长。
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
 * 结构化日志。Cloudflare Dashboard 中按 JSON 字段可检索。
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
 * 常量时间字符串比较，避免通过响应时间泄露 Token。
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
 * 脱敏显示密钥：只保留前 4 位与总长度。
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

/* -------------------------------------------------------------------------- */
/* 配置解析                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 判断主机是否属于允许的出站目标，防止被当成任意 SSRF 跳板。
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
  if (allowCustomHost && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)) {
    return true;
  }
  return false;
}

/**
 * 归一化 Supabase 项目 URL。
 * 用户可能填 `your-project-ref.supabase.co`，也可能填带协议的完整地址。
 * @param {string} raw
 * @returns {{ ok: boolean, baseUrl: string, error: string, autoPrefixed: boolean }}
 */
function normalizeProjectUrl(raw) {
  const value = String(raw || '').trim();
  if (value === '') {
    return { ok: false, baseUrl: '', error: '未设置 SUPABASE_URL', autoPrefixed: false };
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
    return { ok: false, baseUrl: '', error: 'SUPABASE_URL 不是合法的 URL', autoPrefixed };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, baseUrl: '', error: 'SUPABASE_URL 必须使用 https 协议', autoPrefixed };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, baseUrl: '', error: 'SUPABASE_URL 不允许包含用户名或密码', autoPrefixed };
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  const baseUrl = `${parsed.protocol}//${parsed.host}${normalizedPath}`;
  return { ok: true, baseUrl, error: '', autoPrefixed };
}

/**
 * 解析绵羊版配置。任何一项不合法都不抛异常，而是降级为「不执行」，由官网展示原因。
 * @param {Record<string, unknown>} env
 * @returns {{
 *   ok: boolean,
 *   errors: string[],
 *   warnings: string[],
 *   baseUrl: string,
 *   anonKey: string,
 *   pingPath: string,
 *   seed: string,
 *   timezoneOffsetMinutes: number,
 *   timeoutMs: number,
 *   dryRun: boolean,
 *   allowCustomHost: boolean,
 *   targetHost: string,
 *   touchesDatabase: boolean,
 *   keepaliveTable: string,
 * }}
 */
function resolveSheepConfig(env) {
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

  let targetHost = '';
  if (urlResult.ok) {
    try {
      targetHost = new URL(urlResult.baseUrl).hostname;
    } catch (error) {
      errors.push('SUPABASE_URL 主机名解析失败');
    }
    if (targetHost && !isAllowedTargetHost(targetHost, allowCustomHost)) {
      errors.push(
        `出站目标 ${targetHost} 不在允许列表内。若使用自建域名，请显式设置 ALLOW_CUSTOM_HOST=true`,
      );
    }
  }

  const anonKey = readEnv(env, 'SUPABASE_ANON_KEY', '');
  if (anonKey === '') {
    warnings.push('未设置 SUPABASE_ANON_KEY：请求将不带 apikey，很可能被 Supabase 直接拒绝，也不会产生数据库活动');
  } else if (anonKey.length < 40) {
    warnings.push('SUPABASE_ANON_KEY 长度异常，通常 anon key 是一段较长的 JWT，请确认复制完整');
  }

  const keepaliveTable = readEnv(env, 'KEEPALIVE_TABLE', '');
  let pingPath = readEnv(env, 'PING_PATH', '');

  if (pingPath === '' && keepaliveTable !== '') {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(keepaliveTable)) {
      errors.push('KEEPALIVE_TABLE 只允许字母、数字、下划线，且不能以数字开头');
    } else {
      pingPath = `/rest/v1/${keepaliveTable}?select=*&limit=1`;
    }
  }
  if (pingPath === '') {
    pingPath = '/rest/v1/';
    warnings.push(
      '未设置 PING_PATH 或 KEEPALIVE_TABLE，当前使用 /rest/v1/ 根路径。该路径只证明网关在线，通常不会产生真实数据库查询，因此很可能不计入保活活动',
    );
  }
  if (!pingPath.startsWith('/')) {
    errors.push('PING_PATH 必须以 / 开头');
  }
  if (pingPath.startsWith('//')) {
    errors.push('PING_PATH 不允许以 // 开头（会构成协议相对 URL）');
  }

  const touchesDatabase =
    keepaliveTable !== '' ||
    /^\/rest\/v1\/[A-Za-z_][A-Za-z0-9_]*/.test(pingPath) ||
    /^\/rest\/v1\/rpc\//.test(pingPath) ||
    /^\/graphql\/v1/.test(pingPath);
  if (keepaliveTable === '' && !touchesDatabase) {
    warnings.push('当前请求路径不包含表名或 RPC，无法确认会触达 Postgres，保活效果存疑');
  }

  const seed = readEnv(env, 'RANDOM_SEED', DEFAULT_SEED);
  const timezoneOffsetMinutes = readIntEnv(env, 'TIMEZONE_OFFSET_MINUTES', 0, -840, 840);
  const timeoutMs = readIntEnv(env, 'REQUEST_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, 1000, MAX_TIMEOUT_MS);
  const dryRun = readBoolEnv(env, 'DRY_RUN', false);

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    baseUrl: urlResult.baseUrl,
    anonKey,
    pingPath,
    seed,
    timezoneOffsetMinutes,
    timeoutMs,
    dryRun,
    allowCustomHost,
    targetHost,
    touchesDatabase,
    keepaliveTable,
  };
}

/* -------------------------------------------------------------------------- */
/* 调度计算（无状态、确定性）                                                   */
/* -------------------------------------------------------------------------- */

/**
 * 计算某个时区偏移下的「日序号」与「当日格序号」。
 * @param {number} epochMs
 * @param {number} offsetMinutes
 * @returns {{ dayKey: number, slot: number }}
 */
function locateSlot(epochMs, offsetMinutes) {
  const shifted = epochMs + offsetMinutes * MINUTE_MS;
  const dayKey = Math.floor(shifted / DAY_MS);
  const withinDay = shifted - dayKey * DAY_MS;
  const slot = Math.floor(withinDay / SLOT_MS);
  return { dayKey, slot };
}

/**
 * 把 (日序号, 格序号) 还原成 UTC 时间戳。
 * @param {number} dayKey
 * @param {number} slot
 * @param {number} offsetMinutes
 * @returns {number}
 */
function slotToEpochMs(dayKey, slot, offsetMinutes) {
  return dayKey * DAY_MS + slot * SLOT_MS - offsetMinutes * MINUTE_MS;
}

/**
 * 为某一天确定性地选出 SLOT_COUNT 个互不重叠的目标格。
 * 同一天、同一 seed 永远得到同一结果，因此无需任何持久化就能保证「当天只触发一次」。
 * @param {number} dayKey
 * @param {string} seed
 * @returns {number[]} 升序排列的格序号
 */
function selectDailySlots(dayKey, seed) {
  const random = createPrng(`${seed}|sheep|${dayKey}`);
  const first = Math.floor(random() * SLOTS_PER_DAY);
  const movableSpan = SLOTS_PER_DAY - MIN_GAP_SLOTS * 2;
  const distance = MIN_GAP_SLOTS + Math.floor(random() * movableSpan);
  const second = positiveModulo(first + distance, SLOTS_PER_DAY);
  const slots = [first, second];
  slots.sort((left, right) => left - right);
  return slots;
}

/**
 * 描述今天的排期与下一次执行时刻。
 * @param {ReturnType<typeof resolveSheepConfig>} config
 * @param {number} nowMs
 * @returns {{
 *   dayKey: number,
 *   slots: number[],
 *   slotsEpochMs: number[],
 *   hitSlot: number,
 *   nextEpochMs: number,
 *   nextDayOffset: number,
 * }}
 */
function describeSchedule(config, nowMs) {
  const located = locateSlot(nowMs, config.timezoneOffsetMinutes);
  const slots = selectDailySlots(located.dayKey, config.seed);
  const slotsEpochMs = slots.map((slot) =>
    slotToEpochMs(located.dayKey, slot, config.timezoneOffsetMinutes),
  );

  let nextEpochMs = Number.POSITIVE_INFINITY;
  let nextDayOffset = 0;
  for (let dayOffset = 0; dayOffset <= 2; dayOffset += 1) {
    const daySlots = selectDailySlots(located.dayKey + dayOffset, config.seed);
    for (let index = 0; index < daySlots.length; index += 1) {
      const candidate = slotToEpochMs(
        located.dayKey + dayOffset,
        daySlots[index],
        config.timezoneOffsetMinutes,
      );
      if (candidate > nowMs && candidate < nextEpochMs) {
        nextEpochMs = candidate;
        nextDayOffset = dayOffset;
      }
    }
  }

  return {
    dayKey: located.dayKey,
    slots,
    slotsEpochMs,
    hitSlot: located.slot,
    nextEpochMs: Number.isFinite(nextEpochMs) ? nextEpochMs : nowMs,
    nextDayOffset,
  };
}

/* -------------------------------------------------------------------------- */
/* 请求执行                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 执行一次保活请求。失败不抛异常，统一返回结构化结果，便于日志聚合。
 * @param {ReturnType<typeof resolveSheepConfig>} config
 * @param {{ reason: string }} options
 * @returns {Promise<{
 *   ok: boolean,
 *   status: number,
 *   method: string,
 *   path: string,
 *   durationMs: number,
 *   error: string,
 *   retryable: boolean,
 *   sample: string,
 * }>}
 */
async function performPing(config, options) {
  const startedAt = Date.now();
  const method = 'GET';
  const targetUrl = `${config.baseUrl}${config.pingPath}`;

  if (config.dryRun) {
    logEvent('info', 'ping.dry_run', {
      reason: options.reason,
      method,
      url: targetUrl,
    });
    return {
      ok: true,
      status: 0,
      method,
      path: config.pingPath,
      durationMs: 0,
      error: '',
      retryable: false,
      sample: 'dry-run: 请求未真正发出',
    };
  }

  const headers = {
    accept: 'application/json',
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'user-agent': DEFAULT_USER_AGENT,
  };
  if (config.anonKey !== '') {
    headers.apikey = config.anonKey;
    headers.authorization = `Bearer ${config.anonKey}`;
  }

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), config.timeoutMs);

  try {
    const response = await fetch(targetUrl, {
      method,
      headers,
      redirect: 'follow',
      signal: controller.signal,
    });

    let sample = '';
    try {
      const raw = await response.text();
      sample = raw.slice(0, 240);
    } catch (readError) {
      sample = `响应体读取失败: ${String(readError && readError.message)}`;
    }

    const durationMs = Date.now() - startedAt;
    const ok = response.status >= 200 && response.status < 300;
    const result = {
      ok,
      status: response.status,
      method,
      path: config.pingPath,
      durationMs,
      error: ok ? '' : `HTTP ${response.status}`,
      retryable: response.status >= 500 || response.status === 429,
      sample,
    };

    logEvent(ok ? 'info' : 'warn', 'ping.completed', {
      reason: options.reason,
      status: result.status,
      durationMs,
      ok,
      sample: sample.slice(0, 120),
    });

    return result;
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    const isAbort = error && (error.name === 'AbortError' || error.name === 'TimeoutError');
    const message = isAbort
      ? `请求超时（${config.timeoutMs}ms）`
      : `请求异常: ${String(error && error.message ? error.message : error)}`;

    logEvent('error', 'ping.failed', {
      reason: options.reason,
      durationMs,
      isAbort,
      message,
    });

    return {
      ok: false,
      status: 0,
      method,
      path: config.pingPath,
      durationMs,
      error: message,
      retryable: true,
      sample: '',
    };
  } finally {
    clearTimeout(timeoutHandle);
  }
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
 * Cron 触发时的主流程。
 * @param {{ cron?: string, scheduledTime?: number }} controller
 * @param {Record<string, unknown>} env
 * @returns {Promise<Record<string, unknown>>}
 */
async function handleScheduled(controller, env) {
  const nowMs = resolveScheduledTime(controller);
  const config = resolveSheepConfig(env);
  const cron = controller && typeof controller.cron === 'string' ? controller.cron : '';

  if (!config.ok) {
    logEvent('error', 'schedule.config_invalid', {
      cron,
      errors: config.errors,
    });
    return { ok: false, reason: 'config_invalid', errors: config.errors };
  }

  const schedule = describeSchedule(config, nowMs);
  const isTargetSlot = schedule.slots.includes(schedule.hitSlot);

  if (!isTargetSlot) {
    logEvent('info', 'schedule.skip', {
      cron,
      dayKey: schedule.dayKey,
      slot: schedule.hitSlot,
      targetSlots: schedule.slots,
    });
    return {
      ok: true,
      reason: 'not_target_slot',
      slot: schedule.hitSlot,
      targetSlots: schedule.slots,
    };
  }

  const budgetMs = Math.min(MAX_TIMEOUT_BUDGET_MS, config.timeoutMs + 2000);
  const result = await withDeadline(
    performPing(config, { reason: `slot:${schedule.hitSlot}` }),
    budgetMs,
    {
      ok: false,
      status: 0,
      method: 'GET',
      path: config.pingPath,
      durationMs: budgetMs,
      error: '整体执行超出预算，已判定失败',
      retryable: true,
      sample: '',
    },
  );

  logEvent(result.ok ? 'info' : 'warn', 'schedule.executed', {
    cron,
    dayKey: schedule.dayKey,
    slot: schedule.hitSlot,
    status: result.status,
    durationMs: result.durationMs,
    ok: result.ok,
    touchesDatabase: config.touchesDatabase,
  });

  return {
    ok: result.ok,
    reason: 'executed',
    slot: schedule.hitSlot,
    targetSlots: schedule.slots,
    status: result.status,
    durationMs: result.durationMs,
  };
}

/**
 * 给任意 Promise 套一层硬超时，防止某个环节卡死拖垮 Cron 执行窗口。
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs
 * @param {T} fallback
 * @returns {Promise<T>}
 */
function withDeadline(promise, timeoutMs, fallback) {
  return new Promise(function executor(resolve) {
    let settled = false;
    const timer = setTimeout(function onTimeout() {
      if (settled) {
        return;
      }
      settled = true;
      resolve(fallback);
    }, timeoutMs);

    promise
      .then(function onFulfilled(value) {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      })
      .catch(function onRejected(error) {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        logEvent('error', 'deadline.rejected', {
          message: String(error && error.message ? error.message : error),
        });
        resolve(fallback);
      });
  });
}

/* -------------------------------------------------------------------------- */
/* 状态汇总                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 生成 /status.json 的结构化状态。
 * @param {Record<string, unknown>} env
 * @param {number} nowMs
 * @returns {Record<string, unknown>}
 */
function buildStatusPayload(env, nowMs) {
  const config = resolveSheepConfig(env);
  const schedule = config.ok ? describeSchedule(config, nowMs) : null;

  return {
    product: META.productName,
    edition: META.edition,
    editionLabel: META.editionLabel,
    version: META.version,
    build: META.build,
    now: new Date(nowMs).toISOString(),
    cronGranularityMinutes: SLOT_MINUTES,
    config: {
      valid: config.ok,
      errors: config.errors,
      warnings: config.warnings,
      targetHost: config.targetHost,
      pingPath: config.pingPath,
      touchesDatabase: config.touchesDatabase,
      keepaliveTable: config.keepaliveTable,
      timezoneOffsetMinutes: config.timezoneOffsetMinutes,
      timeoutMs: config.timeoutMs,
      dryRun: config.dryRun,
      hasAnonKey: config.anonKey !== '',
      anonKeyMasked: maskSecret(config.anonKey),
      seedFingerprint: fnv1a(config.seed).toString(16).padStart(8, '0'),
    },
    schedule: schedule
      ? {
          dayKey: schedule.dayKey,
          slot: schedule.hitSlot,
          targetSlots: schedule.slots,
          targetLocalTimes: schedule.slotsEpochMs.map((epochMs) => ({
            epochMs,
            local: `${formatDate(epochMs, config.timezoneOffsetMinutes)} ${formatClock(
              epochMs,
              config.timezoneOffsetMinutes,
            )}`,
          })),
          nextRunEpochMs: schedule.nextEpochMs,
          nextRunLocal: `${formatDate(schedule.nextEpochMs, config.timezoneOffsetMinutes)} ${formatClock(
            schedule.nextEpochMs,
            config.timezoneOffsetMinutes,
          )}`,
          nextRunInSeconds: Math.max(0, Math.floor((schedule.nextEpochMs - nowMs) / 1000)),
        }
      : null,
    disclaimer:
      '本工具仅降低免费项目被自动暂停的概率，不构成对 Supabase 服务条款的豁免，也不保证生效。',
  };
}

/* -------------------------------------------------------------------------- */
/* HTTP 响应工具                                                               */
/* -------------------------------------------------------------------------- */

/**
 * 构造 JSON 响应。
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
 * 构造 HTML 响应。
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
 * 渲染官网 / 控制台页面。所有动态内容都经过 HTML 转义。
 * @param {Record<string, unknown>} env
 * @param {number} nowMs
 * @returns {string}
 */
function renderLanding(env, nowMs) {
  const status = buildStatusPayload(env, nowMs);
  const config = status.config;
  const schedule = status.schedule;

  const healthLabel = config.valid ? '配置可用' : '配置不可用';
  const healthClass = config.valid ? 'badge badge-ok' : 'badge badge-bad';

  const slotRows = schedule
    ? schedule.targetLocalTimes
        .map(function toRow(item, index) {
          return `<tr><td>第 ${index + 1} 次</td><td class="mono">${escapeHtml(
            item.local,
          )}</td><td class="mono dim">${escapeHtml(String(item.epochMs))}</td></tr>`;
        })
        .join('')
    : '<tr><td colspan="3" class="dim">配置不可用，无法计算排期</td></tr>';

  const warningItems =
    config.warnings.length > 0
      ? config.warnings
          .map(function toItem(text) {
            return `<li>${escapeHtml(text)}</li>`;
          })
          .join('')
      : '<li class="dim">无告警</li>';

  const errorItems =
    config.errors.length > 0
      ? config.errors
          .map(function toItem(text) {
            return `<li>${escapeHtml(text)}</li>`;
          })
          .join('')
      : '<li class="dim">无错误</li>';

  const nextRunText = schedule
    ? `${schedule.nextRunLocal}（${formatDuration(schedule.nextRunInSeconds)}后）`
    : '不可用';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>${escapeHtml(META.productName)} · ${escapeHtml(META.editionLabel)}</title>
<style>
  :root {
    --bg: #07090f;
    --bg-soft: #0d1119;
    --card: rgba(255, 255, 255, 0.035);
    --card-line: rgba(255, 255, 255, 0.08);
    --text: #e8edf6;
    --text-dim: #8b97ab;
    --text-faint: #5c6779;
    --accent: #3ddc97;
    --accent-soft: rgba(61, 220, 151, 0.12);
    --danger: #ff6b6b;
    --danger-soft: rgba(255, 107, 107, 0.12);
    --warn: #ffc861;
    --warn-soft: rgba(255, 200, 97, 0.12);
    --radius: 16px;
    --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    background:
      radial-gradient(1200px 600px at 12% -10%, rgba(61, 220, 151, 0.10), transparent 60%),
      radial-gradient(900px 500px at 92% 0%, rgba(96, 133, 255, 0.10), transparent 62%),
      var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB",
      "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif;
    font-size: 15px;
    line-height: 1.7;
    -webkit-font-smoothing: antialiased;
    min-height: 100vh;
  }
  .wrap { max-width: 1080px; margin: 0 auto; padding: 32px 22px 80px; }
  header.bar {
    display: flex; align-items: center; justify-content: space-between;
    gap: 16px; flex-wrap: wrap; padding-bottom: 26px;
    border-bottom: 1px solid var(--card-line);
  }
  .brand { display: flex; align-items: center; gap: 12px; }
  .mark {
    width: 36px; height: 36px; border-radius: 11px;
    background: linear-gradient(135deg, var(--accent), #2aa5ff);
    display: grid; place-items: center;
    font-weight: 700; font-size: 15px; color: #04120c;
    box-shadow: 0 6px 20px rgba(61, 220, 151, 0.28);
  }
  .brand-text { display: flex; flex-direction: column; line-height: 1.25; }
  .brand-text strong { font-size: 15px; letter-spacing: 0.2px; }
  .brand-text span { font-size: 12px; color: var(--text-faint); }
  .badge {
    display: inline-flex; align-items: center; gap: 7px;
    padding: 5px 12px; border-radius: 999px;
    font-size: 12px; font-weight: 600; letter-spacing: 0.2px;
    border: 1px solid transparent;
  }
  .badge::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  .badge-ok { color: var(--accent); background: var(--accent-soft); border-color: rgba(61, 220, 151, 0.28); }
  .badge-bad { color: var(--danger); background: var(--danger-soft); border-color: rgba(255, 107, 107, 0.28); }
  .badge-warn { color: var(--warn); background: var(--warn-soft); border-color: rgba(255, 200, 97, 0.28); }

  section.hero { padding: 56px 0 40px; }
  h1 {
    font-size: clamp(28px, 4.6vw, 44px);
    line-height: 1.18; margin: 0 0 16px; letter-spacing: -0.8px; font-weight: 700;
  }
  h1 .grad {
    background: linear-gradient(100deg, var(--accent) 0%, #2aa5ff 55%, #a78bfa 100%);
    -webkit-background-clip: text; background-clip: text; color: transparent;
  }
  .lede { color: var(--text-dim); font-size: 16px; max-width: 640px; margin: 0; }

  .grid { display: grid; gap: 16px; }
  .grid-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .grid-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  @media (max-width: 880px) { .grid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  @media (max-width: 560px) { .grid-4, .grid-2 { grid-template-columns: 1fr; } }

  .card {
    background: var(--card); border: 1px solid var(--card-line);
    border-radius: var(--radius); padding: 20px 20px 18px;
    backdrop-filter: blur(8px);
  }
  .card .label {
    font-size: 11px; letter-spacing: 1.1px; text-transform: uppercase;
    color: var(--text-faint); margin-bottom: 10px; font-weight: 600;
  }
  .card .value { font-size: 19px; font-weight: 650; letter-spacing: -0.2px; word-break: break-word; }
  .card .hint { font-size: 12.5px; color: var(--text-dim); margin-top: 6px; }

  h2 { font-size: 17px; margin: 44px 0 14px; letter-spacing: -0.2px; }
  h2 .idx { color: var(--text-faint); font-family: var(--mono); font-size: 13px; margin-right: 9px; }
  p { color: var(--text-dim); margin: 0 0 12px; }
  .mono { font-family: var(--mono); font-size: 13px; }
  .dim { color: var(--text-faint); }

  table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
  th, td { text-align: left; padding: 11px 12px; border-bottom: 1px solid var(--card-line); }
  th { color: var(--text-faint); font-weight: 600; font-size: 11.5px; letter-spacing: 0.8px; text-transform: uppercase; }
  tr:last-child td { border-bottom: none; }

  ul.plain { list-style: none; margin: 0; padding: 0; }
  ul.plain li {
    position: relative; padding-left: 18px; margin-bottom: 8px;
    font-size: 13.5px; color: var(--text-dim);
  }
  ul.plain li::before {
    content: ""; position: absolute; left: 2px; top: 10px;
    width: 5px; height: 5px; border-radius: 50%; background: var(--text-faint);
  }
  ul.plain.warn li::before { background: var(--warn); }
  ul.plain.err li::before { background: var(--danger); }

  pre {
    background: #060810; border: 1px solid var(--card-line); border-radius: 12px;
    padding: 16px 18px; overflow-x: auto; margin: 0 0 14px;
    font-family: var(--mono); font-size: 12.5px; line-height: 1.75; color: #c8d3e4;
  }
  code.inline {
    font-family: var(--mono); font-size: 12.5px; background: rgba(255,255,255,0.06);
    padding: 2px 6px; border-radius: 5px; color: #d7e2f3;
  }

  .notice {
    border: 1px solid rgba(255, 200, 97, 0.26); background: var(--warn-soft);
    border-radius: 12px; padding: 16px 18px; font-size: 13px; color: #e8dcc0;
  }
  .notice strong { color: var(--warn); font-weight: 650; }

  .copy-row { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; flex-wrap: wrap; }
  button.ghost {
    appearance: none; border: 1px solid var(--card-line); background: rgba(255,255,255,0.04);
    color: var(--text); font: inherit; font-size: 12.5px; font-weight: 600;
    padding: 7px 14px; border-radius: 9px; cursor: pointer; transition: all 0.16s ease;
  }
  button.ghost:hover { background: rgba(255,255,255,0.09); border-color: rgba(255,255,255,0.18); }
  button.ghost:active { transform: translateY(1px); }

  #toast {
    position: fixed; left: 50%; bottom: 34px; transform: translate(-50%, 16px);
    background: #101724; border: 1px solid rgba(61, 220, 151, 0.35);
    color: var(--text); font-size: 13px; font-weight: 550;
    padding: 11px 20px; border-radius: 11px;
    box-shadow: 0 16px 44px rgba(0, 0, 0, 0.55);
    opacity: 0; pointer-events: none; transition: opacity 0.2s ease, transform 0.2s ease;
    z-index: 99;
  }
  #toast.show { opacity: 1; transform: translate(-50%, 0); }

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
      <div class="mark">S</div>
      <div class="brand-text">
        <strong>${escapeHtml(META.productName)}</strong>
        <span>${escapeHtml(META.editionLabel)} · v${escapeHtml(META.version)}</span>
      </div>
    </div>
    <span class="${healthClass}">${escapeHtml(healthLabel)}</span>
  </header>

  <section class="hero">
    <h1>每天两次<span class="grad">随机心跳</span>，<br />把免费项目从休眠边缘拉回来。</h1>
    <p class="lede">
      当前运行的是绵羊版：每天两个随机时刻，间隔至少 6 小时，互不重叠。
      调度完全由「日期 + 种子」确定性推导，不依赖任何外部存储，重启、迁移、多实例并发都不会重复执行。
    </p>
  </section>

  <div class="grid grid-4">
    <div class="card">
      <div class="label">运行模式</div>
      <div class="value">${escapeHtml(META.editionLabel)}</div>
      <div class="hint">${escapeHtml(META.editionTagline)}</div>
    </div>
    <div class="card">
      <div class="label">Cron 粒度</div>
      <div class="value">${SLOT_MINUTES} 分钟</div>
      <div class="hint">每天 ${SLOTS_PER_DAY} 格，命中 ${SLOT_COUNT} 格</div>
    </div>
    <div class="card">
      <div class="label">下次执行</div>
      <div class="value" style="font-size:15px;">${escapeHtml(nextRunText)}</div>
      <div class="hint">按 UTC 偏移 ${config.timezoneOffsetMinutes} 分钟计算</div>
    </div>
    <div class="card">
      <div class="label">数据库触达</div>
      <div class="value" style="color:${config.touchesDatabase ? 'var(--accent)' : 'var(--warn)'};">${config.touchesDatabase ? '已确认' : '未确认'}</div>
      <div class="hint">${config.touchesDatabase ? '请求路径会进入 PostgREST' : '根路径请求通常不计入活动'}</div>
    </div>
  </div>

  <h2><span class="idx">01</span>今日排期</h2>
  <div class="card" style="padding:6px 8px;">
    <table>
      <thead><tr><th>次序</th><th>本地时间</th><th>UTC 毫秒</th></tr></thead>
      <tbody>${slotRows}</tbody>
    </table>
  </div>

  <h2><span class="idx">02</span>请求目标</h2>
  <div class="card">
    <table>
      <tbody>
        <tr><td class="dim" style="width:180px;">目标主机</td><td class="mono">${escapeHtml(config.targetHost || '未配置')}</td></tr>
        <tr><td class="dim">请求路径</td><td class="mono">${escapeHtml(config.pingPath || '未配置')}</td></tr>
        <tr><td class="dim">Anon Key</td><td class="mono">${escapeHtml(config.anonKeyMasked)}</td></tr>
        <tr><td class="dim">单次超时</td><td class="mono">${config.timeoutMs} ms</td></tr>
        <tr><td class="dim">试运行</td><td class="mono">${config.dryRun ? '开启（只记录不发送）' : '关闭'}</td></tr>
        <tr><td class="dim">种子指纹</td><td class="mono">${escapeHtml(config.seedFingerprint)}</td></tr>
      </tbody>
    </table>
  </div>

  <h2><span class="idx">03</span>配置检查</h2>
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

  <h2><span class="idx">04</span>部署步骤</h2>
  <div class="card">
    <ul class="plain">
      <li>在 Cloudflare Dashboard 新建 Worker，把 <code class="inline">worker-sheep.js</code> 全文粘贴进去并部署。</li>
      <li>进入该 Worker 的 <code class="inline">Settings → Variables and Secrets</code>，添加 <code class="inline">SUPABASE_URL</code>，值为 <code class="inline">your-project-ref.supabase.co</code>（不带协议也可以，脚本会自动补 https）。</li>
      <li>添加 <code class="inline">SUPABASE_ANON_KEY</code>，值为项目 Settings → API 里的 anon public key。没有它，请求在网关层就会被拒绝。</li>
      <li>推荐添加 <code class="inline">KEEPALIVE_TABLE</code>，填一张真实存在的表名，脚本会自动拼成 <code class="inline">/rest/v1/&lt;表名&gt;?select=*&amp;limit=1</code>，这是唯一能确认触达 Postgres 的写法。</li>
      <li>进入 <code class="inline">Settings → Triggers → Cron Triggers</code>，添加 <code class="inline">*/5 * * * *</code>。粒度必须与脚本内的 5 分钟保持一致。</li>
    </ul>
  </div>

  <h2><span class="idx">05</span>手动触发</h2>
  <p>设置环境变量 <code class="inline">TRIGGER_TOKEN</code> 后，可访问 <code class="inline">/run?token=你的Token</code> 强制执行一次，用于验证密钥和路径是否正确。未设置该变量时接口关闭。</p>

  <h2><span class="idx">06</span>已知边界</h2>
  <div class="notice">
    <strong>这不是万能药。</strong>
    Supabase 官方口径是「过去一周内每天有若干次真实的数据库请求」才稳妥，且明确说明未真正到达 Postgres 的请求不算活动。
    每天 2 次的密度处在官方建议的下沿，项目本身有真实流量时它能兜底；完全零流量的项目，它可能仍然救不回来。
    官方还保留「低活动」判定阈值不公开的权利，本工具无法保证结果。要彻底消除暂停风险，唯一确定的做法是升级到 Pro 计划。
  </div>

  <h2><span class="idx">07</span>免责声明</h2>
  <p>
    本 Worker 是一个通用 HTTP 调度器，仅向你自己拥有或已获授权的 Supabase 项目发送读请求。
    使用者需自行确认其行为符合 Supabase 服务条款及所在地法律法规；因滥用、高频请求、伪造请求头等导致的
    项目封禁、账号风控、IP 拦截、数据损失，由使用者自行承担。作者不对可用性、时效性或任何间接损失作出承诺。
  </p>

  <footer>
    <span>${escapeHtml(META.productName)} · ${escapeHtml(META.editionLabel)} · v${escapeHtml(META.version)}</span>
    <span>构建于 ${escapeHtml(META.build)} · 无状态调度 · 无第三方依赖</span>
  </footer>
</div>
<div id="toast" role="status" aria-live="polite"></div>
<script>
  (function () {
    var toast = document.getElementById('toast');
    var toastTimer = null;
    function showToast(message) {
      if (!toast) { return; }
      toast.textContent = message;
      toast.classList.add('show');
      if (toastTimer) { clearTimeout(toastTimer); }
      toastTimer = setTimeout(function () { toast.classList.remove('show'); }, 2200);
    }
    document.addEventListener('click', function (event) {
      var target = event.target;
      if (!target || target.tagName !== 'BUTTON' || !target.hasAttribute('data-copy')) { return; }
      var text = target.getAttribute('data-copy') || '';
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          showToast('已复制到剪贴板');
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

/**
 * HTML 转义，防止配置内容注入页面。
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

/* -------------------------------------------------------------------------- */
/* 路由                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * 手动触发：需要 TRIGGER_TOKEN 匹配，否则拒绝。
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
    logEvent('warn', 'manual_run.unauthorized', {
      hasToken: provided !== '',
    });
    return jsonResponse({ ok: false, error: 'unauthorized' }, 401);
  }

  const nowMs = Date.now();
  const config = resolveSheepConfig(env);
  if (!config.ok) {
    return jsonResponse(
      { ok: false, error: 'config_invalid', errors: config.errors, warnings: config.warnings },
      400,
    );
  }

  const result = await performPing(config, { reason: 'manual' });
  return jsonResponse(
    {
      ok: result.ok,
      reason: 'manual',
      status: result.status,
      durationMs: result.durationMs,
      path: result.path,
      error: result.error,
      sample: result.sample,
      at: new Date(nowMs).toISOString(),
    },
    result.ok ? 200 : 502,
  );
}

export default {
  /**
   * HTTP 入口：官网、健康检查、状态、手动触发。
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
        message: '可用路径：/（官网）、/healthz、/status.json、/run?token=…',
      },
      404,
    );
  },

  /**
   * Cron 入口。
   * @param {{ cron?: string, scheduledTime?: number }} controller
   * @param {Record<string, unknown>} env
   * @param {{ waitUntil: (promise: Promise<unknown>) => void }} context
   * @returns {Promise<void>}
   */
  async scheduled(controller, env, context) {
    const task = handleScheduled(controller, env).catch(function onFailure(error) {
      logEvent('error', 'schedule.unhandled', {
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
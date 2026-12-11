/**
 * 工程自检脚本。
 * 运行：node tests/verify.mjs （或 pnpm verify）
 *
 * 覆盖范围：
 *   1. 两个 Worker 模块可以被解析与导入（语法层）
 *   2. 路由返回正确的状态码与内容类型
 *   3. 配置解析对合法 / 非法输入给出明确结论
 *   4. 无状态调度在目标时刻命中、在非目标时刻跳过
 *   5. 手动触发接口的鉴权与 dry-run 路径
 */

import assert from 'node:assert/strict';

import sheepWorker from '../worker-sheep.js';
import foxWorker from '../worker-fox.js';

const BASE_ENV = {
  SUPABASE_URL: 'your-project-ref.supabase.co',
  SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.fake-anon-key-for-verification-only',
  DRY_RUN: 'true',
  TRIGGER_TOKEN: 'verify-token',
};

const FOX_VALID_CONFIG = JSON.stringify({
  version: 1,
  cycleDays: 3,
  cycleJitterMinutes: 90,
  randomizeIp: false,
  randomizeUserAgent: true,
  waves: [
    {
      id: 'opening-burst',
      offsetSeconds: 0,
      concurrency: 2,
      requests: [
        { name: 'storage', method: 'GET', path: '/storage/v1/bucket' },
        { name: 'rest', method: 'GET', path: '/rest/v1/keepalive?select=*&limit=1' },
      ],
    },
    {
      id: 'followup',
      offsetSeconds: 300,
      concurrency: 1,
      gapMs: 1000,
      jitterSeconds: 10,
      requests: [
        { name: 'rpc', method: 'POST', path: '/rest/v1/rpc/heartbeat', body: {} },
      ],
    },
  ],
});

const results = [];

/**
 * 记录一条断言结果。
 * @param {string} name
 * @param {() => Promise<void> | void} fn
 */
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true, error: '' });
  } catch (error) {
    results.push({ name, ok: false, error: String(error && error.message ? error.message : error) });
  }
}

/**
 * 构造请求。
 * @param {string} path
 * @param {string} method
 * @returns {Request}
 */
function makeRequest(path, method) {
  return new Request(`https://lifecycle.example.workers.dev${path}`, {
    method: method || 'GET',
  });
}

/**
 * 构造 Cron 上下文。
 * @returns {{ waitUntil: (promise: Promise<unknown>) => void, settled: Promise<unknown>[] }}
 */
function makeContext() {
  const settled = [];
  return {
    settled,
    waitUntil(promise) {
      settled.push(promise);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 1. 模块形状                                                                 */
/* -------------------------------------------------------------------------- */

await test('绵羊版导出 default.fetch 与 default.scheduled', () => {
  assert.equal(typeof sheepWorker.fetch, 'function');
  assert.equal(typeof sheepWorker.scheduled, 'function');
});

await test('狐狸版导出 default.fetch 与 default.scheduled', () => {
  assert.equal(typeof foxWorker.fetch, 'function');
  assert.equal(typeof foxWorker.scheduled, 'function');
});

/* -------------------------------------------------------------------------- */
/* 2. 绵羊版路由                                                               */
/* -------------------------------------------------------------------------- */

await test('绵羊版：缺配置时官网页返回 200 并提示缺少 SUPABASE_URL', async () => {
  const response = await sheepWorker.fetch(makeRequest('/'), {}, makeContext());
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /text\/html/);
  const html = await response.text();
  assert.ok(html.includes('未设置 SUPABASE_URL'), '官网应显示缺失项');
  assert.ok(html.includes('免责声明'), '官网应包含免责声明');
});

await test('绵羊版：/healthz 返回 ok', async () => {
  const response = await sheepWorker.fetch(makeRequest('/healthz'), {}, makeContext());
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.edition, 'sheep');
});

await test('绵羊版：合法配置下 /status.json 判定为可用', async () => {
  const env = { ...BASE_ENV, KEEPALIVE_TABLE: 'keepalive' };
  const response = await sheepWorker.fetch(makeRequest('/status.json'), env, makeContext());
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.config.valid, true, `期望配置可用，实际错误：${body.config.errors.join('; ')}`);
  assert.equal(body.config.touchesDatabase, true);
  assert.ok(body.schedule, '应有排期');
  assert.equal(body.schedule.targetSlots.length, 2);
  assert.ok(body.schedule.nextRunInSeconds >= 0);
});

await test('绵羊版：两次执行在一天内不重叠（间隔 >= 6 小时）', async () => {
  const env = { ...BASE_ENV, KEEPALIVE_TABLE: 'keepalive', TIMEZONE_OFFSET_MINUTES: '480' };
  const response = await sheepWorker.fetch(makeRequest('/status.json'), env, makeContext());
  const body = await response.json();
  const [first, second] = body.schedule.targetSlots;
  const cyclicGap = Math.min(second - first, 288 - (second - first));
  assert.ok(cyclicGap >= 72, `间隔 ${cyclicGap} 格，低于 72 格`);
});

await test('绵羊版：/run 未配置 TRIGGER_TOKEN 时返回 403', async () => {
  const env = { ...BASE_ENV };
  delete env.TRIGGER_TOKEN;
  const response = await sheepWorker.fetch(makeRequest('/run'), env, makeContext());
  assert.equal(response.status, 403);
});

await test('绵羊版：/run Token 错误时返回 401', async () => {
  const response = await sheepWorker.fetch(makeRequest('/run?token=wrong'), BASE_ENV, makeContext());
  assert.equal(response.status, 401);
});

await test('绵羊版：/run Token 正确时 dry-run 成功', async () => {
  const env = { ...BASE_ENV, KEEPALIVE_TABLE: 'keepalive' };
  const response = await sheepWorker.fetch(
    makeRequest('/run?token=verify-token'),
    env,
    makeContext(),
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.reason, 'manual');
});

await test('绵羊版：未知路径返回 404 JSON', async () => {
  const response = await sheepWorker.fetch(makeRequest('/nope'), {}, makeContext());
  assert.equal(response.status, 404);
  const body = await response.json();
  assert.equal(body.error, 'not_found');
});

/* -------------------------------------------------------------------------- */
/* 3. 绵羊版调度命中                                                           */
/* -------------------------------------------------------------------------- */

await test('绵羊版：一天 288 个 Cron 时刻中恰好命中 2 次', async () => {
  const env = { ...BASE_ENV, KEEPALIVE_TABLE: 'keepalive' };
  const dayKey = 20;
  const dayStart = dayKey * 86400000;
  let executed = 0;
  let skipped = 0;
  const hitSlots = [];

  for (let slot = 0; slot < 288; slot += 1) {
    const scheduledTime = dayStart + slot * 300000;
    const outcome = await sheepWorker.scheduled(
      { cron: '*/5 * * * *', scheduledTime },
      env,
    );
    if (outcome.reason === 'executed') {
      executed += 1;
      hitSlots.push(slot);
    } else {
      skipped += 1;
    }
  }

  assert.equal(executed, 2, `应命中 2 次，实际 ${executed} 次`);
  assert.equal(skipped, 286);
  const gap = Math.min(hitSlots[1] - hitSlots[0], 288 - (hitSlots[1] - hitSlots[0]));
  assert.ok(gap >= 72, `命中间隔 ${gap} 格，低于 72 格`);
});

await test('绵羊版：同一时刻重复触发结果一致（幂等）', async () => {
  const env = { ...BASE_ENV, KEEPALIVE_TABLE: 'keepalive' };
  const scheduledTime = 20 * 86400000 + 37 * 300000;
  const first = await sheepWorker.scheduled({ cron: '*/5 * * * *', scheduledTime }, env);
  const second = await sheepWorker.scheduled({ cron: '*/5 * * * *', scheduledTime }, env);
  assert.equal(first.reason, second.reason);
  assert.equal(first.slot, second.slot);
});

await test('绵羊版：非法 URL 时调度直接拒绝执行', async () => {
  const env = { ...BASE_ENV, SUPABASE_URL: 'ftp://example.com' };
  const outcome = await sheepWorker.scheduled(
    { cron: '*/5 * * * *', scheduledTime: 20 * 86400000 },
    env,
  );
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'config_invalid');
});

/* -------------------------------------------------------------------------- */
/* 4. 狐狸版配置校验                                                           */
/* -------------------------------------------------------------------------- */

await test('狐狸版：缺少 FOX_CONFIG 时官网给出明确错误', async () => {
  const response = await foxWorker.fetch(makeRequest('/'), BASE_ENV, makeContext());
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes('未设置 FOX_CONFIG'), '应提示缺少 FOX_CONFIG');
});

await test('狐狸版：合法配置判定为可用', async () => {
  const env = { ...BASE_ENV, FOX_CONFIG: FOX_VALID_CONFIG };
  const response = await foxWorker.fetch(makeRequest('/status.json'), env, makeContext());
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.config.valid, true, `错误：${body.config.errors.join('; ')}`);
  assert.equal(body.config.cycleDays, 3);
  assert.equal(body.config.totalRequests, 3);
  assert.ok(body.schedule.upcoming.length > 0, '应存在后续计划');
});

await test('狐狸版：waves 为空数组时报错', async () => {
  const env = {
    ...BASE_ENV,
    FOX_CONFIG: JSON.stringify({ version: 1, cycleDays: 3, waves: [] }),
  };
  const response = await foxWorker.fetch(makeRequest('/status.json'), env, makeContext());
  const body = await response.json();
  assert.equal(body.config.valid, false);
  assert.ok(body.config.errors.some((item) => item.includes('waves')));
});

await test('狐狸版：两个波次对齐到同一分钟时报错', async () => {
  const env = {
    ...BASE_ENV,
    FOX_CONFIG: JSON.stringify({
      version: 1,
      cycleDays: 2,
      waves: [
        { id: 'a', offsetSeconds: 0, requests: [{ path: '/rest/v1/x?select=*&limit=1' }] },
        { id: 'b', offsetSeconds: 20, requests: [{ path: '/rest/v1/x?select=*&limit=1' }] },
      ],
    }),
  };
  const response = await foxWorker.fetch(makeRequest('/status.json'), env, makeContext());
  const body = await response.json();
  assert.equal(body.config.valid, false);
  assert.ok(body.config.errors.some((item) => item.includes('同一分钟')));
});

await test('狐狸版：offsetSeconds 不是 60 的倍数时产生告警并自动对齐', async () => {
  const env = {
    ...BASE_ENV,
    FOX_CONFIG: JSON.stringify({
      version: 1,
      cycleDays: 2,
      waves: [
        { id: 'a', offsetSeconds: 95, requests: [{ path: '/rest/v1/x?select=*&limit=1' }] },
      ],
    }),
  };
  const response = await foxWorker.fetch(makeRequest('/status.json'), env, makeContext());
  const body = await response.json();
  assert.equal(body.config.valid, true);
  assert.ok(body.config.warnings.some((item) => item.includes('已对齐到 120')));
  assert.equal(body.config.waves[0].offsetSeconds, 120);
});

await test('狐狸版：禁止的方法被拒绝', async () => {
  const env = {
    ...BASE_ENV,
    FOX_CONFIG: JSON.stringify({
      version: 1,
      cycleDays: 2,
      waves: [
        { id: 'a', offsetSeconds: 0, requests: [{ method: 'DELETE', path: '/rest/v1/x' }] },
      ],
    }),
  };
  const response = await foxWorker.fetch(makeRequest('/status.json'), env, makeContext());
  const body = await response.json();
  assert.equal(body.config.valid, false);
  assert.ok(body.config.errors.some((item) => item.includes('method')));
});

await test('狐狸版：整轮偏移加抖动越过周期边界时报错', async () => {
  const env = {
    ...BASE_ENV,
    FOX_CONFIG: JSON.stringify({
      version: 1,
      cycleDays: 1,
      cycleJitterMinutes: 600,
      waves: [
        { id: 'a', offsetSeconds: 82800, requests: [{ path: '/rest/v1/x?select=*&limit=1' }] },
      ],
    }),
  };
  const response = await foxWorker.fetch(makeRequest('/status.json'), env, makeContext());
  const body = await response.json();
  assert.equal(body.config.valid, false);
  assert.ok(body.config.errors.some((item) => item.includes('本轮边界')));
});

await test('狐狸版：单轮总请求数超限时报错', async () => {
  const waves = [];
  for (let index = 0; index < 5; index += 1) {
    const requests = [];
    for (let inner = 0; inner < 16; inner += 1) {
      requests.push({ path: '/rest/v1/x?select=*&limit=1' });
    }
    waves.push({ id: `w${index}`, offsetSeconds: index * 60, requests });
  }
  const env = {
    ...BASE_ENV,
    FOX_CONFIG: JSON.stringify({ version: 1, cycleDays: 3, waves }),
  };
  const response = await foxWorker.fetch(makeRequest('/status.json'), env, makeContext());
  const body = await response.json();
  assert.equal(body.config.valid, false);
  assert.ok(body.config.errors.some((item) => item.includes('总请求数')));
});

await test('狐狸版：只有 storage 请求时给出「可能不计入活动」告警', async () => {
  const env = {
    ...BASE_ENV,
    FOX_CONFIG: JSON.stringify({
      version: 1,
      cycleDays: 2,
      waves: [
        { id: 'a', offsetSeconds: 0, requests: [{ path: '/storage/v1/bucket' }] },
      ],
    }),
  };
  const response = await foxWorker.fetch(makeRequest('/status.json'), env, makeContext());
  const body = await response.json();
  assert.equal(body.config.valid, true);
  assert.ok(body.config.warnings.some((item) => item.includes('无法确认会触达 Postgres')));
});

/* -------------------------------------------------------------------------- */
/* 5. 狐狸版调度命中                                                           */
/* -------------------------------------------------------------------------- */

await test('狐狸版：命中波次时刻时执行，未命中时跳过', async () => {
  const env = { ...BASE_ENV, FOX_CONFIG: FOX_VALID_CONFIG };
  const statusResponse = await foxWorker.fetch(makeRequest('/status.json'), env, makeContext());
  const statusBody = await statusResponse.json();
  const upcoming = statusBody.schedule.upcoming;
  assert.ok(upcoming.length > 0, '应有后续计划');
  const targetWave = upcoming[0];

  const hit = await foxWorker.scheduled(
    { cron: '* * * * *', scheduledTime: targetWave.atMs },
    env,
  );
  assert.equal(hit.reason, 'executed');
  assert.ok(hit.waves.length >= 1);
  assert.ok(hit.waves.some((item) => item.wave === targetWave.id));

  const miss = await foxWorker.scheduled(
    { cron: '* * * * *', scheduledTime: targetWave.atMs + 120000 },
    env,
  );
  assert.equal(miss.reason, 'no_wave_due');
});

await test('狐狸版：重复投递同一 scheduledTime 只执行同一批波次', async () => {
  const env = { ...BASE_ENV, FOX_CONFIG: FOX_VALID_CONFIG };
  const statusResponse = await foxWorker.fetch(makeRequest('/status.json'), env, makeContext());
  const statusBody = await statusResponse.json();
  const targetWave = statusBody.schedule.upcoming[0];
  assert.ok(targetWave, '应有后续计划');
  const first = await foxWorker.scheduled(
    { cron: '* * * * *', scheduledTime: targetWave.atMs },
    env,
  );
  const second = await foxWorker.scheduled(
    { cron: '* * * * *', scheduledTime: targetWave.atMs },
    env,
  );
  assert.deepEqual(
    first.waves.map((item) => item.wave),
    second.waves.map((item) => item.wave),
  );
});

/* -------------------------------------------------------------------------- */
/* 6. 狐狸版手动触发                                                           */
/* -------------------------------------------------------------------------- */

await test('狐狸版：/run 指定波次时 dry-run 成功', async () => {
  const env = { ...BASE_ENV, FOX_CONFIG: FOX_VALID_CONFIG };
  const response = await foxWorker.fetch(
    makeRequest('/run?token=verify-token&wave=opening-burst'),
    env,
    makeContext(),
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.waves.length, 1);
  assert.equal(body.waves[0].wave, 'opening-burst');
  assert.equal(body.waves[0].results.length, 2);
});

await test('狐狸版：/run 指定不存在的波次返回 404', async () => {
  const env = { ...BASE_ENV, FOX_CONFIG: FOX_VALID_CONFIG };
  const response = await foxWorker.fetch(
    makeRequest('/run?token=verify-token&wave=missing'),
    env,
    makeContext(),
  );
  assert.equal(response.status, 404);
  const body = await response.json();
  assert.equal(body.error, 'wave_not_found');
  assert.ok(Array.isArray(body.available));
});

await test('狐狸版：/run 未带 Token 返回 401', async () => {
  const env = { ...BASE_ENV, FOX_CONFIG: FOX_VALID_CONFIG };
  const response = await foxWorker.fetch(makeRequest('/run'), env, makeContext());
  assert.equal(response.status, 401);
});

/* -------------------------------------------------------------------------- */
/* 7. 通用行为                                                                 */
/* -------------------------------------------------------------------------- */

await test('两个版本都拒绝非 GET 方法（405）', async () => {
  const sheepResponse = await sheepWorker.fetch(makeRequest('/', 'POST'), {}, makeContext());
  assert.equal(sheepResponse.status, 405);
  const foxResponse = await foxWorker.fetch(makeRequest('/', 'POST'), {}, makeContext());
  assert.equal(foxResponse.status, 405);
});

await test('两个版本都对 OPTIONS 返回 204', async () => {
  const sheepResponse = await sheepWorker.fetch(makeRequest('/', 'OPTIONS'), {}, makeContext());
  assert.equal(sheepResponse.status, 204);
  const foxResponse = await foxWorker.fetch(makeRequest('/', 'OPTIONS'), {}, makeContext());
  assert.equal(foxResponse.status, 204);
});

await test('官网不会泄露完整 anon key', async () => {
  const env = { ...BASE_ENV, KEEPALIVE_TABLE: 'keepalive' };
  const response = await sheepWorker.fetch(makeRequest('/'), env, makeContext());
  const html = await response.text();
  assert.ok(!html.includes(BASE_ENV.SUPABASE_ANON_KEY), '页面不应包含完整密钥');
});

await test('非 supabase.co 域名默认被拒绝', async () => {
  const env = { ...BASE_ENV, SUPABASE_URL: 'https://evil.example.com' };
  const response = await sheepWorker.fetch(makeRequest('/status.json'), env, makeContext());
  const body = await response.json();
  assert.equal(body.config.valid, false);
  assert.ok(body.config.errors.some((item) => item.includes('不在允许列表')));
});

await test('开启 ALLOW_CUSTOM_HOST 后自定义域名被放行', async () => {
  const env = {
    ...BASE_ENV,
    SUPABASE_URL: 'https://db.my-own-domain.dev',
    ALLOW_CUSTOM_HOST: 'true',
    KEEPALIVE_TABLE: 'keepalive',
  };
  const response = await sheepWorker.fetch(makeRequest('/status.json'), env, makeContext());
  const body = await response.json();
  assert.equal(body.config.valid, true, `错误：${body.config.errors.join('; ')}`);
});

await test('Cron 上下文缺失 waitUntil 时仍可正常执行', async () => {
  const env = { ...BASE_ENV, KEEPALIVE_TABLE: 'keepalive' };
  await assert.doesNotReject(async () => {
    await sheepWorker.scheduled({ cron: '*/5 * * * *', scheduledTime: 20 * 86400000 }, env, {});
  });
});

await test('两个版本的官网内联脚本语法正确', async () => {
  const cases = [
    { name: 'sheep', worker: sheepWorker, env: { ...BASE_ENV, KEEPALIVE_TABLE: 'keepalive' } },
    { name: 'fox', worker: foxWorker, env: { ...BASE_ENV, FOX_CONFIG: FOX_VALID_CONFIG } },
  ];
  for (const item of cases) {
    const response = await item.worker.fetch(makeRequest('/'), item.env, makeContext());
    const html = await response.text();
    assert.ok(html.startsWith('<!DOCTYPE html>'), `${item.name} 缺少 doctype`);
    assert.ok(html.includes('</html>'), `${item.name} 文档未闭合`);
    assert.ok(!html.includes('undefined'), `${item.name} 渲染出现 undefined`);
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
    assert.ok(scripts.length > 0, `${item.name} 缺少内联脚本`);
    for (const code of scripts) {
      assert.doesNotThrow(() => new Function(code), `${item.name} 内联脚本存在语法错误`);
    }
    const openBraces = (html.match(/\{/g) || []).length;
    const closeBraces = (html.match(/\}/g) || []).length;
    assert.equal(openBraces, closeBraces, `${item.name} 花括号不平衡`);
  }
});

await test('两个版本的官网都包含免责声明', async () => {
  const sheepResponse = await sheepWorker.fetch(makeRequest('/'), BASE_ENV, makeContext());
  const sheepHtml = await sheepResponse.text();
  assert.ok(sheepHtml.includes('免责声明'));
  const foxResponse = await foxWorker.fetch(makeRequest('/'), BASE_ENV, makeContext());
  const foxHtml = await foxResponse.text();
  assert.ok(foxHtml.includes('免责声明'));
});

/* -------------------------------------------------------------------------- */
/* 汇总                                                                        */
/* -------------------------------------------------------------------------- */

const failed = results.filter((item) => !item.ok);
const passed = results.length - failed.length;

for (const item of results) {
  const mark = item.ok ? 'PASS' : 'FAIL';
  process.stdout.write(`[${mark}] ${item.name}\n`);
  if (!item.ok) {
    process.stdout.write(`       ${item.error}\n`);
  }
}

process.stdout.write(`\n共 ${results.length} 项，通过 ${passed} 项，失败 ${failed.length} 项\n`);

if (failed.length > 0) {
  process.exitCode = 1;
}
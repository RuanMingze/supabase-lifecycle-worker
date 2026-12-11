# Supabase Lifecycle Worker

用 Cloudflare Workers Cron Triggers 给 Supabase 免费版项目发保活请求，降低项目因「7 天低活动」被自动暂停的概率。

纯 JavaScript，ES Module 格式，无 npm 依赖，不需要 KV / Durable Object / D1。两个版本各自单文件，复制粘贴即可部署。

> **这不是 Supabase 的官方方案，也不是暂停问题的根治手段。** 部署前请先读 [DISCLAIMER.md](./DISCLAIMER.md)。

---

## 它解决的问题

Supabase 官方文档写明：Free 计划项目在 7 天低活动后会被暂停，暂停后 1 年内可在控制台点击 Resume 恢复，付费计划不受此限制。官方给出的建议量级是「过去一周内每天有若干次真实的数据库请求」，并且明确说明——**没有真正到达 Postgres 的请求不算活动**。

所以保活的难点不在「发请求」，而在「发能让数据库真正执行的请求」。这个工程的两个版本就是两种取舍。

---

## 两个版本

| | 绵羊版 `worker-sheep.js` | 狐狸版 `worker-fox.js` |
|---|---|---|
| 触发密度 | 每天 2 次，随机时刻 | 自定义：N 天一轮 × 多波次 |
| 随机时刻 | 内置，环上间隔 ≥ 6 小时 | `cycleJitterMinutes` + 每波 `jitterSeconds` |
| 并发控制 | 无（单请求） | 每波 `concurrency` 1–8 + `gapMs` |
| 目标路径 | 单一 `PING_PATH` / `KEEPALIVE_TABLE` | 每条请求独立配置 method/path/body |
| 随机 UA | 固定 | 可开启，从 UA 池轮换 |
| 随机出口标识 | 无 | `randomizeIp`（默认关闭，见下文说明） |
| 必填变量 | `SUPABASE_URL` | `SUPABASE_URL`、`FOX_CONFIG` |
| Cron | `*/5 * * * *` | `* * * * *` |
| 救得了休眠吗 | **大概率救不回来** | 配置正确可以，配置错误会两头落空 |

绵羊版的定位是「成本最低的兜底」：它可能不够，但几乎不会出错。狐狸版的定位是「可控的精确投放」：它把全部判断权交给你的 JSON，配错了就是你的配置在跑，不是代码在跑。

---

## 快速开始（Dashboard，无需本地环境）

1. Cloudflare Dashboard → Workers & Pages → Create → Worker。
2. 把 `worker-sheep.js` 或 `worker-fox.js` 的**全文**粘进编辑器，Deploy。
3. 进入该 Worker → Settings → Variables and Secrets，按下表添加变量。密钥类（anon key、token）请选 **Secret** 类型。
4. Settings → Triggers → Cron Triggers，按版本添加对应表达式。
5. 浏览器打开 Worker 域名，官网页面会直接告诉你配置是否可用、下一次什么时候执行。

### 环境变量

| 变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `SUPABASE_URL` | 是 | — | 如 `your-project-ref.supabase.co`。不带协议会自动补 `https://`，带非 http(s) 协议会被拒绝 |
| `SUPABASE_ANON_KEY` | 建议 | — | 项目 Settings → API 的 anon public key。缺失时请求会在网关层被拒，不产生数据库活动 |
| `KEEPALIVE_TABLE` | 绵羊版建议 | — | 真实表名，自动拼成 `/rest/v1/<表>?select=*&limit=1` |
| `PING_PATH` | — | `/rest/v1/` | 自定义路径，优先级高于 `KEEPALIVE_TABLE` |
| `FOX_CONFIG` | 狐狸版必填 | — | 波次编排 JSON，见下节 |
| `RANDOM_SEED` | 否 | `supabase-lifecycle-worker` | 参与调度哈希，换掉就换一套随机时刻 |
| `TIMEZONE_OFFSET_MINUTES` | 否 | `0` | 仅影响官网展示的本地时间，不影响执行时刻 |
| `REQUEST_TIMEOUT_MS` | 否 | `10000` | 单请求超时，上限 25000 |
| `DRY_RUN` | 否 | `false` | 开启后只记录目标 URL，不真正发请求。首次部署建议先开 |
| `TRIGGER_TOKEN` | 否 | — | 设置后可用 `/run?token=…` 手动触发，未设置则接口关闭 |
| `USER_AGENT_POOL` | 否 | 内置 6 条 | 每行一个 UA，覆盖内置池 |
| `ALLOW_CUSTOM_HOST` | 否 | `false` | 允许非 `*.supabase.co` 目标，用于自建域名 |

四条路由：`/` 官网、`/healthz` 存活检查、`/status.json` 结构化状态、`/run` 手动触发。

---

## 狐狸版配置详解

`FOX_CONFIG` 是一个 JSON 字符串（不是文件）。完整模板见 [config/fox-config.example.json](./config/fox-config.example.json)。

```json
{
  "version": 1,
  "cycleDays": 3,
  "cycleJitterMinutes": 90,
  "randomizeIp": false,
  "randomizeUserAgent": true,
  "waves": [
    {
      "id": "opening-burst",
      "offsetSeconds": 0,
      "concurrency": 2,
      "requests": [
        { "name": "storage", "method": "GET", "path": "/storage/v1/bucket" },
        { "name": "rest",    "method": "GET", "path": "/rest/v1/keepalive?select=*&limit=1" }
      ]
    },
    {
      "id": "followup",
      "offsetSeconds": 300,
      "concurrency": 1,
      "gapMs": 8000,
      "jitterSeconds": 20,
      "requests": [
        { "name": "rpc", "method": "POST", "path": "/rest/v1/rpc/heartbeat", "body": {} }
      ]
    }
  ]
}
```

这段配置的含义：每 3 天一轮，本轮起点在周期内随机后移 0–90 分钟；起点一到就并发 2 个请求（storage 接口 + REST 表读），5 分钟后单线程依次发 1 个 RPC 请求，两次请求之间隔 8 秒，波次启动前再随机延迟 0–20 秒。

### 字段边界

| 字段 | 范围 | 超范围的行为 |
|---|---|---|
| `cycleDays` | 1–30 整数 | 直接报错，不执行 |
| `cycleJitterMinutes` | 0–1440 | 超出夹取并告警 |
| `waves[]` | 1–32 个 | 直接报错 |
| `offsetSeconds` | 0 ≤ x < 周期秒数 | 越界报错；非 60 倍数自动对齐并告警 |
| `concurrency` | 1–8 | 超出夹取并告警 |
| `gapMs` | 0–60000 | 超出夹取并告警 |
| `jitterSeconds` | 0–45 | 超出夹取并告警 |
| 单轮总请求数 | ≤ 64 | 直接报错 |
| `method` | GET / HEAD / POST / OPTIONS | 直接报错 |
| `timeoutMs` | 1000–25000 | 超出夹取并告警 |

三条硬性校验值得单独说明，因为它们直接对应「配置错误会出事」：

1. **两个波次对齐后撞到同一分钟** → 报错。同一分钟内的多个波次无法保证先后顺序，静默合并会让你以为在按 A→B 执行，实际是并发的。
2. **最后一波偏移 + 周期抖动越过本轮边界** → 报错。否则波次会漂到下一轮，造成轮次错位。
3. **没有任何请求命中 `/rest/v1/<表>`、`/rest/v1/rpc/<函数>` 或 `/graphql/v1`** → 告警。只打 `/storage/v1` 或健康检查端点通常不计入活动，这时候配置是「正确但无效」。

### 时间是怎么算的

没有持久化状态，所以每一轮的开始时刻必须可推导：

```
轮次索引 = floor((现在 - 2026-01-01T00:00:00Z) / 周期)
本轮起点 = 轮次索引对应的边界 + (哈希(种子, 轮次索引) 映射到 [0, cycleJitterMinutes))
波次时刻 = 本轮起点 + offsetSeconds，再向下取整到 60 秒网格
```

Cron 每分钟触发一次，只有「当前分钟 == 某个波次的对齐时刻」时才执行。同一个 `scheduledTime` 重复投递会得到同一个结果，因此天然幂等，不需要任何去重表。

代价是：Cron 如果延迟跨过那一分钟，这一波会被跳过，不补跑。补跑需要写状态，与零依赖目标冲突，所以这里选择宁可漏一次 —— 保活场景下漏一次的代价远小于重复轰炸。

---

## 数据库侧准备

保活要生效，请求必须真的落到 Postgres。最小可用配置是建一张只有一行的小表，并允许 anon 读取：

```sql
create table if not exists public.keepalive (
  id         integer primary key default 1,
  touched_at timestamptz not null default now()
);

alter table public.keepalive enable row level security;

insert into public.keepalive (id) values (1)
on conflict (id) do nothing;

create policy "keepalive readable by anon"
  on public.keepalive
  for select
  to anon
  using (true);
```

对应的请求路径就是 `/rest/v1/keepalive?select=*&limit=1`。

如果更希望用一个函数而不是表：

```sql
create or replace function public.heartbeat()
returns jsonb
language sql
security definer
set search_path = public
as $$ select jsonb_build_object('ok', true, 'at', now()); $$;

revoke all on function public.heartbeat() from public;
grant execute on function public.heartbeat() to anon;
```

对应路径 `/rest/v1/rpc/heartbeat`，方法用 `POST`。

> Supabase 不对外提供任意 SQL 执行端点。`/rest/v1/` 是 PostgREST 的 REST 映射，`/rest/v1/rpc/<名称>` 调用的是你预先建好的 Postgres 函数。想在 Worker 里跑任意 SQL，只能自己写 RPC 或 Edge Function 封装，且不要把 service_role key 放进 Worker。

---

## 本地验证

```bash
cd supabase-lifecycle-worker
pnpm verify        # 等价于 node tests/verify.mjs
```

自检覆盖 35 项：模块导入、路由状态码、配置解析的合法与非法分支、一天 288 个 Cron 时刻中恰好命中 2 次、重复投递幂等、官网 HTML 渲染与内联脚本语法、密钥不泄漏、非白名单域名拦截。

需要本地起服务联调时，用 Wrangler（[wrangler.example.toml](./wrangler.example.toml) 是参考配置）：

```bash
pnpm dlx wrangler dev --test-scheduled
curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"
```

---

## 排障

| 现象 | 原因 | 处理 |
|---|---|---|
| 官网显示「配置不可用」 | 环境变量缺失或 JSON 非法 | 看官网第 01 节列出的具体错误 |
| `/run` 返回 403 | 未设置 `TRIGGER_TOKEN` | 加变量后重试 |
| 请求返回 401 / 403 | anon key 缺失或错误 | 核对 Settings → API |
| 请求返回 404 且路径含表名 | 表不存在或 schema 不是 public | 检查表名，非 public schema 需写成 `/rest/v1/<schema>.<table>` |
| 请求返回 200 但内容是 `[]` | RLS 拦住了 anon 读取 | 补 select policy |
| 一直 `no_wave_due` | Cron 表达式与版本不匹配 | 狐狸版必须 `* * * * *`，绵羊版必须 `*/5 * * * *` |
| 项目仍然被暂停 | 请求量低于阈值，或没触达数据库 | 提高波次密度，确认路径命中真实表 |

---

## 目录

```
supabase-lifecycle-worker/
├── worker-sheep.js               # 绵羊版，单文件
├── worker-fox.js                 # 狐狸版，单文件
├── config/
│   ├── fox-config.example.json   # 完整编排示例
│   └── fox-config.minimal.json   # 最小可用配置
├── tests/verify.mjs              # 35 项自检
├── docs/DESIGN-NOTES.md          # 技术决策记录
├── wrangler.example.toml         # 本地联调参考
├── package.json
├── LICENSE                       # MIT
├── DISCLAIMER.md
└── README.md
```

---

## 边界

- 官方从未公开「低活动」的具体阈值，本工具无法给出保证值。
- 调度依赖 Cloudflare Cron 的准时性；延迟会跳过波次。
- `randomizeIp` 改不了真实出口 IP，反而可能触发风控，默认关闭。
- 免费套餐 Cron Trigger 数量有限（每个账号 5 个），Worker 请求额度有限，波次过密会耗尽额度而非「更安全」。
- 这不是 Supabase 官方支持的行为，条款风险由使用者承担。

完整免责条款见 [DISCLAIMER.md](./DISCLAIMER.md)。

## 许可

MIT，见 [LICENSE](./LICENSE)。
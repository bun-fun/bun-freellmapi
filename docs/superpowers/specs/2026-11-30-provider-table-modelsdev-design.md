# Provider 注册表 SQLite 化 + Premium 源切换 models.dev — 设计

日期: 2026-11-30 · 状态: 待批准 · 规模: 中(两个模块 + 客户端改造 + 测试)

## 意图与背景

FreeLLMAPI(Bun fork)目前:

- Provider 注册表硬编码在 `server/src/providers/index.ts`(761 行,约 69 个文件),
  启动时 `register(new OpenAICompatProvider({...}))` 填入内存 `Map`。用户无法在
  运行期新增平台;每次加 provider 要发版。
- `keys.ts` 里 95 项 `PLATFORMS` 白名单是手写快照,与注册表/客户端三处漂移
  (本次会话刚手工补过一轮,会再次漂移)。
- Premium 相关:上游有 license + 签名目录(`api.freellmapi.co`),本 fork 没有
  后端,`routes/bun/premium.ts` 全是 stub。本 fork 实际目录引擎是
  `models-dev-sync.ts`(12h 定时拉 models.dev 免费模型,`dev_managed` 溯源)。

目标(用户已确认 A1 + B1):

1. **A1** — Provider 注册表抽象为 SQLite `providers` 表:启动 seed 内置项,
   支持动态增删改(持久化),内置专用适配器类留在代码里。
2. **B1** — 彻底绕开 license 体系:Premium 的"高级目录"数据源换成 models.dev,
   删掉 license key 输入框。

非目标:

- 不做通用 adapter 配置化(Google/Cloudflare/AIHorde 等专用逻辑仍走代码,
  只允许覆盖 name/baseUrl/options/enabled)。
- 不改动 `shared/types.ts` 的 `Platform` union(内置平台类型系统不动;
   动态平台在运行期是 `string`,在边界处放宽)。
- 不实现 models.dev 付费模型/高级模型分层 —— 本 fork 免费层即全部模型。

## 方案(已讨论,选 A1+B1)

| 方案 | 内容 | 结论 |
|---|---|---|
| A1 | `providers` 表驱动,内置 seed,`Map` 从表构建 | ✅ 选用 |
| A2 | adapter 全部 JSON 配置化 | 专用逻辑不可数据化,否 |
| A3 | 只存用户覆盖,注册表仍代码为准 | 不满足"动态修改持久化",否 |
| B1 | 绕开 license,models.dev 为唯一目录源,PremiumPage 改目录状态页 | ✅ 选用 |
| B2 | 签名目录与 models.dev 并存 | 用户明确否 |

## Part 1 — Provider 表 (A1)

### 表结构(单个迁移文件)

```sql
CREATE TABLE IF NOT EXISTS providers (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  platform      TEXT NOT NULL UNIQUE,   -- 平台 slug
  name          TEXT NOT NULL,          -- 展示名
  adapter       TEXT NOT NULL DEFAULT 'openai_compat',  -- openai_compat | google | cloudflare | aihorde | ...
  base_url      TEXT,                   -- openai_compat 必填;专用适配器可空
  options       TEXT,                   -- JSON: { timeoutMs?, keyless?, ... }
  enabled       INTEGER NOT NULL DEFAULT 1,
  source        TEXT NOT NULL DEFAULT 'builtin',  -- builtin | user
  modified_at   INTEGER,                -- user 显式改过(非空=已修改)
  created_at    INTEGER, updated_at INTEGER
);
```

- 本 fork 的 schema 完全由迁移驱动(`db/index.ts` 没有 CREATE TABLE;`initDb()` 在非 dev
  环境跑 `runMigrationsSync`,dev 环境要求先 `bun run db:migration:up`)。
  因此:**只加一个迁移** `server/src/db/migrations/2026xxxx_000001_providers_table.ts`
  建表(`CREATE TABLE IF NOT EXISTS` 幂等)。新安装从 `legacy_baseline` 起跑全部
  迁移自动拿到;没有"基线块"可加,不要发明第二条 schema 机制。

### 内置 seed 数据

新模块 `server/src/services/provider-registry.ts`:

- `BUILTIN_PROVIDERS: Array<{platform, name, adapter, baseUrl?, options?}>`
  —— 从 `providers/index.ts` 现有 105 处 `register(...)` 逐条抄成数据列表
  (36 个 `OpenAICompatProvider` 实例 —— 其中 `custom` 一条**不进表**,见下;
  69 个专用适配器类)。专用适配器只列 `{platform, adapter, name}`,不抄
  baseUrl;`openai_compat` 抄 `{platform, name, baseUrl, options}`。
- `seedBuiltinProviders(db)`:
  - 行不存在 → `INSERT`(source='builtin')。
  - 行存在且 `modified_at IS NULL`(用户从没改过)→ **UPDATE 回当前内置默认**
    (name/base_url/options 跟随发版修正,比如某内置 baseUrl 修了 typo,
    升级即生效;`enabled` 保留现值,用户停用的内置平台不强行拉起)。
  - 行存在且 `modified_at` 非空(用户 PUT 过)→ 跳过,不动。
  - 在 `initDb()` 之后、providers Map 构建之前调用。
- **重置路径(已定)**:`PUT /api/providers/:platform/reset`(仅 builtin 行):
  name/base_url/options 覆回代码内置值,清 `modified_at`(`enabled` 保留)。
  解决"内置修了默认值但我的行一直钉在旧值上"的问题。

### 注册表构建

- `loadProviderRegistry(db): Map<string, BaseProvider>`:
  - 遍历 `providers` 表(enabled=1):
    - `adapter === 'openai_compat'` → `new OpenAICompatProvider({platform, name, baseUrl: base_url ?? '', ...JSON.parse(options ?? {})})`
    - 专用适配器 → 从 `ADAPTER_FACTORIES: Record<string, () => BaseProvider>`
      (由 index.ts 现有 20+ 个专用类构造)按 `adapter` 取;`base_url`/`options`
      非空时用 `withOverrides(provider, {name, baseUrl})` 覆盖(专用类若有
      `name`/`baseUrl` 可读字段则支持,否则仅 enabled/notes 生效 —— 实现时
      以 `BaseProvider` 现有接口为准,不强行加新抽象)。
  - `'custom'` 平台:不进表,继续按现状由 `resolveProvider('custom', baseUrl)`
    每 key 现建(保留 `CUSTOM_PROVIDER_TIMEOUT_MS` 语义)。
- `providers/index.ts` 改造:
  - 保留全部 import 与专用类构造,但 `register()` 只登记进 `ADAPTER_FACTORIES`;
    不再直接写死 Map;`getProvider/hasProvider/getAllProviders` 改为读
    `registry`(启动时由 app 注入表数据)。`resolveProvider` 签名不变
    (`platform: Platform` 可赋值给 `string` key,无碍)。
  - 新增 `setProviderRegistry(map)` 或模块级惰性 `initProviderRegistry(db)`。
  - **零 DB fallback(已定)**:注入 registry 之前/DB 读失败时,
    `getProvider/hasProvider` 回退到纯代码构建的内置 Map(从
    `ADAPTER_FACTORIES` 直接构建,不查库)。理由:~50 个现有 provider 测试
    不调 `initDb()` 就调 `getProvider`,不引入 40+ 文件测试改造;生产上 DB
    故障降级为"内置可用,user 平台不可用"并打 warn 日志,而不是全站
    provider 为空。代价:用户动态平台在 DB 故障期间不可路由(可接受)。
- 路由/调度影响:router 用 `hasProvider(platform)` 门控(已存在语义),
  user 平台被 enabled=0 后自然不可路由;`keys.ts` 的白名单改为动态(见下)。

### CRUD 路由 `/api/providers`(dashboard session auth,与 keys 同层)

| 方法/路径 | 行为 |
|---|---|
| `GET /api/providers` | 全列表(含 builtin),附带 `modelCount`/`keyCount`/`modified` |
| `POST /api/providers` | 新增 user 平台:sluggify 校验(小写字母数字`-`),`adapter='openai_compat'`,`baseUrl` 必填且 http(s),`name` 必填;platform 与现有(含内置+custom)不冲突(409) |
| `PUT /api/providers/:platform` | 改 name/baseUrl/options/enabled,写 `modified_at`;`source='builtin'` 时 adapter 字段不可改(忽略),其余可覆盖 |
| `PUT /api/providers/:platform/reset` | 仅 builtin:覆回内置默认(见 seed 节),清 `modified_at` |
| `DELETE /api/providers/:platform` | 仅 `source='user'` 可删(403 otherwise)。keys 行保留(变成孤儿,keys 页照旧可删),**models 行保留且 enabled 不动** —— 平台从注册表消失后它们自然不可路由,不批量置 0(避免惊讶式关停 operator 手工加的行);响应体带 `notice` 说明这两个影响 |
| `POST /api/providers/:platform/toggle` | enabled 翻转;停用即从 Map 移除(下次请求重建 Map,或直接 `delete registry.get`) |

- 任一写操作后重建 registry Map(单进程,Bun.serve 下安全)。

### 客户端

- 新 hook `useProviders()` → GET /api/providers。
- Keys 页 `add-key-form`/`provider-list`:provider 下拉 = 内置常量
  `PLATFORMS`(客户端现有 93 项,作为展示标签/链接数据源)+ 服务端
  user 平台(来自 `/api/providers`,label 用表内 name;user 平台无 url,
  不展示 keyless 等元数据)。
- `client/package.json` 与 `server/package.json` 的改动与本次无关,不动。

### keys 白名单动态化(顺手修漂移根因)

`server/src/routes/bun/keys.ts`:`PLATFORMS` 改为运行期数组
`[...BUILTIN_KEYS_PLATFORMS, ...userPlatformsFromDb(), 'custom']`,
`z.enum` 接受运行期数组(`z.enum(PLATFORMS as unknown as [string, ...string[]])`
或 zod v4 的 `z.enum(list)` 直接可用 —— zod v4 支持动态数组,实现时确认)。
search 平台(tavily/exa/... 10 项,上一提交已进静态列表)保留静态部分。
这样"注册表加了新平台 → keys 页自动可加 key"闭环成立。

## Part 2 — Premium → models.dev (B1)

### 服务端 `routes/bun/premium.ts` 重写(不再 stub)

| 端点 | 新行为 |
|---|---|
| `GET /api/premium` | `{ source: 'models.dev', lastSyncMs, lastError, counts: {fetched, added, updated, retired}, syncIntervalMs, active, modelCount }` —— 全部读 settings 持久化状态(见下)+ 现查 `models` 计数 |
| `POST /api/premium/sync` | 调 `runModelsDevSync(getDb())`(已存在,`models.ts` 也在用),成功后写 settings;fetch 失败返回 502 + 保留 last-good |
| `POST /api/premium/key` | `410 Gone`(license 体系移除) |
| `DELETE /api/premium/key` | 清理 legacy `premium_key`/`premium_license_key` settings 行,`{success:true}`(兼容旧客户端) |
| `POST /api/premium/portal` | `410 Gone` |

### `models-dev-sync.ts` 增加状态持久化

- 新增 settings 键:`models_dev_last_sync_ms`、`models_dev_last_error`(JSON)、
  `models_dev_last_result`(JSON of counts)。`runModelsDevSync` 末尾写入;
  fetch 失败(null)时写 last_error。`models.ts` 路由与 `/api/premium/sync`
  两个调用点都自动受益(都在同一个函数内写)。
- 不改 reconcile 语义(dev_managed 溯源、停用不删除、operator 覆盖)。
- **`active`/`syncIntervalMs` 保持 env 驱动,不加 settings 键(已定)**:
  今天就是 `MODELS_DEV_SYNC_INTERVAL_MS` / `MODELS_DEV_SYNC_DISABLED=1`,
  GET /api/premium 只**读**它们(`active = 未禁用 且 间隔 > 0`,
  `syncIntervalMs = modelsDevSyncIntervalMs()`)。不加 UI、不做 settings
  与 env 的优先级规则 —— 目录源没有 license 门控,调同步间隔是
  部署级配置,不是 operator 级配置。

### 客户端 PremiumPage 改造

- `use-premium.ts`:`PremiumStatus` 换成新 shape(上表),删除 `LicenseStatus`/
  `CatalogSyncState`(signed catalog 概念移除)。
- `PremiumPage.tsx`:
  - 删:license 区块(activated/expiring/inactive 文案 + key 输入框 +
    activate/revoke 按钮)、siteUrl 外链。
  - 留/改:标题 "Premium" → "目录同步"(i18n),状态卡显示
    `source=models.dev`、上次同步时间、counts 摘要、lastError(如有)、
    手动 "Check for updates" 按钮(复用现有 syncNow mutation,现在真能干活)。
- i18n `en.json`/`zh-CN.json` `premium.*`:删 license 键,新增
  `premium.source`、`premium.lastSync`、`premium.counts.*`、`premium.error` 等。
  保留页面名 `premium.title`。
- `client/src/lib/api.test.ts` 若有 /api/premium 断言,同步改。

### 不动的部分

- `services/catalog-sync.ts` 保留(测试引用多),但本 fork 的 `server.ts`
  本来就没调 `startCatalogSync`(已确认,只有 `startModelsDevSync` 在跑)。
  本设计不改 server.ts 启动序列。
- `builtin-model-discovery.ts` 的 `appliedCatalogPlatforms` 依赖不动。

## 测试计划

| 层 | 内容 |
|---|---|
| `provider-registry` | seed 语义:新安装全量插入;升级新增内置平台补入;**未改过行(`modified_at IS NULL`)被刷回当前默认**、**改过行不动**;enabled=0 不进 Map;options JSON 解析容错(坏 JSON → 默认 + warn);**零 DB fallback**:不注入 registry 时 `getProvider` 命中纯代码内置 Map |
| `/api/providers` | CRUD 路由 + auth + platform slug 冲突(与 builtin/custom 冲突 409/400);**`PUT :/reset` 仅 builtin、清 `modified_at`、`enabled` 保留**;**`DELETE` user 可删、builtin 403,不批量改 models.enabled(断言 models 行 enabled 不变 + 响应带 notice)** |
| 现有 provider 测试 | 确认 ~50 个 `__tests__/providers/*` 与 `__tests__/routes/*` 里不调 `initDb()` 就 `getProvider(...)` 的用例在零 DB fallback 下仍绿(不逐个加 initDb setup) |
| `keys.ts` 动态枚举 | user 平台可加 key;内置+search 行为不变 |
| `premium.ts` | GET 返回 settings + env 状态;POST /sync 注入 fake fetch(沿用 models-dev-sync 现有 `fetchFeed` 注入风格);/key 410 |
| 客户端 | `use-premium` 类型;PremiumPage 无 license 区块渲染(现有测试若引用 license 键则改) |

## 遗留/实现期决定

- `ADAPTER_FACTORIES` 里专用适配器对 `base_url` 覆盖的支持度:逐类确认
  (Google/Cloudflare 有 baseUrl 概念,可覆盖;AIHorde keyless,无 baseUrl,
  覆盖只作用于 name/enabled)。
- zod v4 `z.enum` 动态数组的精确写法以 `bunx tsc` 通过为准。
- provider 行删除策略(是否 cascade 停用其 models)保持"不联动,仅提示"。

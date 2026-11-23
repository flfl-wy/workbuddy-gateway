# 网关配置与插件配置：为什么是两套，以及怎么搬

> 结论先说：**网关和插件是两套独立配置**。它们共享凭据库，但各管各的配置项。
> 本文解释为什么这样设计、两者具体差在哪、以及怎么在它们之间搬一次。

---

## 一、两套配置的确切位置

| | 插件 | 网关 |
| --- | --- | --- |
| 配置文件 | `~/.dsh/profiles/<profile>/cordis.patch.yml` | `~/.workbuddy-gateway/config.json` |
| 格式 | YAML（DSH 的 patch 层） | JSON |
| 归谁管 | DSH 的 loader | 网关自己 |
| 凭据库 | `~/.dsh/workbuddy-vault/` | **同一个** |

**凭据是共享的**（两边都读同一个 vault），所以账号列表一致；**配置是分开的**。

---

## 二、为什么不自动同步

三个理由，每一个都是真实的坑：

1. **插件配置由 DSH 的 loader 管理**。写它可能被判为非法，而失败方式是静默的
   ——patch 层被忽略，用户以为改生效了。
2. **插件内部有自己的修复逻辑**（`healRegionsField` 之类）。网关复制一份必然
   与它分叉，而分叉后两边对同一个字段的理解会不同。
3. **两个产品做的事不同**。插件有签到、模型测试、手工排序；网关没有。
   自动同步会逼着网关去"理解"它不实现的字段。

所以方案是**显式、单向、用户触发的**：导出成文件，或从文件导入。

---

## 三、字段映射

从插件导入时，这里是完整的转换规则（`src/admin/transfer.ts`）：

| 插件 | 网关 |
| --- | --- |
| `config.accounts.cn` | `account.accountId` |
| `config.regions.cn.pool.memberAccountIds` | `account.poolMembers` |
| `config.regions.cn.pool.enabled` | `account.poolEnabled` |
| `config.regions.cn.enabledModelIds` | `models.enabledModelIds` |
| `config.regions.cn.imageModelIds` | `models.imageModelIds` |
| `config.regions.cn.offModelIds` | `models.offModelIds` |
| `config.regions.cn.contextBudgets` | `models.contextBudgets` |
| `config.regions.cn.defaultThinkingEfforts` | `models.defaultEfforts` |

### 刻意不导入的

| 字段 | 为什么 |
| --- | --- |
| `pool.orderAccountIds` | 网关用 `rankPool` 的规则排序，不支持手工排序 |
| `pool.autoCheckin` | 签到是插件功能，网关不做 |
| `pool.targetModelId` / `probeInputTokens` | 模型测试是插件功能 |
| `lastCatalog` | 网关每次实时读上游目录，不存快照 |
| `regions.global` 的全部 | 网关一次只服务一个区域（cn 优先） |

这些**不是遗漏**。导入结果的 `summary` 会逐条列出"未导入 X（原因）"，
让用户知道搬过来了什么、没搬什么。

---

## 四、导出为什么排除 token

导出文件会被分享、备份、贴进 issue。所以 `exportConfig` 刻意排除：

- `auth.token` —— 凭据
- `listen.*` —— 机器相关
- `auth.allowIps` / `trustProxy` —— 网络环境相关
- `deviceToken.file` —— 本机路径

把它带出去会让"分享一份配置"变成"泄漏一份凭据"。有测试钉住：
`JSON.stringify(exportConfig(...))` 不得包含 token 的值。

---

## 五、修掉的两个真实缺陷

### 缺陷 1：手写 YAML 解析器在真实配置上解析错了

第一版让**浏览器**用一个 40 行的简易 YAML 解析器处理 `cordis.patch.yml`。
它在真实的配置文件上失败了，而且**不报错**：

```
cn 的键: ['enabled', 'showCreditsInMainUi', 'showNewModelsInMainUi', 'creditPosition', 'lastCatalog']
pool 的值: None     ← 应该是一个对象
```

根因：`lastCatalog` 是一个很长的多行嵌套列表，简易解析器的缩进栈在里面被搞乱，
后续所有键都挂错了位置。

修法：**服务端**用 `yaml` 包解析（它已在 DSH 的依赖树里）。
浏览器现在原样上传文件内容，解析全在服务端。

> 教训：手写解析器在"我见过的样本"上能跑，不代表在真实文件上能跑。
> 而它失败的方式是**产出错误数据而不是报错**，这比崩溃更危险。

### 缺陷 2：只认 `{ entries: [...] }`，不认顶层数组

`yaml.parse(cordis.patch.yml)` 的直接结果是**顶层数组**（patch 文件本身就是一个
数组）。第一版只处理 `{ entries: [...] }` 包装，于是真实的 patch 文件导入时报
「缺少 entries 数组」。

修法：三种形状都接受——顶层数组、`{ entries }` 包装、直接的 `config` / `regions`
对象。

---

## 六、实测记录

环境：macOS / Node 24.15.0 / 2026-11-20

| 项 | 结果 |
| --- | --- |
| 导出 | ✓ 699 字节，**不含 token** |
| 导入真实 `cordis.patch.yml` | ✓ 解析成功 |
| 账号池 | ✓ `enabled: true`、19 个成员，与插件**完全一致** |
| 钉死账号 | ✓ `aaaaaaaaaaaaaaaaaaaaaaaa` 正确带过来 |
| 模型列表 | ✓ 2 个，与插件一致 |
| 上下文预算 | ✓ 3 个模型，与插件一致 |
| 图片白名单 | ✓ 6 个 |
| summary | ✓ 逐条说明「未导入 X（原因）」 |

368 个测试全绿。三组变异：导出带上 token（1 红）、导入整体覆盖丢 auth（2 红）、
成员 id 不过滤非字符串（1 红）。

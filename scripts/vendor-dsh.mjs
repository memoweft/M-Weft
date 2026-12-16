#!/usr/bin/env node
/**
 * vendor-dsh.mjs — 把 pin 对应的 DSH 编译产物装配进 `vendor/dsh-runtime/`。
 *
 * R1（2026-08-16，docs/ARCHITECTURE.md v3 §3）：发货闭包从「SDK jsonrpc 运行时」扩为
 * 「官方 web 运行时」——直接行新增 apps/cli（@deepseek-ai/dsh）+ dsh-base + dsh-web-app
 * + dsh-web-frontend（前端 dist）。R4 退役（docs/ARCHITECTURE.md §4）：v2 的四个纯 SDK
 * 直接行（dsh-sdk-jsonrpc-demo / dsh-agent-spine-demo / dsh-sdk-jsonrpc-server /
 * dsh-sdk-client）与 packaged-bin 入口、tsx 插件加载垫片已移除；发货闭包 = web 四根
 * 传递闭包。v2 的「机制包不挂行」裁决（2026-08-14）随 v3 作废：web profile 两层
 * bundle patch 全挂，subagent/workflow/goal 等机制全启用（v2 边界 C 退役），
 * manifest.carriedButNotMounted 恒为空数组（字段保留供审计）。
 *
 * 流程（对应 docs/VENDOR-PACKAGING.md §6.1）：
 *   1. 读取 pin 与全部补丁身份；复用相同身份的共享缓存；
 *   2. 从只读 Git 对象建立独立 LF clone，按文件名打补丁并编译；
 *   3. closure：从直接行（§发货子集）按 dependencies/peerDependencies/optionalDependencies 推导
 *      @deepseek-ai 传递闭包（workspace 扫描含 packages/vendor/apps 与 native/landlock-run/packages）；
 *   4. pack：逐包 `pnpm pack`（pnpm 会把 workspace: 协议替换为具体版本）；
 *   5. assemble：本次创建的临时 runtime/{package.json, tarballs/, bin/} → `pnpm install` 产出闭包 node_modules；
 *      package.json 带 pnpm.overrides 把闭包内全部 @deepseek-ai 包锁到逐包精确版本——
 *      上游发布包的依赖区间是 `^0.1.0-rc.N`，按 semver 会匹配到同 tuple 的新 rc（rc.N+1），
 *      若无 override 会在 `dsh/node_modules` 下嵌套漂移出一整棵新版本世界；双实例会使
 *      `dsh-tools` 的 unique symbol（TOOL_RUNTIME_SCHEDULER）跨实例断裂，工具执行时报
 *      `Cannot read properties of undefined (reading 'prepare')`（2026-08-17 真机事故，见 docs/VENDOR-PACKAGING.md §6.1）。
 *      装配后随即做单实例结构检查，发现嵌套 @deepseek-ai 副本立即失败；
 *   6. manifest：VENDOR-MANIFEST.json（pin 信息 + 逐包 name/version/tarball/sha256 + 工具链版本）。
 *
 * 用法：
 *   node scripts/vendor-dsh.mjs [--dry-run]   # --dry-run 只计算并打印闭包，不构建/打包/安装
 *
 * 红线：主 DSH checkout 的工作区、分支和配置只读；install/build/pack 只在独立 clone。
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readdir, realpath, unlink, writeFile, open } from 'node:fs/promises'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadPin } from '../tests/contract/support/checkout.ts'
import { assertRuntimeIdentity, runtimeIdentity } from './dsh-runtime-identity.mjs'
import { DEFAULT_WINDOWS_CACHE_ROOT, assertRuntimeDestination, createRuntimeScratch, pathStat, pointRuntime } from './dsh-runtime-storage.mjs'
import {
  VENDOR_SCRIPT_VERSION,
  assertPackageEntrypoints,
  assertWorkspaceClosureEntrypoints,
  computeClosure,
  isSkippedPlatformOptional,
  loadWorkspaceIndex,
  manifestClosureEntries,
  platformConstraint,
  resolveVendorSubset,
  runtimeDependencySections,
} from './dsh-vendor-closure.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
// A candidate can redirect only its generated output. The default remains the
// rc5 production vendor, so normal package/release commands retain their
// existing source and output identity.
const REQUESTED_RUNTIME_DIR = process.env.WEFTMATE_DSH_RUNTIME_DIR === undefined || process.env.WEFTMATE_DSH_RUNTIME_DIR === ''
  ? join(repoRoot, 'vendor', 'dsh-runtime')
  : resolve(repoRoot, process.env.WEFTMATE_DSH_RUNTIME_DIR)

/** 发货子集·直接行（行集合变更需 owner 拍板；R1 起 = 官方 web 运行时 + v2 直接行保留）。 */
const LEGACY_SUBSET = [
  // ── R1（2026-08-16 owner 拍板完全重构）：官方 web 运行时四件 ───────────────────
  //   启动面 = 官方 CLI `dsh --profile weftmate`（apps/cli，bin=dsh → lib/bin.js）；
  //   profile 的 bundles [dsh-base, dsh-web-app] 从 dsh 安装目录解析（vendor hoisted 闭包），
  //   前端 dist 由 dsh-web-app 经 `require.resolve('@deepseek-ai/dsh-web-frontend/dist/index.html')` 定位。
  { name: '@deepseek-ai/dsh', why: '官方 CLI 启动器（apps/cli，lib/bin.js；--profile 组装 + 内置 shipped agent presets）' },
  { name: '@deepseek-ai/dsh-base', why: 'web profile 第一层 bundle patch（dsh 核心 78 行）' },
  { name: '@deepseek-ai/dsh-web-app', why: 'web 宿主 bundle patch（web 宿主行 + 32 个 dsh.client 客户端插件清单）' },
  { name: '@deepseek-ai/dsh-web-frontend', why: '官方前端 vite dist（frontend-static 托管；build:web 产出）' },
  // ── web 基座传递行（R4 退役收口：v2 的四个纯 SDK 直接行已移除，不再进 vendor 闭包；
  //    以下行全部在 web 四根传递闭包内，保留直接行只为审计「为什么在闭包里」） ─────────
  { name: '@deepseek-ai/dsh-app-boot', why: 'boot / loadEnv / fail-loud / 配置解析' },
  { name: '@deepseek-ai/dsh-llm-deepseek', why: 'DeepSeek 官方 llm 适配器' },
  { name: '@deepseek-ai/dsh-agent-default-model', why: '默认 provider/model 路由' },
  { name: '@deepseek-ai/dsh-credentials-local', why: '凭据提供者（env > $DSH_HOME/.credentials.yaml > .env 回退）' },
  { name: '@deepseek-ai/dsh-settings-file', why: '设置落盘 + 热加载', replacedBy: '@deepseek-ai/dsh-settings' },
  { name: '@deepseek-ai/dsh-subprocess-local', why: '工具子进程执行' },
  { name: '@deepseek-ai/dsh-sandbox-local', why: '本地沙箱' },
  { name: '@deepseek-ai/dsh-sandbox-policy', why: '沙箱策略' },
  { name: '@deepseek-ai/dsh-pwsh-sandbox', why: 'Windows pwsh 执行器（Windows profile）' },
  { name: '@deepseek-ai/dsh-session-persistence-jsonl', why: '会话落盘 session.jsonl.zstd' },
  // M4-01 工具/沙箱/审批直接行（owner 拍板 2026-08-15：Harness 原生工具行 + 自建审批通道）：
  { name: '@deepseek-ai/dsh-user-approval', why: '审批缝（approval 服务；应答方=weftmate-approval-channel 插件）' },
  { name: '@deepseek-ai/dsh-shell-env', why: 'tool-pwsh 硬依赖的共享环境注册表（spine toolBash:false 后独立挂行）' },
  // dsh-fs-local 不进直接行：fs-sandbox 自带 LocalFileSystem 并注册 'fs'（官方语义「挂 fs-sandbox 替代 fs-local」），
  // fs-local 随 fs-sandbox 依赖闭包带入。
  { name: '@deepseek-ai/dsh-fs-sandbox', why: '沙箱文件系统后端（内部 LocalFileSystem；读 sandbox-policy，单一策略源）' },
  { name: '@deepseek-ai/dsh-tool-fs', why: '文件工具 read/read_image/edit/write' },
  { name: '@deepseek-ai/dsh-tool-pwsh', why: 'Windows PowerShell 命令工具（pwsh）' },
  // W-UI（owner 拍板：目标/步骤/思考过程产品可读）：官方结构化计划工具；单 Agent 的
  // allowParallelInProgress:false 在 cordis 组合中锁为单活跃步骤，工具调用写 todo/write 会话事件。
  { name: '@deepseek-ai/dsh-tool-todo', why: '结构化计划 todo_write（单活跃步骤；会话 todo/write 事件）' },
  // M4-03 工作区直接行（owner 拍板：官方 dsh-workspace 行；storage 三件套是其硬依赖）：
  { name: '@deepseek-ai/dsh-storage', why: '领域存储基础服务（storage）' },
  { name: '@deepseek-ai/dsh-storage-json', why: 'json 存储后端（storage-json，root=DSH_HOME/storages）' },
  { name: '@deepseek-ai/dsh-storage-domain', why: '领域数据门面（storageDomain，backend: json）' },
  { name: '@deepseek-ai/dsh-workspace', why: '工作区注册表（workspaceRegistry；会话按 header.cwd 分组）' },
  // M4-04 MCP 直接行（owner 拍板：官方 dsh-mcp-client 行采纳、自研 mcp.ts 退役）：
  { name: '@deepseek-ai/dsh-mcp-client', why: 'MCP 客户端桥（每 server 一实例；工具名 mcp__<server>__<tool>）' },
  // M4-05 附件直接行（owner 拍板 2026-08-15：官方附件行解禁、以官方行为主）。
  // dsh-attachment（服务定义）不进直接行：attachment-local extends 其 AttachmentStore 并注册
  // 'attachments'（官方语义「挂 attachment-local 替代 attachment」），随依赖闭包带入。
  { name: '@deepseek-ai/dsh-attachment-local', why: '本地附件后端（DSH_HOME/attachments/v1，注册 attachments 服务）' },
  // M4-05 视觉模型（owner 拍板 2026-08-15）：非官方模型档走 pi-ai 多供应商适配器（可看图）。
  // @earendil-works/pi-ai 等非 @deepseek-ai 依赖由 tarball 依赖图在装配时从 registry 解析。
  { name: '@deepseek-ai/dsh-llm-pi-ai', why: 'pi-ai 多供应商适配器（视觉模型路由 wm-active；无档 dormant）' },
]

/**
 * R1（2026-08-16）起 carriedButNotMounted 恒为空：v3 重构后发货组合 = 官方 web profile
 * （dsh-base + dsh-web-app 两层 bundle patch 全挂），subagent/workflow/goal/mcp 等机制随
 * profile 全启用（v2 边界 C 作废，见 docs/ARCHITECTURE.md v3 §1.2）。字段保留在
 * VENDOR-MANIFEST.json 供审计历史与 verify 脚本兼容；v2 的 DENY 名单逻辑已退役。
 */
function classifyCarried() {
  return []
}

/** pnpm pack 产出的 tarball 文件名（scoped 包：@deepseek-ai/x@v → deepseek-ai-x-v.tgz）。 */
function tarballName(name, version) {
  return `${name.replace('@', '').replace('/', '-')}-${version}.tgz`
}

/** 解析 pnpm 可执行（WEFTMATE_PNPM 覆盖，可含子命令如 'corepack pnpm' → PATH 上找 pnpm.cmd/.exe/pnpm → corepack.cmd pnpm 回退）。 */
function resolvePnpm() {
  const findInPath = (name) => {
    for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(delimiter)) {
      const path = join(dir || '.', name)
      if (existsSync(path)) return path
    }
    return null
  }
  const resolveCommand = (name) => {
    const hasExecutableExtension = /\.(?:cmd|bat|exe)$/i.test(name)
    // Windows 的 Node 安装目录会同时留下无扩展名 corepack 占位文件和真正可执行的
    // corepack.cmd；必须先选 .cmd/.exe，不能把前者交给 spawnSync。
    if (!hasExecutableExtension && process.platform === 'win32') {
      const windowsShim = findInPath(`${name}.cmd`) ?? findInPath(`${name}.bat`) ?? findInPath(`${name}.exe`)
      if (windowsShim !== null) return windowsShim
    }
    if (existsSync(name)) return name
    return findInPath(name)
      ?? name
  }
  const override = process.env.WEFTMATE_PNPM
  if (override !== undefined && override !== '') {
    const parts = override.split(/\s+/).filter(Boolean)
    return [resolveCommand(parts[0]), ...parts.slice(1)]
  }
  const corepack = findInPath(process.platform === 'win32' ? 'corepack.cmd' : 'corepack')
  if (corepack !== null) return [corepack, 'pnpm']
  const direct = process.platform === 'win32'
    ? findInPath('pnpm.cmd') ?? findInPath('pnpm.bat') ?? findInPath('pnpm.exe') ?? findInPath('pnpm')
    : findInPath('pnpm')
  if (direct !== null) return [direct]
  return ['pnpm']
}

function quoteCmd(arg) {
  return /[\s"&|<>^]/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg
}

function run(command, args, cwd, label, env = process.env, input) {
  // command 可为多段（如 'corepack pnpm'）；Windows 上 .cmd shim 需 shell 包装（args 已逐项引号）。
  const parts = Array.isArray(command) ? command : [command]
  const useShell = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(parts[0] ?? '')
  env = { ...env, COREPACK_ENABLE_DOWNLOAD_PROMPT: env.COREPACK_ENABLE_DOWNLOAD_PROMPT ?? '0' }
  if (process.platform === 'win32') {
    const path = env.PATH ?? env.Path ?? process.env.PATH ?? process.env.Path
    if (path !== undefined) Object.assign(env, { PATH: path, Path: path })
  }
  const result = useShell
    ? spawnSync([...parts, ...args].map(quoteCmd).join(' '), [], { cwd, env, input, encoding: 'utf8', shell: true, windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
    : spawnSync(parts[0], [...parts.slice(1), ...args], { cwd, env, input, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
  if (result.status !== 0) {
    const tail = (result.stderr || result.stdout || (result.error ? String(result.error) : '')).split('\n').slice(-15).join('\n')
    throw new Error(`${label} 失败（exit ${result.status}）：\n${tail}`)
  }
  return result
}

function sha256Of(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** 运行时装配沿用已验证 checkout 声明的 Corepack pnpm 版本，避免 PATH 上的全局 pnpm 漂移。 */
function checkoutPackageManager(checkout) {
  const packageManager = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8')).packageManager
  if (typeof packageManager !== 'string' || !/^pnpm@\d/.test(packageManager)) {
    throw new Error(`checkout 未声明可用的 pnpm packageManager：${String(packageManager)}`)
  }
  return packageManager
}

/** pnpm 11 只从 workspace root 读取 overrides；运行时自己就是一个隔离 workspace。 */
function runtimeWorkspaceYaml(packed) {
  const overrides = packed
    .map((entry) => `  '${entry.name}': 'file:tarballs/${entry.tarball}'`)
    .join('\n')
  return `packages:\n  - '.'\noverrides:\n${overrides}\n`
}

/** 大闭包的 pnpm 解析在 Node 默认堆上限下会 OOM；仅 vendor 产物 install 提高其子进程堆。 */
function runtimeInstallEnv() {
  const raw = process.env.WEFTMATE_VENDOR_NODE_HEAP_MB ?? '8192'
  const heapMb = Number(raw)
  if (!Number.isInteger(heapMb) || heapMb < 1024 || heapMb > 16384) {
    throw new Error(`WEFTMATE_VENDOR_NODE_HEAP_MB 必须是 1024-16384 的整数，当前为 ${raw}`)
  }
  const existing = process.env.NODE_OPTIONS?.trim()
  return {
    env: { ...process.env, NODE_OPTIONS: [existing, `--max-old-space-size=${heapMb}`].filter(Boolean).join(' ') },
    heapMb,
  }
}

// pnpm inherits npm_config_* from npm/PowerShell and reads user .npmrc. A
// relative modules-dir can escape even a fresh cwd and purge a linked cache.
// CLI options take precedence over both sources; install output paths stay
// within the owned checkout/runtime workspace.
export function isolatedInstallArgs(directory) {
  return ['--global=false', '--modules-dir=node_modules', `--virtual-store-dir=${join(directory, 'node_modules/.pnpm')}`, `--lockfile-dir=${directory}`]
}

/**
 * 收集 node_modules 树内所有物理 `node_modules/@deepseek-ai/<pkg>` 目录（含任意深度嵌套）。
 * 只沿 `node_modules` / `@deepseek-ai` 目录下钻，代价有界。
 * 同一包名出现 >1 份 = 版本漂移双实例（unique symbol 跨实例断裂的根因）。
 */
async function collectDeepseekCopies(dir) {
  const copies = []
  const walk = async (current) => {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const path = join(current, entry.name)
      if (entry.name === '@deepseek-ai' && basename(current) === 'node_modules') {
        const pkgs = await readdir(path, { withFileTypes: true })
        for (const pkg of pkgs) {
          if (!pkg.isDirectory()) continue
          copies.push({ name: pkg.name, path: join(path, pkg.name) })
          await walk(join(path, pkg.name))
        }
      } else if (entry.name === 'node_modules') {
        await walk(path)
      }
    }
  }
  await walk(dir)
  return copies
}

/** 断言闭包内每个 @deepseek-ai 包在装配产物中只有一份物理副本。 */
async function assertSingleInstance(nodeModulesDir) {
  const copies = await collectDeepseekCopies(nodeModulesDir)
  const byName = new Map()
  for (const copy of copies) {
    const paths = byName.get(copy.name) ?? []
    paths.push(copy.path)
    byName.set(copy.name, paths)
  }
  const dupes = [...byName.entries()].filter(([, paths]) => paths.length > 1)
  if (dupes.length > 0) {
    const shown = dupes.slice(0, 15)
    const more = dupes.length - shown.length
    const listing = shown.map(([name, paths]) => `  ${name}:\n${paths.map((p) => `    ${p}`).join('\n')}`).join('\n')
    throw new Error(`装配产物存在 @deepseek-ai 包多实例（依赖区间漂移出嵌套副本；unique symbol 会跨实例断裂）：\n${listing}${more > 0 ? `\n  …及另外 ${more} 个包` : ''}`)
  }
}

async function assemble(checkout, pin, identity, scratch) {
  const dryRun = process.argv.includes('--dry-run')
  const { version, engines } = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8'))
  const packageManager = checkoutPackageManager(checkout)
  console.log(`[vendor-dsh] checkout ${checkout} @ ${pin.commit}（${version}）`)
  console.log(`[vendor-dsh] Corepack packageManager：${packageManager}`)

  const index = await loadWorkspaceIndex(checkout)
  const subset = resolveVendorSubset(LEGACY_SUBSET, index, version)
  const closure = computeClosure(index, subset.map((entry) => entry.name))
  const carriedButNotMounted = classifyCarried()
  console.log(`[vendor-dsh] 发货闭包：${closure.size} 个包（直接行 ${subset.length} + 传递 ${closure.size - subset.length}）`)
  if (dryRun) {
    for (const [name, entry] of [...closure].sort(([a], [b]) => a.localeCompare(b))) {
      const tag = carriedButNotMounted.includes(name) ? '  [carried-not-mounted]' : ''
      console.log(`  ${name}@${entry.pkg.version}  ${entry.dir.slice(checkout.length + 1)}${tag}`)
    }
    console.log('[vendor-dsh] --dry-run 完成（未构建/打包/安装）')
    return
  }

  await assertWorkspaceClosureEntrypoints(closure)
  console.log('[vendor-dsh] 独立固定检出的补丁编译入口检查通过')

  await scratch.assertOwned(scratch.runtime)
  const RUNTIME_DIR = scratch.runtime
  const TARBALLS_DIR = join(RUNTIME_DIR, 'tarballs')
  if ((await readdir(RUNTIME_DIR)).length !== 0) throw Error('装配必须从本次新建的空临时目录开始')
  await mkdir(TARBALLS_DIR)

  console.log('[vendor-dsh] pack：逐包 pnpm pack')
  const packed = []
  const skippedPlatformOptionals = []
  const sorted = [...closure].sort(([a], [b]) => a.localeCompare(b))
  for (const [name, entry] of sorted) {
    const platformOptional = platformConstraint(entry.pkg)
    if (platformOptional !== null && isSkippedPlatformOptional({ platformOptional })) {
      skippedPlatformOptionals.push({ name, platformOptional })
      continue
    }
    run(resolvePnpm(), ['--dir', entry.dir, 'pack', '--pack-destination', TARBALLS_DIR], checkout, `pack ${name}`)
    const tgz = join(TARBALLS_DIR, tarballName(name, entry.pkg.version))
    if (!existsSync(tgz)) throw new Error(`${name} 未产出预期 tarball：${tgz}`)
    packed.push({ name, version: entry.pkg.version, tarball: basename(tgz), sha256: sha256Of(tgz) })
  }
  console.log(`[vendor-dsh] 当前平台合法跳过的 optional 包：${skippedPlatformOptionals.map((entry) => entry.name).join(', ') || '(无)'}`)

  const runtimeSections = runtimeDependencySections(packed, closure)
  const manifestClosure = manifestClosureEntries(packed, closure, { allowSkippedPlatformOptionals: true })

  const runtimePkg = {
    name: 'weftmate-dsh-runtime',
    version: '0.0.0',
    private: true,
    packageManager,
    description: `M-Weft 内嵌 DSH 运行时闭包（pin ${pin.packageVersion} @ ${pin.commit.slice(0, 7)}；生成物，勿手改）`,
    engines,
    dependencies: runtimeSections.dependencies,
    // Linux-only Landlock launcher tarballs remain optional.  They are present for Linux
    // assemblies but must never become mandatory direct dependencies on Windows.
    optionalDependencies: runtimeSections.optionalDependencies,
  }
  await writeFile(join(RUNTIME_DIR, 'package.json'), JSON.stringify(runtimePkg, null, 2) + '\n', 'utf8')
  // pnpm 11 从 pnpm-workspace.yaml 的 root overrides 读取传递依赖来源。所有已打包
  // @deepseek-ai 包都必须指向本地 tarball，不能因 ^rc 区间回退 registry。
  await writeFile(join(RUNTIME_DIR, 'pnpm-workspace.yaml'), runtimeWorkspaceYaml(packed), 'utf8')

  const install = runtimeInstallEnv()
  console.log(`[vendor-dsh] install：pnpm install --ignore-scripts --node-linker=hoisted（隔离 runtime workspace；Node heap ${install.heapMb} MiB）`)
  // --ignore-scripts：node-pty/koffi 的 build 与 subprocess-local 的 postinstall 一律跳过——
  // 与探针验证过的 checkout 状态一致（那里同样未构建，DSH 照常运行；两包均带平台 prebuild，
  // subprocess-local 的 postinstall 只是 POSIX chmod）。manifest.buildScriptsIgnored 记录此决策。
  // M5-01：--node-linker=hoisted——pnpm 默认布局用 junction 链接 node_modules/@deepseek-ai/*，
  // electron-builder 的 extraResources 不跟随 junction，打包会丢整个闭包；hoisted 布局是真实目录，
  // 复制语义可靠（运行时解析行为不变，contract/T8/verify 冒烟锁行为）。
  await scratch.assertOwned(RUNTIME_DIR)
  run(resolvePnpm(), ['install', '--ignore-scripts', '--node-linker=hoisted', ...isolatedInstallArgs(RUNTIME_DIR)], RUNTIME_DIR, 'runtime pnpm install', install.env)

  // 单实例结构检查：任何 @deepseek-ai 包出现嵌套第二副本即失败（见 runtimePkg.pnpm.overrides 注释）。
  await assertSingleInstance(join(RUNTIME_DIR, 'node_modules'))
  console.log('[vendor-dsh] 单实例检查通过：闭包内 @deepseek-ai 包无嵌套重复副本')
  await assertPackageEntrypoints(join(RUNTIME_DIR, 'node_modules'), manifestClosure)
  console.log('[vendor-dsh] 包 main / exports 默认入口检查通过')

  await mkdir(join(RUNTIME_DIR, 'bin'), { recursive: true })
  // R1：官方 CLI 启动器（main 用 process.execPath + ELECTRON_RUN_AS_NODE=1 直跑 lib/bin.js，
  // 不经此 shim；shim 是外部诊断入口）。R4 退役：v2 SDK packaged-bin 入口随旧运行时移除。
  const cliBinRel = 'node_modules/@deepseek-ai/dsh/lib/bin.js'
  const cliBin = join(RUNTIME_DIR, cliBinRel)
  if (!existsSync(cliBin)) throw new Error(`装配后缺官方 CLI 入口：${cliBin}`)
  await writeFile(
    join(RUNTIME_DIR, 'bin', 'dsh-web.cmd'),
    `@echo off\r\nnode "%~dp0..\\${cliBinRel.replaceAll('/', '\\')}" %*\r\n`,
    'utf8',
  )
  await writeFile(
    join(RUNTIME_DIR, 'bin', 'dsh-web'),
    `#!/bin/sh\nexec node "$(dirname "$0")/../${cliBinRel}" "$@"\n`,
    'utf8',
  )

  const pnpmVersion = run(resolvePnpm(), ['--version'], RUNTIME_DIR, 'pnpm --version').stdout.trim()
  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    scriptVersion: VENDOR_SCRIPT_VERSION,
    runtimeIdentity: identity,
    dsh: { repo: pin.repo, packageVersion: pin.packageVersion, commit: pin.commit },
    toolchain: { node: process.version, pnpm: pnpmVersion },
    subset: subset.map(({ name, why }) => ({ name, why })),
    closure: manifestClosure,
    // R1：web profile 全挂官方树，机制包不再有「带入不挂行」审计项；字段保留（恒为空）。
    carriedButNotMounted,
    buildScriptsIgnored: true,
    sourceArtifacts: {
      mode: 'isolated-patched-checkout',
      verifiedEntrypoints: true,
      harnessBuildInvoked: true,
      skippedPlatformOptionals,
      runtimeInstallNodeHeapMb: install.heapMb,
      workspaceOverrides: true,
    },
    webRuntimeEntry: `node_modules/@deepseek-ai/dsh/lib/bin.js`,
  }
  await writeFile(join(RUNTIME_DIR, 'VENDOR-MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')

  console.log(`[vendor-dsh] 完成：${packed.length} 包 → ${RUNTIME_DIR}`)
}

function sourceRepository(pin) {
  for (const candidate of [process.env.WEFTMATE_DSH_CHECKOUT].filter(Boolean)) {
    const root = resolve(repoRoot, candidate)
    const probe = spawnSync('git', ['-C', root, 'cat-file', '-e', `${pin.commit}^{commit}`], { windowsHide: true, stdio: 'ignore' })
    if (probe.status === 0) return root
  }
  throw new Error(`找不到包含固定提交 ${pin.commit} 的 DSH git 仓库；设置 WEFTMATE_DSH_CHECKOUT（无需修改主检出分支或安装依赖）`)
}

export function preparePatchedCheckout(projectRoot, source, checkout, pin, identity) {
  run('git', ['clone', '--shared', '--no-checkout', source, checkout], dirname(checkout), '独立 DSH clone')
  run('git', ['config', 'core.autocrlf', 'false'], checkout, '独立检出 LF 配置')
  run('git', ['-c', 'core.autocrlf=false', 'checkout', '--detach', pin.commit], checkout, '固定提交 LF checkout')
  // Windows may check patch files out as CRLF; normalize only the apply stream.
  for (const patch of identity.patches) run('git', ['apply', '-'], checkout, `apply ${patch.name}`, process.env,
    readFileSync(join(projectRoot, 'patches/dsh', patch.name), 'utf8').replaceAll('\r\n', '\n'))
}

async function main() {
  const pin = await loadPin()
  const identity = await runtimeIdentity(repoRoot)
  const shared = resolve(process.env.WEFTMATE_DSH_CACHE_ROOT || DEFAULT_WINDOWS_CACHE_ROOT)
  const cache = join(shared, `dsh-runtime-${pin.commit.slice(0, 12)}-${identity.patchesSha256.slice(0, 16)}`)
  if (process.argv.includes('--dry-run')) {
    return assemble(sourceRepository(pin), pin, identity)
  }
  // A normal invocation preserves an already valid pointer, even if it was
  // established using an isolated cache root. Explicit isolation never reuses it.
  if (!process.env.WEFTMATE_DSH_CACHE_ROOT && (await pathStat(REQUESTED_RUNTIME_DIR))?.isSymbolicLink()) {
    try {
      await assertRuntimeIdentity(REQUESTED_RUNTIME_DIR, repoRoot)
      console.log(`[vendor-dsh] 复用固定提交 + 补丁哈希缓存 ${await realpath(REQUESTED_RUNTIME_DIR)}`)
      return
    } catch (error) {
      if (error.code !== 'ENOENT' && !error.message.startsWith('运行时过期：')) throw error
    }
  }
  // Read-only reuse is safe through a linked vendor parent; any mutation is not.
  await assertRuntimeDestination(REQUESTED_RUNTIME_DIR, shared)
  const cacheReady = async () => {
    try {
      if ((await pathStat(cache))?.isSymbolicLink()) throw Error(`已发布缓存不能是联接或符号链接：${cache}`)
      await assertRuntimeIdentity(cache, repoRoot); return true
    }
    catch (error) {
      if (error.code === 'ENOENT' || error.message.startsWith('运行时过期：')) return false
      throw error
    }
  }
  const reuse = async () => {
    await pointRuntime(REQUESTED_RUNTIME_DIR, cache, shared)
    console.log(`[vendor-dsh] 复用固定提交 + 补丁哈希缓存 ${cache}`)
  }
  if (await cacheReady()) return reuse()
  await mkdir(shared, { recursive: true })
  const lockPath = `${cache}.lock`
  let lock
  try { lock = await open(lockPath, 'wx') }
  catch (error) { if (error.code === 'EEXIST') throw new Error('同一 DSH 运行时正在编译；等该构建完成后重跑 npm run vendor:dsh'); throw error }
  await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), identity: identity.key }))
  let scratch
  try {
    // A contender may have published a complete cache while we acquired the lock.
    if (await cacheReady()) return await reuse()
    // Same-identity directories are immutable, including incomplete/stale ones.
    // An operator must diagnose them; building must never delete a cache in use.
    if (await pathStat(cache)) throw new Error(`同身份缓存已存在但校验失败；保留缓存，拒绝重新发布：${cache}`)
    scratch = await createRuntimeScratch(shared)
    const checkout = join(scratch.root, 'checkout')
    // --shared shares immutable objects only; branch, index, config and working files are independent.
    preparePatchedCheckout(repoRoot, sourceRepository(pin), checkout, pin, identity)
    const actualVersion = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8')).version
    if (actualVersion !== pin.packageVersion) throw new Error('固定 DSH 提交的 packageVersion 与 pin 不一致')
    console.log(`[vendor-dsh] 编译 ${identity.key}（隔离检出，主仓只读）`)
    await scratch.assertOwned(checkout)
    run(resolvePnpm(), ['install', '--frozen-lockfile', ...isolatedInstallArgs(checkout)], checkout, 'DSH frozen install')
    const { scripts } = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8'))
    run(resolvePnpm(), ['run', scripts?.['build:artifacts'] ? 'build:artifacts' : 'build'], checkout, 'DSH patched build')
    if (existsSync(join(checkout, 'native/system'))) {
      if (process.platform === 'linux' || process.platform === 'darwin') {
        run(resolvePnpm(), ['run', 'build:native'], join(checkout, 'native/system'), 'DSH native system build')
      }
    } else if (process.platform === 'linux' && existsSync(join(checkout, 'native/landlock-run'))) {
      run(resolvePnpm(), ['run', 'build:native'], join(checkout, 'native/landlock-run'), 'DSH Linux launcher build')
    } else if (process.platform === 'linux' && !process.env.WEFTMATE_PNPM) {
      throw new Error('DSH checkout 缺少 native/system 与 native/landlock-run，无法构建 Linux 原生产物')
    }
    await assemble(checkout, pin, identity, scratch)
    await assertRuntimeIdentity(scratch.runtime, repoRoot)
    // Publish only a complete assembly; readers never see partially built cache content.
    if (await pathStat(cache)) {
      if (await cacheReady()) return await reuse()
      throw new Error(`同身份缓存已存在；保留缓存，拒绝重新发布：${cache}`)
    }
    await scratch.publish(cache)
    await pointRuntime(REQUESTED_RUNTIME_DIR, cache, shared)
  } finally {
    try {
      if (scratch) await scratch.dispose()
    } finally {
      await lock.close()
      await unlink(lockPath)
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[vendor-dsh] 失败：${error instanceof Error ? error.stack : String(error)}`)
    process.exit(1)
  })
}

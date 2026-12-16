/**
 * WeftMate 宿主插件（P1-02 起 = Gateway composition 入口；R3-02 起为品牌壳/托盘/更新接缝）。
 *
 * 加载：cordis.patch.yml 的相对路径行 `name: './plugins/weftmate-host.mjs'`，由 host loader 的
 * tree.import 以 `new URL(name, baseUrl)` 解析（baseUrl = profile 目录 cordis.yml）。
 *
 * P1-02 拆分：本文件只保留 composition 入口职责（服务面 + 路由挂载 + 注入面注册 +
 * 启动日志）；路由表 / 接缝文件读写 / 注入实现全部下沉到 src/runtime/gateway/
 * （writePluginAssets 同形复制到 profile 的 runtime/gateway/，本文件以相对路径 import）。
 *
 * 接缝（main ↔ 本插件 ↔ 官方 UI，实现见 runtime/gateway/legacy/）：
 *  - 状态面：main 每 5s 写 `$DSH_HOME/weftmate-host-state.json`；`GET /weftmate/status.json`
 *    按请求实时读文件回给官方 UI。文件缺失（main 未起，如 vendor 冒烟）时回退 env 组合。
 *  - 动作面：官方 UI → `POST /weftmate/update` 等 → 写请求文件 → main 轮询消费。
 *  - 服务面：provide `weftmateRuntime`（version/startedAt/statePath/readState…），供
 *    契约测试与后续宿主行消费；当前客户端走 HTTP 面，不经 cordis RPC。
 */
import {
  STATE_FILE,
  REQUEST_FILE,
  PERCEPTION_FILE,
  readState,
  readPerception,
  serveWeftmate as serveLegacyWeftmate,
  composeWeftmateHandler,
  createGatewayV1,
  createPerceptionInjector,
} from '../runtime/gateway/index.mjs'
import { createTypertAdapterClient } from '../runtime/dsh-adapter/typert-client.mjs'
import { nativeTimelineLog } from '../runtime/dsh-adapter/timeline.mjs'
import { nativeSessionLifecycle } from '../runtime/dsh-adapter/session-lifecycle.mjs'
import { createNativeCommands } from '../runtime/dsh-adapter/commands.mjs'
import { mountNativeSpeech, createNativeSpeech } from '../runtime/dsh-adapter/speech.mjs'

const { InProcessApiClient, toFetchHandler } = await import('@deepseek-ai/dsh-host-apiproxy').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes("Cannot find package '@deepseek-ai/dsh-host-apiproxy'")) throw error
  return {}
})

export const name = 'weftmate-host'
// Keep the legacy dependency list; the Typert distribution has no apiProxy package.
export const inject = ['webServer', 'apiProxy', 'agents', 'sessions', 'sessionPersistence', 'agentPresets', 'llm']
if (!InProcessApiClient) inject.splice(1, 1, 'typertGateway')

export function apply(ctx) {
  const apiProxy = ctx.get('apiProxy')
  if (apiProxy == null && !ctx.get('typertGateway')) throw new Error('weftmate-host requires DSH apiProxy or typertGateway')
  // Required supported seam: same composed runtime only, never a second DSH client/runtime.
  const lifecycle = nativeSessionLifecycle(ctx)
  ctx.provide('weftmateSessionLifecycle', lifecycle)
  const readLog = nativeTimelineLog(ctx);
  const client = apiProxy != null
    ? new InProcessApiClient(toFetchHandler(apiProxy))
    : createTypertAdapterClient(ctx);
  mountNativeSpeech(ctx, { dshHome: process.env.DSH_HOME });
  const applyReasoning = async (sessionId, deepThinking, thinkingEffort) => {
    if (typeof deepThinking !== 'boolean') return;
    const agent = ctx.get('agents')?.get(sessionId);
    if (!agent || typeof agent.model?.current !== 'function' || typeof agent.model?.select !== 'function') return;
    const current = agent.model.current();
    if (!current?.provider || !current?.model) return;
    let efforts = [];
    try {
      const info = await ctx.get('llm')?.resolveModel?.(current.provider, current.model);
      efforts = Array.isArray(info?.reasoning?.efforts)
        ? info.reasoning.efforts.map(row => typeof row === 'string' ? row : row?.id).filter(Boolean)
        : [];
    } catch { return; }
    if (deepThinking) {
      const requested = ['low', 'medium', 'high', 'xhigh'].includes(thinkingEffort) ? thinkingEffort : 'high';
      const fallbackOrder = requested === 'xhigh' ? ['xhigh', 'high', 'medium', 'low']
        : requested === 'low' ? ['low', 'medium', 'high']
        : requested === 'medium' ? ['medium', 'high', 'low']
        : ['high', 'medium', 'low'];
      const target = fallbackOrder.find(level => efforts.includes(level));
      if (target) agent.model.select({ provider: current.provider, model: current.model, reasoningEffort: target });
    } else if (efforts.length) {
      const target = efforts.includes('off') ? 'off' : undefined;
      agent.model.select(target
        ? { provider: current.provider, model: current.model, reasoningEffort: target }
        : { provider: current.provider, model: current.model });
    }
  };
  const gatewayV1 = createGatewayV1({
    client,
    nativeCommands:createNativeCommands({client,lifecycle,getAgent:id=>ctx.get('agents')?.get(id),getCommands:()=>ctx.get('commands'),getTools:async agent=>{const assembled=await ctx.get('systemPrompt')?.assemble({scope:agent});const catalog=agent?.[Symbol.for('weftmate.catalogTools')];return Array.isArray(catalog)&&catalog.length?catalog.filter(tool=>tool.name!=='load_tools'):(assembled?.tools ?? []);}}),
    nativeSpeech: createNativeSpeech({ getSpeech: () => ctx.get('speechToText') }),
    applyReasoning,
    readLog,
    lifecycle,
    // P1-05 diagnostics deps：pin 由打包/启动方注入（env），不自行推断。
    diagnostics: {
      runtime: { version: process.env.WEFTMATE_APP_VERSION ?? 'dev', startedAt: Date.now() },
      paths: {
        dshHome: process.env.DSH_HOME ?? null,
        statePath: STATE_FILE(),
        requestPath: REQUEST_FILE(),
        perceptionPath: PERCEPTION_FILE(),
      },
      pin: process.env.WEFTMATE_DSH_PIN ?? null,
      dshRuntimeVersion: process.env.WEFTMATE_DSH_RUNTIME_VERSION ?? null,
    },
  })
  const serveWeftmate = composeWeftmateHandler(gatewayV1, serveLegacyWeftmate)
  const runtime = Object.freeze({
    version: process.env.WEFTMATE_APP_VERSION ?? 'dev',
    startedAt: Date.now(),
    statePath: STATE_FILE(),
    requestPath: REQUEST_FILE(),
    perceptionPath: PERCEPTION_FILE(),
    readState,
    readPerception,
    // The secure launcher drains this before disposing the HTTP listener.
    async close() {
      await gatewayV1.close();
      await readLog.close();
    },
  })
  ctx.provide('weftmateRuntime', runtime)
  ctx.effect(
    () => {
      const unregister = ctx.webServer.register({ kind: 'prefix', path: '/weftmate', handler: serveWeftmate });
      return async () => {
        await gatewayV1.close();
        await readLog.close();
        unregister?.();
      };
    },
    'weftmate-host: legacy seam + v1 session gateway route',
  )
  // ── R6-01 · 感知注入面：agent/pre-step 追加桌面感知快照（实现见 gateway/legacy/inject.mjs；
  //   注入开关/间隔热生效、剪贴板内容永不注入，契约测试锁源码形状）──
  ctx.on('agent/pre-step', createPerceptionInjector(), { prepend: true })
  if (typeof ctx.logger?.info === 'function') {
    ctx.logger.info(`weftmate-host: seam ready (${runtime.version})`)
  }
}

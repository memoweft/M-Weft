/** DSH keeps execution/approval native; expose all native tools directly like official DSH. */
import { PersonalDesktopBridge, registerPersonalBrowserTool, registerPersonalPhoneTool, registerPersonalDesktopGuiTool, registerPersonalReadConversationTool, personalExecutionIdentity } from './weftmate-personal-desktop.mjs';
import { syncConnectorTools } from './personal-connectors.mjs';
import { presentPersonalPrompt, isHealthQuestion } from './personal-prompt.mjs';
export const name = 'weftmate-personal-desktop-preset';
export const inject = ['tools'];
const PERSONAL_TOOLS = Symbol.for('weftmate.personalAssembledTools');
const assembledSys = new WeakMap();
const resolvedTools = new WeakMap();
const sessionEvents = s => typeof s?.snapshotEvents === 'function' ? s.snapshotEvents() : (s?.events ?? []);
const latestUserText = session => {
  const user = sessionEvents(session).findLast(event => event?.type === 'user/message' && event.data?.source?.kind === 'user');
  return (user?.data?.content ?? []).filter(part => part?.type === 'text').map(part => part.text).join('\n');
};
export function apply(ctx) {
  const bridge = new PersonalDesktopBridge();
  const policyFor = agent => {
    const sharedPolicyFor = ctx[Symbol.for('weftmate.policyFor')];
    return typeof sharedPolicyFor === 'function'
      ? sharedPolicyFor(agent)
      : bridge.request({ action: 'approval_policy', sessionId: agent.session.id,
        turn: 0, callId: 'approval-policy', messageHash: '0'.repeat(64) });
  };
  const syncPersonalConnectors = async agent => {
    if (!agent || !['personal-remote'].includes(agent.session?.header?.agentPreset) ||
        agent.session?.header?.origin === 'subagent') return null;
    const policy = await policyFor(agent);
    syncConnectorTools(agent, policy, bridge, personalExecutionIdentity);
    return policy;
  };
  const toolsService = ctx.get?.('tools') ?? ctx.tools;
  if (toolsService && typeof toolsService.resolve === 'function') {
    const entry = resolvedTools.get(toolsService) ?? (() => {
      const orig = toolsService.resolve;
      const syncs = new Set();
      const state = { count: 0, syncs, restore: () => { if (toolsService.resolve !== orig) toolsService.resolve = orig; resolvedTools.delete(toolsService); } };
      toolsService.resolve = async function (context = {}) {
        for (const sync of syncs) await sync(context?.agent);
        return orig.call(this, context);
      };
      resolvedTools.set(toolsService, state);
      return state;
    })();
    entry.count++;
    entry.syncs.add(syncPersonalConnectors);
    ctx.effect(() => () => {
      entry.syncs.delete(syncPersonalConnectors);
      if (--entry.count <= 0) entry.restore();
    }, 'weftmate-personal-desktop-preset: connector tools resolve');
  }
  const sys = ctx.get?.('systemPrompt');
  if (sys && typeof sys.assemble === 'function') {
    const entry = assembledSys.get(sys) ?? (() => {
      const orig = sys.assemble;
      const state = { count: 0, restore: () => { if (sys.assemble !== orig) sys.assemble = orig; assembledSys.delete(sys); } };
      sys.assemble = async function (context = {}) {
        const result = await orig.call(this, context);
        if (!result?.[PERSONAL_TOOLS]) return result;
        const tools = result[PERSONAL_TOOLS];
        const next = { ...result, tools };
        delete next[PERSONAL_TOOLS];
        return next;
      };
      assembledSys.set(sys, state);
      return state;
    })();
    entry.count++;
    ctx.effect(() => () => { if (--entry.count <= 0) entry.restore(); }, 'weftmate-personal-desktop-preset: systemPrompt tools');
  }
  const disposeBrowser = registerPersonalBrowserTool(ctx, bridge);
  const disposePhone = registerPersonalPhoneTool(ctx, bridge);
  const disposeDesktop = registerPersonalDesktopGuiTool(ctx, bridge);
  const disposeReadConversation = registerPersonalReadConversationTool(ctx, bridge);
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    let assembly = await next();
    if (!context.scope || !['personal-remote'].includes(context.scope.session?.header?.agentPreset)) return assembly;
    let tools = Array.isArray(assembly.tools) ? assembly.tools : ctx.tools.schemas(context.scope, context.toolSet);
    if (context.scope.session.header.origin !== 'subagent') {
      const policy = await syncPersonalConnectors(context.scope);
      const names = new Set((policy?.connectorTools ?? []).map(tool => tool.name));
      // DSH collects tool providers before this waterfall. Refresh only our
      // namespace, before passing all real tools directly to the model.
      // Connector tools are synced before tools.resolve() so Turn 1 admits them
      // identically to Turn 2; fall back to the live scope view if assemble() was
      // invoked directly with a pre-sync toolSet so schemas never drift across turns.
      const admitted = ctx.tools.schemas(context.scope, context.toolSet).filter(tool => names.has(tool.name));
      const connectors = admitted.length === names.size
        ? admitted
        : ctx.tools.schemas(context.scope).filter(tool => names.has(tool.name));
      tools = [...tools.filter(tool => !tool.name.startsWith('mcp__c_')), ...connectors];
    }
    context.scope[Symbol.for('weftmate.catalogTools')] = tools;
    // Keep the assembled system prompt 100% static across turns (never toggle
    // sections based on the latest user message, which would mutate system/message
    // and wipe the entire LLM KV prompt cache). Health guidance is carried by
    // the health_query tool description and on-demand schedule/health turns.
    const presented = presentPersonalPrompt({ ...assembly, tools }, new Set(tools.map(t => t.name)), {
      directTools: true,
      includeHealthGuidance: false,
    });
    return { ...presented, [PERSONAL_TOOLS]: presented.tools };
  });
  ctx.effect(() => () => { disposeBrowser(); disposePhone(); disposeDesktop(); disposeReadConversation(); bridge.close(); }, 'weftmate-personal-desktop-preset: native tools');
}
export default { name, inject, apply };

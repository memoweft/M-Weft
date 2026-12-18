// Classify the actual tool call. User text never participates in this decision.
export const WORK_SWITCH_REASON = '[weftmate:work-switch] 这件事需要在电脑上做。要切换到工作吗？';
const dataTools = new Set(['load_tools', 'skill', 'web_fetch', 'web_search', 'health_query', 'phone', 'desktop', 'read_conversation', 'memory_query', 'memory_search', 'memory_recall', 'memory_search_history',
  'memory_remember', 'memory_forget', 'memory_correct', 'memory_batch_cleanup',
  'get_goal', 'create_goal', 'update_goal', 'ask_user_question', 'enter_plan_mode', 'exit_plan_mode', 'todo_write',
  'current_time', 'get_current_time', 'sleep', 'wait', 'run_code', 'schedule_list', 'schedule_delete', 'job_list', 'job_output', 'present']);

export function toolNeedsComputer(name, args = {}, connector = null) {
  if (connector) return connector.category !== 'read';
  if (name === 'schedule_create') {
    try { const prompt = typeof args.prompt === 'string' ? JSON.parse(args.prompt) : args.prompt;
      return prompt?.weftmate !== 1 || prompt.kind !== 'reminder'; } catch { return true; }
  }
  if (name === 'schedule_manage') return args.action === 'run';
  return !dataTools.has(name);
}

export const chatModePrompt = (mode, workSwitchMode = 'ask') => mode === 'chat'
  ? (workSwitchMode === 'seamless'
    ? '当前处于无感切换模式：聊天、记忆、健康和 web_search/web_fetch 公开查询可直接回答；当任务需要读取完整附件或执行电脑操作时，直接调用所需的电脑工具在当前对话中完成，不要询问是否切换到工作模式，仍遵守原有工具权限与审批。未选目录时用相对路径，不要 ask_user_question 索要路径。'
    : '当前是对话模式：聊天、记忆、健康和 web_search/web_fetch 公开查询无需项目。用户要求电脑操作时，直接调用所需的电脑工具。系统会拦下电脑调用并生成“切换到工作”确认卡片，确认前不会执行操作。不要只在回复中询问是否切换，也不要让用户发送一句“确认”来代替卡片。未选目录时用相对路径，不要 ask_user_question 索要路径。用户通过卡片确认后，新工作会在选定电脑和文件夹收到当前请求与相关历史；用户选择先不用则继续对话。')
  : '当前是工作模式，在已选择的电脑与项目文件夹里工作，继续遵守原有工具权限与审批。文件任务使用相对路径，不要 ask_user_question 索要路径，也不要再次切换到工作。';

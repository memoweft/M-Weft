import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import { staticWriteTarget, shellWriteTargets, shellScriptInvocations, withoutJavaScriptComments } from './personal-write-targets.mjs';

export const APPROVAL_MODES = ['auto', 'ask', 'accept-edits', 'plan', 'allow-all'];
export const RISK_CATEGORIES = ['delete', 'overwrite', 'system', 'install', 'external', 'spend', 'execute'];
export const RISK_LABELS = { delete: '删除文件，可能无法撤销', overwrite: '修改或覆盖已有文件，恢复需要原内容或备份',
  system: '修改系统设置，可能影响其他程序，恢复需要原配置', install: '安装或卸载软件，撤销需卸载或重装',
  external: '对外发送或发布内容，对方可能已接收，撤回不保证',
  spend: '付款或购买，退款不保证', execute: '执行工具操作，影响与可撤销性见操作详情' };

// A printed arrow is data, not shell redirection. Expandable $(...) bodies
// remain executable, including when they occur inside a double-quoted string.
function quotedPowerShellText(source, offset) {
  // An explicitly launched inner shell parses its quoted command again. Keep
  // the existing conservative scan for that form rather than hiding its writes.
  if (/\b(?:pwsh|powershell|bash|sh)\b[^\n]*\s(?:-Command|-c)\s/i.test(source)) return false;
  let quote = null;
  const expansions = [];
  for (let i = 0; i < offset; i++) {
    const char = source[i], next = source[i + 1];
    if (char === '`' && quote !== "'") { i++; continue; }
    if (quote) {
      if (char === quote) {
        if (next === quote) i++; else quote = null;
      } else if (quote === '"' && char === '$' && next === '(') {
        expansions.push({ quote, depth: 1 }); quote = null; i++;
      }
    } else if (char === "'" || char === '"') quote = char;
    else if (expansions.length) {
      const expansion = expansions.at(-1);
      if (char === '(') expansion.depth++;
      if (char === ')' && --expansion.depth === 0) { quote = expansion.quote; expansions.pop(); }
    }
  }
  return quote !== null;
}

// One policy for all personal tools, including nested code-mode calls. Ordinary moves
// and reads are allowed; force-replacing a destination is an overwrite.
export function classifyPersonalRisk(name, args = {}, cwd = process.cwd(), inspected = new Set(), context = {}) {
  const source = [name, args.command, args.code, args.script, args.action].filter(x => typeof x === 'string').join('\n');
  const categories = new Set();
  const fileKey = file => process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file);
  const createdFiles = new Set([...(context.createdFiles ?? [])].map(fileKey));
  const analysisCwd = context.unknownScriptCwd ? undefined : cwd;
  const overwrites = target => {
    context.operationTypes?.add('write');
    return !target || context.unknownScriptCwd && !isAbsolute(target) || existsSync(resolve(cwd, target)) &&
      !createdFiles.has(fileKey(resolve(cwd, target)));
  };
  if (/web_fetch|web_search|\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|fetch)\b/i.test(source)) context.operationTypes?.add('network');
  if (/\b(?:Get-Content|readFile(?:Sync)?|cat|head|tail)\b/i.test(source)) context.operationTypes?.add('read');
  if (/\b(?:exec(?:Sync|File|FileSync)?|spawn(?:Sync)?)\s*\(/.test(source)) context.operationTypes?.add('command');
  // Device/UI tools expose intent in their description even when the primitive
  // is a click or keypress. File content and fetched pages are not intent fields.
  const description = !args.command && !args.code && !args.script && typeof args.description === 'string' ? args.description : '';
  if (/删除.*(?:文件|目录|文件夹)|(?:delete|remove).*(?:file|folder|directory)/i.test(description)) categories.add('delete');
  if (/覆盖.*文件|overwrite.*file/i.test(description)) categories.add('overwrite');
  if (/修改.*系统|更改.*系统|change.*system.*setting/i.test(description)) categories.add('system');
  if (/安装.*(?:软件|程序)|install.*(?:software|application|package)/i.test(description)) categories.add('install');
  if (/发送(?:邮件|消息)|发布|上传|send.*(?:email|message)|publish|upload/i.test(description)) categories.add('external');
  if (/付款|支付|购买|purchase|payment|pay invoice/i.test(description)) categories.add('spend');
  if (/\b(?:Remove-Item|Clear-RecycleBin|rm|rmdir|del|erase|unlink(?:Sync)?|rmtree|remove_all|DeleteFile|delete_file)\b|\.(?:rm|rmSync|remove|removeSync)\s*\(|\[?(?:System\.IO\.)?(?:File|Directory)\]?::Delete\s*\(/i.test(source)) categories.add('delete');
  if (/\b(?:Set-ItemProperty|New-ItemProperty|Remove-ItemProperty|Set-Service|Stop-Service|Set-ExecutionPolicy|shutdown|Restart-Computer|chmod|chown)\b|\b(?:sc(?:\.exe)?\s+(?:config|create|delete|start|stop)|reg(?:\.exe)?\s+(?:add|delete)|netsh\b[^\n]*\b(?:set|add|delete|reset)|systemctl\s+(?:enable|disable|start|stop|restart))\b/i.test(source)) categories.add('system');
  if (/\b(?:msiexec|Install-Package|Install-Module)\b|\b(?:winget|choco|scoop|npm|pnpm|pip|pip3|apt|brew|yum)\s+(?:install|add|remove|uninstall|upgrade|update)\b/i.test(source)) categories.add('install');
  if (/\b(?:Send-MailMessage|send_email|send_message|publish|upload)\b|\bgit\s+push\b|\b(?:curl|Invoke-RestMethod|Invoke-WebRequest)\b[^\n]*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|-Method\s+(?:Post|Put|Patch|Delete)|--data|-Body)|\bfetch\s*\([^\n]*method\s*:\s*['"](?:POST|PUT|PATCH|DELETE)/i.test(source)) categories.add('external');
  if (/\b(?:purchase|create_checkout|checkout_session|pay_invoice|send_payment|transfer_money|charge_card)\b/i.test(source)) categories.add('spend');
  if (name === 'edit' && overwrites(args.file_path)) categories.add('overwrite');
  if (name === 'write' && typeof args.file_path === 'string' && overwrites(args.file_path)) categories.add('overwrite');
  if (/\btruncate(?:Sync)?\b(?!\s*\()/i.test(source)) categories.add('overwrite');
  for (const match of source.matchAll(/\b(?:writeFile(?:Sync)?|truncate(?:Sync)?|(?:File\]?::)?WriteAll(?:Text|Bytes|Lines))\s*\(\s*(?:'([^']+)'|"([^"]+)"|([^,\n]+))/gi)) {
    if (/WriteAll/i.test(match[0]) && /(?:IO\.|IO\.File\]::|IO\.File::)$/i.test(source.slice(0, match.index))) continue;
    const target = match[1] ?? match[2];
    if (overwrites(target ?? staticWriteTarget(match[3], source, analysisCwd, context.scriptPath, context.scriptArgs))) categories.add('overwrite');
  }
  for (const match of source.matchAll(/\bcopyFile(?:Sync)?\s*\(\s*[^,]+,\s*(?:'([^']+)'|"([^"]+)"|([^,\n]+))/gi)) {
    const target = match[1] ?? match[2];
    if (overwrites(target ?? staticWriteTarget(match[3], source, analysisCwd, context.scriptPath, context.scriptArgs))) categories.add('overwrite');
  }
  for (const match of source.matchAll(/\bopen\s*\(\s*(?:'([^']+)'|"([^"]+)"),\s*['"]w[bt]?['"]/gi))
    if (overwrites(match[1] ?? match[2])) categories.add('overwrite');
  const powershell = !/^(?:bash|sh)$/.test(name) && !/\.sh$/i.test(context.scriptPath ?? '');
  const isShell = typeof args.command === 'string' || /^(?:pwsh|powershell|psh|bash|sh|shell)$/.test(name) ||
    /\.(?:ps1|sh)$/i.test(context.scriptPath ?? '') || !context.scriptPath && typeof args.script === 'string';
  const shellSource = isShell ? [args.command, args.code, args.script, args.action].filter(x => typeof x === 'string').join('\n') : '';
  for (const write of shellWriteTargets(shellSource, analysisCwd, powershell)) {
    let target = write.target;
    // Creating a directory cannot replace a user file, including a multi-path
    // command or loop whose destination cannot be statically resolved.
    if (write.kind === 'directory') continue;
    if (write.kind === 'move' && write.noReplace && !target) continue;
    if (write.kind === 'move' && target) {
      try { if (statSync(target).isDirectory()) target = write.from ? resolve(target, basename(write.from)) : undefined; }
      catch { /* New destination. */ }
    }
    if (overwrites(target)) categories.add('overwrite');
  }
  // Executable substitutions and explicitly launched inner shells may contain
  // writes hidden inside string tokens. They cannot inherit outer bindings.
  for (const match of source.matchAll(/(?:\b(?:Set-Content|Add-Content|Out-File)\s+(?:(?:-LiteralPath|-FilePath|-Path)\s+)?|(?<![>])>>?\s*)(?:'([^']+)'|"([^"]+)"|([^\s;|(){}'"]+))/gi)) {
    if (!quotedPowerShellText(source, match.index) && (/\b(?:pwsh|powershell|bash|sh)\b[^\n]*\s(?:-Command|-c)\s/i.test(source))) {
      const target = match[1] ?? match[2] ?? match[3];
      if (target.includes('$') || overwrites(target)) categories.add('overwrite');
    }
  }
  // Inspect scripts launched from disk as well as inline commands. The source is evidence,
  // never executed by this classifier. Missing scripts remain the tool's ordinary error.
  for (const invocation of shellScriptInvocations(shellSource, analysisCwd, powershell)) {
    const { file, args: scriptArgs, cwd: scriptCwd } = invocation;
    const inspection = JSON.stringify([file, scriptCwd, scriptArgs]);
    if (inspected.has(inspection)) continue;
    inspected.add(inspection);
    try {
      const text = readFileSync(file, 'utf8');
      const code = /\.[cm]?js$/i.test(file) ? withoutJavaScriptComments(text) : text;
      for (const risk of classifyPersonalRisk('script-source', { code }, scriptCwd ?? cwd, inspected,
        { ...context, scriptPath: file, scriptArgs, unknownScriptCwd: scriptCwd === undefined })) categories.add(risk);
    }
    catch { /* The producer reports unreadable scripts. */ }
  }
  return [...categories];
}

export function approvalCategories(reason) {
  const prefix = /^\[weftmate:([a-z,\-]+)\]/.exec(reason ?? '');
  return prefix ? prefix[1].split(',').filter(x => [...RISK_CATEGORIES, 'read', 'network'].includes(x)) : [];
}

export function approvalRequired(mode, risks, allowed = []) {
  if (mode === 'allow-all') return [];
  const effective = mode === 'ask' ? [...new Set([...risks, 'execute'])] : risks;
  return effective.filter(risk => !allowed.includes(risk) && !(mode === 'accept-edits' && risk === 'overwrite'));
}

export function approvalPrompt(mode) {
  return `M-Weft approval mode: ${mode}. Respect the user's verbal instructions. Invoke risky tools for native approval; never retry a rejected action through another route. ${mode === 'plan' ? 'In native plan mode, present a Markdown plan starting with a # heading using exit_plan_mode before execution. After confirmation execute under automatic risk approval.' : ''}`;
}

export function isUnrestrictedAllowAll(policy) {
  if (!policy || policy.mode !== 'allow-all') return false;
  if (policy.project?.permission === 'read-only') return false;
  const rules = { ...(policy.permissionRules ?? {}), ...(policy.projectPermissionRules ?? {}) };
  return !Object.values(rules).some(rule => rule === 'deny' || rule === 'ask');
}

const PLAN_READ_ONLY_TOOLS = new Set(['read', 'read_file', 'read_image', 'grep', 'glob', 'list_directory', 'list_files',
  'office_render', 'web_search', 'web_fetch', 'browser', 'skill', 'memory_query', 'memory_search', 'memory_recall', 'memory_search_history', 'memory_remember',
  'current_time', 'get_current_time', 'job_list', 'job_output', 'session_query', 'subagent_fork', 'present']);
const PLAN_MUTATING_SHELL = /(?:(?<![<>])>>?|Set-Content|Add-Content|Out-File|New-Item|Set-Item|Set-ItemProperty|Copy-Item|Move-Item|Rename-Item|Remove-Item|Clear-Content|Clear-RecycleBin|Start-Process|Stop-Process|Invoke-Expression|\biex\b|WriteAllText|WriteAllBytes|AppendAllText|\btee\b|\bmkdir\b|\bmd\b|\btouch\b|\bcp\b|\bmv\b|\brm\b|\bdel\b|\berase\b|\brmdir\b|\bchmod\b|\bchown\b|\bkill\b|\btaskkill\b|\breg\b|\bsed\s+-i|\bperl\s+-i|\bgit\s+(?:commit|push|pull|fetch|reset|checkout|switch|clean|merge|rebase|cherry-pick|stash|add|rm|mv|apply|am|tag|init|clone)\b|\b(?:npm|pnpm|yarn)\s+(?:install|ci|add|remove|uninstall|update|upgrade|publish|link|run|exec|init)\b|\b(?:pip|pip3)\s+(?:install|uninstall)\b|\b(?:winget|choco|scoop|apt|brew)\b|\b(?:pwsh|powershell|bash|sh|cmd)\b[^\n]*\s(?:-c|-Command|\/c)\b|\b(?:node|python|python3|py)\b[^\n]*\s(?:-e|-c|--eval)\b|\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod)\b[^\n]*(?:-o\b|-OutFile\b|-Method\s+(?:Post|Put|Patch|Delete)|-X\s*(?:POST|PUT|PATCH|DELETE)|--data|-Body))/i;
const PLAN_SAFE_SHELL_HEAD = /^\s*(?:git\s+(?:status|log|diff|show|branch|rev-parse|ls-files|ls-tree|blame|describe|remote|config\s+--(?:list|get)|--version)|Get-ChildItem|Get-Content|Get-Item|Get-ItemProperty|Get-Location|Get-Command|Get-Process|Get-Service|Select-String|Test-Path|Resolve-Path|Write-Output|ls|dir|cat|type|head|tail|wc|grep|rg|findstr|where(?:\.exe)?|which|pwd|tree|stat|file|du|df|uname|whoami|hostname|env|printenv|echo|tasklist|sc(?:\.exe)?\s+query|systeminfo|node\s+(?:-v|--version)|npm\s+(?:-v|--version)|python(?:3)?\s+(?:-V|--version)|py\s+(?:-V|--version)|rustc\s+(?:-V|--version)|cargo\s+(?:-V|--version)|go\s+version|java\s+-version|javac\s+-version|dotnet\s+--(?:info|version)|tsc\s+--noEmit)(?:\s|$)/i;

export function isPlanReadOnlyShell(exec, cwd = process.cwd()) {
  if (!['pwsh', 'bash', 'shell'].includes(exec.name)) return false;
  const command = typeof exec.arguments?.command === 'string' ? exec.arguments.command.trim() : '';
  if (!command || PLAN_MUTATING_SHELL.test(command)) return false;
  const powershell = exec.name !== 'bash';
  if (shellWriteTargets(command, cwd, powershell).length > 0) return false;
  if (shellScriptInvocations(command, cwd, powershell).length > 0) return false;
  const clauses = command.split(/\s*(?:;|&&|\|\|)\s*/).filter(Boolean);
  return clauses.length > 0 && clauses.every(clause => PLAN_SAFE_SHELL_HEAD.test(clause));
}

export function isPlanReadOnlyTool(exec, risks, connector, cwd = process.cwd()) {
  if (risks.length > 0) return false;
  if (connector) return connector.category === 'read';
  if (exec.name === 'browser' && ['click', 'type', 'press', 'upload'].includes(exec.arguments?.action)) return false;
  if (PLAN_READ_ONLY_TOOLS.has(exec.name)) return true;
  if (exec.name === 'str_replace_editor' && exec.arguments?.command === 'view') return true;
  if (isPlanReadOnlyShell(exec, cwd)) return true;
  return false;
}

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createDesktopBridge } from '../src/personal-access/desktop-bridge.mjs'
import { presentPersonalPrompt, personalToolDescriptions } from '../src/plugins/personal-prompt.mjs'

test('desktop-bridge enforces loopback URL, executes status/observe/act/run/stop, and triggers stop on abort', async () => {
  const calls: Array<{ url: string, method: string, body: any }> = []
  let stopCalled = false

  const fetchImpl = async (url: string, init: any = {}) => {
    const method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ url, method, body })
    if (url.endsWith('/api/status')) {
      return new Response(JSON.stringify({
        default_profile: 'direct_current',
        available_profiles: ['direct_current', 'qwen4', 'uncensored'],
        sessions: {
          win: { connected: true, status: 'idle', status_msg: '', epoch: 3, active_profile: 'direct_current', last_app: 'notepad.exe', metrics: { last_extract_ms: 28.5 } },
        },
      }), { status: 200 })
    }
    if (url.endsWith('/api/observe')) {
      return new Response(JSON.stringify({
        ok: true, app_id: 'notepad.exe', page_sig: 'notepad#123', element_count: 5,
        extract_ms: 25.1, ui_tree: '[1] Document:"文本编辑器" (0.50,0.50)', image_path: 'C:\\tmp\\obs.jpg',
      }), { status: 200 })
    }
    if (url.endsWith('/api/act')) {
      return new Response(JSON.stringify({
        ok: true, status: 'ok', executed: body.actions, app_id: 'notepad.exe',
        page_sig: 'notepad#456', element_count: 5, ui_tree: '[1] Document:"文本编辑器" val="hi"',
      }), { status: 200 })
    }
    if (url.endsWith('/api/run_sync')) {
      if (body.goal === 'slow-abort') {
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        })
      }
      return new Response(JSON.stringify({
        ok: true, status: 'done', summary: '已完成计算', elapsed_sec: 1.71,
        steps_executed: ['open_app "calc"', 'click_id 29'], final_app: 'applicationframehost.exe',
        final_page_sig: 'calc#1', final_ui_tree: 'Window: 计算器', metrics: { last_ttft_ms: 450 },
      }), { status: 200 })
    }
    if (url.includes('/api/stop')) {
      stopCalled = true
      return new Response(JSON.stringify({ ok: true, platform: 'win', new_epoch: 4 }), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }

  // Non-loopback URL must fall back to loopback default for safety
  const bridge = createDesktopBridge({
    baseUrl: 'http://evil.example.com:8765',
    autoStart: false,
    fetchImpl: fetchImpl as any,
  })

  const st = await bridge.invoke({ desktopAction: 'status' })
  assert.equal(st.ok, true)
  assert.equal(st.connected, true)
  assert.equal(calls[0].url, 'http://127.0.0.1:8765/api/status')

  const obs = await bridge.invoke({ desktopAction: 'observe', args: { withImage: true } })
  assert.equal(obs.ok, true)
  assert.equal(obs.appId, 'notepad.exe')
  assert.equal(obs.imagePath, 'C:\\tmp\\obs.jpg')

  const act = await bridge.invoke({ desktopAction: 'act', args: { actions: ['type_id 1 "hi"'] } })
  assert.equal(act.ok, true)
  assert.deepEqual(act.executed, ['type_id 1 "hi"'])

  const run = await bridge.invoke({ desktopAction: 'run', args: { goal: '计算 25 * 4', maxSteps: 15, timeoutSec: 30 } })
  assert.equal(run.ok, true)
  assert.equal(run.status, 'done')
  assert.equal(run.elapsedSec, 1.71)

  // Abort must reject with DESKTOP_PILOT_CANCELLED and send best-effort /api/stop
  const ac = new AbortController()
  const p = bridge.invoke({ desktopAction: 'run', args: { goal: 'slow-abort' }, signal: ac.signal })
  setTimeout(() => ac.abort(), 30)
  await assert.rejects(p, (err: any) => err?.code === 'DESKTOP_PILOT_CANCELLED')
  assert.equal(stopCalled, true)

  // Reject invalid action and empty goal
  await assert.rejects(bridge.invoke({ desktopAction: 'exec_shell' as any }), (err: any) => err?.code === 'DESKTOP_PILOT_INVALID_ACTION')
  await assert.rejects(bridge.invoke({ desktopAction: 'run', args: { goal: '   ' } }), (err: any) => err?.code === 'DESKTOP_PILOT_INVALID_ACTION')
  bridge.close()
})

test('personal-prompt exposes native desktop description and device routing guidance', () => {
  assert.match(personalToolDescriptions.desktop, /Desktop GUI Engine/i)
  const presented = presentPersonalPrompt(
    {
      sections: [],
      tools: [
        { name: 'desktop', description: 'raw', parameters: {} },
        { name: 'phone', description: 'raw', parameters: {} },
      ],
    },
    new Set(['desktop', 'phone']),
    { directTools: true },
  )
  const desktopTool = presented.tools.find((t: any) => t.name === 'desktop')
  assert.ok(desktopTool)
  assert.equal(desktopTool.description, personalToolDescriptions.desktop)
  const addendum = presented.sections.find((s: any) => s.name === 'weftmate:native-addendum')
  assert.ok(addendum && /native `desktop` tool/i.test(addendum.text))

  // Verify native desktop plugin registers desktop tool and disposes it in preset
  const pluginSrc = readFileSync(new URL('../src/plugins/weftmate-personal-desktop.mjs', import.meta.url), 'utf8')
  const presetSrc = readFileSync(new URL('../src/plugins/weftmate-personal-desktop-preset.mjs', import.meta.url), 'utf8')
  assert.match(pluginSrc, /export function registerPersonalDesktopGuiTool/)
  assert.match(pluginSrc, /action:\s*'desktop_bridge'/)
  assert.match(presetSrc, /registerPersonalDesktopGuiTool\(ctx,\s*bridge\)/)
})

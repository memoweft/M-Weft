import assert from 'node:assert/strict'
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createPersonalAccessService } from '../src/personal-access/index.mjs'
import { servePersonalAccessUi } from '../src/personal-access-ui/index.mjs'

const root = new URL('../', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, root), 'utf8').replaceAll('\r\n', '\n')
const approved = ['compose','search','sidebar','settings','account','archive','back','chevron','more',
  'send','stop','attach','mic','model','approval','allow','deny','plan','queue','terminal','tool',
  'outputs','memory','source','file','folder','web','download','open','copy','edit','trash','expand',
  'desktop','phone','cloud','offline','sync','bell','info','warn','moon','sun','pet','health']

test('approved icon sources stay themeable and published mobile assets match their sources', () => {
  const sprite = read('src/personal-access-ui/icons.svg')
  const names = readdirSync(new URL('design/icons/ui/', root)).filter(n => n.endsWith('.svg'))
  assert.ok(approved.every(id => names.includes(`${id}.svg`)))
  for (const name of names) {
    const source = read(`design/icons/ui/${name}`)
    assert.match(source, /viewBox="0 0 24 24"/)
    assert.match(source, /stroke="currentColor" stroke-width="1\.75"/)
    assert.match(source, /stroke-linecap="round" stroke-linejoin="round"/)
    assert.doesNotMatch(source, /#[a-f\d]{3,8}|<script|href=/i)
    assert.equal(read(`apps/mobile-ui/www/icons/${name}`), source, name)
    assert.equal(read(`apps/mobile-ui/www/icons/16/${name}`), source.replace('stroke-width="1.75"', 'stroke-width="1.5"'))
    assert.ok(sprite.includes(source.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '').replace(/<title>[\s\S]*?<\/title>/g, '')), name)
  }
  assert.equal(read('apps/mobile-ui/www/icons/memory.svg'), read('design/icons/ui/memory.svg'))
  assert.equal(read('apps/mobile-ui/www/icons/arrow.svg'), read('design/icons/ui/send.svg'))
})

test('M-Weft brand mark keeps pure closed paths, gradient, and Windows ICO containers cover 16 through 256 pixels', () => {
  const light = read('design/icons/app/color-light.svg'), mono = read('design/icons/app/monochrome.svg')
  assert.match(light, /viewBox="0 0 64 64"/)
  assert.match(light, /<linearGradient id="mw-l"/)
  assert.match(light, /<path fill="url\(#mw-l\)"/)
  assert.match(mono, /<path fill="currentColor"/)
  const vector = read('apps/android/app/src/main/res/drawable/weftmate_foreground.xml')
  assert.match(vector, /xmlns:aapt="http:\/\/schemas\.android\.com\/aapt"/)
  assert.match(vector, /<aapt:attr name="android:fillColor"><gradient android:type="linear"/)
  assert.match(read('apps/android/app/src/main/res/drawable/ic_stat_weftmate.xml'), /android:fillColor="#FFFFFFFF"/)
  for (const path of ['build/icon.ico', 'src/assets/icons/window-light.ico', 'src/assets/icons/window-dark.ico']) {
    const bytes = readFileSync(new URL(path, root))
    assert.equal(bytes.readUInt16LE(2), 1)
    const count = bytes.readUInt16LE(4), sizes: number[] = []
    for (let n = 0; n < count; n++) {
      const at = 6 + n * 16, size = bytes[at] || 256, length = bytes.readUInt32LE(at + 8), offset = bytes.readUInt32LE(at + 12)
      sizes.push(size); assert.equal(bytes[at + 1] || 256, size)
      assert.equal(bytes.readUInt16LE(at + 6), 32)
      assert.ok(offset + length <= bytes.length)
      assert.equal(bytes.subarray(offset, offset + 8).toString('hex'), '89504e470d0a1a0a')
      assert.equal(bytes.readUInt32BE(offset + 16), size)
    }
    assert.deepEqual(sizes, [16,20,24,32,40,48,64,128,256])
  }
})

test('new desktop icon assets are public static assets with correct MIME and existing security headers', async () => {
  const backend = Object.fromEntries(['getStatus','listModels','preflight','createSession','sendMessage','cancelSession','readEvents','describeSession']
    .map(method => [method, async () => method === 'listModels' ? [] : {}]))
  const service = await createPersonalAccessService({root: mkdtempSync(join(tmpdir(), 'weftmate-icons-')),port:0,backend,uiHandler:servePersonalAccessUi})
  const {origin} = await service.start()
  try {
    for (const [name, mime] of [['icons.js','text/javascript'],['icons.svg','image/svg+xml'],['favicon.svg','image/svg+xml'],
      ['brand/color-light.svg','image/svg+xml'],['brand/color-dark.svg','image/svg+xml']]) {
      const response = await fetch(`${origin}/personal/v1/ui/${name}`)
      assert.equal(response.status, 200, name)
      assert.ok(response.headers.get('content-type')?.startsWith(mime), name)
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(response.headers.get('cache-control'), 'no-store')
    }
  } finally { await service.close() }
})


test('permission shield has no approval check, while goal navigation and filter retain their drawings', () => {
  const approval = read('design/icons/ui/approval.svg')
  const goal = read('design/icons/ui/goal.svg')
  assert.equal((approval.match(/<path /g) || []).length, 1)
  assert.ok(goal.includes('<path d="m9 12 2.2 2.2L15.5 10"/>'))
  assert.equal(read('apps/mobile-ui/www/icons/check_circle.svg'), goal)
  assert.ok(read('apps/android/app/src/main/res/drawable/wm_check_circle.xml').includes('m9 12 2.2 2.2L15.5 10'))
  assert.ok(read('apps/android/app/src/main/res/drawable/wm_goal.xml').includes('m9 12 2.2 2.2L15.5 10'))
  assert.match(read('apps/mobile-ui/www/app.js'), /goals:'goal'/)
  assert.match(read('apps/mobile-ui/www/mobile-refresh.js'), /\['goals','目标','goal'\]/)
  assert.match(read('src/personal-access-ui/mobile-refresh.js'), /\['goals','目标','goal'\]/)
  assert.match(read('src/personal-access-ui/components/goals.js'), /WeftIcons\.create\('goal',16\)/)
  assert.match(read('apps/mobile-ui/www/components/phone-standalone.js'), /goals:'goal'/)
  assert.match(read('apps/android/app/src/main/java/com/memoweft/weftmate/mobile/NativeRoute.kt'), /Triple\("goals", "目标", R\.drawable\.wm_goal\)/)
  assert.match(read('apps/apple/Packages/WeftMateCore/Sources/WeftMateCore/PhonePresentation.swift'), /case \.goals: "goal"/)
  assert.match(read('apps/apple/UI/WeftMateRootView.swift'), /\("目标", "goal"\)/)
  assert.equal((read('apps/android/app/src/main/res/drawable/wm_approval.xml').match(/<path /g) || []).length, 1)
  assert.ok(read('design/icons/ui/filter.svg').includes('M3 5h18M6 12h12m-8 7h4'))
})

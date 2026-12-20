package com.memoweft.weftmate.mobile

import com.memoweft.weftmate.mobile.core.AppearanceMode
import com.memoweft.weftmate.mobile.core.ApprovalItem
import com.memoweft.weftmate.mobile.core.ApprovalMode
import com.memoweft.weftmate.mobile.core.DailyHealthSummary
import com.memoweft.weftmate.mobile.core.EDGE_VOICE_SPEAKERS
import com.memoweft.weftmate.mobile.core.EdgeTtsClient
import com.memoweft.weftmate.mobile.core.HostTimelineBuffer
import com.memoweft.weftmate.mobile.core.NotificationVault
import com.memoweft.weftmate.mobile.core.SensitiveActionGuard
import com.memoweft.weftmate.mobile.core.SpeechActivityStats
import com.memoweft.weftmate.mobile.core.ThinkingEffort
import com.memoweft.weftmate.mobile.core.TimelineRow
import com.memoweft.weftmate.mobile.core.VoiceApiClient
import com.memoweft.weftmate.mobile.core.shortModelLabel
import com.memoweft.weftmate.mobile.core.cleanAsrOutput
import com.memoweft.weftmate.mobile.core.encodePcm16ToWav
import com.memoweft.weftmate.mobile.core.evaluateSpeechActivity
import com.memoweft.weftmate.mobile.core.extractCohesiveSpeechChunks
import com.memoweft.weftmate.mobile.core.extractSpeakableSentences
import com.memoweft.weftmate.mobile.core.filterPhantomFillerTranscript
import com.memoweft.weftmate.mobile.core.floatToPcm16
import com.memoweft.weftmate.mobile.core.formatDuration
import com.memoweft.weftmate.mobile.core.friendlyError
import com.memoweft.weftmate.mobile.core.isRemoteUpdateNewer
import com.memoweft.weftmate.mobile.core.normalizeEdgeVoiceKey
import com.memoweft.weftmate.mobile.core.parseAppUpdateManifest
import com.memoweft.weftmate.mobile.core.parseHostApprovalRow
import com.memoweft.weftmate.mobile.core.stripMarkdownForSpeech
import com.memoweft.weftmate.mobile.ui.components.MarkdownBlock
import com.memoweft.weftmate.mobile.ui.components.parseMarkdownBlocks
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PureNativeCoreUnitTest {
    @Test
    fun timelinePreservesChronologicalOrderOfProgressBeforeNewUserMessage() {
        val buffer = HostTimelineBuffer()
        val page = JSONObject().put(
            "items",
            JSONArray()
                .put(JSONObject().put("eventId", "e1").put("seq", 1).put("type", "user.message").put("data", JSONObject().put("text", "第一步")))
                .put(JSONObject().put("eventId", "e2").put("seq", 2).put("type", "tool.completed").put("data", JSONObject().put("toolCallId", "c1").put("summary", "运行命令").put("durationMs", 12000)))
                .put(JSONObject().put("eventId", "e3").put("seq", 3).put("type", "assistant.message").put("data", JSONObject().put("text", "已完成第一步")))
                .put(JSONObject().put("eventId", "e4").put("seq", 4).put("type", "user.message").put("data", JSONObject().put("text", "第二步"))),
        )
        buffer.merge(page)
        val rows = buffer.project()
        assertEquals(4, rows.size)
        assertTrue(rows[0] is TimelineRow.UserMessage)
        assertTrue(rows[1] is TimelineRow.ProgressGroup)
        assertEquals("用时 12 秒 · 1 步", (rows[1] as TimelineRow.ProgressGroup).summary)
        assertTrue(rows[2] is TimelineRow.AssistantMessage)
        assertTrue(rows[3] is TimelineRow.UserMessage)
        assertEquals("第二步", (rows[3] as TimelineRow.UserMessage).text)
    }

    @Test
    fun timelineAppendsPendingApprovalCard() {
        val buffer = HostTimelineBuffer()
        val approval = ApprovalItem(
            id = "00000000-0000-4000-8000-000000000001",
            sessionId = "s-1",
            title = "运行终端命令",
            detail = "需要执行构建",
            command = "npm run build",
            status = "pending",
        )
        val rows = buffer.project(approvals = listOf(approval))
        assertEquals(1, rows.size)
        assertTrue(rows[0] is TimelineRow.ApprovalCard)
        assertEquals("npm run build", (rows[0] as TimelineRow.ApprovalCard).approval.command)
    }

    @Test
    fun markdownParserHandlesStreamingUnclosedCodeBlockAndTable() {
        val blocks = parseMarkdownBlocks(
            """
            # 标题
            | 列1 | 列2 |
            | --- | --- |
            | A | B |

            ```kotlin
            val x = 1
            """.trimIndent(),
        )
        assertTrue(blocks[0] is MarkdownBlock.Heading)
        assertTrue(blocks[1] is MarkdownBlock.Table)
        val code = blocks[2] as MarkdownBlock.Code
        assertEquals("kotlin", code.language)
        assertEquals(false, code.closed)
    }

    @Test
    fun enumsAndHelpersMapCleanly() {
        assertEquals(ApprovalMode.Plan, ApprovalMode.fromKey("plan"))
        assertEquals(ApprovalMode.Auto, ApprovalMode.fromKey("unknown"))
        assertEquals(AppearanceMode.Dark, AppearanceMode.fromKey("dark"))
        assertEquals("2 分 5 秒", formatDuration(125_000L))
        assertTrue(friendlyError(ApiFailure(409, "MODEL_NOT_CONFIGURED")).contains("模型"))
    }

    @Test
    fun timelineMergesStepStartedAndCompletedAndNeverSpinsWhenSessionIdle() {
        val buffer = HostTimelineBuffer()
        val page = JSONObject().put(
            "items",
            JSONArray()
                .put(JSONObject().put("eventId", "e1").put("seq", 1).put("type", "user.message").put("data", JSONObject().put("text", "l")))
                .put(JSONObject().put("eventId", "e2").put("seq", 2).put("type", "step.started").put("data", JSONObject().put("stepId", "s1").put("summary", "调用扩展服务")))
                .put(JSONObject().put("eventId", "e3").put("seq", 3).put("type", "step.completed").put("data", JSONObject().put("stepId", "s1").put("summary", "调用扩展服务")))
                .put(JSONObject().put("eventId", "e4").put("seq", 4).put("type", "step.started").put("data", JSONObject().put("stepId", "s2").put("summary", "运行命令 Get-ChildItem"))),
        )
        buffer.merge(page)

        // When host reports session is NOT running, stale unfinished step must be marked interrupted, not spinning
        val idleRows = buffer.project(sessionRunning = false)
        val idleGroup = idleRows[1] as TimelineRow.ProgressGroup
        assertEquals(false, idleGroup.running)
        assertEquals("interrupted", idleGroup.state)
        assertEquals(2, idleGroup.steps.size)
        assertEquals("done", idleGroup.steps[0].state)
        assertEquals("cancelled", idleGroup.steps[1].state)

        // When host confirms session IS still running, trailing running step stays running
        val activeRows = buffer.project(sessionRunning = true)
        val activeGroup = activeRows[1] as TimelineRow.ProgressGroup
        assertEquals(true, activeGroup.running)
        assertEquals("running", activeGroup.state)
        assertEquals("running", activeGroup.steps[1].state)
    }

    @Test
    fun timelineProjectsRustHostToolsLiveCommandTailAndThinking() {
        val buffer = HostTimelineBuffer()
        val page = JSONObject()
            .put(
                "items",
                JSONArray()
                    .put(JSONObject().put("eventId", "u1").put("seq", 1).put("type", "user.message").put("data", JSONObject().put("text", "跑构建")))
                    .put(
                        JSONObject().put("eventId", "th1").put("seq", 2).put("type", "step.completed").put(
                            "data",
                            JSONObject().put("stepId", "thinking-1-1").put("toolName", "__thinking").put("modelThinking", "先检查 Rust 构建状态"),
                        ),
                    )
                    .put(
                        JSONObject().put("eventId", "s1").put("seq", 3).put("type", "step.started").put(
                            "data",
                            JSONObject()
                                .put("stepId", "step-1-1")
                                .put("toolName", "run_command")
                                .put("summary", "执行工具 run_command")
                                .put("state", "running")
                                .put("arguments", JSONObject().put("command", "cargo test --workspace")),
                        ),
                    ),
            )
            .put("liveRevision", 1)
            .put(
                "liveEvents",
                JSONArray().put(
                    JSONObject()
                        .put("eventId", "live-1000000001")
                        .put("seq", 1000000001L)
                        .put("type", "assistant.message")
                        .put(
                            "data",
                            JSONObject()
                                .put("streaming", true)
                                .put("text", "")
                                .put("activeToolStepId", "step-1-1")
                                .put("activeToolLiveLine", "running 38 tests..."),
                        ),
                ),
            )
        buffer.merge(page)
        val rows = buffer.project(sessionRunning = true)
        val group = rows.filterIsInstance<TimelineRow.ProgressGroup>().first()
        assertEquals(true, group.running)
        assertEquals(1, group.steps.size)
        assertTrue(group.steps[0].title.startsWith("运行命令"))
        assertEquals("↳ running 38 tests...", group.steps[0].detail)
        assertEquals("running", group.steps[0].state)
    }

    @Test
    fun timelineHandlesTurnEndedAbortedWithoutHangingSpinner() {
        val buffer = HostTimelineBuffer()
        val page = JSONObject().put(
            "items",
            JSONArray()
                .put(JSONObject().put("eventId", "e1").put("seq", 1).put("type", "step.started").put("data", JSONObject().put("stepId", "s1").put("summary", "运行命令")))
                .put(JSONObject().put("eventId", "e2").put("seq", 2).put("type", "turn.ended").put("data", JSONObject().put("reason", "aborted"))),
        )
        buffer.merge(page)
        val rows = buffer.project(sessionRunning = false)
        val group = rows[0] as TimelineRow.ProgressGroup
        assertEquals(false, group.running)
        assertEquals("interrupted", group.state)
        assertEquals("cancelled", group.steps[0].state)
        assertTrue(rows[1] is TimelineRow.StatusNote)
    }

    @Test
    fun workSwitchApprovalParsingAndErrorsAreClean() {
        val workSwitchJson = JSONObject()
            .put("approvalId", "00000000-0000-4000-8000-0000000000aa")
            .put("sessionId", "session-chat-1")
            .put("toolName", "pwsh")
            .put("intent", "work-switch")
            .put("reason", "[weftmate:work-switch] 需要在电脑上打开应用")
            .put("status", "pending")
            .put("riskCategories", JSONArray().put("shell"))
        val parsed = parseHostApprovalRow(workSwitchJson, "session-chat-1")
        assertTrue(parsed.isWorkSwitch)
        assertEquals("切换到电脑工作模式", parsed.title)
        assertEquals("需要在电脑上打开应用", parsed.detail)
        assertEquals(false, parsed.canConversationCategory)

        val body = nativeApprovalBody("req-1", "allowed-once", "once", "project-desktop")
        assertEquals("project-desktop", body.getString("workProjectId"))

        val normalJson = JSONObject()
            .put("approvalId", "00000000-0000-4000-8000-0000000000bb")
            .put("sessionId", "session-work-1")
            .put("toolName", "pwsh")
            .put("status", "pending")
            .put("riskCategories", JSONArray().put("shell"))
        val normal = parseHostApprovalRow(normalJson, "session-work-1")
        assertEquals(false, normal.isWorkSwitch)
        assertEquals(true, normal.canConversationCategory)

        assertTrue(friendlyError(ApiFailure(409, "PROJECT_NOT_SELECTED")).contains("项目目录"))
        assertEquals(false, friendlyError(IllegalArgumentException("Failed requirement.")).contains("https://"))
    }

    @Test
    fun localVoiceHelpersCleanAsrAndSplitSpeakableSentences() {
        assertEquals("今天天气不错。", cleanAsrOutput("<|zh|><|NEUTRAL|><|Speech|> 今天天气不错。"))
        val clean = stripMarkdownForSpeech("**你好**，看这个 [链接](https://example.com) 和 `code`。")
        assertEquals("你好，看这个 链接 和 code。", clean)
        val (done, rest) = extractSpeakableSentences("第一句完成了。第二句还没", flush = false)
        assertEquals(listOf("第一句完成了。"), done)
        assertEquals("第二句还没", rest)
        val (flushed, emptyRest) = extractSpeakableSentences(rest, flush = true)
        assertEquals(listOf("第二句还没"), flushed)
        assertEquals("", emptyRest)
        val pcm = floatToPcm16(floatArrayOf(-2.0f, -1.0f, 0.0f, 1.0f, 2.0f))
        assertEquals((-32767).toShort(), pcm[0])
        assertEquals((-32767).toShort(), pcm[1])
        assertEquals(0.toShort(), pcm[2])
        assertEquals(32767.toShort(), pcm[3])
        assertEquals(32767.toShort(), pcm[4])
    }

    @Test
    fun cohesiveSpeechChunksAvoidFragmentingShortParagraphs() {
        val weather = "抱歉搞错了！无锡明天（12月3日）：14–19°C，体感差不多。全天多云转阴，有轻度霾，降雨概率较低（7–22%），风力不大（4–15 km/h）。穿件薄外套就行，不用带伞。"
        val (flushedChunks, rest) = extractCohesiveSpeechChunks(weather, flush = true, isFirstChunk = true)
        assertEquals(1, flushedChunks.size)
        assertEquals("", rest)

        val (shortWait, carried) = extractCohesiveSpeechChunks("抱歉搞错了！", flush = false, isFirstChunk = true)
        assertEquals(emptyList<String>(), shortWait)
        assertEquals("抱歉搞错了！", carried)

        val (fastGreeting, greetingRest) = extractCohesiveSpeechChunks("你好！有什么我可以帮你的？", flush = false, isFirstChunk = true)
        assertEquals(listOf("你好！ 有什么我可以帮你的？"), fastGreeting)
        assertEquals("", greetingRest)
    }

    @Test
    fun appUpdateManifestParsesAndDetectsNewerBuilds() {
        val raw = """
            {
              "channel": "preview",
              "versionCode": 67,
              "versionName": "0.8.52",
              "buildId": "20261203-abc123",
              "apkUrl": "https://weftmate.com/updates/android/preview/WeftMate-android-0.8.52-67.apk",
              "sizeBytes": 89670641,
              "sha256": "ABCDEF0123456789",
              "notes": "测试香港极速推送更新"
            }
        """.trimIndent()
        val parsed = parseAppUpdateManifest(raw)
        assertTrue(parsed != null)
        assertEquals(67, parsed!!.versionCode)
        assertEquals("abcdef0123456789", parsed.sha256)
        assertTrue(isRemoteUpdateNewer(66, "20261202-66", parsed))
        assertTrue(isRemoteUpdateNewer(67, "20261202-67", parsed))
        assertEquals(false, isRemoteUpdateNewer(67, "20261203-abc123", parsed))
        assertEquals(false, isRemoteUpdateNewer(68, "20261204-next", parsed))
    }

    @Test
    fun encodePcm16ToWavWritesValidRiffWaveHeader() {
        val wav = encodePcm16ToWav(shortArrayOf(0, 1000, -1000, 32767), 16_000)
        assertEquals(44 + 8, wav.size)
        assertEquals("RIFF", String(wav, 0, 4, Charsets.US_ASCII))
        assertEquals("WAVE", String(wav, 8, 4, Charsets.US_ASCII))
        assertEquals("data", String(wav, 36, 4, Charsets.US_ASCII))
    }

    @Test
    fun edgeTtsSecMsGecV2MatchesGoldenVectorAndEscapesSsml() {
        assertEquals(
            "2CD23A2CA0B2595A-F3C846C370E05F9CC83ACC5F995C5F5D87A4D0F14CE8936A0F902E64099E38A2",
            EdgeTtsClient.generateSecMsGecV2(1700000000.0),
        )
        val ssml = EdgeTtsClient.buildSsml("A & B <test>", "zh-CN-XiaoxiaoNeural")
        assertTrue(ssml.contains("A &amp; B &lt;test&gt;"))
        assertTrue(ssml.contains("zh-CN-XiaoxiaoNeural"))
    }

    @Test
    fun voiceApiUrlNormalizationExpressiveDefaultAndPhantomFillerFilterWork() {
        assertEquals("https://example.com/v1", VoiceApiClient.normalizeBaseUrl("https://example.com"))
        assertEquals("https://example.com/v1", VoiceApiClient.normalizeBaseUrl("https://example.com/v1/audio/speech"))
        assertEquals("https://example.com/custom/v1", VoiceApiClient.normalizeBaseUrl("https://example.com/custom/v1/chat/completions"))

        assertEquals("hsiaochen-warm", EDGE_VOICE_SPEAKERS.first().id)
        assertEquals("zh-TW-HsiaoChenNeural", EDGE_VOICE_SPEAKERS.first().shortName)
        assertEquals("hsiaochen-warm", normalizeEdgeVoiceKey("xiaochen-warm"))
        assertEquals("hsiaochen-warm", normalizeEdgeVoiceKey("xiaoyi-soft"))
        assertEquals("hsiaochen-warm", normalizeEdgeVoiceKey("xiaoshuang-sweet"))
        assertEquals("xiaoxiao-warm", normalizeEdgeVoiceKey("zh-CN-XiaoxiaoMultilingualNeural"))

        val silent = evaluateSpeechActivity(FloatArray(8_000) { 0f })
        assertEquals(false, silent.hasSpeech)

        val voiced = evaluateSpeechActivity(
            FloatArray(9_600) { i ->
                (0.15 * kotlin.math.sin(2.0 * Math.PI * 440.0 * i / 16_000.0)).toFloat()
            },
        )
        assertEquals(true, voiced.hasSpeech)
        assertTrue(voiced.voicedFrames >= 6)

        val lowStats = SpeechActivityStats(durationSec = 0.5f, voicedFrames = 3, p90Rms = 0.012f, hasSpeech = false)
        assertEquals("", filterPhantomFillerTranscript("嗯。", lowStats, isContinuousCall = false))
        assertEquals("", filterPhantomFillerTranscript("呃", SpeechActivityStats(0.9f, 10, 0.03f, true), isContinuousCall = true))
        assertEquals("打开微信", filterPhantomFillerTranscript("打开微信", lowStats, isContinuousCall = false))
        assertEquals("嗯，继续推进", filterPhantomFillerTranscript("嗯，继续推进", lowStats, isContinuousCall = false))
    }

    @Test
    fun notificationVaultExtractsOtpAndClassifiesCategories() {
        val code1 = NotificationVault.extractVerificationCode("信息", "【织忆】您的登录验证码是 849201，5分钟内有效。")
        assertEquals("849201", code1)
        assertEquals("otp", NotificationVault.classify("com.android.mms", "信息", "验证码 849201", code1))

        val code2 = NotificationVault.extractVerificationCode("GitHub", "Your verification code: 531904")
        assertEquals("531904", code2)

        assertEquals("", NotificationVault.extractVerificationCode("天气", "今天气温 22 度"))
        assertEquals("delivery", NotificationVault.classify("com.cainiao.wireless", "菜鸟驿站", "您的快递已到达，凭取件码领取", ""))
        assertEquals("chat", NotificationVault.classify("com.tencent.mm", "微信", "明天几点开会？", ""))
    }

    @Test
    fun dailyHealthSummaryProducesValidHostV2BatchItem() {
        val summary = DailyHealthSummary(
            day = "2026-12-17",
            steps = 8420L,
            sleepMinutes = 450.0,
            restingHeartRateBpm = 62.0,
            exerciseMinutes = 35.0,
            activeEnergyKcal = 320.5,
            spo2Pct = 98.0,
        )
        assertTrue(summary.hasAnyData)
        val item = summary.toHostBatchItem()
        assertEquals("2026-12-17", item.getString("day"))
        val health = item.getJSONObject("health")
        assertEquals(2, health.getInt("version"))
        assertEquals("available", health.getString("status"))
        assertEquals(8420L, health.getLong("steps"))
        assertEquals(450.0, health.getDouble("sleepMinutes"), 0.01)
        assertEquals(62.0, health.getDouble("restingHeartRateBpm"), 0.01)
        assertEquals(98.0, health.getDouble("spo2Pct"), 0.01)
        assertTrue(summary.toDisplayText().contains("8420"))

        val empty = DailyHealthSummary(day = "2026-12-16")
        assertEquals(false, empty.hasAnyData)
        assertEquals("unavailable", empty.toHostBatchItem().getJSONObject("health").getString("status"))
    }

    @Test
    fun shortModelLabelAndThinkingEffortParseCleanly() {
        assertEquals("Qwen4 35B-A3B", shortModelLabel("主力全能 · Qwen4 35B-A3B UD-IQ4_XS (Strata DFlash2)"))
        assertEquals("DeepSeek-V4-Pro", shortModelLabel("DeepSeek-V4-Pro"))
        assertEquals(ThinkingEffort.High, ThinkingEffort.fromKey("high"))
        assertEquals(ThinkingEffort.High, ThinkingEffort.fromKey("xhigh"))
        assertEquals(ThinkingEffort.Medium, ThinkingEffort.fromKey("medium"))
        assertEquals(ThinkingEffort.Low, ThinkingEffort.fromKey("low"))
        assertEquals(ThinkingEffort.Off, ThinkingEffort.fromKey("off"))
    }

    @Test
    fun sensitiveActionGuardBlocksPaymentsDeletesAndCommsSends() {
        val pay = SensitiveActionGuard.evaluate("tap", "立即支付 ¥199", "com.eg.android.AlipayGphone")
        assertTrue(pay.requiresConfirmation)
        assertEquals("资金/支付", pay.category)

        val del = SensitiveActionGuard.evaluate("tap", "彻底删除聊天记录", "com.tencent.mm")
        assertTrue(del.requiresConfirmation)
        assertEquals("删除/卸载", del.category)

        val wechatSend = SensitiveActionGuard.evaluate("tap", "发送", "com.tencent.mm")
        assertTrue(wechatSend.requiresConfirmation)
        assertEquals("对外发送", wechatSend.category)

        val benign = SensitiveActionGuard.evaluate("tap", "搜索", "com.tencent.mm")
        assertEquals(false, benign.requiresConfirmation)
    }

    @Test
    fun phoneBridgeRoutesAndFuzzyAppMatchingWork() {
        assertTrue(validBusinessPath("/personal/v1/phone-bridge/status"))
        assertTrue(validBusinessPath("/personal/v1/phone-bridge/poll"))
        assertTrue(validBusinessPath("/personal/v1/phone-bridge/result"))
        assertTrue(businessReadTimeout("/personal/v1/phone-bridge/poll", "POST") >= 30_000)

        val apps = listOf(
            "com.tencent.mm" to "微信",
            "com.netease.cloudmusic" to "网易云音乐",
            "com.tencent.qqmusic" to "QQ音乐",
            "com.eg.android.AlipayGphone" to "支付宝",
        )
        assertEquals("com.netease.cloudmusic", matchLaunchableApp(apps, appName = "网易云")?.first)
        assertEquals("com.netease.cloudmusic", matchLaunchableApp(apps, appName = "网易云音乐")?.first)
        assertEquals("com.tencent.mm", matchLaunchableApp(apps, appName = "WeChat")?.first)
        assertEquals("com.tencent.qqmusic", matchLaunchableApp(apps, packageName = "com.tencent.qqmusic")?.first)
        assertEquals(null, matchLaunchableApp(apps, appName = "不存在的应用XYZ"))
    }

    @Test
    fun modelEndpointNormalizesBareHostAndAcceptsFlexibleModelIds() {
        assertEquals("https://home.weftmate.top/v1/chat/completions", phoneServiceEndpoint("https://home.weftmate.top"))
        assertEquals("https://home.weftmate.top/v1/chat/completions", phoneServiceEndpoint("home.weftmate.top/"))
        assertEquals("https://home.weftmate.top/v1/chat/completions", phoneServiceEndpoint("https://home.weftmate.top/v1"))
        assertTrue(validPhoneModelId("qwen4-35b-a3b"))
        assertTrue(validPhoneModelId("Qwen4 35B-A3B UD-IQ4_XS (Strata DFlash2)"))
        assertTrue(validPhoneModelId("unsloth/Qwen4-35B@iq4_xs+v2"))
        assertEquals(false, validPhoneModelId("   "))
        assertEquals("chat", classifyPhoneModelKind("Qwen4 35B-A3B UD-IQ4_XS"))
        assertEquals("asr", classifyPhoneModelKind("whisper-large-v3"))
        assertEquals("tts", classifyPhoneModelKind("gpt-4o-mini-tts"))
        assertEquals("image", classifyPhoneModelKind("flux-1-dev"))
        assertEquals("embedding", classifyPhoneModelKind("text-embedding-3-large"))
    }

    @Test
    fun autoChatGuardAllowsWeChatAndSoulSendWhileAlwaysBlockingMoneyAndDeletes() {
        assertTrue(SensitiveActionGuard.isAutoChatAuthorized("帮我打开微信自动回复张三的消息"))
        assertTrue(SensitiveActionGuard.isAutoChatAuthorized("去 Soul 匹配聊天"))
        assertEquals(false, SensitiveActionGuard.isAutoChatAuthorized("帮我打开网易云音乐"))

        // When user explicitly authorized auto-chat, sending messages in WeChat/Soul passes
        val wechatAuto = SensitiveActionGuard.evaluate("tap", "发送", "com.tencent.mm", allowCommsSend = true)
        assertEquals(false, wechatAuto.requiresConfirmation)
        val soulAuto = SensitiveActionGuard.evaluate("tap", "发送", "cn.soulapp.android", allowCommsSend = true)
        assertEquals(false, soulAuto.requiresConfirmation)

        // Payments, red packets, and deletions ALWAYS require confirmation even when allowCommsSend=true
        val redPacket = SensitiveActionGuard.evaluate("tap", "发红包", "com.tencent.mm", allowCommsSend = true)
        assertTrue(redPacket.requiresConfirmation)
        assertEquals("资金/支付", redPacket.category)

        val deleteChat = SensitiveActionGuard.evaluate("tap", "清空聊天记录", "com.tencent.mm", allowCommsSend = true)
        assertTrue(deleteChat.requiresConfirmation)
        assertEquals("删除/卸载", deleteChat.category)

        // Soul fuzzy alias resolves cleanly
        val apps = listOf("cn.soulapp.android" to "Soul", "com.tencent.mm" to "微信")
        assertEquals("cn.soulapp.android", matchLaunchableApp(apps, appName = "soul")?.first)

        // Text-only deepseek-chat must not receive auto-injected vision screenshots; multimodal models should
        assertEquals(false, supportsAutoScreenVision(ModelSettings("https://api.deepseek.com/v1/chat/completions", "deepseek-chat", "k")))
        assertTrue(supportsAutoScreenVision(ModelSettings("https://home.weftmate.top/v1/chat/completions", "qwen4-35b-a3b", "k")))
        assertTrue(supportsAutoScreenVision(ModelSettings("https://api.openai.com/v1/chat/completions", "gpt-4o-mini", "k")))
    }
}

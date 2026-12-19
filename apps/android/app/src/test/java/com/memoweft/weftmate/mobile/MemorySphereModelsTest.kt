package com.memoweft.weftmate.mobile

import com.memoweft.weftmate.mobile.core.MemoryJsonParser
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MemorySphereModelsTest {
    @Test
    fun parsesSpherePayloadWithRetentionLinksSecretsAndConsolidation() {
        val sphere = JSONObject()
            .put("worldRevision", 12)
            .put(
                "items",
                JSONArray()
                    .put(
                        JSONObject()
                            .put("id", "man-1")
                            .put("kind", "manual")
                            .put("layer", "profile")
                            .put("title", "纯白界面偏好")
                            .put("text", "喜欢纯白克制的极简审美")
                            .put("domain", "称呼与风格")
                            .put("pinned", true)
                            .put("strength", 1.0)
                            .put("recency", 0.92)
                            .put("confidence", 0.95)
                            .put("retentionStage", "pinned")
                            .put("recallCount", 5)
                            .put("links", JSONArray().put("cognition:cog-2")),
                    )
                    .put(
                        JSONObject()
                            .put("id", "cog-2")
                            .put("kind", "cognition")
                            .put("text", "服务器令牌 sk-1234567890abcdef1234")
                            .put("strength", 0.22)
                            .put("retentionStage", "dormant"),
                    ),
            )
            .put(
                "stats",
                JSONObject()
                    .put("totalCount", 2)
                    .put("activeCount", 1)
                    .put("dormantCount", 1)
                    .put("pinnedCount", 1)
                    .put("companionDays", 18),
            )
            .put(
                "portrait",
                JSONObject()
                    .put("bullets", JSONArray().put("偏好纯白克制审美"))
                    .put("updatedAt", "2026-12-19T10:00:00Z"),
            )
            .put(
                "consolidation",
                JSONObject()
                    .put(
                        "config",
                        JSONObject()
                            .put("enabled", true)
                            .put("windowMode", "idle_30m")
                            .put("autoPolish", true)
                            .put("autoMerge", true)
                            .put("autoCleanNoise", true)
                            .put("archiveOnly", true),
                    )
                    .put(
                        "logs",
                        JSONArray().put(
                            JSONObject()
                                .put("id", "run-1")
                                .put("at", "2026-12-19T03:12:00Z")
                                .put("summary", "自主润色 2 条记忆"),
                        ),
                    ),
            )
            .put(
                "cleanupQueue",
                JSONObject()
                    .put("summary", JSONObject().put("pending", 1).put("waitingApproval", 0).put("failed", 0).put("done", 1))
                    .put(
                        "items",
                        JSONArray()
                            .put(JSONObject().put("id", "q-1").put("kind", "cognition").put("targetId", "cognition:raw-id").put("status", "done").put("textPreview", ""))
                            .put(JSONObject().put("id", "q-2").put("kind", "manual").put("targetId", "man-9").put("status", "queued").put("textPreview", "口令: mySuperSecretPass")),
                    ),
            )

        val status = JSONObject()
            .put("state", "ready")
            .put(
                "diagnostics",
                JSONObject().put(
                    "capabilities",
                    JSONArray().put(
                        JSONObject()
                            .put("capability", "cleanup_queue")
                            .put("label", "批量清理队列")
                            .put("state", "degraded")
                            .put("reason", "存在待放行项")
                            .put("recoveryAction", "approve_cleanup_queue"),
                    ),
                ),
            )

        val snap = MemoryJsonParser.parseSphereResponse(sphere, status, 123456L)
        assertEquals(2, snap.items.size)
        assertEquals("纯白界面偏好", snap.items[0].title)
        assertTrue(snap.items[0].pinned)
        assertEquals(listOf("cognition:cog-2"), snap.items[0].links)

        // Secret auto-detected & masked
        assertTrue(snap.items[1].isSecret)
        assertFalse(snap.items[1].safeDisplayText.contains("sk-1234567890abcdef1234"))
        assertTrue(snap.items[1].isDormant)

        // Companion stats & consolidation & cleanup queue
        assertEquals(18, snap.stats.companionDays)
        assertEquals("idle_30m", snap.consolidation?.config?.windowMode)
        assertEquals(1, snap.consolidation?.logs?.size)
        assertEquals("记忆条目（已标记清理）", snap.cleanupQueue?.items?.get(0)?.textPreview)
        assertFalse(snap.cleanupQueue?.items?.get(1)?.textPreview?.contains("mySuperSecretPass") == true)
        assertEquals(1, snap.activeIssuesCount)

        // Offline cache round-trip
        val rawCache = MemoryJsonParser.buildCachePayload(sphere, status)
        val restored = MemoryJsonParser.parseCachePayload(rawCache)
        assertNotNull(restored)
        assertEquals(2, restored!!.items.size)
        assertEquals(18, restored.stats.companionDays)
    }

    @Test
    fun memorySphereBusinessRoutesPassAllowlist() {
        for (route in listOf(
            "/personal/v1/memory/sphere?limit=400&includeEpisodes=true",
            "/personal/v1/memory/consolidation",
            "/personal/v1/memory/consolidation/run",
            "/personal/v1/memory/items/cognition/cognition%3Aabc-123/activate",
            "/personal/v1/memory/items/manual/man-1/restore-revision",
            "/personal/v1/memory/history?query=%E4%B9%8B%E5%89%8D%E8%AF%B4%E8%BF%87%E4%BB%80%E4%B9%88&limit=18",
            "/personal/v1/memory/cleanup-queue",
            "/personal/v1/memory/diagnostics/recover",
        )) {
            assertTrue(route, validBusinessPath(route))
        }
        assertEquals(4 * 1024 * 1024, businessHttpResponseLimit("/personal/v1/memory/sphere?limit=400"))
    }

    @Test
    fun parsesSeparateEpisodesMasksSubscriptionUrlsAndCleansEpisodeTitles() {
        val sphere = JSONObject()
            .put("worldRevision", 15)
            .put(
                "items",
                JSONArray().put(
                    JSONObject()
                        .put("id", "man-sub")
                        .put("kind", "manual")
                        .put("text", "订阅链接 https://example.invalid/s/FakeTokenAbCd1234/shadowrocket"),
                ),
            )
            .put(
                "episodes",
                JSONArray().put(
                    JSONObject()
                        .put("id", "ep-1")
                        .put("kind", "episode")
                        .put("layer", "episode")
                        .put("topic", "M-Weft 项目")
                        .put("text", "「日常沟通」中提到：昨天调整了记忆页深空视觉")
                        .put("userQuote", "昨天调整了记忆页深空视觉")
                        .put("assistantOutcome", "已同步更新电脑和手机两端")
                        .put("occurredAt", "2026-12-19T13:40:00Z"),
                ),
            )

        val snap = MemoryJsonParser.parseSphereResponse(sphere, null, 999L)
        assertEquals(1, snap.items.size)
        assertTrue(snap.items[0].isSecret)
        assertFalse(snap.items[0].safeDisplayText.contains("FakeTokenAbCd1234"))
        assertTrue(snap.items[0].safeDisplayText.contains("••••••••"))

        assertEquals(1, snap.episodes.size)
        assertEquals("昨天调整了记忆页深空视觉", snap.episodes[0].userQuote)
        assertEquals("已同步更新电脑和手机两端", snap.episodes[0].assistantOutcome)

        val cleanedTitle = MemoryJsonParser.deriveShortTitle("「问候」中提到：偏好极简纯白样式")
        assertFalse(cleanedTitle.contains("中提到"))
        assertTrue(cleanedTitle.contains("极简纯白"))

        assertEquals("小织", MemoryJsonParser.extractCallNameFromText("希望助手称呼自己为「小织」"))
        assertEquals("阿云", MemoryJsonParser.extractCallNameFromText("以后叫我阿云就好"))
    }
}

package com.memoweft.weftmate.mobile

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

class LongHorizonCompactionUnitTest {

    @Test
    fun compactLoopMessagesPreservesGoalAndNeverOrphansToolMessages() {
        val msgs = JSONArray()
            .put(JSONObject().put("role", "system").put("content", "sys"))
            .put(JSONObject().put("role", "user").put("content", "帮我监控微信一晚上，有急事回复我"))
        val baseCount = msgs.length()

        val digest = mutableListOf<String>()
        for (step in 1..60) {
            val callId = "call_$step"
            msgs.put(
                JSONObject()
                    .put("role", "assistant")
                    .put("content", "")
                    .put(
                        "tool_calls",
                        JSONArray().put(
                            JSONObject()
                                .put("id", callId)
                                .put("type", "function")
                                .put(
                                    "function",
                                    JSONObject()
                                        .put("name", "phone_wait_for_change")
                                        .put("arguments", "{\"timeoutMs\":180000}"),
                                ),
                        ),
                    ),
            )
            msgs.put(
                JSONObject()
                    .put("role", "tool")
                    .put("tool_call_id", callId)
                    .put("content", "{\"ok\":true,\"changed\":false}"),
            )
            digest += "step$step"
        }

        val compacted = compactLoopMessages(
            messages = msgs,
            baseCount = baseCount,
            totalSteps = 60,
            recentDigest = digest,
            keepTail = 15, // intentionally odd to test tool-boundary alignment
        )

        // Original system + user goal must be untouched
        assertEquals("system", compacted.getJSONObject(0).getString("role"))
        assertEquals("帮我监控微信一晚上，有急事回复我", compacted.getJSONObject(1).getString("content"))

        // Checkpoint message inserted right after baseCount
        val checkpoint = compacted.getJSONObject(2)
        assertEquals("user", checkpoint.getString("role"))
        assertTrue(checkpoint.getString("content").contains("已累计执行 60 步"))

        // Message immediately after checkpoint must NEVER be an orphaned tool message
        assertFalse(compacted.getJSONObject(3).getString("role") == "tool")

        // Every tool message in compacted list must follow an assistant(tool_calls) or another tool message
        for (i in 1 until compacted.length()) {
            val role = compacted.getJSONObject(i).getString("role")
            if (role == "tool") {
                val prev = compacted.getJSONObject(i - 1)
                val prevRole = prev.getString("role")
                assertTrue(
                    "Orphaned tool message at index $i preceded by $prevRole",
                    prevRole == "tool" || (prevRole == "assistant" && (prev.optJSONArray("tool_calls")?.length() ?: 0) > 0),
                )
            }
        }

        // Bounded flat size
        assertTrue("Expected compacted length <= 22, got ${compacted.length()}", compacted.length() <= 22)
    }

    @Test
    fun transientOvernightErrorClassification() {
        assertTrue(isTransientOvernightError(IOException("timeout")))
        assertTrue(isTransientOvernightError(ApiFailure(503, "MODEL_HTTP_503")))
        assertTrue(isTransientOvernightError(ApiFailure(429, "MODEL_HTTP_429")))
        assertTrue(isTransientOvernightError(ApiFailure(502, "MODEL_EMPTY_REPLY")))
        assertFalse(isTransientOvernightError(ApiFailure(401, "UNAUTHORIZED")))
        assertFalse(isTransientOvernightError(ApiFailure(413, "MODEL_CONTEXT_TOO_LARGE")))
    }
}

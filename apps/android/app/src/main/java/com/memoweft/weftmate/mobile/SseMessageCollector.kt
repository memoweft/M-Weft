package com.memoweft.weftmate.mobile

import org.json.JSONArray
import org.json.JSONObject

/** Assembles OpenAI-compatible assistant deltas including streaming reasoning_content / <think> blocks. */
class SseMessageCollector(
    private val onProgress: (String) -> Unit,
    private val onPhase: (String) -> Unit,
    private val onReasoning: (String) -> Unit = {},
) {
    private data class ToolParts(var id: String = "", val name: StringBuilder = StringBuilder(),
        val arguments: StringBuilder = StringBuilder())
    private val tools = sortedMapOf<Int, ToolParts>()
    private val text = StringBuilder()
    private val reasoning = StringBuilder()
    private val rawContentTagBuffer = StringBuilder()
    private var insideThinkTag = false
    private var phase = "waiting"
    val partialText: String get() = text.toString()
    val partialReasoning: String get() = reasoning.toString()
    var finishReason: String? = null
        private set

    private fun appendReasoningChunk(chunk: String) {
        if (chunk.isEmpty()) return
        if (phase == "waiting") {
            phase = "reasoning"
            onPhase("reasoning")
        }
        if (reasoning.length < 16_384) {
            reasoning.append(chunk.take(16_384 - reasoning.length))
            onReasoning(reasoning.toString())
        }
    }

    private fun appendAnswerChunk(chunk: String) {
        if (chunk.isEmpty()) return
        if (phase != "answering") {
            phase = "answering"
            onPhase("answering")
        }
        text.append(chunk)
        if (text.length > 16_384) throw ModelNotCompleted(text.toString().take(16_384), "MODEL_OUTPUT_LIMIT")
        onProgress(text.toString())
    }

    private fun processInlineThinkContent(chunk: String) {
        rawContentTagBuffer.append(chunk)
        while (rawContentTagBuffer.isNotEmpty()) {
            val current = rawContentTagBuffer.toString()
            if (insideThinkTag) {
                val endIdx = current.indexOf("</think>", ignoreCase = true)
                if (endIdx >= 0) {
                    appendReasoningChunk(current.substring(0, endIdx))
                    rawContentTagBuffer.delete(0, endIdx + "</think>".length)
                    insideThinkTag = false
                } else {
                    // Keep last 7 chars in case "</think>" is split across SSE chunks
                    val safeLen = (current.length - 7).coerceAtLeast(0)
                    if (safeLen > 0) {
                        appendReasoningChunk(current.substring(0, safeLen))
                        rawContentTagBuffer.delete(0, safeLen)
                    }
                    break
                }
            } else {
                val startIdx = current.indexOf("<think>", ignoreCase = true)
                if (startIdx >= 0) {
                    val before = current.substring(0, startIdx)
                    if (before.isNotBlank() || text.isNotEmpty()) appendAnswerChunk(before)
                    rawContentTagBuffer.delete(0, startIdx + "<think>".length)
                    insideThinkTag = true
                    if (phase != "reasoning") {
                        phase = "reasoning"
                        onPhase("reasoning")
                    }
                } else {
                    // Only hold back trailing '<...' fragment if a partial "<think>" could be forming
                    val lastLt = current.lastIndexOf('<')
                    val holdFrom = if (lastLt >= 0 && current.length - lastLt < "<think>".length) lastLt else current.length
                    if (holdFrom > 0) {
                        val emit = current.substring(0, holdFrom)
                        if (emit.isNotEmpty()) appendAnswerChunk(emit)
                        rawContentTagBuffer.delete(0, holdFrom)
                    }
                    break
                }
            }
        }
    }

    private fun flushInlineBuffer() {
        if (rawContentTagBuffer.isEmpty()) return
        val leftover = rawContentTagBuffer.toString()
        rawContentTagBuffer.setLength(0)
        if (insideThinkTag) appendReasoningChunk(leftover)
        else if (leftover.isNotEmpty()) appendAnswerChunk(leftover)
    }

    fun accept(raw: String) {
        val frame = try { JSONObject(raw) } catch (_: Exception) { throw ApiFailure(502, "MODEL_STREAM_INVALID") }
        if (frame.has("error")) throw ApiFailure(502, "MODEL_STREAM_FAILED")
        val choice = frame.optJSONArray("choices")?.optJSONObject(0) ?: return
        if (!choice.isNull("finish_reason")) {
            val reason = choice.optString("finish_reason")
            if (reason.isNotEmpty()) finishReason = reason
        }
        val delta = choice.optJSONObject("delta") ?: return
        val reasoningChunk = when {
            !delta.isNull("reasoning_content") -> delta.optString("reasoning_content")
            !delta.isNull("reasoning") -> delta.optString("reasoning")
            else -> ""
        }
        if (reasoningChunk.isNotEmpty()) {
            appendReasoningChunk(reasoningChunk)
        }
        val next = if (delta.isNull("content")) "" else delta.optString("content")
        if (next.isNotEmpty()) {
            processInlineThinkContent(next)
        }
        val calls = delta.optJSONArray("tool_calls")
        if (calls != null) for (index in 0 until calls.length()) {
            val row = calls.optJSONObject(index) ?: continue
            val number = row.optInt("index", -1)
            if (number !in 0..2) throw ApiFailure(502, "MODEL_TOOL_CALL_INVALID")
            if (phase != "tool") { phase = "tool"; onPhase("tool") }
            val parts = tools.getOrPut(number) { ToolParts() }
            val id = row.optString("id")
            if (id.isNotEmpty()) parts.id = id
            val function = row.optJSONObject("function")
            if (function != null) {
                parts.name.append(function.optString("name"))
                parts.arguments.append(function.optString("arguments"))
                if (parts.name.length > 128 || parts.arguments.length > 16_384)
                    throw ApiFailure(502, "MODEL_TOOL_CALL_INVALID")
            }
        }
    }

    fun message(): JSONObject {
        flushInlineBuffer()
        val result = JSONObject().put("role", "assistant")
            .put("content", text.toString())
        if (reasoning.isNotEmpty()) {
            result.put("reasoning_content", reasoning.toString())
        }
        if (tools.isNotEmpty()) {
            val calls = JSONArray()
            for ((_, parts) in tools) {
                if (parts.id.isBlank() || parts.name.isBlank()) throw ApiFailure(502, "MODEL_TOOL_CALL_INVALID")
                calls.put(JSONObject().put("id", parts.id).put("type", "function")
                    .put("function", JSONObject().put("name", parts.name.toString())
                        .put("arguments", parts.arguments.toString())))
            }
            result.put("tool_calls", calls)
        }
        return result
    }
}

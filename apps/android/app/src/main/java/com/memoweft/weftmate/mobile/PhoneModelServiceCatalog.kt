package com.memoweft.weftmate.mobile

/** Service directories explicitly identify non-chat tasks; known non-chat ID families are filtered too. */
internal fun isServiceChatModel(id: String, type: String = ""): Boolean =
    !Regex("(?i)embedding|speech|audio|image|moderation|rerank|transcription").containsMatchIn(type) &&
    !Regex("(?i)(?:^|[-_/.])(?:embedding|embeddings|embed|rerank|tts|asr|stt|whisper|dall-e|moderation|imagen|flux|stable-diffusion|speech|transcription)(?:$|[-_/.0-9])").containsMatchIn(id) &&
    !Regex("(?i)^(?:text-embedding|omni-moderation|gpt-image)").containsMatchIn(id)

internal fun phoneModelDisplayName(id: String, supplied: String = ""): String {
    if (supplied.isNotBlank()) return supplied.replace(Regex("[\\u0000-\\u001f]"), " ").trim().take(100)
    val brands = mapOf("mimo" to "MiMo", "gpt" to "GPT", "claude" to "Claude", "deepseek" to "DeepSeek", "qwen" to "Qwen")
    return id.split(Regex("[-_]+")).joinToString(" ") { brands[it.lowercase()] ?: if (Regex("^v?[0-9]").containsMatchIn(it)) it else it.replaceFirstChar(Char::uppercase) }
}

internal fun phoneCatalogFailureStatus(error: Exception): String = if (error is ApiFailure) when (error.status) {
    401, 403 -> "authentication_failed"
    404, 405, 501 -> "unsupported"
    else -> "failed"
} else "offline"

internal fun phoneServiceDisplayName(endpoint: String): String {
    val host = java.net.URL(endpoint).host.lowercase()
    return mapOf("api.xiaomimimo.com" to "MiMo", "api.deepseek.com" to "DeepSeek",
        "api.openai.com" to "OpenAI", "api.anthropic.com" to "Claude", "openrouter.ai" to "OpenRouter",
        "dashscope.aliyuncs.com" to "通义千问", "api.moonshot.cn" to "Kimi")[host] ?: host
}

internal fun validPhoneModelId(id: String): Boolean =
    id.isNotBlank() && id.length <= 200 && id.none { it.code < 0x20 || it.code == 0x7F }

internal fun classifyPhoneModelKind(id: String, type: String = ""): String {
    val t = type.lowercase()
    val m = id.lowercase()
    return when {
        Regex("embedding|rerank").containsMatchIn(t) ||
            Regex("(?:^|[-_/.\\s])(?:embedding|embeddings|embed|rerank)(?:$|[-_/.\\s0-9])|^text-embedding").containsMatchIn(m) -> "embedding"
        Regex("transcription|asr|stt").containsMatchIn(t) ||
            Regex("(?:^|[-_/.\\s])(?:asr|stt|whisper|transcription|sensevoice)(?:$|[-_/.\\s0-9])").containsMatchIn(m) -> "asr"
        Regex("tts|speech").containsMatchIn(t) ||
            Regex("(?:^|[-_/.\\s])(?:tts|speech)(?:$|[-_/.\\s0-9])").containsMatchIn(m) -> "tts"
        Regex("image|video").containsMatchIn(t) ||
            Regex("(?:^|[-_/.\\s])(?:dall-e|imagen|flux|stable-diffusion|gpt-image|sora|veo)(?:$|[-_/.\\s0-9])|^gpt-image").containsMatchIn(m) -> "image"
        else -> "chat"
    }
}

internal fun phoneServiceEndpoint(input: String): String {
    val raw = input.trim()
    val withScheme = if (raw.startsWith("http://", ignoreCase = true) || raw.startsWith("https://", ignoreCase = true)) raw else "https://$raw"
    val url = java.net.URL(withScheme)
    require(Endpoints.allowedModelProtocol(url) && url.userInfo == null && url.query == null && url.ref == null)
    val stripped = url.path.trimEnd('/').replace(Regex("/(?:chat/completions|models|messages)$"), "")
    val path = if (stripped.isEmpty()) "/v1" else stripped
    return "${url.protocol}://${url.authority}$path/chat/completions"
}

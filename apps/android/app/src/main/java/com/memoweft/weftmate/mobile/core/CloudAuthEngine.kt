package com.memoweft.weftmate.mobile.core

import android.os.Build
import com.memoweft.weftmate.mobile.ApiFailure
import com.memoweft.weftmate.mobile.CLOUD_CALLBACK
import com.memoweft.weftmate.mobile.CloudAppKeys
import com.memoweft.weftmate.mobile.Endpoints
import com.memoweft.weftmate.mobile.HostIdentity
import com.memoweft.weftmate.mobile.HttpReply
import com.memoweft.weftmate.mobile.PersonalApi
import com.memoweft.weftmate.mobile.SecureSettings
import com.memoweft.weftmate.mobile.cloudBase64
import com.memoweft.weftmate.mobile.openPinnedConnection
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.CookieManager
import java.net.CookiePolicy
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.UUID

data class CloudComputer(
    val hostId: String,
    val name: String,
    val online: Boolean,
    val isCurrent: Boolean = false,
    val lastUsedAt: String = "",
)

data class CloudSessionInfo(
    val email: String,
    val sub: String,
    val deviceName: String,
    val cloudOrigin: String,
)

sealed interface CloudPasswordLoginOutcome {
    data class Authenticated(val session: CloudSessionInfo) : CloudPasswordLoginOutcome
    data class ConfirmationRequired(val challengeId: String) : CloudPasswordLoginOutcome
}

private data class PendingCloudAuth(
    val cloudOrigin: String,
    val email: String,
    val deviceName: String,
    val interactionUid: String,
    val csrfToken: String,
    val state: String,
    val nonce: String,
    val verifier: String,
    var challengeId: String = "",
)

/**
 * Pure-Kotlin M-Weft Cloud OIDC + DPoP client.
 * Lets Android log in directly with Email + 6-digit code (or Email + Password),
 * list all bound computers via /personal/v1/cloud/devices, and connect to any online
 * computer automatically over its HTTPS relay without QR codes or manual URLs.
 */
class CloudAuthEngine(
    private val secrets: SecureSettings,
    private val api: PersonalApi,
) {
    companion object {
        const val DEFAULT_CLOUD_ORIGIN = "https://api.weftmate.com"
        const val CLIENT_ID = "weftmate-android"
        const val REDIRECT_URI = CLOUD_CALLBACK // com.memoweft.weftmate:/oauth
        private const val CLOUD_SESSION_KEY = "native-cloud-session"
    }

    private val keys = CloudAppKeys(secrets)
    private val cookies = CookieManager(null, CookiePolicy.ACCEPT_ORIGINAL_SERVER)
    private val random = SecureRandom()
    private val tokenLock = Any()
    @Volatile
    private var pending: PendingCloudAuth? = null

    private fun storageId(cloudOrigin: String) = "$cloudOrigin/personal/v1/cloud/oidc:$CLIENT_ID"
    private fun deviceNameDefault(): String = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifBlank { "Android 手机" }

    private fun randomToken(): String {
        val bytes = ByteArray(32)
        random.nextBytes(bytes)
        return cloudBase64(bytes)
    }

    private fun sha256Base64Url(text: String): String =
        cloudBase64(MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8)))

    fun savedCloudSession(): CloudSessionInfo? {
        val raw = secrets.appValue(CLOUD_SESSION_KEY) ?: return null
        return runCatching {
            val json = JSONObject(raw)
            val refresh = json.optString("refreshToken")
            if (refresh.isBlank()) return null
            CloudSessionInfo(
                email = json.optString("email"),
                sub = json.optString("sub"),
                deviceName = json.optString("deviceName").ifBlank { deviceNameDefault() },
                cloudOrigin = json.optString("cloudOrigin").ifBlank { DEFAULT_CLOUD_ORIGIN },
            )
        }.getOrNull()
    }

    private fun savedTokenBundle(): JSONObject? {
        val raw = secrets.appValue(CLOUD_SESSION_KEY) ?: return null
        return runCatching { JSONObject(raw) }.getOrNull()
    }

    private fun saveTokenBundle(bundle: JSONObject) {
        secrets.saveAppValue(CLOUD_SESSION_KEY, bundle.toString())
    }

    fun clearCloudSession() {
        pending = null
        cookies.cookieStore.removeAll()
        secrets.saveAppValue(CLOUD_SESSION_KEY, null)
    }

    private fun buildDpopProof(
        cloudOrigin: String,
        url: String,
        method: String = "POST",
        accessToken: String? = null,
        nonce: String? = null,
    ): String {
        val id = storageId(cloudOrigin)
        val keyInfo = keys.get(id)
        val jwk = keyInfo.getJSONObject("publicJwk")
        val header = JSONObject()
            .put("alg", "ES256")
            .put("typ", "dpop+jwt")
            .put("jwk", jwk)
        val payload = JSONObject()
            .put("htm", method)
            .put("htu", url)
            .put("iat", System.currentTimeMillis() / 1000L)
            .put("jti", UUID.randomUUID().toString())
        if (!accessToken.isNullOrBlank()) payload.put("ath", sha256Base64Url(accessToken))
        if (!nonce.isNullOrBlank()) payload.put("nonce", nonce)

        val signingInput = cloudBase64(header.toString().toByteArray(Charsets.UTF_8)) + "." +
            cloudBase64(payload.toString().toByteArray(Charsets.UTF_8))
        val sig = keys.sign(id, signingInput).getString("signature")
        return "$signingInput.$sig"
    }

    private data class RawHttp(
        val status: Int,
        val body: JSONObject,
        val dpopNonce: String?,
        val setCookies: List<String>,
    )

    private fun httpRequest(
        url: String,
        method: String,
        originHeader: String,
        jsonBody: JSONObject? = null,
        formBody: Map<String, String>? = null,
        headers: Map<String, String> = emptyMap(),
        useCookies: Boolean = true,
    ): RawHttp {
        val target = URL(url)
        require(Endpoints.allowedProtocol(target))
        val conn = target.openPinnedConnection()
        try {
            conn.instanceFollowRedirects = false
            conn.requestMethod = method
            conn.connectTimeout = 15_000
            conn.readTimeout = 25_000
            conn.setRequestProperty("Accept", "application/json")
            conn.setRequestProperty("Origin", originHeader)
            for ((k, v) in headers) conn.setRequestProperty(k, v)
            if (useCookies) {
                val cookieHeaders = cookies.get(URI(url), emptyMap())
                for ((name, values) in cookieHeaders) {
                    if (values.isNotEmpty()) conn.setRequestProperty(name, values.joinToString("; "))
                }
            }
            if (jsonBody != null) {
                val bytes = jsonBody.toString().toByteArray(Charsets.UTF_8)
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                conn.setFixedLengthStreamingMode(bytes.size)
                conn.outputStream.use { it.write(bytes) }
            } else if (formBody != null) {
                val encoded = formBody.entries.joinToString("&") { (k, v) ->
                    "${URLEncoder.encode(k, "UTF-8")}=${URLEncoder.encode(v, "UTF-8")}"
                }
                val bytes = encoded.toByteArray(Charsets.UTF_8)
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded")
                conn.setFixedLengthStreamingMode(bytes.size)
                conn.outputStream.use { it.write(bytes) }
            }

            val status = conn.responseCode
            if (status in 300..399) throw ApiFailure(status, "REDIRECT_REFUSED")
            if (useCookies) {
                cookies.put(URI(url), conn.headerFields.filterKeys { it != null })
            }
            val setCookies = conn.headerFields.entries
                .filter { it.key?.equals("Set-Cookie", ignoreCase = true) == true }
                .flatMap { it.value }
            val stream = if (status >= 400) conn.errorStream else conn.inputStream
            val text = stream?.use { input ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(4096)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    if (out.size() + n > 1024 * 1024) throw ApiFailure(502, "RESPONSE_TOO_LARGE")
                    out.write(buf, 0, n)
                }
                out.toString("UTF-8")
            } ?: "{}"
            val json = runCatching { JSONObject(text) }.getOrDefault(JSONObject())
            return RawHttp(status, json, conn.getHeaderField("DPoP-Nonce"), setCookies)
        } finally {
            conn.disconnect()
        }
    }

    private fun extractErrorCode(reply: RawHttp): String =
        reply.body.optJSONObject("error")?.optString("code")?.ifBlank { null }
            ?: reply.body.optString("error").takeIf { it.isNotBlank() && it != "invalid_grant" }
            ?: if (reply.body.optString("error") == "invalid_grant") "CLOUD_TOKEN_INVALID" else "HTTP_${reply.status}"

    private fun prepareAuthorization(cloudOrigin: String, email: String, deviceName: String): PendingCloudAuth {
        val origin = Endpoints.hostOrigin(cloudOrigin)
        val keyInfo = keys.get(storageId(origin))
        val state = randomToken()
        val nonce = randomToken()
        val verifier = randomToken()
        val body = JSONObject()
            .put("clientId", CLIENT_ID)
            .put("redirectUri", REDIRECT_URI)
            .put("deviceId", keyInfo.getString("deviceId"))
            .put("publicJwk", keyInfo.getJSONObject("publicJwk"))
            .put("codeChallenge", sha256Base64Url(verifier))
            .put("state", state)
            .put("nonce", nonce)

        val reply = httpRequest("$origin/personal/v1/cloud/auth/authorization", "POST", origin, jsonBody = body)
        if (reply.status !in 200..299) throw ApiFailure(reply.status, extractErrorCode(reply))
        val p = PendingCloudAuth(
            cloudOrigin = origin,
            email = email.trim().lowercase(),
            deviceName = deviceName,
            interactionUid = reply.body.getString("interactionUid"),
            csrfToken = reply.body.getString("csrfToken"),
            state = state,
            nonce = nonce,
            verifier = verifier,
        )
        pending = p
        return p
    }

    /** Step 1 (Recommended): Request a 6-digit login code sent to the user's M-Weft email. */
    suspend fun requestEmailLoginCode(
        email: String,
        cloudOrigin: String = DEFAULT_CLOUD_ORIGIN,
    ) = withContext(Dispatchers.IO) {
        val cleanEmail = email.trim().lowercase()
        require(cleanEmail.contains('@') && cleanEmail.length in 5..128) { "INVALID_EMAIL" }
        val deviceName = deviceNameDefault()
        val p = prepareAuthorization(cloudOrigin, cleanEmail, deviceName)
        val keyInfo = keys.get(storageId(p.cloudOrigin))
        val body = JSONObject()
            .put("interactionUid", p.interactionUid)
            .put("csrfToken", p.csrfToken)
            .put("email", cleanEmail)
            .put("deviceId", keyInfo.getString("deviceId"))
            .put("publicJwk", keyInfo.getJSONObject("publicJwk"))
            .put("deviceName", deviceName)
            .put("deviceType", "android")
        val reply = httpRequest("${p.cloudOrigin}/personal/v1/cloud/auth/login/code/request", "POST", p.cloudOrigin, jsonBody = body)
        if (reply.status !in 200..299) throw ApiFailure(reply.status, extractErrorCode(reply))
        p.challengeId = reply.body.getString("challengeId")
    }

    /** Step 2 (Recommended): Verify the 6-digit email login code and complete OIDC + DPoP token exchange. */
    suspend fun confirmEmailLoginCode(code: String): CloudSessionInfo = withContext(Dispatchers.IO) {
        val clean = code.trim()
        require(clean.matches(Regex("\\d{6}"))) { "INVALID_LOGIN_CODE" }
        val p = pending ?: throw ApiFailure(400, "CHALLENGE_INVALID")
        if (p.challengeId.isBlank()) throw ApiFailure(400, "CHALLENGE_INVALID")
        val body = JSONObject()
            .put("interactionUid", p.interactionUid)
            .put("csrfToken", p.csrfToken)
            .put("challengeId", p.challengeId)
            .put("code", clean)
        val reply = httpRequest("${p.cloudOrigin}/personal/v1/cloud/auth/login/code/confirm", "POST", p.cloudOrigin, jsonBody = body)
        if (reply.status !in 200..299) throw ApiFailure(reply.status, extractErrorCode(reply))
        completeAuthorization(p, reply.body)
    }

    /** Alternative: Email + Password login (may return ConfirmationRequired for new device email 6-digit code). */
    suspend fun loginWithPassword(
        email: String,
        password: String,
        cloudOrigin: String = DEFAULT_CLOUD_ORIGIN,
    ): CloudPasswordLoginOutcome = withContext(Dispatchers.IO) {
        val cleanEmail = email.trim().lowercase()
        require(cleanEmail.contains('@') && password.isNotEmpty()) { "INVALID_CREDENTIALS" }
        val deviceName = deviceNameDefault()
        val p = prepareAuthorization(cloudOrigin, cleanEmail, deviceName)
        val keyInfo = keys.get(storageId(p.cloudOrigin))
        val body = JSONObject()
            .put("interactionUid", p.interactionUid)
            .put("csrfToken", p.csrfToken)
            .put("email", cleanEmail)
            .put("password", password)
            .put("deviceId", keyInfo.getString("deviceId"))
            .put("publicJwk", keyInfo.getJSONObject("publicJwk"))
            .put("deviceName", deviceName)
            .put("deviceType", "android")
        val reply = httpRequest("${p.cloudOrigin}/personal/v1/cloud/auth/login", "POST", p.cloudOrigin, jsonBody = body)
        if (reply.status !in 200..299) throw ApiFailure(reply.status, extractErrorCode(reply))
        if (reply.body.optBoolean("confirmationRequired")) {
            p.challengeId = reply.body.getString("challengeId")
            CloudPasswordLoginOutcome.ConfirmationRequired(p.challengeId)
        } else {
            CloudPasswordLoginOutcome.Authenticated(completeAuthorization(p, reply.body))
        }
    }

    /** Confirm new-device 6-digit email code after password login. */
    suspend fun confirmNewDeviceCode(code: String): CloudSessionInfo = withContext(Dispatchers.IO) {
        val clean = code.trim()
        require(clean.matches(Regex("\\d{6}"))) { "CODE_INVALID" }
        val p = pending ?: throw ApiFailure(400, "CHALLENGE_INVALID")
        val body = JSONObject()
            .put("interactionUid", p.interactionUid)
            .put("csrfToken", p.csrfToken)
            .put("challengeId", p.challengeId)
            .put("code", clean)
        val reply = httpRequest("${p.cloudOrigin}/personal/v1/cloud/auth/device/confirm", "POST", p.cloudOrigin, jsonBody = body)
        if (reply.status !in 200..299) throw ApiFailure(reply.status, extractErrorCode(reply))
        completeAuthorization(p, reply.body)
    }

    private fun completeAuthorization(p: PendingCloudAuth, loginResult: JSONObject): CloudSessionInfo {
        val resumeUrl = loginResult.getString("resumeUrl")
        val resumed = httpRequest(
            "${p.cloudOrigin}/personal/v1/cloud/auth/authorization/resume",
            "POST",
            p.cloudOrigin,
            jsonBody = JSONObject().put("resumeUrl", resumeUrl),
        )
        if (resumed.status !in 200..299) throw ApiFailure(resumed.status, extractErrorCode(resumed))
        val callbackUrl = resumed.body.getString("callbackUrl")
        val uri = URI(callbackUrl)
        val rawParams = uri.rawFragment?.takeIf { it.isNotBlank() } ?: uri.rawQuery.orEmpty()
        val params = rawParams.split('&').filter { it.isNotBlank() }.associate { part ->
            val kv = part.split('=', limit = 2)
            URLDecoder.decode(kv[0], "UTF-8") to URLDecoder.decode(kv.getOrElse(1) { "" }, "UTF-8")
        }
        if (params["state"] != p.state || params["code"].isNullOrBlank()) {
            throw ApiFailure(401, "CLOUD_TOKEN_INVALID")
        }

        val tokenReply = postToken(
            p.cloudOrigin,
            mapOf(
                "grant_type" to "authorization_code",
                "client_id" to CLIENT_ID,
                "redirect_uri" to REDIRECT_URI,
                "code" to params["code"]!!,
                "code_verifier" to p.verifier,
            ),
        )
        val accessToken = tokenReply.getString("access_token")
        val refreshToken = tokenReply.getString("refresh_token")
        val expiresIn = tokenReply.optLong("expires_in", 300L)
        val sub = decodeJwtSub(tokenReply.optString("id_token").ifBlank { accessToken })
        val resolvedEmail = loginResult.optJSONObject("account")?.optString("email")?.ifBlank { p.email } ?: p.email

        val bundle = JSONObject()
            .put("cloudOrigin", p.cloudOrigin)
            .put("email", resolvedEmail)
            .put("sub", sub)
            .put("deviceName", p.deviceName)
            .put("refreshToken", refreshToken)
            .put("cloudAccessToken", accessToken)
            .put("cloudExpiresAt", System.currentTimeMillis() + expiresIn * 1000L)
        saveTokenBundle(bundle)
        pending = null
        return CloudSessionInfo(resolvedEmail, sub, p.deviceName, p.cloudOrigin)
    }

    private fun decodeJwtSub(jwt: String): String {
        val parts = jwt.split('.')
        if (parts.size < 2) return ""
        val decoded = java.util.Base64.getUrlDecoder().decode(parts[1])
        return runCatching { JSONObject(String(decoded, Charsets.UTF_8)).optString("sub") }.getOrDefault("")
    }

    private fun postToken(cloudOrigin: String, form: Map<String, String>): JSONObject {
        val tokenUrl = "$cloudOrigin/personal/v1/cloud/oidc/token"
        var dpop = buildDpopProof(cloudOrigin, tokenUrl, method = "POST")
        var reply = httpRequest(tokenUrl, "POST", cloudOrigin, formBody = form, headers = mapOf("DPoP" to dpop), useCookies = false)
        if (reply.status == 400 && reply.body.optString("error") == "use_dpop_nonce" && !reply.dpopNonce.isNullOrBlank()) {
            dpop = buildDpopProof(cloudOrigin, tokenUrl, method = "POST", nonce = reply.dpopNonce)
            reply = httpRequest(tokenUrl, "POST", cloudOrigin, formBody = form, headers = mapOf("DPoP" to dpop), useCookies = false)
        }
        if (reply.status !in 200..299) throw ApiFailure(reply.status, extractErrorCode(reply))
        return reply.body
    }

    private fun obtainAccessToken(resource: String? = null, forceRefresh: Boolean = false): Pair<String, JSONObject> =
        synchronized(tokenLock) {
            val bundle = savedTokenBundle() ?: throw ApiFailure(401, "CLOUD_TOKEN_INVALID")
            val cloudOrigin = bundle.optString("cloudOrigin").ifBlank { DEFAULT_CLOUD_ORIGIN }
            val baseAudience = "$cloudOrigin/personal/v1/cloud"
            val targetResource = resource ?: baseAudience

            if (!forceRefresh && targetResource == baseAudience) {
                val cached = bundle.optString("cloudAccessToken")
                val exp = bundle.optLong("cloudExpiresAt", 0L)
                if (cached.isNotBlank() && exp > System.currentTimeMillis() + 30_000L) {
                    return@synchronized cached to bundle
                }
            }

            val refreshToken = bundle.optString("refreshToken")
            if (refreshToken.isBlank()) throw ApiFailure(401, "CLOUD_TOKEN_INVALID")
            val fresh = postToken(
                cloudOrigin,
                mapOf(
                    "grant_type" to "refresh_token",
                    "client_id" to CLIENT_ID,
                    "refresh_token" to refreshToken,
                    "resource" to targetResource,
                ),
            )
            val newAccess = fresh.getString("access_token")
            val newRefresh = fresh.optString("refresh_token").ifBlank { refreshToken }
            val expiresIn = fresh.optLong("expires_in", 300L)
            bundle.put("refreshToken", newRefresh)
            if (targetResource == baseAudience) {
                bundle.put("cloudAccessToken", newAccess)
                bundle.put("cloudExpiresAt", System.currentTimeMillis() + expiresIn * 1000L)
            }
            saveTokenBundle(bundle)
            newAccess to bundle
        }

    private fun cloudAuthorizedRequest(
        path: String,
        method: String = "GET",
        body: JSONObject? = null,
    ): JSONObject {
        fun executeOnce(forceRefresh: Boolean): RawHttp {
            val (token, bundle) = obtainAccessToken(null, forceRefresh = forceRefresh)
            val cloudOrigin = bundle.optString("cloudOrigin").ifBlank { DEFAULT_CLOUD_ORIGIN }
            val url = "$cloudOrigin/personal/v1/cloud$path"
            var dpop = buildDpopProof(cloudOrigin, url, method = method, accessToken = token)
            var reply = httpRequest(
                url = url,
                method = method,
                originHeader = cloudOrigin,
                jsonBody = body,
                headers = mapOf("Authorization" to "DPoP $token", "DPoP" to dpop),
                useCookies = false,
            )
            if (reply.status == 401 && !reply.dpopNonce.isNullOrBlank()) {
                dpop = buildDpopProof(cloudOrigin, url, method = method, accessToken = token, nonce = reply.dpopNonce)
                reply = httpRequest(
                    url = url,
                    method = method,
                    originHeader = cloudOrigin,
                    jsonBody = body,
                    headers = mapOf("Authorization" to "DPoP $token", "DPoP" to dpop),
                    useCookies = false,
                )
            }
            return reply
        }

        var reply = executeOnce(forceRefresh = false)
        if (reply.status == 401) {
            // Cached access token may have expired or server rotated keys; force refresh once safely under tokenLock
            reply = executeOnce(forceRefresh = true)
        }
        if (reply.status !in 200..299) throw ApiFailure(reply.status, extractErrorCode(reply))
        return reply.body
    }

    /** Fetch all computers bound to the signed-in M-Weft Cloud account. */
    suspend fun listComputers(): List<CloudComputer> = withContext(Dispatchers.IO) {
        val res = cloudAuthorizedRequest("/devices", method = "GET")
        res.optJSONArray("hosts").toObjects().map { h ->
            CloudComputer(
                hostId = h.optString("hostId").ifBlank { h.optString("id") },
                name = h.optString("name").ifBlank { h.optString("displayName").ifBlank { "我的电脑" } },
                online = h.optBoolean("online", false),
                isCurrent = h.optBoolean("isCurrent", false),
                lastUsedAt = h.optString("lastUsedAt"),
            )
        }
    }

    /**
     * Connect directly to a computer bound to the user's M-Weft Cloud account over its HTTPS relay.
     * Zero QR code, zero manual URL, zero port forwarding!
     */
    suspend fun connectToComputer(hostId: String): HostIdentity = withContext(Dispatchers.IO) {
        val connectRes = cloudAuthorizedRequest(
            "/hosts/connect",
            method = "POST",
            body = JSONObject().put("hostId", hostId),
        )
        val baseUrl = connectRes.optString("baseUrl").takeIf { it.startsWith("https://") || it.startsWith("http://") }
            ?: throw ApiFailure(503, if (connectRes.optString("status") == "offline") "COMPUTER_OFFLINE" else "RELAY_UNAVAILABLE")
        val resource = connectRes.optString("resource")
            .ifBlank { "${savedCloudSession()?.cloudOrigin ?: DEFAULT_CLOUD_ORIGIN}/personal/v1/cloud/hosts/$hostId" }

        val (hostToken, bundle) = obtainAccessToken(resource)
        val cloudOrigin = bundle.optString("cloudOrigin").ifBlank { DEFAULT_CLOUD_ORIGIN }
        val deviceName = bundle.optString("deviceName").ifBlank { deviceNameDefault() }
        val hostOrigin = Endpoints.hostOrigin(baseUrl)

        val nonceReply = httpRequest(
            url = "$hostOrigin/personal/v1/auth/cloud-nonce",
            method = "POST",
            originHeader = hostOrigin,
            jsonBody = JSONObject(),
            useCookies = false,
        )
        if (nonceReply.status !in 200..299) throw ApiFailure(nonceReply.status, extractErrorCode(nonceReply))
        val hostNonce = nonceReply.body.getString("nonce")

        val sessionUrl = "$hostOrigin/personal/v1/auth/cloud-session"
        val proof = buildDpopProof(cloudOrigin, sessionUrl, method = "POST", accessToken = hostToken, nonce = hostNonce)
        val sessionReply = httpRequest(
            url = sessionUrl,
            method = "POST",
            originHeader = hostOrigin,
            jsonBody = JSONObject().put("accessToken", hostToken).put("deviceName", deviceName),
            headers = mapOf("DPoP" to proof),
            useCookies = false,
        )
        if (sessionReply.status !in 200..299) throw ApiFailure(sessionReply.status, extractErrorCode(sessionReply))

        val sessionCookie = sessionReply.setCookies.firstOrNull { it.startsWith("wm_personal_session=") }
        val identity = api.cloudIdentity(hostOrigin, HttpReply(sessionReply.status, sessionReply.body, sessionCookie))
        secrets.saveHost(identity)
        identity
    }

    /** Fetch the user's cloud profile (display name, avatar, bio, and extended fields). */
    suspend fun fetchCloudProfile(): UserProfile = withContext(Dispatchers.IO) {
        val res = cloudAuthorizedRequest("/profile", method = "GET")
        UserProfile.fromJson(res.optJSONObject("profile"))
    }

    /** Update the user's cloud profile (POST is accepted alongside PATCH for HttpURLConnection compatibility). */
    suspend fun updateCloudProfile(patch: JSONObject): UserProfile = withContext(Dispatchers.IO) {
        val res = cloudAuthorizedRequest("/profile", method = "POST", body = patch)
        UserProfile.fromJson(res.optJSONObject("profile"))
    }

    suspend fun signOutCloud() = withContext(Dispatchers.IO) {
        runCatching { cloudAuthorizedRequest("/auth/logout", method = "POST", body = JSONObject()) }
        clearCloudSession()
    }
}

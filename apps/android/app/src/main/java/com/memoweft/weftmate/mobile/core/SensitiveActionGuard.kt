package com.memoweft.weftmate.mobile.core

data class SensitiveRiskEvaluation(
    val requiresConfirmation: Boolean,
    val category: String = "",
    val reason: String = "",
)

/**
 * Mandatory safety gate for irreversible / high-risk phone automation actions.
 * Blocks payment, money transfer, deletion/uninstall, outgoing social message sends,
 * phone calls, and system security changes until the user explicitly confirms on the capsule.
 */
object SensitiveActionGuard {

    private val paymentRegex = Regex(
        "(支付|付款|转账|确认支付|立即支付|去付款|结算|提交订单|立即下单|提现|充值|发红包|打款|免密|确认付款|买单|pay\\s*now|checkout|transfer)",
        RegexOption.IGNORE_CASE,
    )
    private val deleteRegex = Regex(
        "(删除|彻底删除|清空|卸载|注销账号|注销|格式化|恢复出厂|永久移除|清空聊天记录|delete|uninstall|erase|format)",
        RegexOption.IGNORE_CASE,
    )
    private val sendCommsRegex = Regex(
        "(发送|群发|发布|发表|立即发布|拨打|呼叫|视频通话|语音通话|发送给|send\\s*message|post\\s*now)",
        RegexOption.IGNORE_CASE,
    )
    private val securityRegex = Regex(
        "(修改密码|重置密码|关闭锁屏|允许Root|授予Root|超级用户授权|允许全部权限)",
        RegexOption.IGNORE_CASE,
    )

    private val paymentPackages = setOf(
        "com.eg.android.AlipayGphone",
        "com.unionpay",
        "com.icbc",
        "com.chinamworld.main",
        "com.cmbchina.pb",
        "com.android.bankabc",
    )

    private val commsPackages = setOf(
        "com.tencent.mm",
        "com.tencent.mobileqq",
        "com.alibaba.android.rimet",
        "com.ss.android.lark",
        "com.tencent.wework",
        "com.android.mms",
        "com.google.android.apps.messaging",
        "com.android.dialer",
        "com.oplus.dialer",
        "org.telegram.messenger",
        "com.whatsapp",
        "cn.soulapp.android",
        "com.soulapp.android",
        "com.xingin.xhs",
        "com.ss.android.ugc.aweme",
    )

    private val autoChatIntentRegex = Regex(
        "(自动回复|自动聊天|帮我回|替我回|代聊|去\\s*soul|soul.*(匹配|聊)|回复消息|回一下消息|发个?消息|给他发|给她发|自动发|帮我聊|陪聊|匹配聊天|auto[-\\s]?reply|reply\\s+to)",
        RegexOption.IGNORE_CASE,
    )

    /** True when the user's own instruction explicitly delegates chatting/replying in social apps. */
    fun isAutoChatAuthorized(userInstruction: String): Boolean =
        userInstruction.isNotBlank() && autoChatIntentRegex.containsMatchIn(userInstruction)

    fun evaluate(
        action: String,
        targetLabel: String,
        foregroundPackage: String = "",
        extraText: String = "",
        allowCommsSend: Boolean = false,
    ): SensitiveRiskEvaluation {
        val combined = "$targetLabel $extraText".trim()
        if (paymentRegex.containsMatchIn(combined)) {
            return SensitiveRiskEvaluation(
                requiresConfirmation = true,
                category = "资金/支付",
                reason = "检测到支付或交易操作「${targetLabel.ifBlank { combined.take(24) }}」",
            )
        }
        if (deleteRegex.containsMatchIn(combined)) {
            return SensitiveRiskEvaluation(
                requiresConfirmation = true,
                category = "删除/卸载",
                reason = "检测到不可逆删除或卸载操作「${targetLabel.ifBlank { combined.take(24) }}」",
            )
        }
        if (securityRegex.containsMatchIn(combined)) {
            return SensitiveRiskEvaluation(
                requiresConfirmation = true,
                category = "系统安全",
                reason = "检测到系统安全或权限变更「${targetLabel.ifBlank { combined.take(24) }}」",
            )
        }
        if (!allowCommsSend && foregroundPackage in commsPackages && sendCommsRegex.containsMatchIn(combined)) {
            return SensitiveRiskEvaluation(
                requiresConfirmation = true,
                category = "对外发送",
                reason = "检测到在通讯应用中发送消息或呼叫「${targetLabel.ifBlank { combined.take(24) }}」",
            )
        }
        if (foregroundPackage in paymentPackages && action in setOf("tap", "long_press") &&
            Regex("(确认|下一步|完成|同意|OK|Confirm)", RegexOption.IGNORE_CASE).containsMatchIn(combined)
        ) {
            return SensitiveRiskEvaluation(
                requiresConfirmation = true,
                category = "资金应用确认",
                reason = "在支付/银行应用中执行确认操作「${targetLabel.ifBlank { combined.take(24) }}」",
            )
        }
        return SensitiveRiskEvaluation(requiresConfirmation = false)
    }
}

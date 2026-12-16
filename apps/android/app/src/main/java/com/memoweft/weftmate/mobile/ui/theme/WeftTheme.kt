package com.memoweft.weftmate.mobile.ui.theme

import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import com.memoweft.weftmate.mobile.DesignTokens

val LocalWeftDark = staticCompositionLocalOf { false }
val LocalWeftFontSize = staticCompositionLocalOf { DesignTokens.font15 }

/**
 * M-Weft Design Language v2 palette:
 * Light: 雾白 canvas (#F6F7F9) + pure white cards (#FFFFFF) + 织蓝 brand accent (#2E5BFF)
 * Dark:  墨夜 canvas (#0F1218) + deep ink cards (#161A22) + lifted 织蓝 accent (#6B8CFF)
 */
private val LightWeftScheme = lightColorScheme(
    primary = Color(0xFF181B21),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFEEF2FF),
    onPrimaryContainer = Color(0xFF181B21),
    secondary = Color(0xFF2E5BFF),
    onSecondary = Color.White,
    secondaryContainer = Color(0xFFEBF0FF),
    onSecondaryContainer = Color(0xFF1E40AF),
    tertiary = Color(0xFF15803D),
    onTertiary = Color.White,
    background = Color(0xFFF6F7F9),
    onBackground = Color(0xFF181B21),
    surface = Color(0xFFFFFFFF),
    onSurface = Color(0xFF181B21),
    surfaceVariant = Color(0xFFF1F3F6),
    onSurfaceVariant = Color(0xFF565F6E),
    surfaceTint = Color.Transparent,
    surfaceBright = Color(0xFFFFFFFF),
    surfaceDim = Color(0xFFE9ECF1),
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = Color(0xFFFAFBFD),
    surfaceContainer = Color(0xFFFFFFFF),
    surfaceContainerHigh = Color(0xFFF1F3F6),
    surfaceContainerHighest = Color(0xFFE9ECF1),
    outline = Color(0xFFD3D9E3),
    outlineVariant = Color(0xFFE6E9EF),
    error = Color(0xFFDC2626),
    onError = Color.White,
    errorContainer = Color(0xFFFEF2F2),
    onErrorContainer = Color(0xFFB91C1C),
)

private val DarkWeftScheme = darkColorScheme(
    primary = Color(0xFFE9ECF2),
    onPrimary = Color(0xFF0F1218),
    primaryContainer = Color(0xFF1E273D),
    onPrimaryContainer = Color(0xFFE9ECF2),
    secondary = Color(0xFF6B8CFF),
    onSecondary = Color(0xFF0B1426),
    secondaryContainer = Color(0xFF1B2742),
    onSecondaryContainer = Color(0xFFC7D7FF),
    tertiary = Color(0xFF4ADE80),
    onTertiary = Color(0xFF052E16),
    background = Color(0xFF0F1218),
    onBackground = Color(0xFFE9ECF2),
    surface = Color(0xFF161A22),
    onSurface = Color(0xFFE9ECF2),
    surfaceVariant = Color(0xFF1C212B),
    onSurfaceVariant = Color(0xFFA6AEBC),
    surfaceTint = Color.Transparent,
    surfaceBright = Color(0xFF242B37),
    surfaceDim = Color(0xFF0B0E14),
    surfaceContainerLowest = Color(0xFF0F1218),
    surfaceContainerLow = Color(0xFF161A22),
    surfaceContainer = Color(0xFF161A22),
    surfaceContainerHigh = Color(0xFF1C212B),
    surfaceContainerHighest = Color(0xFF242B37),
    outline = Color(0xFF333B4A),
    outlineVariant = Color(0xFF242B37),
    error = Color(0xFFF87171),
    onError = Color(0xFF450A0A),
    errorContainer = Color(0xFF2E1518),
    onErrorContainer = Color(0xFFFCA5A5),
)

private val WeftTypography = Typography(
    headlineSmall = TextStyle(fontSize = 23.sp, lineHeight = 31.sp, fontWeight = FontWeight.Bold, letterSpacing = (-0.2).sp),
    titleMedium = TextStyle(fontSize = 16.sp, lineHeight = 23.sp, fontWeight = FontWeight.SemiBold),
    titleSmall = TextStyle(fontSize = 14.5.sp, lineHeight = 21.sp, fontWeight = FontWeight.Medium),
    bodyLarge = TextStyle(fontSize = 15.sp, lineHeight = 24.sp, fontWeight = FontWeight.Normal),
    bodyMedium = TextStyle(fontSize = 14.sp, lineHeight = 21.sp, fontWeight = FontWeight.Normal),
    bodySmall = TextStyle(fontSize = 12.sp, lineHeight = 18.sp, fontWeight = FontWeight.Normal),
    labelLarge = TextStyle(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium),
    labelMedium = TextStyle(fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium),
)

@Composable
fun WeftTheme(
    dark: Boolean,
    fontSize: Float = DesignTokens.font15,
    content: @Composable () -> Unit,
) {
    val scheme = if (dark) DarkWeftScheme else LightWeftScheme
    MaterialTheme(
        colorScheme = scheme,
        typography = WeftTypography,
    ) {
        CompositionLocalProvider(
            LocalWeftDark provides dark,
            LocalWeftFontSize provides fontSize,
            LocalContentColor provides scheme.onSurface,
            content = content,
        )
    }
}

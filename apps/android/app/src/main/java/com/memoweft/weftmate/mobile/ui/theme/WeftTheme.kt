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
 * M-Weft (织忆) Design Language palette aligned with Desktop 1.0.2:
 * Light: warm paper canvas (#FAF9F6) + pure white elevated cards (#FFFFFF) + weave royal blue (#1173F0)
 * Dark:  deep slate ink (#0E1117) + lifted ink cards (#161B24) + luminous weave blue (#5E9BFF)
 */
private val LightWeftScheme = lightColorScheme(
    primary = Color(0xFF181B21),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFECF3FF),
    onPrimaryContainer = Color(0xFF14274E),
    secondary = Color(0xFF1173F0),
    onSecondary = Color.White,
    secondaryContainer = Color(0xFFE7F0FF),
    onSecondaryContainer = Color(0xFF174EA6),
    tertiary = Color(0xFF15803D),
    onTertiary = Color.White,
    background = Color(0xFFFAF9F6),
    onBackground = Color(0xFF181B21),
    surface = Color(0xFFFFFFFF),
    onSurface = Color(0xFF181B21),
    surfaceVariant = Color(0xFFF2F1EC),
    onSurfaceVariant = Color(0xFF565E6B),
    surfaceTint = Color.Transparent,
    surfaceBright = Color(0xFFFFFFFF),
    surfaceDim = Color(0xFFEAE8E1),
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = Color(0xFFFCFBF8),
    surfaceContainer = Color(0xFFFFFFFF),
    surfaceContainerHigh = Color(0xFFF3F2ED),
    surfaceContainerHighest = Color(0xFFEAE8E1),
    outline = Color(0xFFD6D5CE),
    outlineVariant = Color(0xFFE7E6DF),
    error = Color(0xFFDC2626),
    onError = Color.White,
    errorContainer = Color(0xFFFEF2F2),
    onErrorContainer = Color(0xFFB91C1C),
)

private val DarkWeftScheme = darkColorScheme(
    primary = Color(0xFFEFF2F8),
    onPrimary = Color(0xFF0E1117),
    primaryContainer = Color(0xFF1C2942),
    onPrimaryContainer = Color(0xFFEFF2F8),
    secondary = Color(0xFF5E9BFF),
    onSecondary = Color(0xFF081428),
    secondaryContainer = Color(0xFF1A2945),
    onSecondaryContainer = Color(0xFFC8DCFF),
    tertiary = Color(0xFF4ADE80),
    onTertiary = Color(0xFF052E16),
    background = Color(0xFF0E1117),
    onBackground = Color(0xFFEFF2F8),
    surface = Color(0xFF161B24),
    onSurface = Color(0xFFEFF2F8),
    surfaceVariant = Color(0xFF1D2330),
    onSurfaceVariant = Color(0xFFA5B0C2),
    surfaceTint = Color.Transparent,
    surfaceBright = Color(0xFF252D3D),
    surfaceDim = Color(0xFF0A0D12),
    surfaceContainerLowest = Color(0xFF0E1117),
    surfaceContainerLow = Color(0xFF161B24),
    surfaceContainer = Color(0xFF161B24),
    surfaceContainerHigh = Color(0xFF1D2330),
    surfaceContainerHighest = Color(0xFF252D3D),
    outline = Color(0xFF333D50),
    outlineVariant = Color(0xFF242B3A),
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

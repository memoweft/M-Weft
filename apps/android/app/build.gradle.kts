plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val updateChannel = providers.gradleProperty("weftmateUpdateChannel").orElse("stable").get()
require(updateChannel in listOf("stable", "preview"))
val appVersionCode = providers.gradleProperty("weftmateVersionCode").orElse("101").get().toInt()
val appVersionName = providers.gradleProperty("weftmateVersionName").orElse("2.0.1").get()
val appBuildId = providers.gradleProperty("weftmateBuildId").orElse("20261221-101").get()
val updateFeedUrl = providers.gradleProperty("weftmateUpdateFeedUrl")
    .orElse("https://weftmate.com/updates/android/preview/latest.json").get()
val voiceCloneUrl = providers.gradleProperty("weftmateVoiceCloneUrl").orElse("").get()
val voiceCloneToken = providers.gradleProperty("weftmateVoiceCloneToken").orElse("").get()
val qaProfile = providers.gradleProperty("weftmateQaProfile").orElse("false").get().toBooleanStrict()
require(!qaProfile || providers.gradleProperty("weftmateApplicationId").orNull in
    setOf("com.memoweft.weftmate.mobile.and4qa", "com.memoweft.weftmate.mobile.and12qa"))

val voicePackDir = providers.gradleProperty("weftmateVoicePackDir").orNull?.let(::file)
    ?: rootProject.projectDir.resolve("../../../Runtime/android-voice-pack").takeIf { it.isDirectory }
    ?: rootProject.projectDir.resolve("../../../../Runtime/android-voice-pack").takeIf { it.isDirectory }
val sherpaOnnxAar = voicePackDir?.resolve("libs/sherpa-onnx-2.0.3.aar")?.takeIf { it.isFile }
val bundleVoiceAssets = providers.gradleProperty("weftmateBundleVoiceAssets").orElse("false").get().toBooleanStrict()
val voicePackAssets = if (bundleVoiceAssets) voicePackDir?.resolve("assets")?.takeIf { it.isDirectory } else null

android {
    namespace = "com.memoweft.weftmate.mobile"
    compileSdk = 35
    buildFeatures { buildConfig = true; compose = true }

    signingConfigs {
        getByName("debug") {
            enableV1Signing = true
            enableV2Signing = true
            enableV3Signing = true
        }
    }

    defaultConfig {
        applicationId = providers.gradleProperty("weftmateApplicationId")
            .orElse("com.memoweft.weftmate.mobile.debug").get()
        minSdk = 26
        targetSdk = 35
        versionCode = appVersionCode
        versionName = appVersionName
        buildConfigField("String", "UPDATE_CHANNEL", "\"$updateChannel\"")
        buildConfigField("String", "BUILD_ID", "\"$appBuildId\"")
        buildConfigField("String", "UPDATE_FEED_URL", "\"$updateFeedUrl\"")
        buildConfigField("String", "DEFAULT_VOICE_CLONE_URL", "\"$voiceCloneUrl\"")
        buildConfigField("String", "DEFAULT_VOICE_CLONE_TOKEN", "\"$voiceCloneToken\"")
        buildConfigField("boolean", "NATIVE_UI", providers.gradleProperty("weftmateNativeUi").orElse("true").get())
        buildConfigField("boolean", "LOCAL_VOICE_ENGINE_AVAILABLE", (sherpaOnnxAar != null).toString())
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        if (sherpaOnnxAar != null) {
            ndk {
                abiFilters += listOf("arm64-v8a", "x86_64")
            }
        }
    }

    if (voicePackAssets != null) {
        sourceSets["main"].assets.srcDir(voicePackAssets)
        androidResources {
            noCompress += listOf("onnx", "bin", "fst", "utf8", "txt")
        }
    }

    buildTypes {
        release { isMinifyEnabled = false }
        debug {
            isDebuggable = !qaProfile
            // Keep the disposable package's existing loopback fixture hooks. This
            // property is rejected for every production application id above.
            if(qaProfile) buildConfigField("boolean", "DEBUG", "true")
        }
    }
    // Profiling is a disposable synthetic variant, not a release validation build.
    // Normal debug/release checks retain their existing lint configuration.
    lint { if(qaProfile) checkReleaseBuilds = false }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
    testOptions { unitTests.isReturnDefaultValues = true }
}

dependencies {
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.compose.ui:ui:1.7.6")
    implementation("androidx.compose.foundation:foundation:1.7.6")
    implementation("androidx.compose.material3:material3:1.3.1")
    androidTestImplementation("androidx.compose.ui:ui-test-junit4:1.7.6")
    debugImplementation("androidx.compose.ui:ui-test-manifest:1.7.6")
    implementation("androidx.work:work-runtime:2.9.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    if (sherpaOnnxAar != null) {
        implementation(files(sherpaOnnxAar))
    }
    testImplementation("org.json:json:20240303")
    implementation("org.bouncycastle:bcprov-jdk15to18:1.86")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
}

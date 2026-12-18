import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val versionProps = Properties().apply {
    val versionFile = rootProject.file("version.properties")
    if (versionFile.exists()) {
        versionFile.inputStream().use { load(it) }
    }
}

val secretProps = Properties().apply {
    val secretFile = rootProject.file("local.secrets.properties")
    if (secretFile.exists()) {
        secretFile.inputStream().use { load(it) }
    }
}

val keystoreProps = Properties().apply {
    val ksFile = rootProject.file("keystore.properties")
    if (ksFile.exists()) {
        ksFile.inputStream().use { load(it) }
    }
}

fun secretOrEnv(propKey: String, envKey: String, fallback: String): String {
    val fromProp = secretProps.getProperty(propKey)?.trim()
    if (!fromProp.isNullOrEmpty()) return fromProp
    val fromEnv = System.getenv(envKey)?.trim()
    if (!fromEnv.isNullOrEmpty()) return fromEnv
    return fallback
}

fun quoteForBuildConfig(value: String): String {
    val escaped = value.replace("\\", "\\\\").replace("\"", "\\\"")
    return "\"$escaped\""
}

val appVersionName = versionProps.getProperty("VERSION_NAME", "1.0.0").trim()
val appVersionCode = versionProps.getProperty("VERSION_CODE", "10000").trim().toIntOrNull() ?: 10000

android {
    namespace = "com.themido.fixurenglish"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.themido.fixurenglish"
        minSdk = 23
        targetSdk = 35
        versionCode = appVersionCode
        versionName = appVersionName

        val endpoints = secretOrEnv("ENDPOINTS", "TEF_ENDPOINTS", "http://10.0.2.2:3000")
        val appToken = secretOrEnv("APP_TOKEN", "TEF_APP_TOKEN", "change-me")

        buildConfigField("String", "ENDPOINTS", quoteForBuildConfig(endpoints))
        buildConfigField("String", "APP_TOKEN", quoteForBuildConfig(appToken))
    }

    signingConfigs {
        create("release") {
            val ksPath = keystoreProps.getProperty("STORE_FILE")
            if (!ksPath.isNullOrBlank() && rootProject.file(ksPath).exists()) {
                storeFile = rootProject.file(ksPath)
                storePassword = keystoreProps.getProperty("STORE_PASSWORD")
                keyAlias = keystoreProps.getProperty("KEY_ALIAS")
                keyPassword = keystoreProps.getProperty("KEY_PASSWORD")
                enableV1Signing = true
                enableV2Signing = true
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            val relSigning = signingConfigs.getByName("release")
            signingConfig = if (relSigning.storeFile != null) relSigning else signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        buildConfig = true
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
}

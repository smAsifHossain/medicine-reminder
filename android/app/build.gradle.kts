plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val serverUrl = providers.gradleProperty("medcheckOrigin").orElse("").get()
require(serverUrl.isEmpty() || serverUrl.matches(Regex("https://[A-Za-z0-9.-]+(?::[0-9]{1,5})?"))) {
    "medcheckOrigin must be an HTTPS origin."
}

android {
    namespace = "org.medcheck.reminder"
    compileSdk = 35

    defaultConfig {
        applicationId = "org.medcheck.reminder"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
        buildConfigField("String", "DEFAULT_ORIGIN", "\"$serverUrl\"")
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.compose.material3:material3:1.3.2")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.9.1")
    implementation("androidx.work:work-runtime-ktx:2.10.1")
    implementation("com.google.firebase:firebase-messaging:24.1.2")
}

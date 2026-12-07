plugins { id("com.android.application") }

android {
    namespace = "app.auracar"
    compileSdk = 35

    defaultConfig {
        applicationId = "app.auracar"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.9"
    }

    val keystore = file("../auracar.keystore")
    signingConfigs {
        if (keystore.exists()) {
            create("release") {
                storeFile = keystore
                storePassword = System.getenv("AURACAR_STORE_PASSWORD") ?: "auracar2026"
                keyAlias = "auracar"
                keyPassword = System.getenv("AURACAR_KEY_PASSWORD") ?: "auracar2026"
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            if (keystore.exists()) signingConfig = signingConfigs.getByName("release")
        }
    }
    packaging {
        resources.excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }
}

dependencies {
    implementation("androidx.credentials:credentials:1.3.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.3.0")
    implementation("com.google.android.libraries.identity.googleid:googleid:1.1.0")
}

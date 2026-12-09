plugins { id("com.android.application") }

android {
    namespace = "app.auracar"
    compileSdk = 35
    buildToolsVersion = "35.0.0"

    defaultConfig {
        applicationId = "app.auracar"
        minSdk = 26
        targetSdk = 35
        versionCode = 968
        versionName = "0.9.68"
    }

    signingConfigs {
        create("release") {
            storeFile = file("../auracar.keystore")
            storePassword = "auracar2026"
            keyAlias = "auracar"
            keyPassword = "auracar2026"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("release")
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

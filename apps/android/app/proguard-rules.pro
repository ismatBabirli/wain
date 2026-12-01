# kotlinx.serialization keeps its generated serializers through its own rules;
# the wire types are read by name, so keep their companions.
-keepclassmembers @kotlinx.serialization.Serializable class com.wainhq.wain.** {
    *** Companion;
    kotlinx.serialization.KSerializer serializer(...);
}

# ML Kit and Firebase build their registrars by reflection, from names in the manifest. Their own rule
# keeps the classes but not the constructors, which R8's full mode drops, so the QR scanner crashed (#103).
-keep class * implements com.google.firebase.components.ComponentRegistrar { <init>(); }

# Crash reports (store/Analytics.kt) name the exception and our own frames. The names read with no
# mapping file; the lines need the one release-android.yml uploads, since R8 renumbers them.
-keepattributes SourceFile,LineNumberTable
-keepnames class com.wainhq.wain.** { *; }
-keepnames class * extends java.lang.Throwable

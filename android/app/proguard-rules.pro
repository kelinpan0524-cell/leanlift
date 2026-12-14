# R8 / ProGuard rules for release builds.
# Keeps Gson generic signatures, annotations, adapters, and TypeToken subclasses
# required by flutter_local_notifications (18.0.1) so R8 does not merge anonymous
# TypeToken children or strip Signature attributes (causing "Missing type parameter"
# crashes on cold launch or scheduled alarm delivery), while preserving full
# release shrinking and optimization.

# Retain generic type signatures and annotations used by Gson reflection.
-keepattributes Signature
-keepattributes *Annotation*

# Gson references sun.misc.Unsafe as an optional fallback absent on Android.
-dontwarn sun.misc.**

# Preserve Gson adapter / serializer / deserializer implementations (e.g. @JsonAdapter,
# RuntimeTypeAdapterFactory in flutter_local_notifications).
-keep class * extends com.google.gson.TypeAdapter
-keep class * implements com.google.gson.TypeAdapterFactory
-keep class * implements com.google.gson.JsonSerializer
-keep class * implements com.google.gson.JsonDeserializer

# Prevent R8 from stripping or leaving @SerializedName fields null.
-keepclassmembers,allowobfuscation class * {
  @com.google.gson.annotations.SerializedName <fields>;
}

# Retain TypeToken and its subclasses (including anonymous subclasses) and their
# generic Signature in R8 full mode without disabling shrinking.
-keep,allowobfuscation,allowshrinking class com.google.gson.reflect.TypeToken
-keep,allowobfuscation,allowshrinking class * extends com.google.gson.reflect.TypeToken

# Keep flutter_local_notifications Gson-serialized model classes and fields.
-keep class com.dexterous.flutterlocalnotifications.models.** { *; }

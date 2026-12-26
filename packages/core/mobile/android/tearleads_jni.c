#include <jni.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "tearleads_native.h"

#define TEARLEADS_MAX_ERROR_BYTES 65536u
#define TEARLEADS_SQLITE_KEY_BYTES 32

static void zeroize_bytes(uint8_t *buf, size_t len) {
  volatile uint8_t *ptr = buf;
  for (size_t i = 0; i < len; i++) {
    ptr[i] = 0u;
  }
}

static void throw_native_error(JNIEnv *env, uint64_t err_ptr, uint64_t err_len,
                               const char *fallback) {
  jclass ex_class = (*env)->FindClass(env, "java/lang/IllegalStateException");
  if (ex_class == NULL) {
    if (err_ptr != 0 && err_len != 0) {
      tearleads_native_free(err_ptr, err_len);
    }
    return;
  }
  if (err_ptr != 0 && err_len != 0) {
    size_t copy_len = err_len > (uint64_t)TEARLEADS_MAX_ERROR_BYTES
                          ? (size_t)TEARLEADS_MAX_ERROR_BYTES
                          : (size_t)err_len;
    char *msg = (char *)malloc(copy_len + 1u);
    if (msg != NULL) {
      const uint8_t *src = (const uint8_t *)(uintptr_t)err_ptr;
      for (size_t i = 0; i < copy_len; i++) {
        uint8_t b = src[i];
        // Sanitize to printable ASCII / whitespace so ThrowNew always receives
        // valid Modified UTF-8 with no truncated multi-byte sequences.
        if ((b >= 0x20u && b <= 0x7eu) || b == '\n' || b == '\r' || b == '\t') {
          msg[i] = (char)b;
        } else {
          msg[i] = '?';
        }
      }
      msg[copy_len] = '\0';
      tearleads_native_free(err_ptr, err_len);
      (*env)->ThrowNew(env, ex_class, msg);
      free(msg);
      return;
    }
    tearleads_native_free(err_ptr, err_len);
  }
  (*env)->ThrowNew(env, ex_class, fallback);
}

static jbyteArray take_native_bytes(JNIEnv *env, uint64_t ptr_addr, uint64_t len) {
  if (ptr_addr == 0 || len == 0) {
    return (*env)->NewByteArray(env, 0);
  }
  if (len > (uint64_t)INT_MAX) {
    tearleads_native_free(ptr_addr, len);
    throw_native_error(env, 0, 0, "Native SQLite response exceeds JNI byte array limit.");
    return NULL;
  }
  jsize jlen = (jsize)len;
  jbyteArray out = (*env)->NewByteArray(env, jlen);
  if (out != NULL) {
    const jbyte *src = (const jbyte *)(uintptr_t)ptr_addr;
    (*env)->SetByteArrayRegion(env, out, 0, jlen, src);
  }
  tearleads_native_free(ptr_addr, len);
  return out;
}

typedef int32_t (*tearleads_bytes_inout_fn)(uint64_t handle, const uint8_t *in_ptr,
                                            uint64_t in_len, uint64_t *out_ptr,
                                            uint64_t *out_len);

static jbyteArray invoke_bytes_inout(JNIEnv *env, jlong handle,
                                     jbyteArray in_arr,
                                     tearleads_bytes_inout_fn fn,
                                     const char *null_err,
                                     const char *call_err) {
  if (in_arr == NULL) {
    throw_native_error(env, 0, 0, null_err);
    return NULL;
  }
  jsize in_len = (*env)->GetArrayLength(env, in_arr);
  if (in_len < 0) {
    throw_native_error(env, 0, 0, "Invalid negative engine input length.");
    return NULL;
  }
  jbyte *in_bytes = (*env)->GetByteArrayElements(env, in_arr, NULL);
  if (in_bytes == NULL) {
    return NULL;
  }
  uint64_t out_ptr = 0;
  uint64_t out_len = 0;
  int32_t rc = fn((uint64_t)handle, (const uint8_t *)in_bytes, (uint64_t)in_len,
                  &out_ptr, &out_len);
  (*env)->ReleaseByteArrayElements(env, in_arr, in_bytes, JNI_ABORT);
  if (rc != 0) {
    throw_native_error(env, out_ptr, out_len, call_err);
    return NULL;
  }
  return take_native_bytes(env, out_ptr, out_len);
}

JNIEXPORT jint JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeAbiVersion(
    JNIEnv *env, jclass clazz) {
  (void)env;
  (void)clazz;
  return (jint)tearleads_native_abi_version();
}

JNIEXPORT jlong JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineOpenMemory(
    JNIEnv *env, jclass clazz) {
  (void)clazz;
  uint64_t handle = 0;
  uint64_t err_ptr = 0;
  uint64_t err_len = 0;
  int32_t rc = tearleads_native_engine_open_memory(&handle, &err_ptr, &err_len);
  if (rc != 0) {
    throw_native_error(env, err_ptr, err_len,
                       "Failed to open native memory engine.");
    return 0;
  }
  return (jlong)handle;
}

JNIEXPORT jlong JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineOpenPersistent(
    JNIEnv *env, jclass clazz, jbyteArray path_arr, jbyteArray key_arr,
    jbyteArray blob_dir_arr) {
  (void)clazz;
  if (path_arr == NULL || key_arr == NULL || blob_dir_arr == NULL) {
    throw_native_error(env, 0, 0,
                       "Null database path, key, or blob directory array.");
    return 0;
  }
  jsize path_len = (*env)->GetArrayLength(env, path_arr);
  jsize key_len = (*env)->GetArrayLength(env, key_arr);
  jsize blob_dir_len = (*env)->GetArrayLength(env, blob_dir_arr);
  if (path_len <= 0 || blob_dir_len <= 0 ||
      key_len != TEARLEADS_SQLITE_KEY_BYTES) {
    throw_native_error(
        env, 0, 0,
        "Invalid engine path, blob directory, or non-32-byte cipher key.");
    return 0;
  }
  uint8_t key_buf[TEARLEADS_SQLITE_KEY_BYTES];
  (*env)->GetByteArrayRegion(env, key_arr, 0, TEARLEADS_SQLITE_KEY_BYTES,
                             (jbyte *)key_buf);
  if ((*env)->ExceptionCheck(env)) {
    zeroize_bytes(key_buf, sizeof(key_buf));
    return 0;
  }
  jbyte *path_bytes = (*env)->GetByteArrayElements(env, path_arr, NULL);
  if (path_bytes == NULL) {
    zeroize_bytes(key_buf, sizeof(key_buf));
    return 0;
  }
  jbyte *blob_dir_bytes = (*env)->GetByteArrayElements(env, blob_dir_arr, NULL);
  if (blob_dir_bytes == NULL) {
    zeroize_bytes(key_buf, sizeof(key_buf));
    (*env)->ReleaseByteArrayElements(env, path_arr, path_bytes, JNI_ABORT);
    return 0;
  }
  uint64_t handle = 0;
  uint64_t err_ptr = 0;
  uint64_t err_len = 0;
  int32_t rc = tearleads_native_engine_open_persistent(
      (const uint8_t *)path_bytes, (uint64_t)path_len, key_buf,
      (uint64_t)TEARLEADS_SQLITE_KEY_BYTES, (const uint8_t *)blob_dir_bytes,
      (uint64_t)blob_dir_len, 0, &handle, &err_ptr, &err_len);
  zeroize_bytes(key_buf, sizeof(key_buf));
  (*env)->ReleaseByteArrayElements(env, blob_dir_arr, blob_dir_bytes,
                                   JNI_ABORT);
  (*env)->ReleaseByteArrayElements(env, path_arr, path_bytes, JNI_ABORT);
  if (rc != 0) {
    throw_native_error(env, err_ptr, err_len,
                       "Failed to open native persistent engine.");
    return 0;
  }
  return (jlong)handle;
}

JNIEXPORT jbyteArray JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineProtoCall(
    JNIEnv *env, jclass clazz, jlong handle, jbyteArray req_arr) {
  (void)clazz;
  return invoke_bytes_inout(env, handle, req_arr,
                            tearleads_native_engine_proto_call,
                            "Null engine request array.",
                            "Native engine command failed.");
}

JNIEXPORT void JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineClose(
    JNIEnv *env, jclass clazz, jlong handle) {
  (void)env;
  (void)clazz;
  (void)tearleads_native_engine_close((uint64_t)handle);
}

JNIEXPORT jbyteArray JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineEnableNativeSync(
    JNIEnv *env, jclass clazz, jlong handle, jbyteArray config_arr) {
  (void)clazz;
  return invoke_bytes_inout(env, handle, config_arr,
                            tearleads_native_engine_enable_native_sync,
                            "Null native sync config array.",
                            "Failed to configure native sync driver.");
}

JNIEXPORT jbyteArray JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEnginePollEvents(
    JNIEnv *env, jclass clazz, jlong handle, jlong expected_epoch,
    jint timeout_ms) {
  (void)clazz;
  uint32_t clamped_timeout = timeout_ms < 0 ? 0u : (uint32_t)timeout_ms;
  uint64_t out_ptr = 0;
  uint64_t out_len = 0;
  int32_t rc = tearleads_native_engine_poll_events(
      (uint64_t)handle, (uint64_t)expected_epoch, clamped_timeout, &out_ptr,
      &out_len);
  if (rc != 0) {
    throw_native_error(env, out_ptr, out_len,
                       "Native engine event poll failed.");
    return NULL;
  }
  return take_native_bytes(env, out_ptr, out_len);
}

JNIEXPORT jbyteArray JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineRunBackgroundSync(
    JNIEnv *env, jclass clazz, jlong handle, jbyteArray req_arr) {
  (void)clazz;
  return invoke_bytes_inout(env, handle, req_arr,
                            tearleads_native_engine_run_background_sync,
                            "Null background sync request array.",
                            "Native background sync failed.");
}

JNIEXPORT jboolean JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineCancelBackgroundSync(
    JNIEnv *env, jclass clazz, jlong handle) {
  (void)env;
  (void)clazz;
  return tearleads_native_engine_cancel_background_sync((uint64_t)handle) == 0
             ? JNI_TRUE
             : JNI_FALSE;
}

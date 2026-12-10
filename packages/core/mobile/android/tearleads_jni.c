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

JNIEXPORT jint JNICALL
Java_com_tearleads_app_TearleadsNativeSqliteBridge_nativeAbiVersion(
    JNIEnv *env, jclass clazz) {
  (void)env;
  (void)clazz;
  return (jint)tearleads_native_abi_version();
}

JNIEXPORT jlong JNICALL
Java_com_tearleads_app_TearleadsNativeSqliteBridge_nativeSqliteOpenMemory(
    JNIEnv *env, jclass clazz) {
  (void)clazz;
  uint64_t handle = 0;
  uint64_t err_ptr = 0;
  uint64_t err_len = 0;
  int32_t rc = tearleads_native_sqlite_open_memory(&handle, &err_ptr, &err_len);
  if (rc != 0) {
    throw_native_error(env, err_ptr, err_len,
                       "Failed to open native memory SQLite.");
    return 0;
  }
  return (jlong)handle;
}

JNIEXPORT jlong JNICALL
Java_com_tearleads_app_TearleadsNativeSqliteBridge_nativeSqliteOpenPersistent(
    JNIEnv *env, jclass clazz, jbyteArray path_arr, jbyteArray key_arr) {
  (void)clazz;
  if (path_arr == NULL || key_arr == NULL) {
    throw_native_error(env, 0, 0, "Null path or key array.");
    return 0;
  }
  jsize path_len = (*env)->GetArrayLength(env, path_arr);
  jsize key_len = (*env)->GetArrayLength(env, key_arr);
  if (path_len < 0 || key_len != TEARLEADS_SQLITE_KEY_BYTES) {
    throw_native_error(env, 0, 0,
                       "Invalid SQLite path length or non-32-byte cipher key.");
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
  uint64_t handle = 0;
  uint64_t err_ptr = 0;
  uint64_t err_len = 0;
  int32_t rc = tearleads_native_sqlite_open_persistent(
      (const uint8_t *)path_bytes, (uint64_t)path_len, key_buf,
      (uint64_t)TEARLEADS_SQLITE_KEY_BYTES, 0, &handle, &err_ptr, &err_len);
  zeroize_bytes(key_buf, sizeof(key_buf));
  (*env)->ReleaseByteArrayElements(env, path_arr, path_bytes, JNI_ABORT);
  if (rc != 0) {
    throw_native_error(env, err_ptr, err_len,
                       "Failed to open native persistent SQLite.");
    return 0;
  }
  return (jlong)handle;
}

JNIEXPORT jbyteArray JNICALL
Java_com_tearleads_app_TearleadsNativeSqliteBridge_nativeSqliteExec(
    JNIEnv *env, jclass clazz, jlong handle, jbyteArray req_arr) {
  (void)clazz;
  if (req_arr == NULL) {
    throw_native_error(env, 0, 0, "Null SQLite exec request array.");
    return NULL;
  }
  jsize req_len = (*env)->GetArrayLength(env, req_arr);
  if (req_len < 0) {
    throw_native_error(env, 0, 0, "Invalid negative SQLite exec request length.");
    return NULL;
  }
  jbyte *req_bytes = (*env)->GetByteArrayElements(env, req_arr, NULL);
  if (req_bytes == NULL) {
    return NULL;
  }
  uint64_t out_ptr = 0;
  uint64_t out_len = 0;
  int32_t rc = tearleads_native_sqlite_exec(
      (uint64_t)handle, (const uint8_t *)req_bytes, (uint64_t)req_len, &out_ptr,
      &out_len);
  (*env)->ReleaseByteArrayElements(env, req_arr, req_bytes, JNI_ABORT);
  if (rc != 0) {
    throw_native_error(env, out_ptr, out_len,
                       "Native SQLite execution failed.");
    return NULL;
  }
  return take_native_bytes(env, out_ptr, out_len);
}

JNIEXPORT void JNICALL
Java_com_tearleads_app_TearleadsNativeSqliteBridge_nativeSqliteClose(
    JNIEnv *env, jclass clazz, jlong handle) {
  (void)env;
  (void)clazz;
  (void)tearleads_native_sqlite_close((uint64_t)handle);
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
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineCall(
    JNIEnv *env, jclass clazz, jlong handle, jbyteArray req_arr) {
  (void)clazz;
  if (req_arr == NULL) {
    throw_native_error(env, 0, 0, "Null engine request array.");
    return NULL;
  }
  jsize req_len = (*env)->GetArrayLength(env, req_arr);
  if (req_len < 0) {
    throw_native_error(env, 0, 0, "Invalid negative engine request length.");
    return NULL;
  }
  jbyte *req_bytes = (*env)->GetByteArrayElements(env, req_arr, NULL);
  if (req_bytes == NULL) {
    return NULL;
  }
  uint64_t out_ptr = 0;
  uint64_t out_len = 0;
  int32_t rc = tearleads_native_engine_call(
      (uint64_t)handle, (const uint8_t *)req_bytes, (uint64_t)req_len, &out_ptr,
      &out_len);
  (*env)->ReleaseByteArrayElements(env, req_arr, req_bytes, JNI_ABORT);
  if (rc != 0) {
    throw_native_error(env, out_ptr, out_len, "Native engine command failed.");
    return NULL;
  }
  return take_native_bytes(env, out_ptr, out_len);
}

JNIEXPORT void JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineClose(
    JNIEnv *env, jclass clazz, jlong handle) {
  (void)env;
  (void)clazz;
  (void)tearleads_native_engine_close((uint64_t)handle);
}

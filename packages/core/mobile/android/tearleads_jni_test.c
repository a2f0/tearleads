/*
 * Host ASan/UBSan C test harness for packages/core/mobile/android/tearleads_jni.c.
 *
 * Compiles tearleads_jni.c verbatim against the JDK's real <jni.h> and links
 * against an ASan+UBSan-instrumented libtearleads_native, verifying JNI memory
 * ownership, Get/ReleaseByteArrayElements pairing, persistent-open error and
 * cleanup paths, error sanitization, OOM/null-return cleanup, and full engine
 * lifecycle.
 */
#if defined(__APPLE__)
#define _DARWIN_C_SOURCE
#else
#define _XOPEN_SOURCE 700
#endif

#include <jni.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "tearleads_jni_mock.h"
#include "tearleads_native.h"

/* Declarations for the JNI entry points compiled from tearleads_jni.c. */
JNIEXPORT jint JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeAbiVersion(
    JNIEnv *env, jclass clazz);
JNIEXPORT jlong JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineOpenMemory(
    JNIEnv *env, jclass clazz);
JNIEXPORT jlong JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineOpenPersistent(
    JNIEnv *env, jclass clazz, jbyteArray path_arr, jbyteArray key_arr,
    jbyteArray blob_dir_arr);
JNIEXPORT jbyteArray JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineProtoCall(
    JNIEnv *env, jclass clazz, jlong handle, jbyteArray req_arr);
JNIEXPORT void JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineClose(
    JNIEnv *env, jclass clazz, jlong handle);
JNIEXPORT jbyteArray JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineEnableNativeSync(
    JNIEnv *env, jclass clazz, jlong handle, jbyteArray config_arr);
JNIEXPORT jbyteArray JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEnginePollEvents(
    JNIEnv *env, jclass clazz, jlong handle, jlong expected_epoch,
    jint timeout_ms);
JNIEXPORT jbyteArray JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineRunBackgroundSync(
    JNIEnv *env, jclass clazz, jlong handle, jbyteArray req_arr);
JNIEXPORT jboolean JNICALL
Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineCancelBackgroundSync(
    JNIEnv *env, jclass clazz, jlong handle);

static jbyteArray make_rpc_request(MockJniState *st, const char *method) {
  size_t mlen = strlen(method);
  ASSERT_TRUE(mlen < 128u, "short method name fits single-byte varint");
  uint8_t buf[160];
  buf[0] = 0x0au; /* field 1 (method), wire type 2 (bytes/string) */
  buf[1] = (uint8_t)mlen;
  memcpy(buf + 2, method, mlen);
  return mock_make_bytes(st, buf, mlen + 2u);
}

static void assert_array_contains(jbyteArray arr, const char *needle) {
  MockByteArray *m = (MockByteArray *)arr;
  ASSERT_TRUE(m != NULL && m->len > 0, "non-empty jbyteArray");
  char *copy = (char *)malloc((size_t)m->len + 1u);
  ASSERT_TRUE(copy != NULL, "malloc copy");
  memcpy(copy, m->data, (size_t)m->len);
  copy[m->len] = '\0';
  ASSERT_TRUE(strstr(copy, needle) != NULL, needle);
  free(copy);
}

static void test_memory_engine_and_sync_lifecycle(JNIEnv *env,
                                                  MockJniState *st) {
  jint ver = Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeAbiVersion(
      env, NULL);
  ASSERT_TRUE((uint32_t)ver == TEARLEADS_NATIVE_ABI_VERSION,
              "ABI version matches header");

  jlong handle =
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineOpenMemory(
          env, NULL);
  ASSERT_TRUE(handle > 0 && !st->exception_pending, "open memory handle");

  /* Proto call: valid RPC + OOM NewByteArray failure + input validation. */
  jbyteArray req =
      make_rpc_request(st, "tearleads.engine.v1.EngineSystemService/ClearSession");
  jbyteArray resp =
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineProtoCall(
          env, NULL, handle, req);
  ASSERT_TRUE(resp != NULL && ((MockByteArray *)resp)->len > 0,
              "proto call returned response");
  ASSERT_TRUE(st->active_element_pins == 0, "pins balanced after proto_call");

  /* NewByteArray returning NULL must still release native output buffer. */
  st->fail_new_byte_array = 1;
  jbyteArray oom_resp =
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineProtoCall(
          env, NULL, handle, req);
  st->fail_new_byte_array = 0;
  ASSERT_TRUE(oom_resp == NULL && !st->exception_pending,
              "OOM NewByteArray returns NULL without leaking native buffer");

  /* Null array, negative length, and GetByteArrayElements failure paths. */
  ASSERT_TRUE(
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineProtoCall(
          env, NULL, handle, NULL) == NULL,
      "null req_arr returns NULL");
  ASSERT_TRUE(st->exception_pending, "null req_arr threw");
  mock_clear_exception(st);

  st->force_negative_length = 1;
  ASSERT_TRUE(
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineProtoCall(
          env, NULL, handle, req) == NULL,
      "negative length rejected");
  st->force_negative_length = 0;
  ASSERT_TRUE(st->exception_pending, "negative length threw");
  mock_clear_exception(st);

  st->fail_get_elements_countdown = 1;
  ASSERT_TRUE(
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineProtoCall(
          env, NULL, handle, req) == NULL,
      "GetByteArrayElements NULL returns NULL");
  ASSERT_TRUE(st->active_element_pins == 0, "no leaked pin on NULL elements");

  /* Invalid handle with normal FindClass and NULL FindClass (must still free). */
  ASSERT_TRUE(
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineProtoCall(
          env, NULL, 999999, req) == NULL,
      "invalid handle fails");
  ASSERT_TRUE(st->exception_pending, "invalid handle threw");
  ASSERT_TRUE(
      strcmp(st->last_exception_class, "java/lang/IllegalStateException") == 0,
      "throws IllegalStateException");
  mock_clear_exception(st);

  st->fail_find_class = 1;
  ASSERT_TRUE(
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineProtoCall(
          env, NULL, 999999, req) == NULL,
      "FindClass NULL returns NULL");
  st->fail_find_class = 0;
  ASSERT_TRUE(!st->exception_pending, "FindClass NULL does not call ThrowNew");

  /* Enable native sync, poll with negative timeout & stale epoch, run drain, cancel, disable. */
  jbyteArray enable_cfg = mock_make_str(st, "{\"enabled\":true}");
  jbyteArray enable_out =
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineEnableNativeSync(
          env, NULL, handle, enable_cfg);
  ASSERT_TRUE(enable_out != NULL && !st->exception_pending, "enable native sync");
  assert_array_contains(enable_out, "\"ok\":true");
  assert_array_contains(enable_out, "\"epoch\":1");

  jbyteArray poll_neg =
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEnginePollEvents(
          env, NULL, handle, 1, -42);
  ASSERT_TRUE(poll_neg != NULL && !st->exception_pending,
              "poll_events clamps negative timeout");
  assert_array_contains(poll_neg, "\"closed\":false");

  jbyteArray poll_stale =
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEnginePollEvents(
          env, NULL, handle, 99, 0);
  ASSERT_TRUE(poll_stale != NULL && !st->exception_pending,
              "poll_events stale epoch succeeds");
  assert_array_contains(poll_stale, "\"closed\":true");

  jbyteArray drain_req =
      mock_make_str(st, "{\"mode\":\"drain\",\"budgetMs\":500}");
  jbyteArray drain_out =
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineRunBackgroundSync(
          env, NULL, handle, drain_req);
  ASSERT_TRUE(drain_out != NULL && !st->exception_pending, "run drain sync");
  assert_array_contains(drain_out, "\"outcome\":\"settled\"");

  ASSERT_TRUE(
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineCancelBackgroundSync(
          env, NULL, handle) == JNI_TRUE,
      "cancel on valid handle returns JNI_TRUE");
  ASSERT_TRUE(
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineCancelBackgroundSync(
          env, NULL, 999999) == JNI_FALSE,
      "cancel on invalid handle returns JNI_FALSE");

  /* Non-ASCII bytes in error path must be sanitized to printable ASCII. */
  const uint8_t bad_json[] = {'{', 0xffu, 0x80u, 0x01u, '}'};
  jbyteArray bad_cfg = mock_make_bytes(st, bad_json, sizeof(bad_json));
  ASSERT_TRUE(
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineEnableNativeSync(
          env, NULL, handle, bad_cfg) == NULL,
      "invalid JSON config rejected");
  ASSERT_TRUE(st->exception_pending, "invalid JSON threw");
  for (size_t i = 0; st->last_exception_msg[i] != '\0'; i++) {
    unsigned char c = (unsigned char)st->last_exception_msg[i];
    ASSERT_TRUE((c >= 0x20u && c <= 0x7eu) || c == '\n' || c == '\r' ||
                    c == '\t',
                "sanitized ASCII error message");
  }
  mock_clear_exception(st);

  jbyteArray disable_cfg = mock_make_str(st, "{\"enabled\":false}");
  jbyteArray disable_out =
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineEnableNativeSync(
          env, NULL, handle, disable_cfg);
  ASSERT_TRUE(disable_out != NULL && !st->exception_pending, "disable native sync");
  assert_array_contains(disable_out, "\"epoch\":0");

  Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineClose(
      env, NULL, handle);
  /* Second close on already-closed handle must be safe. */
  Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineClose(
      env, NULL, handle);
  ASSERT_TRUE(st->active_element_pins == 0, "pins balanced after close");
}

static void test_persistent_open_validation_and_roundtrip(JNIEnv *env,
                                                          MockJniState *st) {
  char dir_tmpl[] = "/tmp/tearleads-jni-test-XXXXXX";
  char *dir = mkdtemp(dir_tmpl);
  ASSERT_TRUE(dir != NULL, "mkdtemp");

  char db_path[256];
  char blob_dir[256];
  snprintf(db_path, sizeof(db_path), "%s/store.sqlite3", dir);
  snprintf(blob_dir, sizeof(blob_dir), "%s/blobs", dir);
  ASSERT_TRUE(mkdir(blob_dir, 0700) == 0, "mkdir blobs");

  uint8_t key[32];
  memset(key, 0x5a, sizeof(key));
  jbyteArray path_arr = mock_make_str(st, db_path);
  jbyteArray blob_arr = mock_make_str(st, blob_dir);
  jbyteArray key_arr = mock_make_bytes(st, key, sizeof(key));
  jbyteArray short_key = mock_make_bytes(st, key, 16u);
  jbyteArray empty_arr = mock_make_bytes(st, NULL, 0u);

  /* Null / empty / wrong-key-length rejections. */
  ASSERT_TRUE(
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineOpenPersistent(
          env, NULL, NULL, key_arr, blob_arr) == 0,
      "null path rejected");
  ASSERT_TRUE(st->exception_pending, "null path threw");
  mock_clear_exception(st);

  ASSERT_TRUE(
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineOpenPersistent(
          env, NULL, path_arr, short_key, blob_arr) == 0,
      "16-byte key rejected");
  ASSERT_TRUE(st->exception_pending, "short key threw");
  mock_clear_exception(st);

  ASSERT_TRUE(
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineOpenPersistent(
          env, NULL, empty_arr, key_arr, blob_arr) == 0,
      "empty path rejected");
  ASSERT_TRUE(st->exception_pending, "empty path threw");
  mock_clear_exception(st);

  /* ExceptionCheck after GetByteArrayRegion cleans up cleanly. */
  st->throw_on_get_region = 1;
  ASSERT_TRUE(
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineOpenPersistent(
          env, NULL, path_arr, key_arr, blob_arr) == 0,
      "ExceptionCheck aborts open");
  st->throw_on_get_region = 0;
  mock_clear_exception(st);

  /* GetByteArrayElements failure on path_arr and on blob_dir_arr. */
  st->fail_get_elements_countdown = 1;
  ASSERT_TRUE(
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineOpenPersistent(
          env, NULL, path_arr, key_arr, blob_arr) == 0,
      "path elements OOM");
  ASSERT_TRUE(st->active_element_pins == 0, "no pin leaked on path OOM");

  st->fail_get_elements_countdown = 2;
  ASSERT_TRUE(
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineOpenPersistent(
          env, NULL, path_arr, key_arr, blob_arr) == 0,
      "blob_dir elements OOM releases path_arr");
  ASSERT_TRUE(st->active_element_pins == 0, "path_arr released on blob_dir OOM");

  /* Valid persistent open -> proto call -> close -> wrong-key open throws. */
  jlong handle =
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineOpenPersistent(
          env, NULL, path_arr, key_arr, blob_arr);
  ASSERT_TRUE(handle > 0 && !st->exception_pending, "persistent open succeeded");
  ASSERT_TRUE(st->active_element_pins == 0, "pins balanced after persistent open");

  jbyteArray req =
      make_rpc_request(st, "tearleads.engine.v1.EngineSystemService/MigrateSchema");
  jbyteArray resp =
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineProtoCall(
          env, NULL, handle, req);
  ASSERT_TRUE(resp != NULL && !st->exception_pending, "persistent proto call");

  Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineClose(
      env, NULL, handle);

  uint8_t wrong_key[32];
  memset(wrong_key, 0xa5, sizeof(wrong_key));
  jbyteArray wrong_key_arr = mock_make_bytes(st, wrong_key, sizeof(wrong_key));
  ASSERT_TRUE(
      Java_com_tearleads_app_TearleadsNativeEngineBridge_nativeEngineOpenPersistent(
          env, NULL, path_arr, wrong_key_arr, blob_arr) == 0,
      "wrong cipher key rejected");
  ASSERT_TRUE(st->exception_pending, "wrong cipher key threw");
  mock_clear_exception(st);

  /* Clean up temporary database and directories. */
  unlink(db_path);
  rmdir(blob_dir);
  rmdir(dir);
}

int main(void) {
  MockJniState st;
  struct JNINativeInterface_ vtable;
  init_mock_jni(&st, &vtable);
  JNIEnv *env = (JNIEnv *)&st;

  test_memory_engine_and_sync_lifecycle(env, &st);
  test_persistent_open_validation_and_roundtrip(env, &st);

  ASSERT_TRUE(st.active_element_pins == 0, "all JNI element pins released");
  mock_free_all_arrays(&st);
  printf("tearleads_jni_test: all assertions passed\n");
  return 0;
}

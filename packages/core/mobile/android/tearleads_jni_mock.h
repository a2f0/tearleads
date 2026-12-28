/*
 * Minimal mock JNIEnv implementation for host ASan/UBSan tests of
 * packages/core/mobile/android/tearleads_jni.c.
 */
#ifndef TEARLEADS_JNI_MOCK_H
#define TEARLEADS_JNI_MOCK_H

#include <jni.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define ASSERT_TRUE(cond, msg)                                                 \
  do {                                                                         \
    if (!(cond)) {                                                             \
      fprintf(stderr, "FAIL (%s:%d): %s\n", __FILE__, __LINE__, (msg));        \
      abort();                                                                 \
    }                                                                          \
  } while (0)

typedef struct MockByteArray {
  jsize len;
  jbyte *data;
  struct MockByteArray *next;
} MockByteArray;

typedef struct MockJniState {
  const struct JNINativeInterface_ *functions;
  MockByteArray *allocated_arrays;
  int active_element_pins;
  int fail_find_class;
  int fail_new_byte_array;
  int fail_get_elements_countdown;
  int throw_on_get_region;
  int force_negative_length;
  int exception_pending;
  char last_exception_class[128];
  char last_exception_msg[70000];
} MockJniState;

static int g_dummy_class_sentinel = 1;

static MockJniState *mock_state(JNIEnv *env) {
  return (MockJniState *)env;
}

static MockByteArray *mock_alloc_array(MockJniState *st, jsize len) {
  MockByteArray *arr = (MockByteArray *)calloc(1u, sizeof(MockByteArray));
  ASSERT_TRUE(arr != NULL, "calloc MockByteArray");
  arr->len = len;
  if (len > 0) {
    arr->data = (jbyte *)calloc((size_t)len, 1u);
    ASSERT_TRUE(arr->data != NULL, "calloc MockByteArray data");
  }
  arr->next = st->allocated_arrays;
  st->allocated_arrays = arr;
  return arr;
}

static jbyteArray mock_make_bytes(MockJniState *st, const void *src,
                                  size_t len) {
  MockByteArray *arr = mock_alloc_array(st, (jsize)len);
  if (len > 0 && src != NULL) {
    memcpy(arr->data, src, len);
  }
  return (jbyteArray)arr;
}

static jbyteArray mock_make_str(MockJniState *st, const char *s) {
  return mock_make_bytes(st, s, strlen(s));
}

static void mock_clear_exception(MockJniState *st) {
  st->exception_pending = 0;
  st->last_exception_class[0] = '\0';
  st->last_exception_msg[0] = '\0';
}

static void mock_free_all_arrays(MockJniState *st) {
  MockByteArray *cur = st->allocated_arrays;
  while (cur != NULL) {
    MockByteArray *next = cur->next;
    free(cur->data);
    free(cur);
    cur = next;
  }
  st->allocated_arrays = NULL;
}

static jclass JNICALL mock_find_class(JNIEnv *env, const char *name) {
  MockJniState *st = mock_state(env);
  if (st->fail_find_class) {
    return NULL;
  }
  snprintf(st->last_exception_class, sizeof(st->last_exception_class), "%s",
           name != NULL ? name : "");
  return (jclass)&g_dummy_class_sentinel;
}

static jint JNICALL mock_throw_new(JNIEnv *env, jclass clazz, const char *msg) {
  MockJniState *st = mock_state(env);
  ASSERT_TRUE(clazz == (jclass)&g_dummy_class_sentinel, "valid ex_class");
  st->exception_pending = 1;
  snprintf(st->last_exception_msg, sizeof(st->last_exception_msg), "%s",
           msg != NULL ? msg : "");
  return 0;
}

static jboolean JNICALL mock_exception_check(JNIEnv *env) {
  return mock_state(env)->exception_pending ? JNI_TRUE : JNI_FALSE;
}

static jsize JNICALL mock_get_array_length(JNIEnv *env, jarray array) {
  MockJniState *st = mock_state(env);
  ASSERT_TRUE(array != NULL, "GetArrayLength non-null");
  if (st->force_negative_length) {
    return -1;
  }
  return ((MockByteArray *)array)->len;
}

static jbyteArray JNICALL mock_new_byte_array(JNIEnv *env, jsize len) {
  MockJniState *st = mock_state(env);
  ASSERT_TRUE(len >= 0, "NewByteArray non-negative len");
  if (st->fail_new_byte_array) {
    return NULL;
  }
  return (jbyteArray)mock_alloc_array(st, len);
}

static void JNICALL mock_set_byte_array_region(JNIEnv *env, jbyteArray array,
                                               jsize start, jsize len,
                                               const jbyte *buf) {
  (void)env;
  MockByteArray *arr = (MockByteArray *)array;
  ASSERT_TRUE(arr != NULL && start >= 0 && len >= 0 && start + len <= arr->len,
              "SetByteArrayRegion bounds");
  if (len > 0) {
    memcpy(arr->data + start, buf, (size_t)len);
  }
}

static void JNICALL mock_get_byte_array_region(JNIEnv *env, jbyteArray array,
                                               jsize start, jsize len,
                                               jbyte *buf) {
  MockJniState *st = mock_state(env);
  MockByteArray *arr = (MockByteArray *)array;
  ASSERT_TRUE(arr != NULL && start >= 0 && len >= 0 && start + len <= arr->len,
              "GetByteArrayRegion bounds");
  if (st->throw_on_get_region) {
    st->exception_pending = 1;
    return;
  }
  if (len > 0) {
    memcpy(buf, arr->data + start, (size_t)len);
  }
}

static jbyte *JNICALL mock_get_byte_array_elements(JNIEnv *env,
                                                   jbyteArray array,
                                                   jboolean *isCopy) {
  MockJniState *st = mock_state(env);
  MockByteArray *arr = (MockByteArray *)array;
  ASSERT_TRUE(arr != NULL, "GetByteArrayElements non-null");
  if (st->fail_get_elements_countdown > 0) {
    st->fail_get_elements_countdown--;
    if (st->fail_get_elements_countdown == 0) {
      return NULL;
    }
  }
  /* Allocate an exact-size heap copy so ASan catches any out-of-bounds read. */
  size_t alloc_len = arr->len > 0 ? (size_t)arr->len : 1u;
  jbyte *copy = (jbyte *)malloc(alloc_len);
  ASSERT_TRUE(copy != NULL, "malloc GetByteArrayElements copy");
  if (arr->len > 0) {
    memcpy(copy, arr->data, (size_t)arr->len);
  }
  if (isCopy != NULL) {
    *isCopy = JNI_TRUE;
  }
  st->active_element_pins++;
  return copy;
}

static void JNICALL mock_release_byte_array_elements(JNIEnv *env,
                                                     jbyteArray array,
                                                     jbyte *elems, jint mode) {
  MockJniState *st = mock_state(env);
  ASSERT_TRUE(array != NULL && elems != NULL, "ReleaseByteArrayElements args");
  ASSERT_TRUE(mode == JNI_ABORT, "ReleaseByteArrayElements uses JNI_ABORT");
  ASSERT_TRUE(st->active_element_pins > 0, "balanced element pins");
  st->active_element_pins--;
  free(elems);
}

static void init_mock_jni(MockJniState *st,
                          struct JNINativeInterface_ *vtable) {
  memset(st, 0, sizeof(*st));
  memset(vtable, 0, sizeof(*vtable));
  vtable->FindClass = mock_find_class;
  vtable->ThrowNew = mock_throw_new;
  vtable->ExceptionCheck = mock_exception_check;
  vtable->GetArrayLength = mock_get_array_length;
  vtable->NewByteArray = mock_new_byte_array;
  vtable->SetByteArrayRegion = mock_set_byte_array_region;
  vtable->GetByteArrayRegion = mock_get_byte_array_region;
  vtable->GetByteArrayElements = mock_get_byte_array_elements;
  vtable->ReleaseByteArrayElements = mock_release_byte_array_elements;
  st->functions = vtable;
}

#endif

#include "sqlite3mc_amalgamation.h"

#include <stddef.h>
#include <string.h>

#if !defined(_WIN32)
#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

#define TEARLEADS_RAW_VFS_NAME "tearleads-posix-raw"
#define TEARLEADS_CIPHER_VFS_NAME "multipleciphers-tearleads-posix-raw"

#define TEARLEADS_OPEN_REASON_NONE 0
#define TEARLEADS_OPEN_REASON_TEMP_FILE 1
#define TEARLEADS_OPEN_REASON_SYMLINK_ELOOP 2
#define TEARLEADS_OPEN_REASON_LOCK_LOST 3

#define TEARLEADS_ALIGN8(n) (((n) + 7) & ~7)

typedef int (*TearleadsPathGuardFn)(const char *path);
typedef void (*TearleadsSyncObserverFn)(const char *path);

#if !defined(_WIN32)
typedef int (*TearleadsOsOpenFn)(const char *zFile, int flags, int mode);
static TearleadsOsOpenFn g_orig_open = NULL;
#endif

#if defined(_MSC_VER)
static __declspec(thread) int g_last_open_reason = TEARLEADS_OPEN_REASON_NONE;
static __declspec(thread) const char *g_opening_path = NULL;
#else
static _Thread_local int g_last_open_reason = TEARLEADS_OPEN_REASON_NONE;
static _Thread_local const char *g_opening_path = NULL;
#endif

typedef struct TearleadsFile {
  sqlite3_file base;
  const sqlite3_io_methods *inner_methods;
  sqlite3_file *inner_file;
  char *path;
} TearleadsFile;

static sqlite3_vfs g_tearleads_vfs;
static sqlite3_vfs *g_base_vfs = NULL;
static TearleadsPathGuardFn g_path_guard = NULL;
static TearleadsSyncObserverFn g_sync_observer = NULL;
static int g_vfs_initialized = 0;

void tearleads_sqlite_set_sync_observer(TearleadsSyncObserverFn observer) {
  g_sync_observer = observer;
}

int tearleads_sqlite_take_last_open_reason(void) {
  int reason = g_last_open_reason;
  g_last_open_reason = TEARLEADS_OPEN_REASON_NONE;
  return reason;
}

void tearleads_sqlite_clear_last_open_reason(void) {
  g_last_open_reason = TEARLEADS_OPEN_REASON_NONE;
}

const char *tearleads_sqlite_cipher_vfs_name(void) {
  return TEARLEADS_CIPHER_VFS_NAME;
}

static int check_path_guard(const char *path) {
  if (g_path_guard == NULL || path == NULL) {
    return 0;
  }
  if (g_path_guard(path) != 0) {
    g_last_open_reason = TEARLEADS_OPEN_REASON_LOCK_LOST;
    return 1;
  }
  return 0;
}

#if !defined(_WIN32)
/*
 * Wraps SQLite's unix VFS `open` syscall so the actual file descriptor used by
 * SQLite for the database or its rollback journal is opened atomically with
 * `O_NOFOLLOW` and `0600` creation mode, closing any symlink TOCTOU gap.
 */
static int tearleads_os_open(const char *zFile, int flags, int mode) {
  if (g_opening_path != NULL && zFile != NULL &&
      strcmp(zFile, g_opening_path) == 0) {
#ifdef O_NOFOLLOW
    flags |= O_NOFOLLOW;
#endif
    if ((flags & O_CREAT) != 0) {
      mode = 0600;
    }
    int fd = g_orig_open(zFile, flags, mode);
    if (fd < 0 && errno == ELOOP) {
      g_last_open_reason = TEARLEADS_OPEN_REASON_SYMLINK_ELOOP;
    }
    return fd;
  }
  return g_orig_open(zFile, flags, mode);
}
#endif

static int tearleads_io_close(sqlite3_file *pFile) {
  TearleadsFile *tf = (TearleadsFile *)pFile;
  int rc = SQLITE_OK;
  if (tf->inner_methods != NULL && tf->inner_file != NULL) {
    rc = tf->inner_methods->xClose(tf->inner_file);
  }
  if (tf->path != NULL) {
    sqlite3_free(tf->path);
    tf->path = NULL;
  }
  tf->inner_methods = NULL;
  tf->inner_file = NULL;
  tf->base.pMethods = NULL;
  return rc;
}

static int tearleads_io_read(
    sqlite3_file *pFile,
    void *zBuf,
    int iAmt,
    sqlite3_int64 iOfst) {
  TearleadsFile *tf = (TearleadsFile *)pFile;
  return tf->inner_methods->xRead(tf->inner_file, zBuf, iAmt, iOfst);
}

static int tearleads_io_write(
    sqlite3_file *pFile,
    const void *zBuf,
    int iAmt,
    sqlite3_int64 iOfst) {
  TearleadsFile *tf = (TearleadsFile *)pFile;
  if (check_path_guard(tf->path) != 0) {
    return SQLITE_IOERR_WRITE;
  }
  return tf->inner_methods->xWrite(tf->inner_file, zBuf, iAmt, iOfst);
}

static int tearleads_io_truncate(sqlite3_file *pFile, sqlite3_int64 size) {
  TearleadsFile *tf = (TearleadsFile *)pFile;
  if (check_path_guard(tf->path) != 0) {
    return SQLITE_IOERR_TRUNCATE;
  }
  return tf->inner_methods->xTruncate(tf->inner_file, size);
}

static int tearleads_io_sync(sqlite3_file *pFile, int flags) {
  TearleadsFile *tf = (TearleadsFile *)pFile;
  if (g_sync_observer != NULL && tf->path != NULL) {
    g_sync_observer(tf->path);
  }
  return tf->inner_methods->xSync(tf->inner_file, flags);
}

static int tearleads_io_file_size(sqlite3_file *pFile, sqlite3_int64 *pSize) {
  TearleadsFile *tf = (TearleadsFile *)pFile;
  return tf->inner_methods->xFileSize(tf->inner_file, pSize);
}

static int tearleads_io_lock(sqlite3_file *pFile, int eLock) {
  TearleadsFile *tf = (TearleadsFile *)pFile;
  if (check_path_guard(tf->path) != 0) {
    return SQLITE_IOERR_LOCK;
  }
  return tf->inner_methods->xLock(tf->inner_file, eLock);
}

static int tearleads_io_unlock(sqlite3_file *pFile, int eLock) {
  TearleadsFile *tf = (TearleadsFile *)pFile;
  return tf->inner_methods->xUnlock(tf->inner_file, eLock);
}

static int tearleads_io_check_reserved_lock(sqlite3_file *pFile, int *pResOut) {
  TearleadsFile *tf = (TearleadsFile *)pFile;
  return tf->inner_methods->xCheckReservedLock(tf->inner_file, pResOut);
}

static int tearleads_io_file_control(
    sqlite3_file *pFile,
    int op,
    void *pArg) {
  TearleadsFile *tf = (TearleadsFile *)pFile;
  return tf->inner_methods->xFileControl(tf->inner_file, op, pArg);
}

static int tearleads_io_sector_size(sqlite3_file *pFile) {
  TearleadsFile *tf = (TearleadsFile *)pFile;
  return tf->inner_methods->xSectorSize(tf->inner_file);
}

static int tearleads_io_device_characteristics(sqlite3_file *pFile) {
  TearleadsFile *tf = (TearleadsFile *)pFile;
  return tf->inner_methods->xDeviceCharacteristics(tf->inner_file);
}

static int tearleads_io_shm_map(
    sqlite3_file *pFile,
    int iPg,
    int pgsz,
    int bExtend,
    void volatile **pp) {
  TearleadsFile *tf = (TearleadsFile *)pFile;
  return tf->inner_methods->xShmMap(tf->inner_file, iPg, pgsz, bExtend, pp);
}

static int tearleads_io_shm_lock(
    sqlite3_file *pFile,
    int offset,
    int n,
    int flags) {
  TearleadsFile *tf = (TearleadsFile *)pFile;
  return tf->inner_methods->xShmLock(tf->inner_file, offset, n, flags);
}

static void tearleads_io_shm_barrier(sqlite3_file *pFile) {
  TearleadsFile *tf = (TearleadsFile *)pFile;
  tf->inner_methods->xShmBarrier(tf->inner_file);
}

static int tearleads_io_shm_unmap(sqlite3_file *pFile, int deleteFlag) {
  TearleadsFile *tf = (TearleadsFile *)pFile;
  return tf->inner_methods->xShmUnmap(tf->inner_file, deleteFlag);
}

static const sqlite3_io_methods g_tearleads_io_v1 = {
    1,
    tearleads_io_close,
    tearleads_io_read,
    tearleads_io_write,
    tearleads_io_truncate,
    tearleads_io_sync,
    tearleads_io_file_size,
    tearleads_io_lock,
    tearleads_io_unlock,
    tearleads_io_check_reserved_lock,
    tearleads_io_file_control,
    tearleads_io_sector_size,
    tearleads_io_device_characteristics,
    NULL,
    NULL,
    NULL,
    NULL,
    NULL,
    NULL,
};

static const sqlite3_io_methods g_tearleads_io_v2 = {
    2,
    tearleads_io_close,
    tearleads_io_read,
    tearleads_io_write,
    tearleads_io_truncate,
    tearleads_io_sync,
    tearleads_io_file_size,
    tearleads_io_lock,
    tearleads_io_unlock,
    tearleads_io_check_reserved_lock,
    tearleads_io_file_control,
    tearleads_io_sector_size,
    tearleads_io_device_characteristics,
    tearleads_io_shm_map,
    tearleads_io_shm_lock,
    tearleads_io_shm_barrier,
    tearleads_io_shm_unmap,
    NULL,
    NULL,
};

static int tearleads_vfs_open(
    sqlite3_vfs *pVfs,
    const char *zName,
    sqlite3_file *pFile,
    int flags,
    int *pOutFlags) {
  TearleadsFile *tf = (TearleadsFile *)pFile;
  memset(tf, 0, sizeof(TearleadsFile));

  sqlite3_vfs *base = (sqlite3_vfs *)pVfs->pAppData;
  if (base == NULL) {
    return SQLITE_CANTOPEN;
  }

  /*
   * Refuse temporary/unnamed files so plaintext rows can never spill to disk
   * outside the encrypted codec.
   */
  int temp_mask = SQLITE_OPEN_TEMP_DB | SQLITE_OPEN_TEMP_JOURNAL |
                  SQLITE_OPEN_TRANSIENT_DB | SQLITE_OPEN_SUBJOURNAL;
  if (zName == NULL || zName[0] == '\0' || (flags & temp_mask) != 0) {
    g_last_open_reason = TEARLEADS_OPEN_REASON_TEMP_FILE;
    return SQLITE_CANTOPEN;
  }

  if ((flags & SQLITE_OPEN_CREATE) != 0 && check_path_guard(zName) != 0) {
    return SQLITE_CANTOPEN;
  }

  sqlite3_file *inner_file =
      (sqlite3_file *)((char *)pFile + TEARLEADS_ALIGN8((int)sizeof(TearleadsFile)));
  memset(inner_file, 0, (size_t)base->szOsFile);

  g_opening_path = zName;
  int rc = base->xOpen(base, zName, inner_file, flags, pOutFlags);
  g_opening_path = NULL;
  if (rc != SQLITE_OK || inner_file->pMethods == NULL) {
    if (inner_file->pMethods != NULL) {
      (void)inner_file->pMethods->xClose(inner_file);
    }
    tf->base.pMethods = NULL;
    return rc != SQLITE_OK ? rc : SQLITE_CANTOPEN;
  }

  char *path_copy = sqlite3_mprintf("%s", zName);
  if (path_copy == NULL) {
    (void)inner_file->pMethods->xClose(inner_file);
    tf->base.pMethods = NULL;
    return SQLITE_NOMEM;
  }

  tf->inner_methods = inner_file->pMethods;
  tf->inner_file = inner_file;
  tf->path = path_copy;
  tf->base.pMethods =
      inner_file->pMethods->iVersion >= 2 ? &g_tearleads_io_v2 : &g_tearleads_io_v1;
  return SQLITE_OK;
}

static int tearleads_vfs_delete(
    sqlite3_vfs *pVfs,
    const char *zName,
    int syncDir) {
  if (check_path_guard(zName) != 0) {
    return SQLITE_IOERR_DELETE;
  }
  sqlite3_vfs *base = (sqlite3_vfs *)pVfs->pAppData;
  return base->xDelete(base, zName, syncDir);
}

static int tearleads_vfs_access(
    sqlite3_vfs *pVfs,
    const char *zName,
    int flags,
    int *pResOut) {
  sqlite3_vfs *base = (sqlite3_vfs *)pVfs->pAppData;
  return base->xAccess(base, zName, flags, pResOut);
}

static int tearleads_vfs_full_pathname(
    sqlite3_vfs *pVfs,
    const char *zName,
    int nOut,
    char *zOut) {
  sqlite3_vfs *base = (sqlite3_vfs *)pVfs->pAppData;
#if !defined(_WIN32)
  /*
   * SQLite's unix xFullPathname resolves symlinks before xOpen is invoked.
   * Refuse a symbolic link at the target path here, and enforce O_NOFOLLOW in
   * tearleads_os_open so no symlink swap can succeed between calls.
   */
  if (zName != NULL && zName[0] != '\0') {
    struct stat st;
    if (lstat(zName, &st) == 0 && S_ISLNK(st.st_mode)) {
      g_last_open_reason = TEARLEADS_OPEN_REASON_SYMLINK_ELOOP;
      return SQLITE_CANTOPEN;
    }
  }
#endif
  return base->xFullPathname(base, zName, nOut, zOut);
}

static int tearleads_vfs_randomness(sqlite3_vfs *pVfs, int nByte, char *zOut) {
  sqlite3_vfs *base = (sqlite3_vfs *)pVfs->pAppData;
  return base->xRandomness(base, nByte, zOut);
}

static int tearleads_vfs_sleep(sqlite3_vfs *pVfs, int microseconds) {
  sqlite3_vfs *base = (sqlite3_vfs *)pVfs->pAppData;
  return base->xSleep(base, microseconds);
}

static int tearleads_vfs_current_time(sqlite3_vfs *pVfs, double *prNow) {
  sqlite3_vfs *base = (sqlite3_vfs *)pVfs->pAppData;
  return base->xCurrentTime(base, prNow);
}

static int tearleads_vfs_get_last_error(
    sqlite3_vfs *pVfs,
    int nBuf,
    char *zBuf) {
  sqlite3_vfs *base = (sqlite3_vfs *)pVfs->pAppData;
  return base->xGetLastError(base, nBuf, zBuf);
}

static int tearleads_vfs_current_time_int64(
    sqlite3_vfs *pVfs,
    sqlite3_int64 *piNow) {
  sqlite3_vfs *base = (sqlite3_vfs *)pVfs->pAppData;
  return base->xCurrentTimeInt64(base, piNow);
}

int tearleads_sqlite_init(TearleadsPathGuardFn path_guard) {
  if (g_vfs_initialized) {
    return SQLITE_OK;
  }

  int rc = sqlite3_initialize();
  if (rc != SQLITE_OK) {
    return rc;
  }

  /* Find the raw OS VFS rather than sqlite3mc's default cipher wrapper. */
#if defined(_WIN32)
  g_base_vfs = sqlite3_vfs_find("win32");
#else
  g_base_vfs = sqlite3_vfs_find("unix");
#endif
  if (g_base_vfs == NULL) {
    g_base_vfs = sqlite3_vfs_find(NULL);
  }
  if (g_base_vfs == NULL) {
    return SQLITE_ERROR;
  }

#if !defined(_WIN32)
  if (g_base_vfs->iVersion >= 3 && g_base_vfs->xGetSystemCall != NULL &&
      g_base_vfs->xSetSystemCall != NULL) {
    sqlite3_syscall_ptr orig = g_base_vfs->xGetSystemCall(g_base_vfs, "open");
    if (orig != NULL) {
      g_orig_open = (TearleadsOsOpenFn)orig;
      rc = g_base_vfs->xSetSystemCall(
          g_base_vfs, "open", (sqlite3_syscall_ptr)tearleads_os_open);
      if (rc != SQLITE_OK) {
        return rc;
      }
    }
  }
#endif

  g_path_guard = path_guard;

  memset(&g_tearleads_vfs, 0, sizeof(g_tearleads_vfs));
  g_tearleads_vfs.iVersion = g_base_vfs->iVersion >= 2 ? 2 : 1;
  g_tearleads_vfs.szOsFile =
      TEARLEADS_ALIGN8((int)sizeof(TearleadsFile)) + g_base_vfs->szOsFile;
  g_tearleads_vfs.mxPathname = g_base_vfs->mxPathname;
  g_tearleads_vfs.zName = TEARLEADS_RAW_VFS_NAME;
  g_tearleads_vfs.pAppData = g_base_vfs;
  g_tearleads_vfs.xOpen = tearleads_vfs_open;
  g_tearleads_vfs.xDelete = g_base_vfs->xDelete ? tearleads_vfs_delete : NULL;
  g_tearleads_vfs.xAccess = g_base_vfs->xAccess ? tearleads_vfs_access : NULL;
  g_tearleads_vfs.xFullPathname =
      g_base_vfs->xFullPathname ? tearleads_vfs_full_pathname : NULL;
  g_tearleads_vfs.xRandomness =
      g_base_vfs->xRandomness ? tearleads_vfs_randomness : NULL;
  g_tearleads_vfs.xSleep = g_base_vfs->xSleep ? tearleads_vfs_sleep : NULL;
  g_tearleads_vfs.xCurrentTime =
      g_base_vfs->xCurrentTime ? tearleads_vfs_current_time : NULL;
  g_tearleads_vfs.xGetLastError =
      g_base_vfs->xGetLastError ? tearleads_vfs_get_last_error : NULL;
  g_tearleads_vfs.xCurrentTimeInt64 =
      g_base_vfs->xCurrentTimeInt64 ? tearleads_vfs_current_time_int64 : NULL;

  rc = sqlite3_vfs_register(&g_tearleads_vfs, 0);
  if (rc != SQLITE_OK) {
    return rc;
  }

  rc = sqlite3mc_vfs_create(TEARLEADS_RAW_VFS_NAME, 0);
  if (rc != SQLITE_OK) {
    return rc;
  }

  g_vfs_initialized = 1;
  return SQLITE_OK;
}

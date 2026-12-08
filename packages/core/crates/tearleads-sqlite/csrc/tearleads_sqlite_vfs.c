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

#if defined(_MSC_VER)
static __declspec(thread) int g_last_open_reason = TEARLEADS_OPEN_REASON_NONE;
#else
static _Thread_local int g_last_open_reason = TEARLEADS_OPEN_REASON_NONE;
#endif

static sqlite3_vfs g_tearleads_vfs;
static sqlite3_vfs *g_base_vfs = NULL;
static int g_vfs_initialized = 0;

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

static int tearleads_vfs_open(
    sqlite3_vfs *pVfs,
    const char *zName,
    sqlite3_file *pFile,
    int flags,
    int *pOutFlags) {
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

#if !defined(_WIN32)
  /*
   * Refuse symbolic links and guarantee 0600 permissions from file birth.
   * For SQLITE_OPEN_EXCLUSIVE (e.g. rollback journals), check lstat first and
   * tighten permissions after the base VFS creates the file atomically.
   */
  if ((flags & SQLITE_OPEN_CREATE) != 0 && (flags & SQLITE_OPEN_EXCLUSIVE) == 0) {
    int oflags = ((flags & SQLITE_OPEN_READONLY) != 0 ? O_RDONLY : O_RDWR) |
                 O_CREAT | O_NOFOLLOW;
#ifdef O_CLOEXEC
    oflags |= O_CLOEXEC;
#endif
    int fd = open(zName, oflags, 0600);
    if (fd < 0) {
      if (errno == ELOOP) {
        g_last_open_reason = TEARLEADS_OPEN_REASON_SYMLINK_ELOOP;
      }
      return SQLITE_CANTOPEN;
    }
    close(fd);
  } else {
    struct stat st;
    if (lstat(zName, &st) == 0 && S_ISLNK(st.st_mode)) {
      g_last_open_reason = TEARLEADS_OPEN_REASON_SYMLINK_ELOOP;
      return SQLITE_CANTOPEN;
    }
  }
#endif

  int rc = base->xOpen(base, zName, pFile, flags, pOutFlags);
#if !defined(_WIN32)
  if (rc == SQLITE_OK && (flags & SQLITE_OPEN_CREATE) != 0 &&
      (flags & SQLITE_OPEN_EXCLUSIVE) != 0) {
    (void)chmod(zName, 0600);
  }
#endif
  return rc;
}

static int tearleads_vfs_delete(
    sqlite3_vfs *pVfs,
    const char *zName,
    int syncDir) {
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
   * Refuse a symbolic link at the target path here so a symlink at state.db or
   * its journal can never redirect reads or writes elsewhere.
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

int tearleads_sqlite_init(void) {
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

  memset(&g_tearleads_vfs, 0, sizeof(g_tearleads_vfs));
  g_tearleads_vfs.iVersion = g_base_vfs->iVersion >= 2 ? 2 : 1;
  g_tearleads_vfs.szOsFile = g_base_vfs->szOsFile;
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

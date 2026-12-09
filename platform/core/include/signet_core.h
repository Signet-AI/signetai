#pragma once

#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>

typedef struct SignetCoreHandle SignetCoreHandle;

typedef struct SignetCoreBuffer {
  uint8_t *data;
  uintptr_t len;
} SignetCoreBuffer;

struct SignetCoreHandle *signet_core_open(const uint8_t *request,
                                          uintptr_t len,
                                          struct SignetCoreBuffer *out);

int32_t signet_core_call(struct SignetCoreHandle *handle,
                         const uint8_t *request,
                         uintptr_t len,
                         struct SignetCoreBuffer *out);

void signet_core_buffer_free(struct SignetCoreBuffer buffer);

void signet_core_close(struct SignetCoreHandle *handle);


#define SIGNET_CORE_BUFFER_OWNERSHIP "Every returned buffer, including errors, is owned by the caller and must be freed exactly once with signet_core_buffer_free."
#define SIGNET_CORE_HANDLE_OWNERSHIP "Handles are opaque registry tokens. Close is idempotent. Calls on a closed token fail. Never dereference a handle."
#define SIGNET_CORE_THREADING "Calls and close may race; each handle serializes execution. Close waits for an active call."
#define SIGNET_CORE_CALL_STATUS "Call returns 0 for a decoded application response (including errors), -1 for transport failure. Open returns NULL on failure and still returns an owned error buffer."

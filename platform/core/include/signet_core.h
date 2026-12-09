#ifndef SIGNET_CORE_H
#define SIGNET_CORE_H

#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>

typedef struct Handle Handle;

typedef struct SignetCoreBuffer {
  uint8_t *data;
  uintptr_t len;
} SignetCoreBuffer;

struct Handle *signet_core_open(const uint8_t *request,
                                uintptr_t len,
                                struct SignetCoreBuffer *out);

int32_t signet_core_call(struct Handle *handle,
                         const uint8_t *request,
                         uintptr_t len,
                         struct SignetCoreBuffer *out);

void signet_core_buffer_free(struct SignetCoreBuffer buffer);

void signet_core_close(struct Handle *handle);

#endif  /* SIGNET_CORE_H */

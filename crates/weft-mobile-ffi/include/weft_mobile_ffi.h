#ifndef WEFT_MOBILE_FFI_H
#define WEFT_MOBILE_FFI_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct WeftMemoryHandle WeftMemoryHandle;

char* weft_ffi_version(void);
void weft_ffi_free_string(char* s);

char* weft_ffi_mask_secret_json(const char* input);
char* weft_ffi_assess_quality_json(const char* input, const char* layer);

WeftMemoryHandle* weft_ffi_open_memory_db(const char* db_path);
void weft_ffi_close_memory_db(WeftMemoryHandle* handle);

char* weft_ffi_add_manual_memory_json(WeftMemoryHandle* handle, const char* owner_id, const char* payload_json);
char* weft_ffi_search_memories_json(WeftMemoryHandle* handle, const char* owner_id, const char* query, uint32_t limit);
char* weft_ffi_build_sphere_json(WeftMemoryHandle* handle, const char* owner_id, uint32_t limit);

#ifdef __cplusplus
}
#endif

#endif /* WEFT_MOBILE_FFI_H */

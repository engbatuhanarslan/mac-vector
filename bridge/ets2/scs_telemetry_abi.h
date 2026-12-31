/*
 * Clean-room minimal ABI declarations verified against SCS Telemetry SDK 1.17
 * (telemetry API 1.01, SCS_GAME_ID_EUT2 "eut2").
 *
 * This header does not redistribute SCS SDK source files.
 * Reference: docs/ETS2_TELEMETRY_SDK.md (SCS SDK 1.17 MIT-style license,
 * Copyright (C) 2016 SCS Software).
 */
#ifndef MACVECTOR_SCS_TELEMETRY_ABI_H
#define MACVECTOR_SCS_TELEMETRY_ABI_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef uint32_t scs_u32_t;
typedef uint64_t scs_u64_t;
typedef scs_u64_t scs_timestamp_t;
typedef const char *scs_string_t;
typedef int32_t scs_result_t;
typedef uint32_t scs_event_t;
typedef uint32_t scs_value_type_t;
typedef void *scs_context_t;

#define SCS_RESULT_ok 0
#define SCS_RESULT_unsupported -1
#define SCS_RESULT_invalid_parameter -2
#define SCS_RESULT_already_registered -3
#define SCS_RESULT_not_found -4
#define SCS_RESULT_unsupported_type -5
#define SCS_RESULT_not_now -6
#define SCS_RESULT_generic_error -7

#define SCS_U32_NIL ((scs_u32_t)-1)

#define SCS_TELEMETRY_VERSION_1_01 0x00010001u
#define SCS_GAME_ID_EUT2 "eut2"

#define SCS_TELEMETRY_CHANNEL_FLAG_none 0x00000000u
#define SCS_TELEMETRY_CHANNEL_FLAG_each_frame 0x00000001u
#define SCS_TELEMETRY_CHANNEL_FLAG_no_value 0x00000002u

#define SCS_TELEMETRY_FRAME_START_FLAG_none 0x00000000u
#define SCS_TELEMETRY_FRAME_START_FLAG_timer_restart 0x00000001u

#define SCS_TELEMETRY_EVENT_invalid 0u
#define SCS_TELEMETRY_EVENT_frame_start 1u
#define SCS_TELEMETRY_EVENT_frame_end 2u
#define SCS_TELEMETRY_EVENT_paused 3u
#define SCS_TELEMETRY_EVENT_started 4u

#define SCS_VALUE_TYPE_INVALID 0u
#define SCS_VALUE_TYPE_float 5u

#define SCS_TELEMETRY_TRUCK_CHANNEL_speed "truck.speed"
#define SCS_TELEMETRY_TRUCK_CHANNEL_engine_rpm "truck.engine.rpm"

typedef struct scs_value_float_s {
    float value;
} scs_value_float_t;

typedef struct scs_value_s {
    scs_value_type_t type;
    uint32_t _padding;
    union {
        scs_value_float_t value_float;
        uint8_t _raw[32];
    };
} scs_value_t;

typedef struct scs_telemetry_frame_start_s {
    scs_u32_t flags;
    scs_u32_t _padding;
    scs_timestamp_t render_time;
    scs_timestamp_t simulation_time;
    scs_timestamp_t paused_simulation_time;
} scs_telemetry_frame_start_t;

typedef void (*scs_telemetry_event_callback_t)(
    const scs_event_t event,
    const void *const event_info,
    const scs_context_t context
);

typedef void (*scs_telemetry_channel_callback_t)(
    const scs_string_t name,
    const scs_u32_t index,
    const scs_value_t *const value,
    const scs_context_t context
);

typedef scs_result_t (*scs_telemetry_register_for_event_t)(
    const scs_event_t event,
    const scs_telemetry_event_callback_t callback,
    const scs_context_t context
);

typedef scs_result_t (*scs_telemetry_unregister_from_event_t)(
    const scs_event_t event
);

typedef scs_result_t (*scs_telemetry_register_for_channel_t)(
    const scs_string_t name,
    const scs_u32_t index,
    const scs_value_type_t type,
    const scs_u32_t flags,
    const scs_telemetry_channel_callback_t callback,
    const scs_context_t context
);

typedef scs_result_t (*scs_telemetry_unregister_from_channel_t)(
    const scs_string_t name,
    const scs_u32_t index,
    const scs_value_type_t type
);

typedef void (*scs_log_t)(const int type, const scs_string_t message);

typedef struct scs_sdk_init_params_v100_s {
    scs_string_t game_name;
    scs_string_t game_id;
    scs_u32_t game_version;
    scs_u32_t _padding;
    scs_log_t log;
} scs_sdk_init_params_v100_t;

typedef struct scs_telemetry_init_params_v100_s {
    scs_sdk_init_params_v100_t common;
    scs_telemetry_register_for_event_t register_for_event;
    scs_telemetry_unregister_from_event_t unregister_from_event;
    scs_telemetry_register_for_channel_t register_for_channel;
    scs_telemetry_unregister_from_channel_t unregister_from_channel;
} scs_telemetry_init_params_v100_t;

typedef scs_telemetry_init_params_v100_t scs_telemetry_init_params_v101_t;

#if defined(__GNUC__) || defined(__clang__)
#define MACVECTOR_SCS_API __attribute__((visibility("default")))
#else
#define MACVECTOR_SCS_API
#endif

MACVECTOR_SCS_API scs_result_t scs_telemetry_init(
    const scs_u32_t version,
    const scs_telemetry_init_params_v100_t *const params
);

MACVECTOR_SCS_API void scs_telemetry_shutdown(void);

#ifdef __cplusplus
}
#endif

#endif /* MACVECTOR_SCS_TELEMETRY_ABI_H */

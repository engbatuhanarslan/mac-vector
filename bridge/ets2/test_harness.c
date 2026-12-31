/*
 * Deterministic local test harness for the MacVector ETS2 telemetry bridge (#1303).
 * Exercises: init validation, drive, reverse (negative speed), zero, missing/null,
 * pause/resume, timer_restart, shutdown, and reinit.
 */
#include "scs_telemetry_abi.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

#define MAX_EVENTS 8
#define MAX_CHANNELS 8

typedef struct {
    scs_event_t event;
    scs_telemetry_event_callback_t cb;
    scs_context_t ctx;
} event_slot_t;

typedef struct {
    const char *name;
    scs_telemetry_channel_callback_t cb;
    scs_context_t ctx;
} channel_slot_t;

static event_slot_t g_events[MAX_EVENTS];
static size_t g_event_count = 0;
static channel_slot_t g_channels[MAX_CHANNELS];
static size_t g_channel_count = 0;

static void reset_registrations(void) {
    g_event_count = 0;
    g_channel_count = 0;
    memset(g_events, 0, sizeof(g_events));
    memset(g_channels, 0, sizeof(g_channels));
}

static scs_result_t mock_register_event(
    const scs_event_t event,
    const scs_telemetry_event_callback_t callback,
    const scs_context_t context
) {
    if (g_event_count >= MAX_EVENTS) return SCS_RESULT_generic_error;
    g_events[g_event_count].event = event;
    g_events[g_event_count].cb = callback;
    g_events[g_event_count].ctx = context;
    g_event_count++;
    return SCS_RESULT_ok;
}

static scs_result_t mock_unregister_event(const scs_event_t event) {
    (void)event;
    return SCS_RESULT_ok;
}

static scs_result_t mock_register_channel(
    const scs_string_t name,
    const scs_u32_t index,
    const scs_value_type_t type,
    const scs_u32_t flags,
    const scs_telemetry_channel_callback_t callback,
    const scs_context_t context
) {
    assert(index == SCS_U32_NIL);
    assert(type == SCS_VALUE_TYPE_float);
    assert((flags & (SCS_TELEMETRY_CHANNEL_FLAG_each_frame | SCS_TELEMETRY_CHANNEL_FLAG_no_value)) ==
           (SCS_TELEMETRY_CHANNEL_FLAG_each_frame | SCS_TELEMETRY_CHANNEL_FLAG_no_value));
    if (g_channel_count >= MAX_CHANNELS) return SCS_RESULT_generic_error;
    g_channels[g_channel_count].name = name;
    g_channels[g_channel_count].cb = callback;
    g_channels[g_channel_count].ctx = context;
    g_channel_count++;
    return SCS_RESULT_ok;
}

static scs_result_t mock_unregister_channel(
    const scs_string_t name,
    const scs_u32_t index,
    const scs_value_type_t type
) {
    (void)name;
    (void)index;
    (void)type;
    return SCS_RESULT_ok;
}

static void fire_event(scs_event_t event, const void *info) {
    for (size_t i = 0; i < g_event_count; i++) {
        if (g_events[i].event == event) {
            g_events[i].cb(event, info, g_events[i].ctx);
        }
    }
}

static void fire_channel(const char *name, const scs_value_t *value) {
    for (size_t i = 0; i < g_channel_count; i++) {
        if (strcmp(g_channels[i].name, name) == 0) {
            g_channels[i].cb(name, SCS_U32_NIL, value, g_channels[i].ctx);
        }
    }
}

static void emit_frame(
    scs_timestamp_t sim_us,
    scs_u32_t flags,
    int has_rpm,
    float rpm,
    int has_speed,
    float speed_mps
) {
    scs_telemetry_frame_start_t fs;
    memset(&fs, 0, sizeof(fs));
    fs.flags = flags;
    fs.paused_simulation_time = sim_us;
    fire_event(SCS_TELEMETRY_EVENT_frame_start, &fs);

    if (has_rpm) {
        scs_value_t v;
        memset(&v, 0, sizeof(v));
        v.type = SCS_VALUE_TYPE_float;
        v.value_float.value = rpm;
        fire_channel(SCS_TELEMETRY_TRUCK_CHANNEL_engine_rpm, &v);
    } else {
        fire_channel(SCS_TELEMETRY_TRUCK_CHANNEL_engine_rpm, NULL);
    }

    if (has_speed) {
        scs_value_t v;
        memset(&v, 0, sizeof(v));
        v.type = SCS_VALUE_TYPE_float;
        v.value_float.value = speed_mps;
        fire_channel(SCS_TELEMETRY_TRUCK_CHANNEL_speed, &v);
    } else {
        fire_channel(SCS_TELEMETRY_TRUCK_CHANNEL_speed, NULL);
    }

    fire_event(SCS_TELEMETRY_EVENT_frame_end, NULL);
    usleep(5000);
}

int main(void) {
    scs_telemetry_init_params_v101_t params;
    memset(&params, 0, sizeof(params));
    params.common.game_name = "Euro Truck Simulator 2";
    params.common.game_id = "ats";
    params.register_for_event = mock_register_event;
    params.unregister_from_event = mock_unregister_event;
    params.register_for_channel = mock_register_channel;
    params.unregister_from_channel = mock_unregister_channel;

    /* Reject wrong API version and non-eut2 game_id */
    assert(scs_telemetry_init(0x00010000u, &params) == SCS_RESULT_unsupported);
    assert(scs_telemetry_init(SCS_TELEMETRY_VERSION_1_01, &params) == SCS_RESULT_unsupported);

    /* Valid init */
    params.common.game_id = SCS_GAME_ID_EUT2;
    reset_registrations();
    assert(scs_telemetry_init(SCS_TELEMETRY_VERSION_1_01, &params) == SCS_RESULT_ok);
    assert(g_event_count == 4);
    assert(g_channel_count == 2);

    /* 1. Drive */
    emit_frame(1000000ULL, 0, 1, 1250.0f, 1, 10.0f);
    /* 2. Reverse (negative speed) */
    emit_frame(1050000ULL, 0, 1, 900.0f, 1, -2.5f);
    /* 3. Zero */
    emit_frame(1100000ULL, 0, 1, 0.0f, 1, 0.0f);
    /* 4. Missing / null values */
    emit_frame(1150000ULL, 0, 0, 0.0f, 0, 0.0f);
    /* 5. Pause & resume */
    fire_event(SCS_TELEMETRY_EVENT_paused, NULL);
    emit_frame(1150000ULL, 0, 1, 650.0f, 1, 0.0f);
    fire_event(SCS_TELEMETRY_EVENT_started, NULL);
    emit_frame(1200000ULL, 0, 1, 1400.0f, 1, 15.0f);
    /* 6. timer_restart */
    emit_frame(10000ULL, SCS_TELEMETRY_FRAME_START_FLAG_timer_restart, 1, 800.0f, 1, 5.0f);

    /* 7. Shutdown & reinit */
    scs_telemetry_shutdown();
    reset_registrations();
    assert(scs_telemetry_init(SCS_TELEMETRY_VERSION_1_01, &params) == SCS_RESULT_ok);
    emit_frame(20000ULL, SCS_TELEMETRY_FRAME_START_FLAG_timer_restart, 1, 1100.0f, 1, 12.0f);
    scs_telemetry_shutdown();

    printf("ETS2 bridge harness completed OK\n");
    return 0;
}

/*
 * Minimal read-only ETS2 telemetry bridge for MacVector (#1303).
 *
 * Exports scs_telemetry_init / scs_telemetry_shutdown matching SCS Telemetry
 * SDK 1.17 (API 1.01, game_id "eut2"). Emits nonblocking AF_UNIX SOCK_DGRAM
 * JSON v1 datagrams matching backend/macvector/ets2/receiver.py.
 *
 * Strictly read-only: no network sockets, no game input, no game install
 * writes, no CAN TX.
 */
#include "scs_telemetry_abi.h"

#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

namespace {

constexpr size_t kMaxDatagramBytes = 4096;
constexpr int kProtocolVersion = 1;
constexpr const char *kSocketEnvVar = "MACVECTOR_ETS2_SOCKET";

struct BridgeState {
    bool initialized = false;
    int sock_fd = -1;
    struct sockaddr_un dest_addr {};
    socklen_t dest_len = 0;

    uint64_t sequence = 0;
    uint64_t paused_simulation_us = 0;
    bool timer_restart = false;
    bool paused = false;

    bool has_rpm = false;
    float rpm = 0.0f;
    bool has_speed = false;
    float speed_mps = 0.0f;
};

BridgeState g_state;

bool resolve_socket_path(char *out, size_t out_size) {
    const char *override_path = std::getenv(kSocketEnvVar);
    if (override_path != nullptr && override_path[0] != '\0') {
        int n = std::snprintf(out, out_size, "%s", override_path);
        return n > 0 && static_cast<size_t>(n) < out_size;
    }
    const char *tmpdir = std::getenv("TMPDIR");
    if (tmpdir == nullptr || tmpdir[0] == '\0') {
        tmpdir = "/tmp";
    }
    size_t len = std::strlen(tmpdir);
    const char *sep = (len > 0 && tmpdir[len - 1] == '/') ? "" : "/";
    int n = std::snprintf(
        out,
        out_size,
        "%s%smacvector-ets2-%lu/telemetry.sock",
        tmpdir,
        sep,
        static_cast<unsigned long>(::getuid())
    );
    return n > 0 && static_cast<size_t>(n) < out_size;
}

void close_socket() {
    if (g_state.sock_fd >= 0) {
        ::close(g_state.sock_fd);
        g_state.sock_fd = -1;
    }
    g_state.dest_len = 0;
}

bool open_socket() {
    char path[sizeof(g_state.dest_addr.sun_path)] = {};
    if (!resolve_socket_path(path, sizeof(path))) {
        return false;
    }

    int fd = ::socket(AF_UNIX, SOCK_DGRAM, 0);
    if (fd < 0) {
        return false;
    }

    int flags = ::fcntl(fd, F_GETFL, 0);
    if (flags < 0 || ::fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0) {
        ::close(fd);
        return false;
    }

    std::memset(&g_state.dest_addr, 0, sizeof(g_state.dest_addr));
    g_state.dest_addr.sun_family = AF_UNIX;
    std::snprintf(
        g_state.dest_addr.sun_path,
        sizeof(g_state.dest_addr.sun_path),
        "%s",
        path
    );
    g_state.dest_len = static_cast<socklen_t>(
        offsetof(struct sockaddr_un, sun_path) + std::strlen(g_state.dest_addr.sun_path) + 1
    );
    g_state.sock_fd = fd;
    return true;
}

void emit_frame_datagram() {
    if (g_state.sock_fd < 0) {
        return;
    }

    char rpm_buf[64];
    char speed_buf[64];
    if (g_state.has_rpm && std::isfinite(g_state.rpm)) {
        std::snprintf(rpm_buf, sizeof(rpm_buf), "%.4f", static_cast<double>(g_state.rpm));
    } else {
        std::snprintf(rpm_buf, sizeof(rpm_buf), "null");
    }

    if (g_state.has_speed && std::isfinite(g_state.speed_mps)) {
        std::snprintf(speed_buf, sizeof(speed_buf), "%.4f", static_cast<double>(g_state.speed_mps));
    } else {
        std::snprintf(speed_buf, sizeof(speed_buf), "null");
    }

    char payload[kMaxDatagramBytes];
    int len = std::snprintf(
        payload,
        sizeof(payload),
        "{\"version\":%d,\"source\":\"%s\",\"sequence\":%llu,"
        "\"paused_simulation_us\":%llu,\"timer_restart\":%s,\"paused\":%s,"
        "\"rpm\":%s,\"speed_mps\":%s}",
        kProtocolVersion,
        SCS_GAME_ID_EUT2,
        static_cast<unsigned long long>(++g_state.sequence),
        static_cast<unsigned long long>(g_state.paused_simulation_us),
        g_state.timer_restart ? "true" : "false",
        g_state.paused ? "true" : "false",
        rpm_buf,
        speed_buf
    );

    if (len <= 0 || static_cast<size_t>(len) >= kMaxDatagramBytes) {
        return;
    }

    // Nonblocking best-effort send: drop silently on backpressure or missing receiver.
    (void)::sendto(
        g_state.sock_fd,
        payload,
        static_cast<size_t>(len),
        0,
        reinterpret_cast<const struct sockaddr *>(&g_state.dest_addr),
        g_state.dest_len
    );
}

void on_rpm_channel(
    const scs_string_t /*name*/,
    const scs_u32_t /*index*/,
    const scs_value_t *const value,
    const scs_context_t /*context*/
) {
    if (value != nullptr && value->type == SCS_VALUE_TYPE_float &&
        std::isfinite(value->value_float.value)) {
        g_state.rpm = value->value_float.value;
        g_state.has_rpm = true;
    } else {
        g_state.has_rpm = false;
    }
}

void on_speed_channel(
    const scs_string_t /*name*/,
    const scs_u32_t /*index*/,
    const scs_value_t *const value,
    const scs_context_t /*context*/
) {
    if (value != nullptr && value->type == SCS_VALUE_TYPE_float &&
        std::isfinite(value->value_float.value)) {
        g_state.speed_mps = value->value_float.value;
        g_state.has_speed = true;
    } else {
        g_state.has_speed = false;
    }
}

void on_event(
    const scs_event_t event,
    const void *const event_info,
    const scs_context_t /*context*/
) {
    switch (event) {
        case SCS_TELEMETRY_EVENT_frame_start: {
            g_state.has_rpm = false;
            g_state.has_speed = false;
            if (event_info != nullptr) {
                const auto *info = static_cast<const scs_telemetry_frame_start_t *>(event_info);
                g_state.paused_simulation_us = info->paused_simulation_time;
                g_state.timer_restart =
                    (info->flags & SCS_TELEMETRY_FRAME_START_FLAG_timer_restart) != 0;
            } else {
                g_state.timer_restart = false;
            }
            break;
        }
        case SCS_TELEMETRY_EVENT_frame_end:
            emit_frame_datagram();
            break;
        case SCS_TELEMETRY_EVENT_paused:
            g_state.paused = true;
            break;
        case SCS_TELEMETRY_EVENT_started:
            g_state.paused = false;
            break;
        default:
            break;
    }
}

}  // namespace

extern "C" MACVECTOR_SCS_API scs_result_t scs_telemetry_init(
    const scs_u32_t version,
    const scs_telemetry_init_params_v100_t *const params
) {
    if (version != SCS_TELEMETRY_VERSION_1_01) {
        return SCS_RESULT_unsupported;
    }
    if (params == nullptr ||
        params->common.game_id == nullptr ||
        params->register_for_event == nullptr ||
        params->register_for_channel == nullptr) {
        return SCS_RESULT_invalid_parameter;
    }
    if (std::strcmp(params->common.game_id, SCS_GAME_ID_EUT2) != 0) {
        return SCS_RESULT_unsupported;
    }

    if (g_state.initialized) {
        scs_telemetry_shutdown();
    }

    g_state = BridgeState{};
    if (!open_socket()) {
        return SCS_RESULT_generic_error;
    }

    const scs_u32_t ch_flags =
        SCS_TELEMETRY_CHANNEL_FLAG_each_frame | SCS_TELEMETRY_CHANNEL_FLAG_no_value;

    if (params->register_for_event(SCS_TELEMETRY_EVENT_frame_start, on_event, nullptr) != SCS_RESULT_ok ||
        params->register_for_event(SCS_TELEMETRY_EVENT_frame_end, on_event, nullptr) != SCS_RESULT_ok ||
        params->register_for_event(SCS_TELEMETRY_EVENT_paused, on_event, nullptr) != SCS_RESULT_ok ||
        params->register_for_event(SCS_TELEMETRY_EVENT_started, on_event, nullptr) != SCS_RESULT_ok ||
        params->register_for_channel(
            SCS_TELEMETRY_TRUCK_CHANNEL_engine_rpm,
            SCS_U32_NIL,
            SCS_VALUE_TYPE_float,
            ch_flags,
            on_rpm_channel,
            nullptr
        ) != SCS_RESULT_ok ||
        params->register_for_channel(
            SCS_TELEMETRY_TRUCK_CHANNEL_speed,
            SCS_U32_NIL,
            SCS_VALUE_TYPE_float,
            ch_flags,
            on_speed_channel,
            nullptr
        ) != SCS_RESULT_ok) {
        close_socket();
        return SCS_RESULT_generic_error;
    }

    g_state.initialized = true;
    return SCS_RESULT_ok;
}

extern "C" MACVECTOR_SCS_API void scs_telemetry_shutdown(void) {
    close_socket();
    g_state = BridgeState{};
}

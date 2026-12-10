#ifndef ISSH_FREERDP_BRIDGE_H
#define ISSH_FREERDP_BRIDGE_H

#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct IsshFrdpSession IsshFrdpSession;

typedef struct IsshFrdpConnectConfig {
    const char* host;
    uint16_t port;
    const char* username;
    const char* password;
    const char* domain;
    uint32_t width;
    uint32_t height;
    uint32_t scale_factor;
    uint32_t color_depth;
    /* 0 = local playback, 1 = remote console, 2 = muted */
    uint32_t audio_mode;
    int clipboard;
    int enable_h264;
    int enable_udp;
    int tls_only;
    int standard_security;
    int wallpaper;
    int font_smoothing;
    int composition;
    int full_window_drag;
    int menu_animations;
    int theming;
    int cursor_shadow;
    int test_only;
} IsshFrdpConnectConfig;

typedef struct IsshFrdpCallbacks {
    void* user_data;

    /* Called once PostConnect succeeds with negotiated desktop dimensions */
    void (*on_connected)(void* user_data, uint32_t width, uint32_t height);

    /* Called when a dirty RGBA32 rectangle is ready in the framebuffer */
    void (*on_frame)(
        void* user_data,
        uint32_t x,
        uint32_t y,
        uint32_t w,
        uint32_t h,
        uint32_t desktop_w,
        uint32_t desktop_h,
        const uint8_t* rgba_data,
        uint32_t stride
    );

    /* Called when remote desktop resolution changes */
    void (*on_resize)(void* user_data, uint32_t width, uint32_t height);

    /* Called when transport protocol is determined/upgraded (1 = UDP, 0 = TCP) */
    void (*on_transport)(void* user_data, int is_udp);

    /* Called when remote cursor changes: kind 0=default, 1=hidden, 2=custom RGBA32 */
    void (*on_cursor)(
        void* user_data,
        int kind,
        uint32_t width,
        uint32_t height,
        uint32_t hot_x,
        uint32_t hot_y,
        const uint8_t* rgba,
        uint32_t rgba_len
    );

    /* Called on TLS certificate verification: returns 1 to accept, 0 to reject */
    int (*on_verify_cert)(
        void* user_data,
        const char* host,
        uint16_t port,
        const char* common_name,
        const char* subject,
        const char* issuer,
        const char* fingerprint
    );

    /* Called when session disconnects or encounters a fatal error */
    void (*on_disconnected)(void* user_data, int is_error, const char* message);

    /* CLIPRDR callbacks */
    /* kind: 1 = unicode text (UTF-16LE), 2 = FileGroupDescriptorW */
    void (*on_clip_remote_formats)(void* user_data, int has_text, uint32_t text_fmt_id, int has_files, uint32_t files_fmt_id);
    void (*on_clip_format_data_response)(void* user_data, int ok, const uint8_t* data, uint32_t len);
    void (*on_clip_format_data_request)(void* user_data, uint32_t format_id);
    void (*on_clip_file_contents_request)(
        void* user_data,
        uint32_t stream_id,
        uint32_t list_index,
        uint32_t flags,
        uint64_t offset,
        uint32_t requested_len
    );
    void (*on_clip_file_contents_response)(
        void* user_data,
        uint32_t stream_id,
        int ok,
        const uint8_t* data,
        uint32_t len
    );
} IsshFrdpCallbacks;

/* Create and connect a FreeRDP 3 session (blocks until initial connect finishes or fails).
 * Returns non-NULL on success; on failure writes error into err_buf and returns NULL. */
IsshFrdpSession* issh_frdp_connect(
    const IsshFrdpConnectConfig* cfg,
    const IsshFrdpCallbacks* cbs,
    char* err_buf,
    size_t err_buf_len
);

/* Run the FreeRDP event loop on a dedicated worker thread until disconnected or stopped. */
void issh_frdp_run_loop(IsshFrdpSession* s);

/* Request clean disconnect & wake the event loop. */
void issh_frdp_disconnect(IsshFrdpSession* s);

/* Free all session resources (must only be called after issh_frdp_run_loop returns). */
void issh_frdp_destroy(IsshFrdpSession* s);

/* Input & display control */
void issh_frdp_send_mouse(IsshFrdpSession* s, uint16_t flags, uint16_t x, uint16_t y);
void issh_frdp_send_key(IsshFrdpSession* s, uint16_t scancode, int extended, int down);
void issh_frdp_send_unicode(IsshFrdpSession* s, uint16_t codepoint, int down);
/* Native Windows multi-touch via RDPEI DVC (kind: 0=begin, 1=update, 2=end, 3=cancel). Returns 1 if RDPEI handled it. */
int  issh_frdp_send_touch(IsshFrdpSession* s, int kind, int32_t contact_id, int32_t x, int32_t y);
int  issh_frdp_resize(IsshFrdpSession* s, uint32_t width, uint32_t height, uint32_t scale_factor);

/* CLIPRDR operations */
int issh_frdp_clip_announce_text(IsshFrdpSession* s);
int issh_frdp_clip_announce_files(IsshFrdpSession* s);
int issh_frdp_clip_request_format_data(IsshFrdpSession* s, uint32_t format_id);
int issh_frdp_clip_send_format_data_response(IsshFrdpSession* s, int ok, const uint8_t* data, uint32_t len);
int issh_frdp_clip_request_file_contents(
    IsshFrdpSession* s,
    uint32_t stream_id,
    uint32_t list_index,
    uint32_t flags,
    uint64_t offset,
    uint32_t requested_len
);
int issh_frdp_clip_send_file_contents_response(
    IsshFrdpSession* s,
    uint32_t stream_id,
    int ok,
    const uint8_t* data,
    uint32_t len
);

#ifdef __cplusplus
}
#endif

#endif /* ISSH_FREERDP_BRIDGE_H */

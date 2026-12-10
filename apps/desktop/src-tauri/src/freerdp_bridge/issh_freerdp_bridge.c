#include "issh_freerdp_bridge.h"

#ifdef _WIN32
#include <winsock2.h>
#endif

#include <stdlib.h>
#include <string.h>
#include <stdio.h>

#include <winpr/crt.h>
#include <winpr/handle.h>
#include <winpr/interlocked.h>
#include <winpr/ssl.h>
#include <winpr/synch.h>
#include <winpr/thread.h>
#include <winpr/clipboard.h>

#include <freerdp/freerdp.h>
#include <freerdp/addin.h>
#include <freerdp/client.h>
#include <freerdp/constants.h>
#include <freerdp/error.h>
#include <freerdp/gdi/gdi.h>
#include <freerdp/gdi/gfx.h>
#include <freerdp/graphics.h>
#include <freerdp/codec/color.h>
#include <freerdp/client/channels.h>
#include <freerdp/client/cmdline.h>
#include <freerdp/client/cliprdr.h>
#include <freerdp/client/disp.h>
#include <freerdp/client/rdpei.h>
#include <freerdp/client/rdpgfx.h>
#include <freerdp/channels/channels.h>
#include <freerdp/channels/cliprdr.h>
#include <freerdp/channels/disp.h>
#include <freerdp/channels/rdpei.h>
#include <freerdp/channels/rdpgfx.h>

#define ISSH_CLIP_FMT_FILEGROUP_W 0xC001

typedef struct IsshRdpContext {
    rdpClientContext common;
    IsshFrdpSession* session;
} IsshRdpContext;

struct IsshFrdpSession {
    freerdp* instance;
    IsshFrdpCallbacks cbs;
    CRITICAL_SECTION lock;
    volatile LONG stopping;
    DispClientContext* disp;
    CliprdrClientContext* cliprdr;
    RdpgfxClientContext* gfx;
    RdpeiClientContext* rdpei;
    uint32_t clip_file_group_fmt_id;
    int has_disp_caps;
    int pending_resize;
    uint32_t pending_w;
    uint32_t pending_h;
    uint32_t pending_scale;
    HANDLE wake_event;
    int last_udp_reported;
};

static void write_err(char* buf, size_t len, const char* msg) {
    if (!buf || len == 0) return;
    snprintf(buf, len, "%s", msg ? msg : "unknown error");
}

/* ============================================================================
 * CLIPRDR Channel Callbacks
 * ============================================================================ */

static UINT issh_clip_monitor_ready(CliprdrClientContext* clip, const CLIPRDR_MONITOR_READY* ready) {
    (void)ready;
    if (!clip) return CHANNEL_RC_OK;

    CLIPRDR_CAPABILITIES caps = { 0 };
    CLIPRDR_GENERAL_CAPABILITY_SET general = { 0 };
    general.capabilitySetType = CB_CAPSTYPE_GENERAL;
    general.capabilitySetLength = CB_CAPSTYPE_GENERAL_LEN;
    general.version = CB_CAPS_VERSION_2;
    general.generalFlags = CB_USE_LONG_FORMAT_NAMES |
                           CB_STREAM_FILECLIP_ENABLED |
                           CB_FILECLIP_NO_FILE_PATHS |
                           CB_HUGE_FILE_SUPPORT_ENABLED;

    caps.cCapabilitiesSets = 1;
    caps.capabilitySets = (CLIPRDR_CAPABILITY_SET*)&general;
    if (clip->ClientCapabilities) {
        clip->ClientCapabilities(clip, &caps);
    }

    /* Send empty initial format list so server finishes CLIPRDR handshake */
    CLIPRDR_FORMAT_LIST list = { 0 };
    list.common.msgType = CB_FORMAT_LIST;
    if (clip->ClientFormatList) {
        clip->ClientFormatList(clip, &list);
    }
    return CHANNEL_RC_OK;
}

static UINT issh_clip_server_caps(CliprdrClientContext* clip, const CLIPRDR_CAPABILITIES* caps) {
    (void)clip;
    (void)caps;
    return CHANNEL_RC_OK;
}

static UINT issh_clip_server_format_list(CliprdrClientContext* clip, const CLIPRDR_FORMAT_LIST* list) {
    IsshFrdpSession* s = (IsshFrdpSession*)clip->custom;
    if (!s || !list) return CHANNEL_RC_OK;

    int has_text = 0;
    uint32_t text_fmt = CF_UNICODETEXT;
    int has_files = 0;
    uint32_t files_fmt = 0;

    for (UINT32 i = 0; i < list->numFormats; i++) {
        const CLIPRDR_FORMAT* f = &list->formats[i];
        if (f->formatId == CF_UNICODETEXT) {
            has_text = 1;
            text_fmt = f->formatId;
        }
        if (f->formatName && _stricmp(f->formatName, "FileGroupDescriptorW") == 0) {
            has_files = 1;
            files_fmt = f->formatId;
        }
    }

    CLIPRDR_FORMAT_LIST_RESPONSE resp = { 0 };
    resp.common.msgType = CB_FORMAT_LIST_RESPONSE;
    resp.common.msgFlags = CB_RESPONSE_OK;
    if (clip->ClientFormatListResponse) {
        clip->ClientFormatListResponse(clip, &resp);
    }

    if (s->cbs.on_clip_remote_formats) {
        s->cbs.on_clip_remote_formats(s->cbs.user_data, has_text, text_fmt, has_files, files_fmt);
    }
    return CHANNEL_RC_OK;
}

static UINT issh_clip_server_format_list_response(CliprdrClientContext* clip, const CLIPRDR_FORMAT_LIST_RESPONSE* resp) {
    (void)clip;
    (void)resp;
    return CHANNEL_RC_OK;
}

static UINT issh_clip_server_format_data_request(CliprdrClientContext* clip, const CLIPRDR_FORMAT_DATA_REQUEST* req) {
    IsshFrdpSession* s = (IsshFrdpSession*)clip->custom;
    if (!s || !req) return CHANNEL_RC_OK;
    if (s->cbs.on_clip_format_data_request) {
        s->cbs.on_clip_format_data_request(s->cbs.user_data, req->requestedFormatId);
    } else {
        issh_frdp_clip_send_format_data_response(s, 0, NULL, 0);
    }
    return CHANNEL_RC_OK;
}

static UINT issh_clip_server_format_data_response(CliprdrClientContext* clip, const CLIPRDR_FORMAT_DATA_RESPONSE* resp) {
    IsshFrdpSession* s = (IsshFrdpSession*)clip->custom;
    if (!s || !resp) return CHANNEL_RC_OK;
    int ok = (resp->common.msgFlags & CB_RESPONSE_OK) != 0;
    if (s->cbs.on_clip_format_data_response) {
        s->cbs.on_clip_format_data_response(
            s->cbs.user_data,
            ok,
            resp->requestedFormatData,
            resp->common.dataLen
        );
    }
    return CHANNEL_RC_OK;
}

static UINT issh_clip_server_file_contents_request(CliprdrClientContext* clip, const CLIPRDR_FILE_CONTENTS_REQUEST* req) {
    IsshFrdpSession* s = (IsshFrdpSession*)clip->custom;
    if (!s || !req) return CHANNEL_RC_OK;
    uint64_t offset = ((uint64_t)req->nPositionHigh << 32) | (uint64_t)req->nPositionLow;
    if (s->cbs.on_clip_file_contents_request) {
        s->cbs.on_clip_file_contents_request(
            s->cbs.user_data,
            req->streamId,
            req->listIndex,
            req->dwFlags,
            offset,
            req->cbRequested
        );
    } else {
        issh_frdp_clip_send_file_contents_response(s, req->streamId, 0, NULL, 0);
    }
    return CHANNEL_RC_OK;
}

static UINT issh_clip_server_file_contents_response(CliprdrClientContext* clip, const CLIPRDR_FILE_CONTENTS_RESPONSE* resp) {
    IsshFrdpSession* s = (IsshFrdpSession*)clip->custom;
    if (!s || !resp) return CHANNEL_RC_OK;
    int ok = (resp->common.msgFlags & CB_RESPONSE_OK) != 0;
    if (s->cbs.on_clip_file_contents_response) {
        s->cbs.on_clip_file_contents_response(
            s->cbs.user_data,
            resp->streamId,
            ok,
            resp->requestedData,
            resp->cbRequested
        );
    }
    return CHANNEL_RC_OK;
}

/* ============================================================================
 * DISP Channel Callbacks
 * ============================================================================ */

static void issh_flush_pending_resize_on_loop(IsshFrdpSession* s) {
    if (!s) return;
    DispClientContext* disp = NULL;
    uint32_t w = 0, h = 0, sf = 100;
    int do_send = 0;

    EnterCriticalSection(&s->lock);
    if (s->pending_resize && s->disp && s->has_disp_caps) {
        disp = s->disp;
        w = s->pending_w;
        h = s->pending_h;
        sf = s->pending_scale;
        s->pending_resize = 0;
        do_send = 1;
    }
    LeaveCriticalSection(&s->lock);

    if (do_send && disp && disp->SendMonitorLayout) {
        DISPLAY_CONTROL_MONITOR_LAYOUT layout = { 0 };
        layout.Flags = DISPLAY_CONTROL_MONITOR_PRIMARY;
        layout.Left = 0;
        layout.Top = 0;
        layout.Width = w;
        layout.Height = h;
        layout.PhysicalWidth = 0;
        layout.PhysicalHeight = 0;
        layout.Orientation = ORIENTATION_LANDSCAPE;
        layout.DesktopScaleFactor = sf;
        layout.DeviceScaleFactor = 100;
        disp->SendMonitorLayout(disp, 1, &layout);
    }
}

static UINT issh_disp_caps(DispClientContext* disp, UINT32 maxNumMonitors, UINT32 maxMonitorAreaFactorA, UINT32 maxMonitorAreaFactorB) {
    (void)maxNumMonitors;
    (void)maxMonitorAreaFactorA;
    (void)maxMonitorAreaFactorB;
    IsshFrdpSession* s = (IsshFrdpSession*)disp->custom;
    if (!s) return CHANNEL_RC_OK;

    EnterCriticalSection(&s->lock);
    s->has_disp_caps = 1;
    HANDLE ev = s->wake_event;
    LeaveCriticalSection(&s->lock);

    if (ev) {
        SetEvent(ev);
    }
    return CHANNEL_RC_OK;
}

/* ============================================================================
 * PubSub Channel Connected / Disconnected
 * ============================================================================ */

static void issh_on_channel_connected(void* context, const ChannelConnectedEventArgs* e) {
    IsshRdpContext* rctx = (IsshRdpContext*)context;
    if (!rctx || !rctx->session || !e || !e->name) return;
    IsshFrdpSession* s = rctx->session;

    if (strcmp(e->name, RDPGFX_DVC_CHANNEL_NAME) == 0) {
        RdpgfxClientContext* gfx = (RdpgfxClientContext*)e->pInterface;
        s->gfx = gfx;
        if (rctx->common.context.gdi) {
            gdi_graphics_pipeline_init(rctx->common.context.gdi, gfx);
        }
    } else if (strcmp(e->name, DISP_DVC_CHANNEL_NAME) == 0) {
        DispClientContext* disp = (DispClientContext*)e->pInterface;
        disp->custom = s;
        disp->DisplayControlCaps = issh_disp_caps;
        EnterCriticalSection(&s->lock);
        s->disp = disp;
        LeaveCriticalSection(&s->lock);
    } else if (strcmp(e->name, RDPEI_DVC_CHANNEL_NAME) == 0) {
        RdpeiClientContext* rdpei = (RdpeiClientContext*)e->pInterface;
        EnterCriticalSection(&s->lock);
        s->rdpei = rdpei;
        LeaveCriticalSection(&s->lock);
    } else if (strcmp(e->name, CLIPRDR_SVC_CHANNEL_NAME) == 0) {
        CliprdrClientContext* clip = (CliprdrClientContext*)e->pInterface;
        clip->custom = s;
        clip->MonitorReady = issh_clip_monitor_ready;
        clip->ServerCapabilities = issh_clip_server_caps;
        clip->ServerFormatList = issh_clip_server_format_list;
        clip->ServerFormatListResponse = issh_clip_server_format_list_response;
        clip->ServerFormatDataRequest = issh_clip_server_format_data_request;
        clip->ServerFormatDataResponse = issh_clip_server_format_data_response;
        clip->ServerFileContentsRequest = issh_clip_server_file_contents_request;
        clip->ServerFileContentsResponse = issh_clip_server_file_contents_response;
        EnterCriticalSection(&s->lock);
        s->cliprdr = clip;
        LeaveCriticalSection(&s->lock);
    }
}

static void issh_on_channel_disconnected(void* context, const ChannelDisconnectedEventArgs* e) {
    IsshRdpContext* rctx = (IsshRdpContext*)context;
    if (!rctx || !rctx->session || !e || !e->name) return;
    IsshFrdpSession* s = rctx->session;

    if (strcmp(e->name, RDPGFX_DVC_CHANNEL_NAME) == 0) {
        if (rctx->common.context.gdi && s->gfx) {
            gdi_graphics_pipeline_uninit(rctx->common.context.gdi, s->gfx);
        }
        s->gfx = NULL;
    } else if (strcmp(e->name, DISP_DVC_CHANNEL_NAME) == 0) {
        EnterCriticalSection(&s->lock);
        s->disp = NULL;
        s->has_disp_caps = 0;
        LeaveCriticalSection(&s->lock);
    } else if (strcmp(e->name, RDPEI_DVC_CHANNEL_NAME) == 0) {
        EnterCriticalSection(&s->lock);
        s->rdpei = NULL;
        LeaveCriticalSection(&s->lock);
    } else if (strcmp(e->name, CLIPRDR_SVC_CHANNEL_NAME) == 0) {
        EnterCriticalSection(&s->lock);
        s->cliprdr = NULL;
        LeaveCriticalSection(&s->lock);
    }
}

/* ============================================================================
 * FreeRDP Core Callbacks (PreConnect, PostConnect, EndPaint, Resize, Cert)
 * ============================================================================ */

static BOOL issh_end_paint(rdpContext* context) {
    if (!context || !context->gdi || !context->gdi->primary) return TRUE;
    IsshRdpContext* rctx = (IsshRdpContext*)context;
    IsshFrdpSession* s = rctx->session;
    if (!s || !s->cbs.on_frame) return TRUE;

    rdpGdi* gdi = context->gdi;
    HGDI_WND hwnd = gdi->primary->hdc->hwnd;
    if (!hwnd || !gdi->primary_buffer) return TRUE;

    /* Emit individual disjoint dirty rectangles from cinvalid[] instead of one giant
     * bounding box (avoids sending 14.7MB full-screen frames for cursor + clock updates!). */
    if (hwnd->ninvalid > 0 && hwnd->cinvalid) {
        int32_t count = hwnd->ninvalid;
        if (count > 16) {
            /* Many small regions: fall back to the combined bounding box */
            if (hwnd->invalid && !hwnd->invalid->null) {
                int32_t x = hwnd->invalid->x;
                int32_t y = hwnd->invalid->y;
                int32_t w = hwnd->invalid->w;
                int32_t h = hwnd->invalid->h;
                if (x < 0) { w += x; x = 0; }
                if (y < 0) { h += y; y = 0; }
                if (x + w > (int32_t)gdi->width) w = (int32_t)gdi->width - x;
                if (y + h > (int32_t)gdi->height) h = (int32_t)gdi->height - y;
                if (w > 0 && h > 0) {
                    s->cbs.on_frame(
                        s->cbs.user_data,
                        (uint32_t)x, (uint32_t)y, (uint32_t)w, (uint32_t)h,
                        (uint32_t)gdi->width, (uint32_t)gdi->height,
                        gdi->primary_buffer, (uint32_t)gdi->stride
                    );
                }
            }
        } else {
            for (int32_t i = 0; i < count; i++) {
                GDI_RGN* r = &hwnd->cinvalid[i];
                if (r->null) continue;
                int32_t x = r->x;
                int32_t y = r->y;
                int32_t w = r->w;
                int32_t h = r->h;
                if (x < 0) { w += x; x = 0; }
                if (y < 0) { h += y; y = 0; }
                if (x + w > (int32_t)gdi->width) w = (int32_t)gdi->width - x;
                if (y + h > (int32_t)gdi->height) h = (int32_t)gdi->height - y;
                if (w > 0 && h > 0) {
                    s->cbs.on_frame(
                        s->cbs.user_data,
                        (uint32_t)x, (uint32_t)y, (uint32_t)w, (uint32_t)h,
                        (uint32_t)gdi->width, (uint32_t)gdi->height,
                        gdi->primary_buffer, (uint32_t)gdi->stride
                    );
                }
            }
        }
    } else if (hwnd->invalid && !hwnd->invalid->null) {
        int32_t x = hwnd->invalid->x;
        int32_t y = hwnd->invalid->y;
        int32_t w = hwnd->invalid->w;
        int32_t h = hwnd->invalid->h;
        if (x < 0) { w += x; x = 0; }
        if (y < 0) { h += y; y = 0; }
        if (x + w > (int32_t)gdi->width) w = (int32_t)gdi->width - x;
        if (y + h > (int32_t)gdi->height) h = (int32_t)gdi->height - y;
        if (w > 0 && h > 0) {
            s->cbs.on_frame(
                s->cbs.user_data,
                (uint32_t)x, (uint32_t)y, (uint32_t)w, (uint32_t)h,
                (uint32_t)gdi->width, (uint32_t)gdi->height,
                gdi->primary_buffer, (uint32_t)gdi->stride
            );
        }
    }

    if (hwnd->invalid) hwnd->invalid->null = TRUE;
    hwnd->ninvalid = 0;
    return TRUE;
}

static BOOL issh_desktop_resize(rdpContext* context) {
    if (!context || !context->settings || !context->gdi) return TRUE;
    IsshRdpContext* rctx = (IsshRdpContext*)context;
    IsshFrdpSession* s = rctx->session;
    uint32_t w = freerdp_settings_get_uint32(context->settings, FreeRDP_DesktopWidth);
    uint32_t h = freerdp_settings_get_uint32(context->settings, FreeRDP_DesktopHeight);

    if (!gdi_resize(context->gdi, w, h)) {
        return FALSE;
    }
    if (s && s->cbs.on_resize) {
        s->cbs.on_resize(s->cbs.user_data, w, h);
    }
    return TRUE;
}

static DWORD issh_verify_cert_ex(
    freerdp* instance,
    const char* host,
    UINT16 port,
    const char* common_name,
    const char* subject,
    const char* issuer,
    const char* fingerprint,
    DWORD flags
) {
    (void)flags;
    if (!instance || !instance->context) return 0;
    IsshRdpContext* rctx = (IsshRdpContext*)instance->context;
    IsshFrdpSession* s = rctx->session;
    if (!s || !s->cbs.on_verify_cert) return 2; /* accept temporarily */
    int decision = s->cbs.on_verify_cert(
        s->cbs.user_data,
        host ? host : "",
        port,
        common_name ? common_name : "",
        subject ? subject : "",
        issuer ? issuer : "",
        fingerprint ? fingerprint : ""
    );
    /* 1 = accept permanently (save to known_hosts2), 2 = accept temporarily, 0 = reject */
    if (decision == 1) return 1;
    if (decision == 2) return 2;
    return 0;
}

static BOOL issh_pre_connect(freerdp* instance) {
    if (!instance || !instance->context) return FALSE;
    rdpContext* ctx = instance->context;

    PubSub_SubscribeChannelConnected(ctx->pubSub, issh_on_channel_connected);
    PubSub_SubscribeChannelDisconnected(ctx->pubSub, issh_on_channel_disconnected);

    return TRUE;
}

typedef struct IsshRdpPointer {
    rdpPointer pointer;
    uint8_t* rgba;
    uint32_t rgba_len;
} IsshRdpPointer;

static BOOL issh_pointer_new(rdpContext* context, rdpPointer* pointer) {
    if (!context || !pointer) return FALSE;
    IsshRdpPointer* p = (IsshRdpPointer*)pointer;
    uint32_t w = pointer->width;
    uint32_t h = pointer->height;
    if (w == 0 || h == 0 || w > 256 || h > 256) return TRUE;
    uint32_t len = w * h * 4;
    p->rgba = (uint8_t*)calloc(1, len);
    if (!p->rgba) return FALSE;
    p->rgba_len = len;
    if (!freerdp_image_copy_from_pointer_data(
            p->rgba,
            PIXEL_FORMAT_RGBA32,
            0, 0, 0,
            w, h,
            pointer->xorMaskData,
            pointer->lengthXorMask,
            pointer->andMaskData,
            pointer->lengthAndMask,
            pointer->xorBpp,
            &context->gdi->palette
        )) {
        free(p->rgba);
        p->rgba = NULL;
        p->rgba_len = 0;
    }
    return TRUE;
}

static void issh_pointer_free(rdpContext* context, rdpPointer* pointer) {
    (void)context;
    if (!pointer) return;
    IsshRdpPointer* p = (IsshRdpPointer*)pointer;
    if (p->rgba) {
        free(p->rgba);
        p->rgba = NULL;
        p->rgba_len = 0;
    }
}

static BOOL issh_pointer_set(rdpContext* context, rdpPointer* pointer) {
    if (!context || !pointer) return TRUE;
    IsshRdpContext* rctx = (IsshRdpContext*)context;
    IsshFrdpSession* s = rctx->session;
    IsshRdpPointer* p = (IsshRdpPointer*)pointer;
    if (s && s->cbs.on_cursor && p->rgba && p->rgba_len > 0) {
        s->cbs.on_cursor(
            s->cbs.user_data,
            2,
            pointer->width,
            pointer->height,
            pointer->xPos,
            pointer->yPos,
            p->rgba,
            p->rgba_len
        );
    }
    return TRUE;
}

static BOOL issh_pointer_set_null(rdpContext* context) {
    if (!context) return TRUE;
    IsshRdpContext* rctx = (IsshRdpContext*)context;
    IsshFrdpSession* s = rctx->session;
    if (s && s->cbs.on_cursor) {
        s->cbs.on_cursor(s->cbs.user_data, 1, 0, 0, 0, 0, NULL, 0);
    }
    return TRUE;
}

static BOOL issh_pointer_set_default(rdpContext* context) {
    if (!context) return TRUE;
    IsshRdpContext* rctx = (IsshRdpContext*)context;
    IsshFrdpSession* s = rctx->session;
    if (s && s->cbs.on_cursor) {
        s->cbs.on_cursor(s->cbs.user_data, 0, 0, 0, 0, 0, NULL, 0);
    }
    return TRUE;
}

static BOOL issh_post_connect(freerdp* instance) {
    if (!instance || !instance->context) return FALSE;
    rdpContext* ctx = instance->context;
    IsshRdpContext* rctx = (IsshRdpContext*)ctx;
    IsshFrdpSession* s = rctx->session;

    if (!gdi_init(instance, PIXEL_FORMAT_RGBA32)) {
        return FALSE;
    }
    if (s && s->gfx && ctx->gdi) {
        gdi_graphics_pipeline_init(ctx->gdi, s->gfx);
    }

    if (ctx->graphics) {
        rdpPointer ptr = { 0 };
        ptr.size = sizeof(IsshRdpPointer);
        ptr.New = issh_pointer_new;
        ptr.Free = issh_pointer_free;
        ptr.Set = issh_pointer_set;
        ptr.SetNull = issh_pointer_set_null;
        ptr.SetDefault = issh_pointer_set_default;
        graphics_register_pointer(ctx->graphics, &ptr);
    }

    ctx->update->EndPaint = issh_end_paint;
    ctx->update->DesktopResize = issh_desktop_resize;

    if (s && s->cbs.on_connected && ctx->gdi) {
        s->cbs.on_connected(s->cbs.user_data, (uint32_t)ctx->gdi->width, (uint32_t)ctx->gdi->height);
    }
    return TRUE;
}

static void issh_post_disconnect(freerdp* instance) {
    if (!instance || !instance->context) return;
    rdpContext* ctx = instance->context;
    PubSub_UnsubscribeChannelConnected(ctx->pubSub, issh_on_channel_connected);
    PubSub_UnsubscribeChannelDisconnected(ctx->pubSub, issh_on_channel_disconnected);
    gdi_free(instance);
}

/* ============================================================================
 * Public C API
 * ============================================================================ */

static void issh_ensure_runtime_init(void) {
    static volatile LONG s_inited = 0;
    if (InterlockedCompareExchange(&s_inited, 1, 0) == 0) {
#ifdef _WIN32
        WSADATA wsa;
        WSAStartup(MAKEWORD(2, 2), &wsa);
#endif
        winpr_InitializeSSL(WINPR_SSL_INIT_DEFAULT);
        freerdp_register_addin_provider(freerdp_channels_load_static_addin_entry, 0);
    }
}

IsshFrdpSession* issh_frdp_connect(
    const IsshFrdpConnectConfig* cfg,
    const IsshFrdpCallbacks* cbs,
    char* err_buf,
    size_t err_buf_len
) {
    if (!cfg || !cfg->host || !cbs) {
        write_err(err_buf, err_buf_len, "Invalid FreeRDP connect parameters");
        return NULL;
    }

    issh_ensure_runtime_init();

    IsshFrdpSession* s = (IsshFrdpSession*)calloc(1, sizeof(IsshFrdpSession));
    if (!s) {
        write_err(err_buf, err_buf_len, "Out of memory");
        return NULL;
    }
    s->cbs = *cbs;
    s->clip_file_group_fmt_id = ISSH_CLIP_FMT_FILEGROUP_W;
    InitializeCriticalSection(&s->lock);
    s->wake_event = CreateEvent(NULL, FALSE, FALSE, NULL);

    freerdp* instance = freerdp_new();
    if (!instance) {
        if (s->wake_event) CloseHandle(s->wake_event);
        DeleteCriticalSection(&s->lock);
        free(s);
        write_err(err_buf, err_buf_len, "freerdp_new failed");
        return NULL;
    }

    instance->ContextSize = sizeof(IsshRdpContext);
    instance->PreConnect = issh_pre_connect;
    instance->PostConnect = issh_post_connect;
    instance->PostDisconnect = issh_post_disconnect;
    instance->VerifyCertificateEx = issh_verify_cert_ex;
    instance->LoadChannels = freerdp_client_load_channels;

    if (!freerdp_context_new(instance)) {
        freerdp_free(instance);
        if (s->wake_event) CloseHandle(s->wake_event);
        DeleteCriticalSection(&s->lock);
        free(s);
        write_err(err_buf, err_buf_len, "freerdp_context_new failed");
        return NULL;
    }

    IsshRdpContext* rctx = (IsshRdpContext*)instance->context;
    rctx->session = s;
    s->instance = instance;

    rdpSettings* settings = instance->context->settings;

    freerdp_settings_set_string(settings, FreeRDP_ServerHostname, cfg->host);
    freerdp_settings_set_uint32(settings, FreeRDP_ServerPort, cfg->port ? cfg->port : 3389);
    if (cfg->username && cfg->username[0]) {
        freerdp_settings_set_string(settings, FreeRDP_Username, cfg->username);
    }
    if (cfg->password && cfg->password[0]) {
        freerdp_settings_set_string(settings, FreeRDP_Password, cfg->password);
    }
    if (cfg->domain && cfg->domain[0]) {
        freerdp_settings_set_string(settings, FreeRDP_Domain, cfg->domain);
    }

    uint32_t w = (cfg->width < 480 ? 480 : (cfg->width > 3840 ? 3840 : cfg->width)) & ~1u;
    uint32_t h = (cfg->height < 480 ? 480 : (cfg->height > 3840 ? 3840 : cfg->height)) & ~1u;
    freerdp_settings_set_uint32(settings, FreeRDP_DesktopWidth, w);
    freerdp_settings_set_uint32(settings, FreeRDP_DesktopHeight, h);
    freerdp_settings_set_uint32(settings, FreeRDP_ColorDepth, cfg->color_depth ? cfg->color_depth : 32);
    if (cfg->scale_factor >= 100 && cfg->scale_factor <= 500) {
        freerdp_settings_set_uint32(settings, FreeRDP_DesktopScaleFactor, cfg->scale_factor);
        freerdp_settings_set_uint32(settings, FreeRDP_DeviceScaleFactor, 100);
    }

    /* Security */
    if (cfg->standard_security) {
        freerdp_settings_set_bool(settings, FreeRDP_NlaSecurity, FALSE);
        freerdp_settings_set_bool(settings, FreeRDP_TlsSecurity, FALSE);
        freerdp_settings_set_bool(settings, FreeRDP_RdpSecurity, TRUE);
    } else if (cfg->tls_only) {
        freerdp_settings_set_bool(settings, FreeRDP_NlaSecurity, FALSE);
        freerdp_settings_set_bool(settings, FreeRDP_TlsSecurity, TRUE);
        freerdp_settings_set_bool(settings, FreeRDP_RdpSecurity, TRUE);
    } else {
        freerdp_settings_set_bool(settings, FreeRDP_NlaSecurity, TRUE);
        freerdp_settings_set_bool(settings, FreeRDP_TlsSecurity, TRUE);
        freerdp_settings_set_bool(settings, FreeRDP_RdpSecurity, TRUE);
    }
    freerdp_settings_set_bool(settings, FreeRDP_IgnoreCertificate, FALSE);
#ifdef __ANDROID__
    freerdp_settings_set_uint32(settings, FreeRDP_TcpConnectTimeout, 4000);
#else
    freerdp_settings_set_uint32(settings, FreeRDP_TcpConnectTimeout, 10000);
#endif

    /* Graphics Pipeline (EGFX + H.264 / AVC444) + UDP 3389 Multitransport */
    freerdp_settings_set_bool(settings, FreeRDP_SupportDynamicChannels, TRUE);
    freerdp_settings_set_bool(settings, FreeRDP_SupportGraphicsPipeline, TRUE);
    freerdp_settings_set_bool(settings, FreeRDP_GfxProgressive, TRUE);
    freerdp_settings_set_bool(settings, FreeRDP_GfxProgressiveV2, TRUE);
    freerdp_settings_set_bool(settings, FreeRDP_NetworkAutoDetect, TRUE);
    freerdp_settings_set_bool(settings, FreeRDP_TcpKeepAlive, TRUE);
    freerdp_settings_set_bool(settings, FreeRDP_RemoteFxCodec, TRUE);
    freerdp_settings_set_bool(settings, FreeRDP_FastPathOutput, TRUE);
    freerdp_settings_set_bool(settings, FreeRDP_FastPathInput, TRUE);
    freerdp_settings_set_bool(settings, FreeRDP_FrameMarkerCommandEnabled, TRUE);
    freerdp_settings_set_bool(settings, FreeRDP_GfxH264, cfg->enable_h264 ? TRUE : FALSE);
    freerdp_settings_set_bool(settings, FreeRDP_GfxAVC444, cfg->enable_h264 ? TRUE : FALSE);
    freerdp_settings_set_bool(settings, FreeRDP_GfxAVC444v2, cfg->enable_h264 ? TRUE : FALSE);

    if (cfg->enable_udp && !cfg->test_only) {
        freerdp_settings_set_bool(settings, FreeRDP_SupportMultitransport, TRUE);
        freerdp_settings_set_uint32(
            settings,
            FreeRDP_MultitransportFlags,
            TRANSPORT_TYPE_UDP_FECR | TRANSPORT_TYPE_UDP_FECL | TRANSPORT_TYPE_UDP_PREFERRED
        );
    } else {
        freerdp_settings_set_bool(settings, FreeRDP_SupportMultitransport, FALSE);
    }

    /* Extensions: DisplayControl (hot resize), RDPEI (native touch), CLIPRDR, RDPSND */
    freerdp_settings_set_bool(settings, FreeRDP_SupportDisplayControl, cfg->test_only ? FALSE : TRUE);
    freerdp_settings_set_bool(settings, FreeRDP_MultiTouchInput, cfg->test_only ? FALSE : TRUE);
    freerdp_settings_set_bool(settings, FreeRDP_RedirectClipboard, (!cfg->test_only && cfg->clipboard) ? TRUE : FALSE);
    freerdp_settings_set_bool(settings, FreeRDP_AudioPlayback, (!cfg->test_only && cfg->audio_mode == 0) ? TRUE : FALSE);
    freerdp_settings_set_bool(settings, FreeRDP_RemoteConsoleAudio, (!cfg->test_only && cfg->audio_mode == 1) ? TRUE : FALSE);

    /* Visual experience flags */
    freerdp_settings_set_bool(settings, FreeRDP_DisableWallpaper, cfg->wallpaper ? FALSE : TRUE);
    freerdp_settings_set_bool(settings, FreeRDP_AllowFontSmoothing, cfg->font_smoothing ? TRUE : FALSE);
    freerdp_settings_set_bool(settings, FreeRDP_AllowDesktopComposition, cfg->composition ? TRUE : FALSE);
    freerdp_settings_set_bool(settings, FreeRDP_DisableFullWindowDrag, cfg->full_window_drag ? FALSE : TRUE);
    freerdp_settings_set_bool(settings, FreeRDP_DisableMenuAnims, cfg->menu_animations ? FALSE : TRUE);
    freerdp_settings_set_bool(settings, FreeRDP_DisableThemes, cfg->theming ? FALSE : TRUE);
    freerdp_settings_set_bool(settings, FreeRDP_DisableCursorShadow, cfg->cursor_shadow ? FALSE : TRUE);

    if (!freerdp_connect(instance)) {
        UINT32 code = freerdp_get_last_error(instance->context);
        const char* name = freerdp_get_last_error_string(code);
        char msg[256];
        snprintf(msg, sizeof(msg), "RDP 连接失败: %s (0x%08X)", name ? name : "unknown", code);
        write_err(err_buf, err_buf_len, msg);
        freerdp_context_free(instance);
        freerdp_free(instance);
        if (s->wake_event) CloseHandle(s->wake_event);
        DeleteCriticalSection(&s->lock);
        free(s);
        return NULL;
    }

    return s;
}

void issh_frdp_run_loop(IsshFrdpSession* s) {
    if (!s || !s->instance || !s->instance->context) return;
    freerdp* instance = s->instance;
    rdpContext* ctx = instance->context;
    HANDLE handles[64];

    int is_error = 0;
    char reason[256] = { 0 };

    s->last_udp_reported = -1;
    if (s->cbs.on_transport) {
        int udp_flag = freerdp_settings_get_bool(ctx->settings, FreeRDP_SupportMultitransport) ? 1 : 0;
        s->last_udp_reported = udp_flag;
        s->cbs.on_transport(s->cbs.user_data, udp_flag);
    }

    while (!InterlockedCompareExchange(&s->stopping, 0, 0) && !freerdp_shall_disconnect_context(ctx)) {
        issh_flush_pending_resize_on_loop(s);

        DWORD nCount = freerdp_get_event_handles(ctx, handles, 63);
        if (nCount == 0) {
            is_error = 1;
            snprintf(reason, sizeof(reason), "无法获取 FreeRDP 事件句柄");
            break;
        }
        DWORD totalCount = nCount;
        if (s->wake_event && totalCount < 64) {
            handles[totalCount++] = s->wake_event;
        }
        DWORD status = WaitForMultipleObjects(totalCount, handles, FALSE, 16);
        if (status == WAIT_FAILED) {
            is_error = 1;
            snprintf(reason, sizeof(reason), "FreeRDP 事件循环等待失败");
            break;
        }
        issh_flush_pending_resize_on_loop(s);
        if (status == WAIT_TIMEOUT) {
            continue;
        }
        if (s->wake_event && status == (WAIT_OBJECT_0 + nCount)) {
            continue;
        }
        if (!freerdp_check_event_handles(ctx)) {
            UINT32 code = freerdp_get_last_error(ctx);
            if (code != FREERDP_ERROR_SUCCESS && !InterlockedCompareExchange(&s->stopping, 0, 0)) {
                is_error = 1;
                snprintf(reason, sizeof(reason), "%s", freerdp_get_last_error_string(code));
            }
            break;
        }
    }

    freerdp_disconnect(instance);

    if (s->cbs.on_disconnected) {
        s->cbs.on_disconnected(s->cbs.user_data, is_error, reason[0] ? reason : NULL);
    }
}

void issh_frdp_disconnect(IsshFrdpSession* s) {
    if (!s || !s->instance || !s->instance->context) return;
    InterlockedExchange(&s->stopping, 1);
    if (s->wake_event) {
        SetEvent(s->wake_event);
    }
    freerdp_abort_connect_context(s->instance->context);
}

void issh_frdp_destroy(IsshFrdpSession* s) {
    if (!s) return;
    if (s->instance) {
        freerdp_context_free(s->instance);
        freerdp_free(s->instance);
        s->instance = NULL;
    }
    if (s->wake_event) {
        CloseHandle(s->wake_event);
        s->wake_event = NULL;
    }
    DeleteCriticalSection(&s->lock);
    free(s);
}

void issh_frdp_send_mouse(IsshFrdpSession* s, uint16_t flags, uint16_t x, uint16_t y) {
    if (!s || !s->instance || !s->instance->context || !s->instance->context->input) return;
    freerdp_input_send_mouse_event(s->instance->context->input, flags, x, y);
}

void issh_frdp_send_key(IsshFrdpSession* s, uint16_t scancode, int extended, int down) {
    if (!s || !s->instance || !s->instance->context || !s->instance->context->input) return;
    UINT16 flags = down ? KBD_FLAGS_DOWN : KBD_FLAGS_RELEASE;
    if (extended) flags |= KBD_FLAGS_EXTENDED;
    freerdp_input_send_keyboard_event(s->instance->context->input, flags, scancode & 0xFF);
}

void issh_frdp_send_unicode(IsshFrdpSession* s, uint16_t codepoint, int down) {
    if (!s || !s->instance || !s->instance->context || !s->instance->context->input) return;
    UINT16 flags = down ? KBD_FLAGS_DOWN : KBD_FLAGS_RELEASE;
    freerdp_input_send_unicode_keyboard_event(s->instance->context->input, flags, codepoint);
}

int issh_frdp_send_touch(IsshFrdpSession* s, int kind, int32_t contact_id, int32_t x, int32_t y) {
    if (!s) return 0;
    EnterCriticalSection(&s->lock);
    RdpeiClientContext* rdpei = s->rdpei;
    LeaveCriticalSection(&s->lock);
    if (!rdpei) return 0;

    int cid = 0;
    if (kind == 0 && rdpei->TouchBegin) {
        rdpei->TouchBegin(rdpei, (int)contact_id, (int)x, (int)y, &cid);
        return 1;
    } else if (kind == 1 && rdpei->TouchUpdate) {
        rdpei->TouchUpdate(rdpei, (int)contact_id, (int)x, (int)y, &cid);
        return 1;
    } else if (kind == 2 && rdpei->TouchEnd) {
        rdpei->TouchEnd(rdpei, (int)contact_id, (int)x, (int)y, &cid);
        return 1;
    } else if (kind == 3) {
        if (rdpei->TouchCancel) {
            rdpei->TouchCancel(rdpei, (int)contact_id, (int)x, (int)y);
            return 1;
        } else if (rdpei->TouchEnd) {
            rdpei->TouchEnd(rdpei, (int)contact_id, (int)x, (int)y, &cid);
            return 1;
        }
    }
    return 0;
}

int issh_frdp_resize(IsshFrdpSession* s, uint32_t width, uint32_t height, uint32_t scale_factor) {
    if (!s) return 0;
    uint32_t w = (width < 200 ? 200 : (width > 8192 ? 8192 : width)) & ~1u;
    uint32_t h = (height < 200 ? 200 : (height > 8192 ? 8192 : height)) & ~1u;
    uint32_t sf = (scale_factor >= 100 && scale_factor <= 500) ? scale_factor : 100;

    EnterCriticalSection(&s->lock);
    s->pending_resize = 1;
    s->pending_w = w;
    s->pending_h = h;
    s->pending_scale = sf;
    HANDLE ev = s->wake_event;
    LeaveCriticalSection(&s->lock);

    if (ev) {
        SetEvent(ev);
    }
    return 1;
}

int issh_frdp_clip_announce_text(IsshFrdpSession* s) {
    if (!s) return 0;
    EnterCriticalSection(&s->lock);
    CliprdrClientContext* clip = s->cliprdr;
    LeaveCriticalSection(&s->lock);
    if (!clip || !clip->ClientFormatList) return 0;

    CLIPRDR_FORMAT fmts[1] = { 0 };
    fmts[0].formatId = CF_UNICODETEXT;
    fmts[0].formatName = NULL;

    CLIPRDR_FORMAT_LIST list = { 0 };
    list.common.msgType = CB_FORMAT_LIST;
    list.numFormats = 1;
    list.formats = fmts;
    return clip->ClientFormatList(clip, &list) == CHANNEL_RC_OK ? 1 : 0;
}

int issh_frdp_clip_announce_files(IsshFrdpSession* s) {
    if (!s) return 0;
    EnterCriticalSection(&s->lock);
    CliprdrClientContext* clip = s->cliprdr;
    LeaveCriticalSection(&s->lock);
    if (!clip || !clip->ClientFormatList) return 0;

    CLIPRDR_FORMAT fmts[1] = { 0 };
    fmts[0].formatId = s->clip_file_group_fmt_id;
    fmts[0].formatName = (char*)"FileGroupDescriptorW";

    CLIPRDR_FORMAT_LIST list = { 0 };
    list.common.msgType = CB_FORMAT_LIST;
    list.numFormats = 1;
    list.formats = fmts;
    return clip->ClientFormatList(clip, &list) == CHANNEL_RC_OK ? 1 : 0;
}

int issh_frdp_clip_request_format_data(IsshFrdpSession* s, uint32_t format_id) {
    if (!s) return 0;
    EnterCriticalSection(&s->lock);
    CliprdrClientContext* clip = s->cliprdr;
    LeaveCriticalSection(&s->lock);
    if (!clip || !clip->ClientFormatDataRequest) return 0;

    CLIPRDR_FORMAT_DATA_REQUEST req = { 0 };
    req.common.msgType = CB_FORMAT_DATA_REQUEST;
    req.requestedFormatId = format_id;
    return clip->ClientFormatDataRequest(clip, &req) == CHANNEL_RC_OK ? 1 : 0;
}

int issh_frdp_clip_send_format_data_response(IsshFrdpSession* s, int ok, const uint8_t* data, uint32_t len) {
    if (!s) return 0;
    EnterCriticalSection(&s->lock);
    CliprdrClientContext* clip = s->cliprdr;
    LeaveCriticalSection(&s->lock);
    if (!clip || !clip->ClientFormatDataResponse) return 0;

    CLIPRDR_FORMAT_DATA_RESPONSE resp = { 0 };
    resp.common.msgType = CB_FORMAT_DATA_RESPONSE;
    resp.common.msgFlags = ok ? CB_RESPONSE_OK : CB_RESPONSE_FAIL;
    resp.common.dataLen = ok ? len : 0;
    resp.requestedFormatData = ok ? data : NULL;
    return clip->ClientFormatDataResponse(clip, &resp) == CHANNEL_RC_OK ? 1 : 0;
}

int issh_frdp_clip_request_file_contents(
    IsshFrdpSession* s,
    uint32_t stream_id,
    uint32_t list_index,
    uint32_t flags,
    uint64_t offset,
    uint32_t requested_len
) {
    if (!s) return 0;
    EnterCriticalSection(&s->lock);
    CliprdrClientContext* clip = s->cliprdr;
    LeaveCriticalSection(&s->lock);
    if (!clip || !clip->ClientFileContentsRequest) return 0;

    CLIPRDR_FILE_CONTENTS_REQUEST req = { 0 };
    req.common.msgType = CB_FILECONTENTS_REQUEST;
    req.streamId = stream_id;
    req.listIndex = list_index;
    req.dwFlags = flags;
    req.nPositionLow = (UINT32)(offset & 0xFFFFFFFFu);
    req.nPositionHigh = (UINT32)(offset >> 32);
    req.cbRequested = requested_len;
    req.haveClipDataId = FALSE;
    return clip->ClientFileContentsRequest(clip, &req) == CHANNEL_RC_OK ? 1 : 0;
}

int issh_frdp_clip_send_file_contents_response(
    IsshFrdpSession* s,
    uint32_t stream_id,
    int ok,
    const uint8_t* data,
    uint32_t len
) {
    if (!s) return 0;
    EnterCriticalSection(&s->lock);
    CliprdrClientContext* clip = s->cliprdr;
    LeaveCriticalSection(&s->lock);
    if (!clip || !clip->ClientFileContentsResponse) return 0;

    CLIPRDR_FILE_CONTENTS_RESPONSE resp = { 0 };
    resp.common.msgType = CB_FILECONTENTS_RESPONSE;
    resp.common.msgFlags = ok ? CB_RESPONSE_OK : CB_RESPONSE_FAIL;
    resp.streamId = stream_id;
    resp.cbRequested = ok ? len : 0;
    resp.requestedData = ok ? data : NULL;
    return clip->ClientFileContentsResponse(clip, &resp) == CHANNEL_RC_OK ? 1 : 0;
}

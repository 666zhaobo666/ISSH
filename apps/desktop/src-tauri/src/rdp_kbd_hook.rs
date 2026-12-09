//! Windows low-level keyboard hook (`WH_KEYBOARD_LL`) for active RDP windows.
//!
//! Captures OS-reserved system keys (`Win`, `RWin`, `Win+*`, `Alt+Tab`, `Alt+Esc`,
//! `Ctrl+Esc`, `Alt+F4`, `PrintScreen`) ONLY while an ISSH `rdp-*` window is the
//! foreground window, forwarding them straight to the remote Windows session
//! (matching Microsoft Windows App / `mstsc.exe` behavior).

#[cfg(target_os = "windows")]
mod imp {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{mpsc, Arc, Mutex, OnceLock};

    use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_CONTROL, VK_ESCAPE, VK_F4, VK_LWIN, VK_MENU, VK_RWIN, VK_SNAPSHOT,
        VK_TAB,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetAncestor, GetForegroundWindow, GetMessageW,
        SetWindowsHookExW, TranslateMessage, GA_ROOT, KBDLLHOOKSTRUCT, LLKHF_ALTDOWN, MSG,
        WH_KEYBOARD_LL, WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP,
    };

    pub type KeyForwardFn = Arc<dyn Fn(u8, bool, bool) + Send + Sync>;

    struct HookEvent {
        hwnd: isize,
        scancode: u8,
        extended: bool,
        pressed: bool,
    }

    static HOOK_COUNT: AtomicUsize = AtomicUsize::new(0);
    static REGISTRY: OnceLock<Mutex<HashMap<isize, KeyForwardFn>>> = OnceLock::new();
    static EVENT_TX: OnceLock<mpsc::Sender<HookEvent>> = OnceLock::new();
    static HOOK_STARTED: OnceLock<()> = OnceLock::new();

    fn registry() -> &'static Mutex<HashMap<isize, KeyForwardFn>> {
        REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
    }

    fn ensure_hook_started() {
        HOOK_STARTED.get_or_init(|| {
            let (tx, rx) = mpsc::channel::<HookEvent>();
            let _ = EVENT_TX.set(tx);

            // Worker thread dispatches intercepted keys outside the WH_KEYBOARD_LL callback
            // so the OS hook callback always returns in <1 microsecond.
            let _ = std::thread::Builder::new()
                .name("rdp-kbd-dispatch".to_string())
                .spawn(move || {
                    while let Ok(ev) = rx.recv() {
                        let sender = registry()
                            .lock()
                            .ok()
                            .and_then(|map| map.get(&ev.hwnd).cloned());
                        if let Some(cb) = sender {
                            cb(ev.scancode, ev.extended, ev.pressed);
                        }
                    }
                });

            // Dedicated Windows message-loop thread hosting WH_KEYBOARD_LL
            let _ = std::thread::Builder::new()
                .name("rdp-kbd-hook".to_string())
                .spawn(|| unsafe {
                    let Ok(_hook) = SetWindowsHookExW(
                        WH_KEYBOARD_LL,
                        Some(ll_keyboard_proc),
                        None,
                        0,
                    ) else {
                        return;
                    };
                    let mut msg = MSG::default();
                    while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                });
        });
    }

    unsafe extern "system" fn ll_keyboard_proc(
        code: i32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if code < 0 || HOOK_COUNT.load(Ordering::Relaxed) == 0 {
            return CallNextHookEx(None, code, wparam, lparam);
        }

        let wp = wparam.0 as u32;
        let pressed = match wp {
            WM_KEYDOWN | WM_SYSKEYDOWN => true,
            WM_KEYUP | WM_SYSKEYUP => false,
            _ => return CallNextHookEx(None, code, wparam, lparam),
        };

        let fg = GetForegroundWindow();
        if fg.0.is_null() {
            return CallNextHookEx(None, code, wparam, lparam);
        }
        let root = GetAncestor(fg, GA_ROOT);
        let hwnd = if !root.0.is_null() {
            root.0 as isize
        } else {
            fg.0 as isize
        };

        // Non-blocking lock check so the hook callback can never stall Windows input
        let is_rdp_fg = registry()
            .try_lock()
            .map(|map| map.contains_key(&hwnd))
            .unwrap_or(false);
        if !is_rdp_fg {
            return CallNextHookEx(None, code, wparam, lparam);
        }

        let kb = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
        let vk = kb.vkCode as u16;
        let alt_down = (kb.flags.0 & LLKHF_ALTDOWN.0) != 0
            || (GetAsyncKeyState(i32::from(VK_MENU.0)) as u16 & 0x8000) != 0;
        let ctrl_down = (GetAsyncKeyState(i32::from(VK_CONTROL.0)) as u16 & 0x8000) != 0;

        let mapped: Option<(u8, bool)> = if vk == VK_LWIN.0 {
            Some((0x5B, true))
        } else if vk == VK_RWIN.0 {
            Some((0x5C, true))
        } else if vk == VK_SNAPSHOT.0 {
            Some((0x37, true))
        } else if vk == VK_TAB.0 && alt_down {
            Some((0x0F, false))
        } else if vk == VK_ESCAPE.0 && (alt_down || ctrl_down) {
            Some((0x01, false))
        } else if vk == VK_F4.0 && alt_down {
            Some((0x3E, false))
        } else {
            None
        };

        if let Some((scancode, extended)) = mapped {
            if let Some(tx) = EVENT_TX.get() {
                let _ = tx.send(HookEvent {
                    hwnd,
                    scancode,
                    extended,
                    pressed,
                });
            }
            return LRESULT(1);
        }

        CallNextHookEx(None, code, wparam, lparam)
    }

    pub fn register_window_hook(hwnd: isize, sender: KeyForwardFn) {
        if hwnd == 0 {
            return;
        }
        ensure_hook_started();
        if let Ok(mut map) = registry().lock() {
            map.insert(hwnd, sender);
            HOOK_COUNT.store(map.len(), Ordering::Relaxed);
        }
    }

    pub fn unregister_window_hook(hwnd: isize) {
        if hwnd == 0 {
            return;
        }
        if let Ok(mut map) = registry().lock() {
            map.remove(&hwnd);
            HOOK_COUNT.store(map.len(), Ordering::Relaxed);
        }
    }

    pub fn release_modifiers_for_window(hwnd: isize) {
        if hwnd == 0 {
            return;
        }
        let sender = registry()
            .lock()
            .ok()
            .and_then(|map| map.get(&hwnd).cloned());
        if let Some(cb) = sender {
            // Release Win, Alt, Ctrl, Shift so no modifier sticks when focus leaves RDP
            for (sc, ext) in [
                (0x5B, true),
                (0x5C, true),
                (0x38, false),
                (0x38, true),
                (0x1D, false),
                (0x1D, true),
                (0x2A, false),
                (0x36, false),
            ] {
                cb(sc, ext, false);
            }
        }
    }
}

#[cfg(target_os = "windows")]
pub use imp::{register_window_hook, release_modifiers_for_window, unregister_window_hook};

#[cfg(not(target_os = "windows"))]
#[allow(dead_code)]
pub fn register_window_hook(_hwnd: isize, _sender: std::sync::Arc<dyn Fn(u8, bool, bool) + Send + Sync>) {}

#[cfg(not(target_os = "windows"))]
#[allow(dead_code)]
pub fn unregister_window_hook(_hwnd: isize) {}

#[cfg(not(target_os = "windows"))]
#[allow(dead_code)]
pub fn release_modifiers_for_window(_hwnd: isize) {}

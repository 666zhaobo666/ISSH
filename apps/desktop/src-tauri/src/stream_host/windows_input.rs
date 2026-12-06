#![cfg(target_os = "windows")]

use serde::Deserialize;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYBD_EVENT_FLAGS,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, KEYEVENTF_UNICODE, MOUSEINPUT,
    MOUSE_EVENT_FLAGS, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE,
    MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL,
    VIRTUAL_KEY,
};

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ControlCommand {
    MouseMove { x: f32, y: f32 },
    MouseButton { button: u8, pressed: bool, x: Option<f32>, y: Option<f32> },
    MouseWheel { dx: i32, dy: i32 },
    Key { code: String, pressed: bool },
    Unicode { text: String },
    Combo { name: String },
    RequestKeyframe,
    SetQuality { fps: Option<u32>, bitrate_mbps: Option<u32> },
    SwitchMonitor { index: u32 },
    SetResolution { width: u32, height: u32, refresh_rate: Option<u32> },
    SetAudio { enabled: bool },
    ClipboardSet { text: String },
}

fn send_inputs(inputs: &[INPUT]) {
    if inputs.is_empty() {
        return;
    }
    unsafe {
        let _ = SendInput(inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

fn make_mouse(dx: i32, dy: i32, data: u32, flags: MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn make_key_scancode(scancode: u16, extended: bool, pressed: bool) -> INPUT {
    let mut flags = KEYEVENTF_SCANCODE;
    if extended {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if !pressed {
        flags |= KEYEVENTF_KEYUP;
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(0),
                wScan: scancode,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

pub fn apply_input_command(cmd: &ControlCommand) {
    super::windows_service::attach_thread_to_active_input_desktop();
    match cmd {
        ControlCommand::MouseMove { x, y } => {
            let nx = (x.clamp(0.0, 1.0) * 65535.0).round() as i32;
            let ny = (y.clamp(0.0, 1.0) * 65535.0).round() as i32;
            send_inputs(&[make_mouse(
                nx,
                ny,
                0,
                MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
            )]);
        }
        ControlCommand::MouseButton {
            button,
            pressed,
            x,
            y,
        } => {
            let mut list = Vec::with_capacity(2);
            if let (Some(px), Some(py)) = (x, y) {
                let nx = (px.clamp(0.0, 1.0) * 65535.0).round() as i32;
                let ny = (py.clamp(0.0, 1.0) * 65535.0).round() as i32;
                list.push(make_mouse(
                    nx,
                    ny,
                    0,
                    MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                ));
            }
            let flag = match (*button, *pressed) {
                (0, true) => MOUSEEVENTF_LEFTDOWN,
                (0, false) => MOUSEEVENTF_LEFTUP,
                (1, true) => MOUSEEVENTF_MIDDLEDOWN,
                (1, false) => MOUSEEVENTF_MIDDLEUP,
                (2, true) => MOUSEEVENTF_RIGHTDOWN,
                (2, false) => MOUSEEVENTF_RIGHTUP,
                _ => return,
            };
            list.push(make_mouse(0, 0, 0, flag));
            send_inputs(&list);
        }
        ControlCommand::MouseWheel { dx, dy } => {
            let mut list = Vec::with_capacity(2);
            if *dy != 0 {
                list.push(make_mouse(0, 0, (*dy) as u32, MOUSEEVENTF_WHEEL));
            }
            if *dx != 0 {
                list.push(make_mouse(0, 0, (*dx) as u32, MOUSEEVENTF_HWHEEL));
            }
            send_inputs(&list);
        }
        ControlCommand::Key { code, pressed } => {
            if let Some((scan, ext)) = dom_code_to_scancode(code) {
                send_inputs(&[make_key_scancode(scan, ext, *pressed)]);
            }
        }
        ControlCommand::Unicode { text } => {
            let mut list = Vec::new();
            for u in text.encode_utf16() {
                list.push(INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: VIRTUAL_KEY(0),
                            wScan: u,
                            dwFlags: KEYEVENTF_UNICODE,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                });
                list.push(INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: VIRTUAL_KEY(0),
                            wScan: u,
                            dwFlags: KEYBD_EVENT_FLAGS(KEYEVENTF_UNICODE.0 | KEYEVENTF_KEYUP.0),
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                });
            }
            send_inputs(&list);
        }
        ControlCommand::Combo { name } => {
            let seq: &[(u16, bool)] = match name.as_str() {
                "ctrl_alt_del" | "task_mgr" => &[(0x1D, false), (0x2A, false), (0x01, false)], // Ctrl+Shift+Esc (works without SAS)
                "win" => &[(0x5B, true)],
                "alt_tab" => &[(0x38, false), (0x0F, false)],
                "alt_f4" => &[(0x38, false), (0x3E, false)],
                "win_d" => &[(0x5B, true), (0x20, false)],
                "win_l" => &[(0x5B, true), (0x26, false)],
                _ => return,
            };
            let mut list = Vec::with_capacity(seq.len() * 2);
            for &(s, ext) in seq {
                list.push(make_key_scancode(s, ext, true));
            }
            for &(s, ext) in seq.iter().rev() {
                list.push(make_key_scancode(s, ext, false));
            }
            send_inputs(&list);
        }
        ControlCommand::RequestKeyframe
        | ControlCommand::SetQuality { .. }
        | ControlCommand::SwitchMonitor { .. }
        | ControlCommand::SetResolution { .. }
        | ControlCommand::SetAudio { .. }
        | ControlCommand::ClipboardSet { .. } => {}
    }
}

fn dom_code_to_scancode(code: &str) -> Option<(u16, bool)> {
    let pair = match code {
        "Escape" => (0x01, false),
        "Digit1" => (0x02, false),
        "Digit2" => (0x03, false),
        "Digit3" => (0x04, false),
        "Digit4" => (0x05, false),
        "Digit5" => (0x06, false),
        "Digit6" => (0x07, false),
        "Digit7" => (0x08, false),
        "Digit8" => (0x09, false),
        "Digit9" => (0x0A, false),
        "Digit0" => (0x0B, false),
        "Minus" => (0x0C, false),
        "Equal" => (0x0D, false),
        "Backspace" => (0x0E, false),
        "Tab" => (0x0F, false),
        "KeyQ" => (0x10, false),
        "KeyW" => (0x11, false),
        "KeyE" => (0x12, false),
        "KeyR" => (0x13, false),
        "KeyT" => (0x14, false),
        "KeyY" => (0x15, false),
        "KeyU" => (0x16, false),
        "KeyI" => (0x17, false),
        "KeyO" => (0x18, false),
        "KeyP" => (0x19, false),
        "BracketLeft" => (0x1A, false),
        "BracketRight" => (0x1B, false),
        "Enter" => (0x1C, false),
        "ControlLeft" => (0x1D, false),
        "KeyA" => (0x1E, false),
        "KeyS" => (0x1F, false),
        "KeyD" => (0x20, false),
        "KeyF" => (0x21, false),
        "KeyG" => (0x22, false),
        "KeyH" => (0x23, false),
        "KeyJ" => (0x24, false),
        "KeyK" => (0x25, false),
        "KeyL" => (0x26, false),
        "Semicolon" => (0x27, false),
        "Quote" => (0x28, false),
        "Backquote" => (0x29, false),
        "ShiftLeft" => (0x2A, false),
        "Backslash" => (0x2B, false),
        "KeyZ" => (0x2C, false),
        "KeyX" => (0x2D, false),
        "KeyC" => (0x2E, false),
        "KeyV" => (0x2F, false),
        "KeyB" => (0x30, false),
        "KeyN" => (0x31, false),
        "KeyM" => (0x32, false),
        "Comma" => (0x33, false),
        "Period" => (0x34, false),
        "Slash" => (0x35, false),
        "ShiftRight" => (0x36, false),
        "NumpadMultiply" => (0x37, false),
        "AltLeft" => (0x38, false),
        "Space" => (0x39, false),
        "CapsLock" => (0x3A, false),
        "F1" => (0x3B, false),
        "F2" => (0x3C, false),
        "F3" => (0x3D, false),
        "F4" => (0x3E, false),
        "F5" => (0x3F, false),
        "F6" => (0x40, false),
        "F7" => (0x41, false),
        "F8" => (0x42, false),
        "F9" => (0x43, false),
        "F10" => (0x44, false),
        "NumLock" => (0x45, true),
        "ScrollLock" => (0x46, false),
        "F11" => (0x57, false),
        "F12" => (0x58, false),
        "NumpadEnter" => (0x1C, true),
        "ControlRight" => (0x1D, true),
        "NumpadDivide" => (0x35, true),
        "AltRight" => (0x38, true),
        "Home" => (0x47, true),
        "ArrowUp" => (0x48, true),
        "PageUp" => (0x49, true),
        "ArrowLeft" => (0x4B, true),
        "ArrowRight" => (0x4D, true),
        "End" => (0x4F, true),
        "ArrowDown" => (0x50, true),
        "PageDown" => (0x51, true),
        "Insert" => (0x52, true),
        "Delete" => (0x53, true),
        "MetaLeft" => (0x5B, true),
        "MetaRight" => (0x5C, true),
        "ContextMenu" => (0x5D, true),
        _ => return None,
    };
    Some(pair)
}

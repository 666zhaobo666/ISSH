use std::net::UdpSocket;

/// Sends a standard Wake-on-LAN (WOL) Magic Packet (6×0xFF + 16×MAC)
/// to `255.255.255.255:9` over UDP broadcast.
pub fn send_wol_magic_packet(mac_str: &str) -> Result<(), String> {
    let mac = parse_mac(mac_str)?;
    let mut packet = [0u8; 102];
    packet[0..6].fill(0xFF);
    for i in 0..16 {
        let start = 6 + i * 6;
        packet[start..start + 6].copy_from_slice(&mac);
    }
    let sock = UdpSocket::bind("0.0.0.0:0").map_err(|e| format!("bind UDP socket: {e}"))?;
    sock.set_broadcast(true)
        .map_err(|e| format!("set_broadcast: {e}"))?;
    sock.send_to(&packet, "255.255.255.255:9")
        .map_err(|e| format!("send WOL packet: {e}"))?;
    Ok(())
}

fn parse_mac(s: &str) -> Result<[u8; 6], String> {
    let cleaned: String = s
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .collect();
    if cleaned.len() != 12 {
        return Err(format!("无效的 MAC 地址: {s}"));
    }
    let mut out = [0u8; 6];
    for i in 0..6 {
        out[i] = u8::from_str_radix(&cleaned[i * 2..i * 2 + 2], 16)
            .map_err(|_| format!("无效的 MAC 地址: {s}"))?;
    }
    Ok(out)
}

#[cfg(target_os = "windows")]
pub fn detect_primary_mac_address() -> String {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let Ok(out) = std::process::Command::new("getmac")
        .args(["/FO", "CSV", "/NH"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    else {
        return String::new();
    };
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        let first = line
            .split(',')
            .next()
            .unwrap_or("")
            .trim()
            .trim_matches('"');
        if first.len() == 17 && first.contains('-') && !first.starts_with("00-00-00") {
            return first.replace('-', ":");
        }
    }
    String::new()
}

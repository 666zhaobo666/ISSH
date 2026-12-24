//! Smart TCP dialer with Android multi-network LAN routing support.
//!
//! On Android devices (especially tablets with VPN/proxy tunnels, cellular + Wi-Fi,
//! or Wi-Fi without validated internet), raw POSIX sockets inherit the process default
//! `fwmark` and can route RFC1918 LAN traffic (`192.168.x.x`, `10.x.x.x`, `172.16-31.x.x`)
//! into `tun0` or `rmnet0` instead of `wlan0`/`eth0`.
//!
//! By receiving the active Wi-Fi/Ethernet `Network.networkHandle` list from `MainActivity.kt`
//! and calling Android NDK's `android_setsocknetwork(handle, fd)` before `connect()`,
//! LAN connections bind directly to the physical Wi-Fi/Ethernet interface while still
//! falling back to the default system/VPN route if the target lives inside a VPN subnet.

use serde::Serialize;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket};
use std::sync::{OnceLock, RwLock};
use std::time::Duration;
use tokio::net::{lookup_host, TcpSocket, TcpStream};

static ANDROID_LAN_NET_HANDLES: OnceLock<RwLock<Vec<u64>>> = OnceLock::new();

fn lan_handles_lock() -> &'static RwLock<Vec<u64>> {
    ANDROID_LAN_NET_HANDLES.get_or_init(|| RwLock::new(Vec::new()))
}

#[tauri::command]
pub fn set_android_lan_network_handles(handles: Vec<String>) {
    let mut cleaned: Vec<u64> = handles
        .into_iter()
        .filter_map(|s| s.trim().parse::<u64>().ok())
        .filter(|&h| h != 0)
        .collect();
    cleaned.dedup();
    if let Ok(mut guard) = lan_handles_lock().write() {
        *guard = cleaned;
    }
}

#[allow(dead_code)]
pub fn get_android_lan_network_handles() -> Vec<u64> {
    lan_handles_lock()
        .read()
        .map(|g| g.clone())
        .unwrap_or_default()
}

pub fn sanitize_host(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_whitespace() && !c.is_control() && !matches!(*c, '\u{200B}' | '\u{FEFF}'))
        .collect();
    if cleaned.starts_with('[') && cleaned.ends_with(']') && cleaned.len() > 2 {
        cleaned[1..cleaned.len() - 1].to_string()
    } else {
        cleaned
    }
}

pub fn format_host_port(host: &str, port: u16) -> String {
    let clean = sanitize_host(host);
    if clean.contains(':') {
        format!("[{clean}]:{port}")
    } else {
        format!("{clean}:{port}")
    }
}

pub fn is_private_lan_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 10
        || (o[0] == 172 && (16..=31).contains(&o[1]))
        || (o[0] == 192 && o[1] == 168)
        || (o[0] == 169 && o[1] == 254)
}

pub fn is_private_lan_v6(ip: Ipv6Addr) -> bool {
    let seg0 = ip.segments()[0];
    // ULA (fc00::/7) or link-local (fe80::/10)
    (seg0 & 0xfe00) == 0xfc00 || (seg0 & 0xffc0) == 0xfe80
}

#[allow(dead_code)]
pub fn is_private_lan_host(raw_host: &str) -> bool {
    let clean = sanitize_host(raw_host);
    if let Some(ip_part) = clean.split('%').next() {
        if let Ok(IpAddr::V6(v6)) = ip_part.parse::<IpAddr>() {
            return is_private_lan_v6(v6);
        }
    }
    match clean.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => is_private_lan_v4(v4),
        Ok(IpAddr::V6(v6)) => is_private_lan_v6(v6),
        _ => false,
    }
}

/// Zero-packet kernel routing table lookup: tells us which local interface IP the OS chose.
pub fn probe_outbound_route(target: SocketAddr) -> String {
    let bind_addr = if target.is_ipv4() {
        "0.0.0.0:0"
    } else {
        "[::]:0"
    };
    match UdpSocket::bind(bind_addr).and_then(|u| {
        u.connect(target)?;
        u.local_addr()
    }) {
        Ok(local) => {
            let mut note = format!("本机出站: {}", local.ip());
            if let (IpAddr::V4(t4), IpAddr::V4(l4)) = (target.ip(), local.ip()) {
                if is_private_lan_v4(t4) {
                    let to = t4.octets();
                    let lo = l4.octets();
                    let same_lan = to[0] == lo[0] && to[1] == lo[1];
                    if !same_lan {
                        note.push_str(" (网段不一致，疑似被代理/虚拟网卡或蜂窝路由接管)");
                    }
                }
            }
            note
        }
        Err(e) => format!("本机路由查询失败: {e}"),
    }
}

#[cfg(target_os = "android")]
mod android_net {
    use std::os::fd::AsRawFd;
    use tokio::net::TcpSocket;

    #[link(name = "android")]
    extern "C" {
        fn android_setsocknetwork(network: u64, fd: std::os::raw::c_int) -> std::os::raw::c_int;
        fn android_setprocnetwork(network: u64) -> std::os::raw::c_int;
    }

    pub fn bind_socket_to_network(sock: &TcpSocket, net_handle: u64) -> Result<(), i32> {
        let rc = unsafe { android_setsocknetwork(net_handle, sock.as_raw_fd()) };
        if rc == 0 {
            Ok(())
        } else {
            Err(rc)
        }
    }

    pub fn set_process_network(net_handle: u64) -> Result<(), i32> {
        let rc = unsafe { android_setprocnetwork(net_handle) };
        if rc == 0 {
            Ok(())
        } else {
            Err(rc)
        }
    }
}

#[cfg(target_os = "android")]
#[allow(dead_code)]
pub fn set_android_process_network(net_handle: u64) -> Result<(), i32> {
    android_net::set_process_network(net_handle)
}

#[cfg(not(target_os = "android"))]
#[allow(dead_code)]
pub fn set_android_process_network(_net_handle: u64) -> Result<(), i32> {
    Ok(())
}

pub async fn connect_tcp_smart(
    raw_host: &str,
    port: u16,
    timeout_secs: u64,
) -> Result<(TcpStream, String), String> {
    let clean_host = sanitize_host(raw_host);
    if clean_host.is_empty() {
        return Err("主机地址为空".to_string());
    }
    let addr_display = format_host_port(&clean_host, port);

    // Parse IP literals (including scoped IPv6 like fe80::1%12) directly so we never invoke Android/OS getaddrinfo() DNS for LAN IPs.
    let mut addrs: Vec<SocketAddr> = if let Ok(ip) = clean_host.parse::<IpAddr>() {
        vec![SocketAddr::new(ip, port)]
    } else if clean_host.contains(':') && clean_host.contains('%') {
        if let Ok(sa) = format!("[{clean_host}]:{port}").parse::<SocketAddr>() {
            vec![sa]
        } else {
            let resolved = tokio::time::timeout(
                Duration::from_secs(6),
                lookup_host((clean_host.as_str(), port)),
            )
            .await
            .map_err(|_| format!("DNS 解析 {clean_host} 超时"))?
            .map_err(|e| format!("DNS 解析 {clean_host} 失败: {e}"))?;
            let v: Vec<SocketAddr> = resolved.collect();
            if v.is_empty() {
                return Err(format!("无法解析主机地址 {clean_host}"));
            }
            v
        }
    } else {
        let resolved = tokio::time::timeout(
            Duration::from_secs(6),
            lookup_host((clean_host.as_str(), port)),
        )
        .await
        .map_err(|_| format!("DNS 解析 {clean_host} 超时"))?
        .map_err(|e| format!("DNS 解析 {clean_host} 失败: {e}"))?;
        let mut v: Vec<SocketAddr> = resolved.collect();
        // Prefer IPv4 first to avoid dual-stack stalls when IPv6 is unreachable.
        v.sort_by_key(|a| if a.is_ipv4() { 0u8 } else { 1u8 });
        if v.is_empty() {
            return Err(format!("无法解析主机地址 {clean_host}"));
        }
        v
    };
    addrs.dedup();

    let primary = addrs[0];
    let per_try = Duration::from_secs(timeout_secs);
    let mut last_err: Option<String> = None;

    // On Android, for RFC1918 private LAN IPv4 or ULA/link-local IPv6 addresses, try binding directly to
    // physical Wi-Fi / Ethernet networks first (bypasses VPN tun0 / cellular routing).
    #[cfg(target_os = "android")]
    {
        let lan_handles = get_android_lan_network_handles();
        if !lan_handles.is_empty() {
            let lan_try = Duration::from_secs(timeout_secs.min(4));
            for &target in &addrs {
                let is_lan = match target.ip() {
                    IpAddr::V4(v4) => is_private_lan_v4(v4),
                    IpAddr::V6(v6) => is_private_lan_v6(v6),
                };
                if !is_lan {
                    continue;
                }
                for &handle in &lan_handles {
                    let sock_res = if target.is_ipv4() {
                        TcpSocket::new_v4()
                    } else {
                        TcpSocket::new_v6()
                    };
                    if let Ok(sock) = sock_res {
                        let _ = sock.set_keepalive(true);
                        if android_net::bind_socket_to_network(&sock, handle).is_ok() {
                            if let Ok(Ok(stream)) =
                                tokio::time::timeout(lan_try, sock.connect(target)).await
                            {
                                let _ = stream.set_nodelay(true);
                                return Ok((stream, clean_host));
                            }
                        }
                    }
                }
            }
        }
    }

    for target in addrs {
        let sock = if target.is_ipv4() {
            TcpSocket::new_v4()
        } else {
            TcpSocket::new_v6()
        }
        .map_err(|e| format!("创建 TCP Socket 失败: {e}"))?;
        let _ = sock.set_keepalive(true);

        match tokio::time::timeout(per_try, sock.connect(target)).await {
            Ok(Ok(stream)) => {
                let _ = stream.set_nodelay(true);
                return Ok((stream, clean_host));
            }
            Ok(Err(e)) => {
                let route_info = probe_outbound_route(target);
                #[cfg(target_os = "android")]
                let extra = format!(", Wi-Fi/LAN网卡数: {}", get_android_lan_network_handles().len());
                #[cfg(not(target_os = "android"))]
                let extra = "";
                last_err = Some(format!("TCP 连接 {target} 失败: {e} ({route_info}{extra})"));
            }
            Err(_) => {
                let route_info = probe_outbound_route(target);
                #[cfg(target_os = "android")]
                let extra = format!(", Wi-Fi/LAN网卡数: {}", get_android_lan_network_handles().len());
                #[cfg(not(target_os = "android"))]
                let extra = "";
                last_err = Some(format!(
                    "连接 {target} 超时 ({timeout_secs}s, {route_info}{extra})"
                ));
            }
        }
    }

    let route_info = probe_outbound_route(primary);
    Err(last_err.unwrap_or_else(|| format!("连接 {addr_display} 超时 ({route_info})")))
}

pub fn parse_host_port(raw: &str, fallback_port: u16) -> (String, u16) {
    let trimmed = sanitize_host(raw);
    if trimmed.is_empty() {
        return (String::new(), fallback_port);
    }
    if trimmed.starts_with('[') {
        if let Some(close_idx) = trimmed.find(']') {
            let h = trimmed[1..close_idx].trim().to_string();
            let rest = trimmed[close_idx + 1..].trim();
            if let Some(p_str) = rest.strip_prefix(':') {
                if let Ok(p) = p_str.parse::<u16>() {
                    if p > 0 {
                        return (h, p);
                    }
                }
            }
            return (h, fallback_port);
        }
    }
    if let (Some(first), Some(last)) = (trimmed.find(':'), trimmed.rfind(':')) {
        if first > 0 && first == last {
            let h = trimmed[..last].trim();
            let p_str = trimmed[last + 1..].trim();
            if !h.is_empty() {
                if let Ok(p) = p_str.parse::<u16>() {
                    if p > 0 {
                        return (h.to_string(), p);
                    }
                }
            }
        }
    }
    (trimmed, fallback_port)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedEndpoint {
    pub host: String,
    pub port: u16,
}

/// Fast Happy-Eyeballs endpoint selector for hosts with a backup address.
/// Prefers private LAN IPv4 with a 350ms head start, then races the backup in parallel.
#[tauri::command]
pub async fn resolve_best_endpoint(
    primary_host: String,
    primary_port: u16,
    backup_host: Option<String>,
    backup_port: Option<u16>,
) -> Result<ResolvedEndpoint, String> {
    let (p_host, p_port) = parse_host_port(&primary_host, primary_port);
    let primary = ResolvedEndpoint {
        host: p_host.clone(),
        port: p_port,
    };
    let Some(raw_backup) = backup_host.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(primary);
    };
    let (b_host, b_port) = parse_host_port(raw_backup, backup_port.unwrap_or(p_port));
    if b_host.is_empty() || (b_host.eq_ignore_ascii_case(&p_host) && b_port == p_port) {
        return Ok(primary);
    }
    let backup = ResolvedEndpoint {
        host: b_host,
        port: b_port,
    };

    // Prefer private LAN IP first so home LAN wins in ~2-10ms; otherwise keep primary first.
    let p_lan = is_private_lan_host(&primary.host);
    let b_lan = is_private_lan_host(&backup.host);
    let (first, second) = if !p_lan && b_lan {
        (backup, primary.clone())
    } else {
        (primary.clone(), backup)
    };

    let f_host = first.host.clone();
    let f_port = first.port;
    let mut first_handle = tokio::spawn(async move {
        connect_tcp_smart(&f_host, f_port, 3).await.is_ok()
    });

    // Give first candidate a 350ms head start (LAN connects in <10ms; if unreachable fails immediately)
    let first_early = tokio::select! {
        res = &mut first_handle => Some(res.unwrap_or(false)),
        _ = tokio::time::sleep(Duration::from_millis(350)) => None,
    };

    if first_early == Some(true) {
        return Ok(first);
    }

    let s_host = second.host.clone();
    let s_port = second.port;
    let mut second_handle = tokio::spawn(async move {
        connect_tcp_smart(&s_host, s_port, 4).await.is_ok()
    });

    if first_early == Some(false) {
        if second_handle.await.unwrap_or(false) {
            return Ok(second);
        }
        return Ok(primary);
    }

    // Both in flight: first one to connect wins!
    tokio::select! {
        res = &mut first_handle => {
            if res.unwrap_or(false) {
                second_handle.abort();
                return Ok(first);
            }
            if second_handle.await.unwrap_or(false) {
                return Ok(second);
            }
        }
        res = &mut second_handle => {
            if res.unwrap_or(false) {
                first_handle.abort();
                return Ok(second);
            }
            if first_handle.await.unwrap_or(false) {
                return Ok(first);
            }
        }
    }

    Ok(primary)
}

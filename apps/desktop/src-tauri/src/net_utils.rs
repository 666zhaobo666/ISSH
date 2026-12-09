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

use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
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
    raw.trim()
        .chars()
        .filter(|c| !c.is_whitespace() && !c.is_control() && !matches!(*c, '\u{200B}' | '\u{FEFF}'))
        .collect()
}

pub fn is_private_lan_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 10
        || (o[0] == 172 && (16..=31).contains(&o[1]))
        || (o[0] == 192 && o[1] == 168)
        || (o[0] == 169 && o[1] == 254)
}

#[allow(dead_code)]
pub fn is_private_lan_host(raw_host: &str) -> bool {
    let clean = sanitize_host(raw_host);
    match clean.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => is_private_lan_v4(v4),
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
    let addr_display = format!("{clean_host}:{port}");

    // Parse IP literals directly so we never invoke Android/OS getaddrinfo() DNS for LAN IPs.
    let mut addrs: Vec<SocketAddr> = if let Ok(ip) = clean_host.parse::<IpAddr>() {
        vec![SocketAddr::new(ip, port)]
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

    // On Android, for RFC1918 private LAN IPv4 addresses, try binding directly to
    // physical Wi-Fi / Ethernet networks first (bypasses VPN tun0 / cellular routing).
    #[cfg(target_os = "android")]
    {
        let lan_handles = get_android_lan_network_handles();
        if !lan_handles.is_empty() {
            let lan_try = Duration::from_secs(timeout_secs.min(4));
            for &target in &addrs {
                if let IpAddr::V4(v4) = target.ip() {
                    if !is_private_lan_v4(v4) {
                        continue;
                    }
                    for &handle in &lan_handles {
                        if let Ok(sock) = TcpSocket::new_v4() {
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
    }

    for target in addrs {
        let sock = if target.is_ipv4() {
            TcpSocket::new_v4()
        } else {
            TcpSocket::new_v6()
        }
        .map_err(|e| format!("创建 TCP Socket 失败: {e}"))?;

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

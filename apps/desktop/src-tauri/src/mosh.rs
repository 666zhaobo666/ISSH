//! Pure-Rust Mosh (Mobile Shell) handshake, RFC 7253 AES-128-OCB3 cipher,
//! SSP (State Synchronization Protocol) fragmentation/protobuf codec, and UDP client.
//!
//! Works identically across Windows, macOS, Linux, and Android with zero external
//! binary dependencies.

use crate::ssh::{PtyCmd, PtyDataPayload, StatusPayload};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use flate2::{read::ZlibDecoder, write::ZlibEncoder, Compression};
use russh::client::Handle;
use russh::ChannelMsg;
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::SocketAddr;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::net::UdpSocket;
use tokio::sync::mpsc;

pub const MOSH_NO_CONNECT_LOG: &str =
    "Mosh SSH startup failed: no MOSH CONNECT from mosh-server (UDP client not started)";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoshStatusPayload {
    pub session_id: String,
    pub active: bool,
    pub fallback_reason: Option<String>,
    pub log_message: Option<String>,
}

#[derive(Debug, Clone)]
pub struct MoshConnectParams {
    pub udp_port: u16,
    pub key: [u8; 16],
}

fn shell_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Sanitize optional `mosh-server -p` port range (digits and optional `:digits`).
fn sanitize_port_range(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed
        .chars()
        .all(|c| c.is_ascii_digit() || c == ':')
    {
        Some(trimmed.to_string())
    } else {
        None
    }
}

/// Parse `MOSH CONNECT <port> <22-char-base64-key>` from remote output,
/// ignoring any MOTD banners or shell startup noise.
pub fn parse_mosh_connect_output(output: &str) -> Option<MoshConnectParams> {
    for raw_line in output.lines() {
        let line = raw_line.trim();
        let Some(rest) = line.strip_prefix("MOSH CONNECT ") else {
            continue;
        };
        let mut parts = rest.split_whitespace();
        let port_str = parts.next()?;
        let key_str = parts.next()?;
        let udp_port: u16 = port_str.parse().ok()?;
        let padded = match key_str.len() % 4 {
            0 => key_str.to_string(),
            2 => format!("{key_str}=="),
            3 => format!("{key_str}="),
            _ => continue,
        };
        let decoded = B64.decode(padded.as_bytes()).ok()?;
        if decoded.len() != 16 {
            continue;
        }
        let mut key = [0u8; 16];
        key.copy_from_slice(&decoded);
        return Some(MoshConnectParams { udp_port, key });
    }
    None
}

/// Run `mosh-server new` over an already-authenticated `russh` handle.
/// Returns `Ok(MoshConnectParams)` when `MOSH CONNECT` is received, or `Err(raw_output)` otherwise.
pub async fn mosh_ssh_handshake<H: russh::client::Handler>(
    handle: &Handle<H>,
    port_range: Option<&str>,
    server_path: Option<&str>,
) -> Result<MoshConnectParams, String> {
    let bin = server_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(shell_single_quote)
        .unwrap_or_else(|| "mosh-server".to_string());

    let port_flag = match sanitize_port_range(port_range) {
        Some(r) => format!(" -p {}", shell_single_quote(&r)),
        None => String::new(),
    };

    // Enrich PATH so non-login shells still find mosh-server installed in /usr/local/bin, Homebrew, or ~/.local/bin.
    let cmd = format!(
        "PATH=\"/usr/local/bin:/opt/homebrew/bin:$HOME/.local/bin:$PATH\" {bin} new -s -c 256 -l LANG=en_US.UTF-8{port_flag} 2>&1"
    );

    let mut channel = handle
        .channel_open_session()
        .await
        .map_err(|e| format!("open mosh handshake channel failed: {e}"))?;

    channel
        .exec(true, cmd)
        .await
        .map_err(|e| format!("exec mosh-server failed: {e}"))?;

    let mut combined = Vec::<u8>::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);

    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, channel.wait()).await {
            Ok(Some(ChannelMsg::Data { data })) => {
                combined.extend_from_slice(&data);
                if combined.len() > 64 * 1024 {
                    break;
                }
            }
            Ok(Some(ChannelMsg::ExtendedData { data, .. })) => {
                combined.extend_from_slice(&data);
                if combined.len() > 64 * 1024 {
                    break;
                }
            }
            Ok(Some(ChannelMsg::Eof)) | Ok(Some(ChannelMsg::Close)) | Ok(None) => break,
            Ok(Some(_)) => {}
            Err(_) => break,
        }
    }

    let _ = channel.close().await;
    let output = String::from_utf8_lossy(&combined).to_string();
    parse_mosh_connect_output(&output).ok_or(output)
}

// ============================================================================
// Pure-Rust AES-128 + RFC 7253 OCB3 (96-bit nonce, 128-bit tag, empty AAD)
// ============================================================================

const SBOX: [u8; 256] = [
    0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
    0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
    0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
    0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
    0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
    0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
    0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
    0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
    0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
    0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
    0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
    0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
    0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
    0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
    0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
    0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
];

const INV_SBOX: [u8; 256] = [
    0x52, 0x09, 0x6a, 0xd5, 0x30, 0x36, 0xa5, 0x38, 0xbf, 0x40, 0xa3, 0x9e, 0x81, 0xf3, 0xd7, 0xfb,
    0x7c, 0xe3, 0x39, 0x82, 0x9b, 0x2f, 0xff, 0x87, 0x34, 0x8e, 0x43, 0x44, 0xc4, 0xde, 0xe9, 0xcb,
    0x54, 0x7b, 0x94, 0x32, 0xa6, 0xc2, 0x23, 0x3d, 0xee, 0x4c, 0x95, 0x0b, 0x42, 0xfa, 0xc3, 0x4e,
    0x08, 0x2e, 0xa1, 0x66, 0x28, 0xd9, 0x24, 0xb2, 0x76, 0x5b, 0xa2, 0x49, 0x6d, 0x8b, 0xd1, 0x25,
    0x72, 0xf8, 0xf6, 0x64, 0x86, 0x68, 0x98, 0x16, 0xd4, 0xa4, 0x5c, 0xcc, 0x5d, 0x65, 0xb6, 0x92,
    0x6c, 0x70, 0x48, 0x50, 0xfd, 0xed, 0xb9, 0xda, 0x5e, 0x15, 0x46, 0x57, 0xa7, 0x8d, 0x9d, 0x84,
    0x90, 0xd8, 0xab, 0x00, 0x8c, 0xbc, 0xd3, 0x0a, 0xf7, 0xe4, 0x58, 0x05, 0xb8, 0xb3, 0x45, 0x06,
    0xd0, 0x2c, 0x1e, 0x8f, 0xca, 0x3f, 0x0f, 0x02, 0xc1, 0xaf, 0xbd, 0x03, 0x01, 0x13, 0x8a, 0x6b,
    0x3a, 0x91, 0x11, 0x41, 0x4f, 0x67, 0xdc, 0xea, 0x97, 0xf2, 0xcf, 0xce, 0xf0, 0xb4, 0xe6, 0x73,
    0x96, 0xac, 0x74, 0x22, 0xe7, 0xad, 0x35, 0x85, 0xe2, 0xf9, 0x37, 0xe8, 0x1c, 0x75, 0xdf, 0x6e,
    0x47, 0xf1, 0x1a, 0x71, 0x1d, 0x29, 0xc5, 0x89, 0x6f, 0xb7, 0x62, 0x0e, 0xaa, 0x18, 0xbe, 0x1b,
    0xfc, 0x56, 0x3e, 0x4b, 0xc6, 0xd2, 0x79, 0x20, 0x9a, 0xdb, 0xc0, 0xfe, 0x78, 0xcd, 0x5a, 0xf4,
    0x1f, 0xdd, 0xa8, 0x33, 0x88, 0x07, 0xc7, 0x31, 0xb1, 0x12, 0x10, 0x59, 0x27, 0x80, 0xec, 0x5f,
    0x60, 0x51, 0x7f, 0xa9, 0x19, 0xb5, 0x4a, 0x0d, 0x2d, 0xe5, 0x7a, 0x9f, 0x93, 0xc9, 0x9c, 0xef,
    0xa0, 0xe0, 0x3b, 0x4d, 0xae, 0x2a, 0xf5, 0xb0, 0xc8, 0xeb, 0xbb, 0x3c, 0x83, 0x53, 0x99, 0x61,
    0x17, 0x2b, 0x04, 0x7e, 0xba, 0x77, 0xd6, 0x26, 0xe1, 0x69, 0x14, 0x63, 0x55, 0x21, 0x0c, 0x7d,
];

const RCON: [u8; 10] = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

#[inline]
fn xtime(a: u8) -> u8 {
    (a << 1) ^ (((a >> 7) & 1) * 0x1b)
}

#[inline]
fn gmul(mut a: u8, mut b: u8) -> u8 {
    let mut p = 0u8;
    for _ in 0..8 {
        if (b & 1) != 0 {
            p ^= a;
        }
        let hi = a & 0x80;
        a <<= 1;
        if hi != 0 {
            a ^= 0x1b;
        }
        b >>= 1;
    }
    p
}

struct Aes128 {
    rk: [[u8; 16]; 11],
}

impl Aes128 {
    fn new(key: &[u8; 16]) -> Self {
        let mut rk = [[0u8; 16]; 11];
        rk[0] = *key;
        for r in 1..=10 {
            let prev = rk[r - 1];
            let mut next = [0u8; 16];
            next[0] = prev[0] ^ SBOX[prev[13] as usize] ^ RCON[r - 1];
            next[1] = prev[1] ^ SBOX[prev[14] as usize];
            next[2] = prev[2] ^ SBOX[prev[15] as usize];
            next[3] = prev[3] ^ SBOX[prev[12] as usize];
            for i in 4..16 {
                next[i] = prev[i] ^ next[i - 4];
            }
            rk[r] = next;
        }
        Self { rk }
    }

    fn encrypt_block(&self, input: &[u8; 16]) -> [u8; 16] {
        let mut s = *input;
        for i in 0..16 {
            s[i] ^= self.rk[0][i];
        }
        for r in 1..=10 {
            for b in &mut s {
                *b = SBOX[*b as usize];
            }
            // ShiftRows
            let t = s;
            s[1] = t[5];
            s[5] = t[9];
            s[9] = t[13];
            s[13] = t[1];
            s[2] = t[10];
            s[6] = t[14];
            s[10] = t[2];
            s[14] = t[6];
            s[3] = t[15];
            s[7] = t[3];
            s[11] = t[7];
            s[15] = t[11];

            if r < 10 {
                // MixColumns
                for c in 0..4 {
                    let i = c * 4;
                    let (a0, a1, a2, a3) = (s[i], s[i + 1], s[i + 2], s[i + 3]);
                    let xor = a0 ^ a1 ^ a2 ^ a3;
                    s[i] ^= xor ^ xtime(a0 ^ a1);
                    s[i + 1] ^= xor ^ xtime(a1 ^ a2);
                    s[i + 2] ^= xor ^ xtime(a2 ^ a3);
                    s[i + 3] ^= xor ^ xtime(a3 ^ a0);
                }
            }
            for i in 0..16 {
                s[i] ^= self.rk[r][i];
            }
        }
        s
    }

    fn decrypt_block(&self, input: &[u8; 16]) -> [u8; 16] {
        let mut s = *input;
        for i in 0..16 {
            s[i] ^= self.rk[10][i];
        }
        for r in (0..10).rev() {
            // InvShiftRows
            let t = s;
            s[1] = t[13];
            s[5] = t[1];
            s[9] = t[5];
            s[13] = t[9];
            s[2] = t[10];
            s[6] = t[14];
            s[10] = t[2];
            s[14] = t[6];
            s[3] = t[7];
            s[7] = t[11];
            s[11] = t[15];
            s[15] = t[3];

            for b in &mut s {
                *b = INV_SBOX[*b as usize];
            }
            for i in 0..16 {
                s[i] ^= self.rk[r][i];
            }
            if r > 0 {
                // InvMixColumns
                for c in 0..4 {
                    let i = c * 4;
                    let (a0, a1, a2, a3) = (s[i], s[i + 1], s[i + 2], s[i + 3]);
                    s[i] = gmul(a0, 14) ^ gmul(a1, 11) ^ gmul(a2, 13) ^ gmul(a3, 9);
                    s[i + 1] = gmul(a0, 9) ^ gmul(a1, 14) ^ gmul(a2, 11) ^ gmul(a3, 13);
                    s[i + 2] = gmul(a0, 13) ^ gmul(a1, 9) ^ gmul(a2, 14) ^ gmul(a3, 11);
                    s[i + 3] = gmul(a0, 11) ^ gmul(a1, 13) ^ gmul(a2, 9) ^ gmul(a3, 14);
                }
            }
        }
        s
    }
}

#[inline]
fn xor16(a: &[u8; 16], b: &[u8; 16]) -> [u8; 16] {
    let mut out = [0u8; 16];
    for i in 0..16 {
        out[i] = a[i] ^ b[i];
    }
    out
}

#[inline]
fn double16(s: &[u8; 16]) -> [u8; 16] {
    let mut out = [0u8; 16];
    let carry = (s[0] & 0x80) != 0;
    for i in 0..15 {
        out[i] = (s[i] << 1) | (s[i + 1] >> 7);
    }
    out[15] = (s[15] << 1) ^ if carry { 0x87 } else { 0 };
    out
}

struct Ocb3Cipher {
    aes: Aes128,
    l_star: [u8; 16],
    l_dollar: [u8; 16],
    l_table: [[u8; 16]; 32],
}

impl Ocb3Cipher {
    fn new(key: &[u8; 16]) -> Self {
        let aes = Aes128::new(key);
        let l_star = aes.encrypt_block(&[0u8; 16]);
        let l_dollar = double16(&l_star);
        let mut l_table = [[0u8; 16]; 32];
        l_table[0] = double16(&l_dollar);
        for i in 1..32 {
            l_table[i] = double16(&l_table[i - 1]);
        }
        Self {
            aes,
            l_star,
            l_dollar,
            l_table,
        }
    }

    fn init_offset(&self, nonce: &[u8; 12]) -> [u8; 16] {
        // TAGLEN = 128 => TAGLEN mod 128 = 0; bitlen(N) = 96 => 0x00, 0x00, 0x00, 0x01 || N[0..12]
        let mut n = [0u8; 16];
        n[3] = 0x01;
        n[4..16].copy_from_slice(nonce);
        let bottom = (n[15] & 0x3f) as usize;
        n[15] &= 0xc0;
        let ktop = self.aes.encrypt_block(&n);
        let mut stretch = [0u8; 24];
        stretch[0..16].copy_from_slice(&ktop);
        for i in 0..8 {
            stretch[16 + i] = ktop[i] ^ ktop[i + 1];
        }
        let byte_shift = bottom / 8;
        let bit_shift = bottom % 8;
        let mut offset = [0u8; 16];
        if bit_shift == 0 {
            offset.copy_from_slice(&stretch[byte_shift..byte_shift + 16]);
        } else {
            for i in 0..16 {
                offset[i] = (stretch[byte_shift + i] << bit_shift)
                    | (stretch[byte_shift + i + 1] >> (8 - bit_shift));
            }
        }
        offset
    }

    fn encrypt(&self, nonce: &[u8; 12], plaintext: &[u8]) -> Vec<u8> {
        let mut offset = self.init_offset(nonce);
        let mut checksum = [0u8; 16];
        let mut out = Vec::with_capacity(plaintext.len() + 16);

        let full_blocks = plaintext.len() / 16;
        for i in 1..=full_blocks {
            let ntz = (i.trailing_zeros() as usize).min(31);
            offset = xor16(&offset, &self.l_table[ntz]);
            let mut blk = [0u8; 16];
            blk.copy_from_slice(&plaintext[(i - 1) * 16..i * 16]);
            let c = xor16(&offset, &self.aes.encrypt_block(&xor16(&blk, &offset)));
            out.extend_from_slice(&c);
            checksum = xor16(&checksum, &blk);
        }

        let rem = &plaintext[full_blocks * 16..];
        if !rem.is_empty() {
            offset = xor16(&offset, &self.l_star);
            let pad = self.aes.encrypt_block(&offset);
            for (j, &b) in rem.iter().enumerate() {
                out.push(b ^ pad[j]);
            }
            let mut padded = [0u8; 16];
            padded[..rem.len()].copy_from_slice(rem);
            padded[rem.len()] = 0x80;
            checksum = xor16(&checksum, &padded);
        }

        // Empty AAD => HASH(K, A) = 0
        let tag = self
            .aes
            .encrypt_block(&xor16(&xor16(&checksum, &offset), &self.l_dollar));
        out.extend_from_slice(&tag);
        out
    }

    fn decrypt(&self, nonce: &[u8; 12], ct_and_tag: &[u8]) -> Option<Vec<u8>> {
        if ct_and_tag.len() < 16 {
            return None;
        }
        let ct = &ct_and_tag[..ct_and_tag.len() - 16];
        let provided_tag = &ct_and_tag[ct_and_tag.len() - 16..];

        let mut offset = self.init_offset(nonce);
        let mut checksum = [0u8; 16];
        let mut out = Vec::with_capacity(ct.len());

        let full_blocks = ct.len() / 16;
        for i in 1..=full_blocks {
            let ntz = (i.trailing_zeros() as usize).min(31);
            offset = xor16(&offset, &self.l_table[ntz]);
            let mut blk = [0u8; 16];
            blk.copy_from_slice(&ct[(i - 1) * 16..i * 16]);
            let p = xor16(&offset, &self.aes.decrypt_block(&xor16(&blk, &offset)));
            out.extend_from_slice(&p);
            checksum = xor16(&checksum, &p);
        }

        let rem = &ct[full_blocks * 16..];
        if !rem.is_empty() {
            offset = xor16(&offset, &self.l_star);
            let pad = self.aes.encrypt_block(&offset);
            let mut padded = [0u8; 16];
            for (j, &b) in rem.iter().enumerate() {
                let pb = b ^ pad[j];
                out.push(pb);
                padded[j] = pb;
            }
            padded[rem.len()] = 0x80;
            checksum = xor16(&checksum, &padded);
        }

        let expected_tag = self
            .aes
            .encrypt_block(&xor16(&xor16(&checksum, &offset), &self.l_dollar));

        // Constant-time tag comparison
        let mut diff = 0u8;
        for i in 0..16 {
            diff |= expected_tag[i] ^ provided_tag[i];
        }
        if diff == 0 {
            Some(out)
        } else {
            None
        }
    }
}

// ============================================================================
// Minimal Mosh Protobuf Wire Codec (protocol_version = 2)
// ============================================================================

fn write_varint(out: &mut Vec<u8>, mut v: u64) {
    while v >= 0x80 {
        out.push(((v as u8) & 0x7f) | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}

fn read_varint(buf: &[u8], pos: &mut usize) -> Option<u64> {
    let mut result = 0u64;
    let mut shift = 0u32;
    while *pos < buf.len() && shift < 64 {
        let b = buf[*pos];
        *pos += 1;
        result |= ((b & 0x7f) as u64) << shift;
        if (b & 0x80) == 0 {
            return Some(result);
        }
        shift += 7;
    }
    None
}

fn skip_field(buf: &[u8], pos: &mut usize, wire_type: u64) -> Option<()> {
    match wire_type {
        0 => {
            read_varint(buf, pos)?;
            Some(())
        }
        1 => {
            if *pos + 8 > buf.len() {
                return None;
            }
            *pos += 8;
            Some(())
        }
        2 => {
            let len = read_varint(buf, pos)? as usize;
            if *pos + len > buf.len() {
                return None;
            }
            *pos += len;
            Some(())
        }
        5 => {
            if *pos + 4 > buf.len() {
                return None;
            }
            *pos += 4;
            Some(())
        }
        _ => None,
    }
}

fn write_varint_field(out: &mut Vec<u8>, field_num: u32, v: u64) {
    write_varint(out, ((field_num as u64) << 3) | 0);
    write_varint(out, v);
}

fn write_bytes_field(out: &mut Vec<u8>, field_num: u32, data: &[u8]) {
    write_varint(out, ((field_num as u64) << 3) | 2);
    write_varint(out, data.len() as u64);
    out.extend_from_slice(data);
}

#[derive(Debug, Default)]
struct TransportInstruction {
    old_num: u64,
    new_num: u64,
    ack_num: u64,
    throwaway_num: u64,
    diff: Vec<u8>,
}

fn encode_transport_instruction(inst: &TransportInstruction) -> Vec<u8> {
    let mut out = Vec::with_capacity(inst.diff.len() + 32);
    write_varint_field(&mut out, 1, 2); // protocol_version = 2
    write_varint_field(&mut out, 2, inst.old_num);
    write_varint_field(&mut out, 3, inst.new_num);
    write_varint_field(&mut out, 4, inst.ack_num);
    write_varint_field(&mut out, 5, inst.throwaway_num);
    if !inst.diff.is_empty() {
        write_bytes_field(&mut out, 6, &inst.diff);
    }
    out
}

fn decode_transport_instruction(buf: &[u8]) -> Option<TransportInstruction> {
    let mut inst = TransportInstruction::default();
    let mut pos = 0usize;
    while pos < buf.len() {
        let tag = read_varint(buf, &mut pos)?;
        let field_num = (tag >> 3) as u32;
        let wire_type = tag & 0x07;
        match (field_num, wire_type) {
            (1, 0) => {
                let _proto_ver = read_varint(buf, &mut pos)?;
            }
            (2, 0) => inst.old_num = read_varint(buf, &mut pos)?,
            (3, 0) => inst.new_num = read_varint(buf, &mut pos)?,
            (4, 0) => inst.ack_num = read_varint(buf, &mut pos)?,
            (5, 0) => inst.throwaway_num = read_varint(buf, &mut pos)?,
            (6, 2) => {
                let len = read_varint(buf, &mut pos)? as usize;
                if pos + len > buf.len() {
                    return None;
                }
                inst.diff = buf[pos..pos + len].to_vec();
                pos += len;
            }
            _ => skip_field(buf, &mut pos, wire_type)?,
        }
    }
    Some(inst)
}

#[derive(Clone)]
enum UserAction {
    Keystroke(Vec<u8>),
    Resize(u32, u32),
}

/// Encode a slice of UserActions into a `ClientBuffers::UserMessage` protobuf payload.
fn encode_user_message(actions: &[UserAction]) -> Vec<u8> {
    let mut msg = Vec::new();
    for action in actions {
        let mut inner_inst = Vec::new();
        match action {
            UserAction::Keystroke(keys) => {
                let mut ks = Vec::new();
                write_bytes_field(&mut ks, 4, keys);
                write_bytes_field(&mut inner_inst, 2, &ks);
            }
            UserAction::Resize(w, h) => {
                let mut rs = Vec::new();
                write_varint_field(&mut rs, 5, *w as u64);
                write_varint_field(&mut rs, 6, *h as u64);
                write_bytes_field(&mut inner_inst, 3, &rs);
            }
        }
        write_bytes_field(&mut msg, 1, &inner_inst);
    }
    msg
}

/// Decode `HostBuffers::HostMessage` and extract all `HostBytes.hoststring` terminal output chunks.
fn decode_host_message_bytes(buf: &[u8]) -> Vec<Vec<u8>> {
    let mut chunks = Vec::new();
    let mut pos = 0usize;
    while pos < buf.len() {
        let Some(tag) = read_varint(buf, &mut pos) else {
            break;
        };
        let field_num = (tag >> 3) as u32;
        let wire_type = tag & 0x07;
        if field_num == 1 && wire_type == 2 {
            let Some(len) = read_varint(buf, &mut pos).map(|n| n as usize) else {
                break;
            };
            if pos + len > buf.len() {
                break;
            }
            let inst_slice = &buf[pos..pos + len];
            pos += len;
            // Inside HostBuffers::Instruction: extension field 2 = HostBytes
            let mut ipos = 0usize;
            while ipos < inst_slice.len() {
                let Some(itag) = read_varint(inst_slice, &mut ipos) else {
                    break;
                };
                let ifield = (itag >> 3) as u32;
                let iwire = itag & 0x07;
                if ifield == 2 && iwire == 2 {
                    let Some(hlen) = read_varint(inst_slice, &mut ipos).map(|n| n as usize) else {
                        break;
                    };
                    if ipos + hlen > inst_slice.len() {
                        break;
                    }
                    let hb = &inst_slice[ipos..ipos + hlen];
                    ipos += hlen;
                    // Inside HostBytes: field 4 = hoststring
                    let mut hpos = 0usize;
                    while hpos < hb.len() {
                        let Some(htag) = read_varint(hb, &mut hpos) else {
                            break;
                        };
                        let hfield = (htag >> 3) as u32;
                        let hwire = htag & 0x07;
                        if hfield == 4 && hwire == 2 {
                            let Some(slen) = read_varint(hb, &mut hpos).map(|n| n as usize) else {
                                break;
                            };
                            if hpos + slen > hb.len() {
                                break;
                            }
                            chunks.push(hb[hpos..hpos + slen].to_vec());
                            hpos += slen;
                        } else if skip_field(hb, &mut hpos, hwire).is_none() {
                            break;
                        }
                    }
                } else if skip_field(inst_slice, &mut ipos, iwire).is_none() {
                    break;
                }
            }
        } else if skip_field(buf, &mut pos, wire_type).is_none() {
            break;
        }
    }
    chunks
}

// ============================================================================
// Mosh SSP Fragmentation & UDP Session Task
// ============================================================================

const DIRECTION_TO_SERVER: u64 = 0;
const DIRECTION_TO_CLIENT: u64 = 1u64 << 63;
const MAX_FRAG_PAYLOAD: usize = 1150;

fn zlib_compress(data: &[u8]) -> Result<Vec<u8>, std::io::Error> {
    let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
    enc.write_all(data)?;
    enc.finish()
}

fn zlib_decompress(data: &[u8]) -> Result<Vec<u8>, std::io::Error> {
    let mut dec = ZlibDecoder::new(data);
    let mut out = Vec::new();
    dec.read_to_end(&mut out)?;
    Ok(out)
}

struct FragmentAssembler {
    instruction_id: u64,
    parts: HashMap<u16, Vec<u8>>,
    final_num: Option<u16>,
}

impl FragmentAssembler {
    fn new() -> Self {
        Self {
            instruction_id: 0,
            parts: HashMap::new(),
            final_num: None,
        }
    }

    fn push(&mut self, fragment: &[u8]) -> Option<Vec<u8>> {
        if fragment.len() < 10 {
            return None;
        }
        let inst_id = u64::from_be_bytes(fragment[0..8].try_into().ok()?);
        let meta = u16::from_be_bytes(fragment[8..10].try_into().ok()?);
        let is_final = (meta & 0x8000) != 0;
        let frag_num = meta & 0x7fff;
        let payload = &fragment[10..];

        if inst_id < self.instruction_id {
            return None;
        }
        if inst_id > self.instruction_id {
            self.instruction_id = inst_id;
            self.parts.clear();
            self.final_num = None;
        }
        self.parts.insert(frag_num, payload.to_vec());
        if is_final {
            self.final_num = Some(frag_num);
        }

        let last = self.final_num?;
        if self.parts.len() < (last as usize) + 1 {
            return None;
        }
        let mut full = Vec::new();
        for i in 0..=last {
            full.extend_from_slice(self.parts.get(&i)?);
        }
        self.parts.clear();
        self.final_num = None;
        Some(full)
    }
}

fn send_ssp_instruction(
    cipher: &Ocb3Cipher,
    seq: &mut u64,
    inst_id: &mut u64,
    started_at: Instant,
    last_remote_ts: u16,
    last_remote_ts_at: Option<Instant>,
    inst: &TransportInstruction,
) -> Vec<Vec<u8>> {
    let raw_pb = encode_transport_instruction(inst);
    let compressed = match zlib_compress(&raw_pb) {
        Ok(c) => c,
        Err(_) => return Vec::new(),
    };

    *inst_id += 1;
    let cur_inst_id = *inst_id;

    let now_ms = (started_at.elapsed().as_millis() as u64 & 0xffff) as u16;
    let ts_reply = match last_remote_ts_at {
        Some(at) => {
            let delta = (at.elapsed().as_millis().min(65535)) as u16;
            last_remote_ts.wrapping_add(delta)
        }
        None => 0xffff,
    };

    let total_frags = (compressed.len().max(1) + MAX_FRAG_PAYLOAD - 1) / MAX_FRAG_PAYLOAD;
    let mut datagrams = Vec::with_capacity(total_frags);

    for frag_idx in 0..total_frags {
        let start = frag_idx * MAX_FRAG_PAYLOAD;
        let end = ((frag_idx + 1) * MAX_FRAG_PAYLOAD).min(compressed.len());
        let is_final = frag_idx + 1 == total_frags;
        let meta: u16 = (frag_idx as u16 & 0x7fff) | if is_final { 0x8000 } else { 0 };

        let mut plain = Vec::with_capacity(4 + 10 + (end - start));
        plain.extend_from_slice(&now_ms.to_be_bytes());
        plain.extend_from_slice(&ts_reply.to_be_bytes());
        plain.extend_from_slice(&cur_inst_id.to_be_bytes());
        plain.extend_from_slice(&meta.to_be_bytes());
        plain.extend_from_slice(&compressed[start..end]);

        *seq += 1;
        let nonce_val = DIRECTION_TO_SERVER | (*seq & 0x7fff_ffff_ffff_ffff);
        let nonce_tail = nonce_val.to_be_bytes();
        let mut nonce12 = [0u8; 12];
        nonce12[4..12].copy_from_slice(&nonce_tail);

        let ct = cipher.encrypt(&nonce12, &plain);
        let mut pkt = Vec::with_capacity(8 + ct.len());
        pkt.extend_from_slice(&nonce_tail);
        pkt.extend_from_slice(&ct);
        datagrams.push(pkt);
    }
    datagrams
}

/// Spawn the pure-Rust Mosh UDP session task.
/// Resolves `ready_tx` with `Ok(())` once the first authenticated UDP datagram from
/// `mosh-server` arrives, or `Err(reason)` if the initial UDP handshake times out.
pub async fn spawn_mosh_udp_session(
    app: AppHandle,
    session_id: String,
    host: String,
    params: MoshConnectParams,
    cols: u32,
    rows: u32,
    mut pty_rx: mpsc::UnboundedReceiver<PtyCmd>,
) -> Result<(), (String, mpsc::UnboundedReceiver<PtyCmd>)> {
    let clean_host = crate::net_utils::sanitize_host(&host);
    let addr_str = if clean_host.contains(':') && !clean_host.starts_with('[') {
        format!("[{clean_host}]:{}", params.udp_port)
    } else {
        format!("{clean_host}:{}", params.udp_port)
    };

    let remote_addr: SocketAddr = match tokio::net::lookup_host(&addr_str).await {
        Ok(mut iter) => match iter.next() {
            Some(addr) => addr,
            None => return Err(("Failed to resolve Mosh UDP address".to_string(), pty_rx)),
        },
        Err(e) => return Err((format!("Mosh UDP DNS lookup failed: {e}"), pty_rx)),
    };

    let bind_addr = if remote_addr.is_ipv6() {
        "[::]:0"
    } else {
        "0.0.0.0:0"
    };

    let socket = match UdpSocket::bind(bind_addr).await {
        Ok(s) => s,
        Err(e) => return Err((format!("Failed to bind Mosh UDP socket: {e}"), pty_rx)),
    };

    let cipher = Ocb3Cipher::new(&params.key);
    let started_at = Instant::now();
    let mut seq = 0u64;
    let mut inst_id = 0u64;
    let mut last_remote_ts: u16 = 0xffff;
    let mut last_remote_ts_at: Option<Instant> = None;

    // Local user-action state history: (state_num, action)
    let mut local_states: Vec<(u64, UserAction)> = vec![(1, UserAction::Resize(cols, rows))];
    let mut local_num: u64 = 1;
    let mut remote_ack_of_local: u64 = 0;
    let mut remote_num: u64 = 0;
    let mut assembler = FragmentAssembler::new();

    // Send initial Resize instruction to trigger mosh-server's first screen state packet
    let init_inst = TransportInstruction {
        old_num: 0,
        new_num: local_num,
        ack_num: 0,
        throwaway_num: 0,
        diff: encode_user_message(&[UserAction::Resize(cols, rows)]),
    };
    for pkt in send_ssp_instruction(
        &cipher,
        &mut seq,
        &mut inst_id,
        started_at,
        last_remote_ts,
        last_remote_ts_at,
        &init_inst,
    ) {
        let _ = socket.send_to(&pkt, remote_addr).await;
    }

    // Wait up to 4 seconds for first valid encrypted UDP packet from mosh-server
    let handshake_deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    let mut recv_buf = vec![0u8; 4096];
    let mut handshake_ok = false;
    let mut resend_tick = tokio::time::interval(Duration::from_millis(500));
    resend_tick.tick().await; // consume immediate tick

    while tokio::time::Instant::now() < handshake_deadline {
        let wait_left = handshake_deadline.saturating_duration_since(tokio::time::Instant::now());
        tokio::select! {
            res = tokio::time::timeout(wait_left, socket.recv_from(&mut recv_buf)) => {
                if let Ok(Ok((n, _from))) = res {
                    if n >= 24 {
                        let nonce_tail = &recv_buf[0..8];
                        let nonce_val = u64::from_be_bytes(nonce_tail.try_into().unwrap());
                        if (nonce_val & DIRECTION_TO_CLIENT) != 0 {
                            let mut nonce12 = [0u8; 12];
                            nonce12[4..12].copy_from_slice(nonce_tail);
                            if let Some(plain) = cipher.decrypt(&nonce12, &recv_buf[8..n]) {
                                if plain.len() >= 14 {
                                    last_remote_ts = u16::from_be_bytes([plain[0], plain[1]]);
                                    last_remote_ts_at = Some(Instant::now());
                                    if let Some(comp) = assembler.push(&plain[4..]) {
                                        if let Ok(pb) = zlib_decompress(&comp) {
                                            if let Some(inst) = decode_transport_instruction(&pb) {
                                                if inst.ack_num > remote_ack_of_local {
                                                    remote_ack_of_local = inst.ack_num;
                                                    local_states.retain(|(num, _)| *num > remote_ack_of_local);
                                                }
                                                if inst.new_num > remote_num
                                                    && (inst.old_num == remote_num || inst.old_num == 0)
                                                {
                                                    if inst.old_num == 0 {
                                                        let _ = app.emit(
                                                            "ssh-pty-data",
                                                            PtyDataPayload {
                                                                session_id: session_id.clone(),
                                                                data_b64: B64.encode(b"\x1b[0m\x1b[2J\x1b[H"),
                                                            },
                                                        );
                                                    }
                                                    remote_num = inst.new_num;
                                                    for chunk in decode_host_message_bytes(&inst.diff) {
                                                        if !chunk.is_empty() {
                                                            let _ = app.emit(
                                                                "ssh-pty-data",
                                                                PtyDataPayload {
                                                                    session_id: session_id.clone(),
                                                                    data_b64: B64.encode(&chunk),
                                                                },
                                                            );
                                                        }
                                                    }
                                                }
                                                handshake_ok = true;
                                                break;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            _ = resend_tick.tick() => {
                for pkt in send_ssp_instruction(
                    &cipher,
                    &mut seq,
                    &mut inst_id,
                    started_at,
                    last_remote_ts,
                    last_remote_ts_at,
                    &init_inst,
                ) {
                    let _ = socket.send_to(&pkt, remote_addr).await;
                }
            }
        }
    }

    if !handshake_ok {
        return Err((
            "Mosh UDP handshake timed out (UDP 60000-61000 may be blocked)".to_string(),
            pty_rx,
        ));
    }

    // Send immediate ACK for initial state (never claim new_num > old_num with an empty diff)
    let init_ack_actions: Vec<UserAction> = local_states
        .iter()
        .filter(|(n, _)| *n > remote_ack_of_local)
        .map(|(_, a)| a.clone())
        .collect();
    let ack_inst = TransportInstruction {
        old_num: remote_ack_of_local,
        new_num: if init_ack_actions.is_empty() {
            remote_ack_of_local
        } else {
            local_num
        },
        ack_num: remote_num,
        throwaway_num: remote_ack_of_local,
        diff: if init_ack_actions.is_empty() {
            Vec::new()
        } else {
            encode_user_message(&init_ack_actions)
        },
    };
    for pkt in send_ssp_instruction(
        &cipher,
        &mut seq,
        &mut inst_id,
        started_at,
        last_remote_ts,
        last_remote_ts_at,
        &ack_inst,
    ) {
        let _ = socket.send_to(&pkt, remote_addr).await;
    }

    // Spawn steady-state Mosh UDP session loop
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_millis(250));
        let mut last_send_at = Instant::now();

        loop {
            tokio::select! {
                cmd = pty_rx.recv() => {
                    match cmd {
                        Some(PtyCmd::Write(bytes)) => {
                            local_num += 1;
                            local_states.push((local_num, UserAction::Keystroke(bytes)));
                            let actions: Vec<UserAction> = local_states
                                .iter()
                                .filter(|(n, _)| *n > remote_ack_of_local)
                                .map(|(_, a)| a.clone())
                                .collect();
                            let inst = TransportInstruction {
                                old_num: remote_ack_of_local,
                                new_num: local_num,
                                ack_num: remote_num,
                                throwaway_num: remote_ack_of_local,
                                diff: encode_user_message(&actions),
                            };
                            for pkt in send_ssp_instruction(
                                &cipher,
                                &mut seq,
                                &mut inst_id,
                                started_at,
                                last_remote_ts,
                                last_remote_ts_at,
                                &inst,
                            ) {
                                let _ = socket.send_to(&pkt, remote_addr).await;
                            }
                            last_send_at = Instant::now();
                        }
                        Some(PtyCmd::Resize(c, r)) => {
                            local_num += 1;
                            local_states.push((local_num, UserAction::Resize(c, r)));
                            let actions: Vec<UserAction> = local_states
                                .iter()
                                .filter(|(n, _)| *n > remote_ack_of_local)
                                .map(|(_, a)| a.clone())
                                .collect();
                            let inst = TransportInstruction {
                                old_num: remote_ack_of_local,
                                new_num: local_num,
                                ack_num: remote_num,
                                throwaway_num: remote_ack_of_local,
                                diff: encode_user_message(&actions),
                            };
                            for pkt in send_ssp_instruction(
                                &cipher,
                                &mut seq,
                                &mut inst_id,
                                started_at,
                                last_remote_ts,
                                last_remote_ts_at,
                                &inst,
                            ) {
                                let _ = socket.send_to(&pkt, remote_addr).await;
                            }
                            last_send_at = Instant::now();
                        }
                        Some(PtyCmd::Close) | None => break,
                    }
                }
                res = socket.recv_from(&mut recv_buf) => {
                    if let Ok((n, _from)) = res {
                        if n >= 24 {
                            let nonce_tail = &recv_buf[0..8];
                            let nonce_val = u64::from_be_bytes(nonce_tail.try_into().unwrap());
                            if (nonce_val & DIRECTION_TO_CLIENT) != 0 {
                                let mut nonce12 = [0u8; 12];
                                nonce12[4..12].copy_from_slice(nonce_tail);
                                if let Some(plain) = cipher.decrypt(&nonce12, &recv_buf[8..n]) {
                                    if plain.len() >= 14 {
                                        last_remote_ts = u16::from_be_bytes([plain[0], plain[1]]);
                                        last_remote_ts_at = Some(Instant::now());
                                        if let Some(comp) = assembler.push(&plain[4..]) {
                                            if let Ok(pb) = zlib_decompress(&comp) {
                                                if let Some(inst) = decode_transport_instruction(&pb) {
                                                    if inst.ack_num > remote_ack_of_local {
                                                        remote_ack_of_local = inst.ack_num;
                                                        local_states.retain(|(num, _)| *num > remote_ack_of_local);
                                                    }
                                                    let mut should_send_ack_now = false;
                                                    if inst.new_num > remote_num {
                                                        if inst.old_num == remote_num {
                                                            // Exact incremental delta from our current state
                                                            remote_num = inst.new_num;
                                                            should_send_ack_now = true;
                                                            for chunk in decode_host_message_bytes(&inst.diff) {
                                                                if !chunk.is_empty() {
                                                                    let _ = app.emit(
                                                                        "ssh-pty-data",
                                                                        PtyDataPayload {
                                                                            session_id: session_id.clone(),
                                                                            data_b64: B64.encode(&chunk),
                                                                        },
                                                                    );
                                                                }
                                                            }
                                                        } else if inst.old_num == 0 {
                                                            // Full screen redraw from empty state 0 -> clear screen first
                                                            remote_num = inst.new_num;
                                                            should_send_ack_now = true;
                                                            let _ = app.emit(
                                                                "ssh-pty-data",
                                                                PtyDataPayload {
                                                                    session_id: session_id.clone(),
                                                                    data_b64: B64.encode(b"\x1b[0m\x1b[2J\x1b[H"),
                                                                },
                                                            );
                                                            for chunk in decode_host_message_bytes(&inst.diff) {
                                                                if !chunk.is_empty() {
                                                                    let _ = app.emit(
                                                                        "ssh-pty-data",
                                                                        PtyDataPayload {
                                                                            session_id: session_id.clone(),
                                                                            data_b64: B64.encode(&chunk),
                                                                        },
                                                                    );
                                                                }
                                                            }
                                                        } else {
                                                            // Server sent a re-diff from an older base state (old_num != remote_num).
                                                            // Do NOT overlay it on xterm; immediately ACK remote_num so server
                                                            // sends a clean incremental delta from remote_num -> latest.
                                                            should_send_ack_now = true;
                                                        }
                                                    } else if !inst.diff.is_empty() {
                                                        // Duplicate/old state packet: re-ACK our current remote_num so server stops resending
                                                        should_send_ack_now = true;
                                                    }

                                                    if should_send_ack_now {
                                                        let actions: Vec<UserAction> = local_states
                                                            .iter()
                                                            .filter(|(n, _)| *n > remote_ack_of_local)
                                                            .map(|(_, a)| a.clone())
                                                            .collect();
                                                        let ack = TransportInstruction {
                                                            old_num: remote_ack_of_local,
                                                            new_num: if actions.is_empty() {
                                                                remote_ack_of_local
                                                            } else {
                                                                local_num
                                                            },
                                                            ack_num: remote_num,
                                                            throwaway_num: remote_ack_of_local,
                                                            diff: if actions.is_empty() {
                                                                Vec::new()
                                                            } else {
                                                                encode_user_message(&actions)
                                                            },
                                                        };
                                                        for pkt in send_ssp_instruction(
                                                            &cipher,
                                                            &mut seq,
                                                            &mut inst_id,
                                                            started_at,
                                                            last_remote_ts,
                                                            last_remote_ts_at,
                                                            &ack,
                                                        ) {
                                                            let _ = socket.send_to(&pkt, remote_addr).await;
                                                        }
                                                        last_send_at = Instant::now();
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                _ = tick.tick() => {
                    let has_unacked = local_num > remote_ack_of_local;
                    let keepalive_due = last_send_at.elapsed() >= Duration::from_secs(3);
                    if has_unacked || keepalive_due {
                        let actions: Vec<UserAction> = if has_unacked {
                            local_states
                                .iter()
                                .filter(|(n, _)| *n > remote_ack_of_local)
                                .map(|(_, a)| a.clone())
                                .collect()
                        } else {
                            Vec::new()
                        };
                        let inst = TransportInstruction {
                            old_num: remote_ack_of_local,
                            new_num: if actions.is_empty() {
                                remote_ack_of_local
                            } else {
                                local_num
                            },
                            ack_num: remote_num,
                            throwaway_num: remote_ack_of_local,
                            diff: if actions.is_empty() {
                                Vec::new()
                            } else {
                                encode_user_message(&actions)
                            },
                        };
                        for pkt in send_ssp_instruction(
                            &cipher,
                            &mut seq,
                            &mut inst_id,
                            started_at,
                            last_remote_ts,
                            last_remote_ts_at,
                            &inst,
                        ) {
                            let _ = socket.send_to(&pkt, remote_addr).await;
                        }
                        last_send_at = Instant::now();
                    }
                }
            }
        }

        let _ = app.emit(
            "ssh-status",
            StatusPayload {
                session_id,
                status: "disconnected".to_string(),
                error: None,
            },
        );
    });

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_mosh_connect_with_motd_noise() {
        let out = "Welcome to Ubuntu 24.04\nLast login: Mon Jan 1\nMOSH CONNECT 60001 4NeCCgvZFe2RnPgrcU1PQw\n";
        let p = parse_mosh_connect_output(out).expect("should parse MOSH CONNECT");
        assert_eq!(p.udp_port, 60001);
        assert_eq!(p.key.len(), 16);
    }

    #[test]
    fn test_parse_mosh_missing() {
        let out = "sh: 1: mosh-server: not found\n";
        assert!(parse_mosh_connect_output(out).is_none());
    }

    #[test]
    fn test_ocb3_rfc7253_vector_empty_and_roundtrip() {
        // RFC 7253 Appendix A, Vector 1 (A="", P="", K=00..0f, N=BBAA99887766554433221100)
        let key: [u8; 16] = [
            0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d,
            0x0e, 0x0f,
        ];
        let nonce: [u8; 12] = [
            0xbb, 0xaa, 0x99, 0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11, 0x00,
        ];
        let expected_tag: [u8; 16] = [
            0x78, 0x54, 0x07, 0xbf, 0xff, 0xc8, 0xad, 0x9e, 0xdc, 0xc5, 0x52, 0x0a, 0xc9, 0x11,
            0x1e, 0xe6,
        ];
        let cipher = Ocb3Cipher::new(&key);
        let ct = cipher.encrypt(&nonce, &[]);
        assert_eq!(ct, expected_tag);
        assert_eq!(cipher.decrypt(&nonce, &ct), Some(Vec::new()));

        let msg = b"hello mosh ssp packet payload over udp 1234567890!";
        let ct2 = cipher.encrypt(&nonce, msg);
        assert_eq!(cipher.decrypt(&nonce, &ct2).as_deref(), Some(&msg[..]));
    }
}

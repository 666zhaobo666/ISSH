//! Standalone headless ISSH Stream Host Agent (`issh-agent`).
//!
//! Usage:
//!   issh-agent --server https://issh.cccg.top --token <JWT> [--name MyPC] [--access-code 123456]
//!
//! Environment variables are also supported:
//!   ISSH_SERVER_URL, ISSH_TOKEN, ISSH_DEVICE_NAME, ISSH_ACCESS_CODE

fn parse_arg(args: &[String], flag: &str) -> Option<String> {
    args.windows(2)
        .find(|w| w[0] == flag)
        .map(|w| w[1].clone())
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "-h" || a == "--help") {
        println!(
            "ISSH Standalone Stream Host Agent\n\
             Usage:\n  issh-agent --server <URL> --token <JWT> [--name <NAME>] [--access-code <CODE>]\n\
             Env:\n  ISSH_SERVER_URL, ISSH_TOKEN, ISSH_DEVICE_NAME, ISSH_ACCESS_CODE"
        );
        return;
    }

    #[cfg(not(target_os = "windows"))]
    {
        eprintln!("[ISSH-Agent] 当前版本仅支持 Windows 作为串流被控端");
        std::process::exit(1);
    }

    #[cfg(target_os = "windows")]
    {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let server = parse_arg(&args, "--server")
            .or_else(|| std::env::var("ISSH_SERVER_URL").ok())
            .unwrap_or_else(|| "https://issh.cccg.top".to_string());
        let token = parse_arg(&args, "--token")
            .or_else(|| std::env::var("ISSH_TOKEN").ok())
            .unwrap_or_default();
        let name = parse_arg(&args, "--name")
            .or_else(|| std::env::var("ISSH_DEVICE_NAME").ok());
        let access_code = parse_arg(&args, "--access-code")
            .or_else(|| std::env::var("ISSH_ACCESS_CODE").ok());

        if token.trim().is_empty() {
            eprintln!("[ISSH-Agent] 缺少 --token 参数（或设置 ISSH_TOKEN 环境变量）");
            std::process::exit(1);
        }

        if let Err(err) =
            issh_desktop_lib::stream_host::run_standalone_agent(server, token, name, access_code)
                .await
        {
            eprintln!("[ISSH-Agent] 启动失败: {err}");
            std::process::exit(1);
        }
    }
}

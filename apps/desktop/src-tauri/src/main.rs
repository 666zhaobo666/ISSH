#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(target_os = "windows")]
    {
        let mut args = std::env::args().skip(1);
        if let Some(flag) = args.next() {
            if flag == "--service" {
                issh_desktop_lib::stream_host::run_service_entrypoint();
                return;
            }
            if flag == "--host-worker" {
                issh_desktop_lib::stream_host::run_host_worker_entrypoint();
                return;
            }
        }
    }
    issh_desktop_lib::run()
}

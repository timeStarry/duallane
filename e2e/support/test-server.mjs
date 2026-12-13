// Load the Go test supervisor in this process. Playwright signals the entire
// POSIX process group. A second Node wrapper forwarding SIGTERM can interrupt
// shutdown and strand the supervisor's separately owned Go process.
process.env.E2E_GO_P2P_API_PORT = process.env.E2E_API_PORT || "8787";
process.env.E2E_GO_P2P_WEB_ORIGIN = `http://127.0.0.1:${Number(process.env.E2E_WEB_PORT || 5173)}`;
await import("./go-p2p-server.mjs");

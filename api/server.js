const http = require("node:http");

function startWatchApiServer(app, {
  host = process.env.WATCH_API_HOST || "127.0.0.1",
  port = Number(process.env.WATCH_API_PORT || 3050)
} = {}) {
  const server = http.createServer(app);
  server.keepAliveTimeout = 15_000;
  server.headersTimeout = 20_000;
  server.requestTimeout = 30_000;

  return new Promise((resolve, reject) => {
    const onError = (error) => {
      reject(error);
    };

    server.once("error", onError);
    server.listen(port, host, () => {
      server.removeListener("error", onError);
      const addr = server.address();
      resolve({
        server,
        host: typeof addr === "object" && addr ? addr.address : host,
        port: typeof addr === "object" && addr ? addr.port : port,
        close: () =>
          new Promise((resClose, rejClose) => {
            server.close((err) => (err ? rejClose(err) : resClose()));
            if (typeof server.closeIdleConnections === "function") {
              server.closeIdleConnections();
            }
          })
      });
    });
  });
}

module.exports = {
  startWatchApiServer
};

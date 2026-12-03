import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { pacer } from "../dist/index.js";

let requests = 0;
const server = createServer((_request, response) => {
  requests++;
  if (requests === 1) {
    response.writeHead(429, { "Retry-After": "1" });
    response.end("Rate limit reached");
    return;
  }

  response.end("OK");
});

server.listen(0, "127.0.0.1");
await once(server, "listening");

try {
  const fetch = pacer(globalThis.fetch, {
    maxRetries: 1,
    jitter: "none",
    onRetry: ({ status, attempt, delayMs }) => {
      console.log(`HTTP ${status}: retrying in ${delayMs} ms (attempt ${attempt})`);
    },
  });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.equal(requests, 2);
  console.log(`HTTP ${response.status}: ${body}`);
} finally {
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}

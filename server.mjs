import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { classify } from "./mock-ai.mjs";

const html = await readFile(new URL("./index.html", import.meta.url));
const client = await readFile(new URL("./client.mjs", import.meta.url));
const topics = new Set(["delivery", "pricing", "other"]);
const manualReview = () => ({ status: "manual_review", topic: null, draft: null });

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

// AI output is untrusted: only explicitly validated fields reach the client.
export function isValidResult(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && topics.has(value.topic) && typeof value.draft === "string"
    && value.draft.trim().length > 0;
}

async function triage(text, provider) {
  const controller = new AbortController();
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("AI deadline exceeded"));
        controller.abort();
      }, 300);
    });
    // The race bounds response time even if a provider ignores cancellation.
    const raw = await Promise.race([
      Promise.resolve().then(() => provider(text, { signal: controller.signal })),
      deadline,
    ]);
    const result = JSON.parse(raw);
    if (!isValidResult(result)) return manualReview();
    return { status: "ready", topic: result.topic, draft: result.draft.trim() };
  } catch {
    return manualReview();
  } finally {
    clearTimeout(timer);
  }
}

export function createApp({ provider = classify } = {}) {
  return createServer(async (request, response) => {
    if (request.method === "GET" && ["/", "/client.mjs"].includes(request.url)) {
      const isPage = request.url === "/";
      response.writeHead(200, {
        "Content-Type": isPage ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8",
      });
      response.end(isPage ? html : client);
      return;
    }
    if (request.method !== "POST" || request.url !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }
    let input;
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return json(response, 400, { status: "invalid_input" });
    }
    if (typeof input?.text !== "string" || !input.text.trim()) {
      return json(response, 400, { status: "invalid_input" });
    }
    json(response, 200, await triage(input.text.trim(), provider));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createApp();
  server.listen(Number(process.env.PORT || 3000), "127.0.0.1", () => {
    console.log(`Local: http://127.0.0.1:${server.address().port}`);
  });
}

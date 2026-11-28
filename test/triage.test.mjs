import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { createApp } from "../server.mjs";
import { mount } from "../client.mjs";

const manual = { status: "manual_review", topic: null, draft: null };
async function serve(t, options) {
  const server = createApp(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  return async (body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/triage`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body,
    });
    return { status: response.status, body: await response.json() };
  };
}

test("invalid input returns 400 without calling AI; server remains available", async (t) => {
  let calls = 0;
  const post = await serve(t, { provider: () => {
    calls++;
    return '{"topic":"other","draft":"Ответ"}';
  } });
  for (const body of ["", "{", "null", "[]", "42", '"text"', "{}", '{"text":null}', '{"text":7}', '{"text":false}', '{"text":[]}', '{"text":{}}', '{"text":""}', '{"text":" \\n\\t "}']) {
    assert.deepEqual(await post(body), { status: 400, body: { status: "invalid_input" } }, body);
  }
  assert.equal(calls, 0);
  assert.equal((await post('{"text":"Заявка"}')).body.status, "ready");
});

test("valid simulator replies produce allowed topics and nonempty drafts", async (t) => {
  const post = await serve(t);
  for (const [text, topic] of [["Когда доставка?", "delivery"], ["Какая стоимость?", "pricing"], ["Здравствуйте", "other"]]) {
    const reply = await post(JSON.stringify({ text }));
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, { status: "ready", topic, draft: "Спасибо за обращение. Уточним детали заявки." });
  }
});

for (const marker of ["timeout", "error", "bad-json", "bad-topic", "empty-draft"]) {
  test(`simulator [${marker}] falls back to manual review`, async (t) => {
    const post = await serve(t);
    const start = performance.now();
    assert.deepEqual(await post(JSON.stringify({ text: `[${marker}]` })), { status: 200, body: manual });
    if (marker === "timeout") assert.ok(performance.now() - start < 900, "must not wait for the 1200ms simulator");
    assert.equal((await post('{"text":"Следующая заявка"}')).body.status, "ready");
  });
}

test("untrusted AI objects are validated, extra fields cannot override status", async (t) => {
  for (const value of [null, [], {}, "text", 42, { topic: "delivery", draft: null }, { topic: "other", draft: 7 }, { topic: "refund", draft: "Ответ" }, { topic: "other", draft: " \n " }]) {
    await t.test(JSON.stringify(value), async (t) => {
      const post = await serve(t, { provider: () => JSON.stringify(value) });
      assert.deepEqual((await post('{"text":"Заявка"}')).body, manual);
    });
  }
  const post = await serve(t, { provider: () => '{"topic":"other","draft":" Ответ ","status":"oops","secret":"hidden"}' });
  assert.deepEqual((await post('{"text":"Заявка"}')).body, { status: "ready", topic: "other", draft: "Ответ" });
});

test("deadline aborts the provider even if it never settles", async (t) => {
  let signal;
  const post = await serve(t, { provider: (_, options) => {
    signal = options.signal;
    return new Promise(() => {});
  } });
  const start = performance.now();
  assert.deepEqual((await post('{"text":"Заявка"}')).body, manual);
  assert.ok(performance.now() - start < 900);
  assert.equal(signal.aborted, true);
});

// Minimal DOM fixture: execute the actual client event handlers, without dependencies.
function ui(request) {
  const elements = new Map();
  for (const selector of ["form", "#message", "button[type=submit]", "#status", "#topic", "#draft", "#result"]) {
    elements.set(selector, {
      value: "Заявка", textContent: "", hidden: true, disabled: false, dataset: {}, handlers: {},
      addEventListener(type, handler) { this.handlers[type] = handler; }, focus() {},
    });
  }
  const get = (selector) => elements.get(selector);
  mount({ querySelector: get }, request);
  return { get, submit: () => get("form").handlers.submit({ preventDefault() {} }), edit: () => get("#message").handlers.input() };
}
const ready = { status: "ready", topic: "delivery", draft: "Старый черновик" };
const reply = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });

for (const failure of ["manual", "network", "bad-json", "invalid-response", "http-error"]) {
  test(`UI clears previous draft on ${failure} and allows retry`, async () => {
    let calls = 0;
    const view = ui(async () => {
      if (++calls !== 2) return reply(ready);
      if (failure === "network") throw new Error("offline");
      if (failure === "bad-json") return { ok: true, json: async () => { throw new SyntaxError(); } };
      if (failure === "invalid-response") return reply({ ...ready, draft: " " });
      if (failure === "http-error") return reply(ready, 500);
      return reply(manual);
    });
    await view.submit();
    assert.equal(view.get("#draft").textContent, ready.draft);
    await view.submit();
    assert.equal(view.get("#draft").textContent, "");
    assert.equal(view.get("#topic").textContent, "");
    assert.equal(view.get("#result").hidden, true);
    assert.match(view.get("#status").textContent, /ручной разбор/);
    assert.equal(view.get("button[type=submit]").disabled, false);
    await view.submit();
    assert.equal(view.get("#draft").textContent, ready.draft);
  });
}

test("UI empty input clears old result without a request", async () => {
  let calls = 0;
  const view = ui(async () => { calls++; return reply(ready); });
  await view.submit();
  view.get("#message").value = " \n ";
  await view.submit();
  assert.equal(calls, 1);
  assert.equal(view.get("#draft").textContent, "");
  assert.equal(view.get("#status").dataset.state, "invalid");
});

test("editing aborts in-flight request; stale response cannot restore draft", async () => {
  let complete;
  let signal;
  const view = ui((_, options) => {
    signal = options.signal;
    return new Promise((resolve) => { complete = resolve; });
  });
  const pending = view.submit();
  view.get("#message").value = "Другая заявка";
  view.edit();
  assert.equal(signal.aborted, true);
  complete(reply(ready));
  await pending;
  assert.equal(view.get("#draft").textContent, "");
  assert.equal(view.get("#result").hidden, true);
  assert.equal(view.get("button[type=submit]").disabled, false);
});

test("UI network deadline restores manual review and enables retry", async () => {
  const view = ui((_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  }));
  await view.submit();
  assert.equal(view.get("#status").dataset.state, "manual");
  assert.equal(view.get("#draft").textContent, "");
  assert.equal(view.get("button[type=submit]").disabled, false);
});

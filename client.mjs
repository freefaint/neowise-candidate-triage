const topics = { delivery: "Доставка", pricing: "Стоимость", other: "Другое" };

export function mount(document, request = globalThis.fetch) {
  const form = document.querySelector("form");
  const message = document.querySelector("#message");
  const button = document.querySelector("button[type=submit]");
  const status = document.querySelector("#status");
  const topic = document.querySelector("#topic");
  const draft = document.querySelector("#draft");
  const result = document.querySelector("#result");
  let revision = 0;
  let active;

  function clearResult() {
    topic.textContent = "";
    draft.textContent = "";
    result.hidden = true;
  }
  function manual() {
    clearResult();
    status.dataset.state = "manual";
    status.textContent = "Нужен ручной разбор. Помощник не смог подготовить ответ. Прочитайте заявку и составьте ответ самостоятельно.";
  }
  message.addEventListener("input", () => {
    revision++;
    active?.abort();
    clearResult();
    status.dataset.state = "idle";
    status.textContent = "Заявка изменена. Запустите разбор заново.";
    button.disabled = false;
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const current = ++revision;
    active?.abort();
    clearResult();
    if (!message.value.trim()) {
      status.dataset.state = "invalid";
      status.textContent = "Введите текст заявки — хотя бы несколько слов.";
      message.focus();
      button.disabled = false;
      return;
    }
    const controller = new AbortController();
    active = controller;
    const timer = setTimeout(() => controller.abort(), 3000);
    button.disabled = true;
    status.dataset.state = "loading";
    status.textContent = "Разбираем заявку…";
    try {
      const reply = await request("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: message.value }),
        signal: controller.signal,
      });
      const data = await reply.json();
      if (current !== revision) return;
      if (reply.status === 400 && data?.status === "invalid_input") {
        status.dataset.state = "invalid";
        status.textContent = "Введите непустой текст заявки.";
      } else if (reply.ok && data?.status === "ready"
        && Object.hasOwn(topics, data.topic) && typeof data.draft === "string" && data.draft.trim()) {
        topic.textContent = topics[data.topic];
        draft.textContent = data.draft;
        result.hidden = false;
        status.dataset.state = "ready";
        status.textContent = "Черновик готов. Проверьте его перед отправкой клиенту.";
      } else {
        manual();
      }
    } catch {
      if (current === revision) manual();
    } finally {
      clearTimeout(timer);
      if (current === revision) {
        button.disabled = false;
        active = undefined;
      }
    }
  });
}

if (typeof document !== "undefined") mount(document);

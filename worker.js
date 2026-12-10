
const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8"
};

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...headers }
  });
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = env.ALLOWED_ORIGIN || "*";

  return {
    "Access-Control-Allow-Origin":
      allowed === "*" || allowed === origin ? (allowed === "*" ? "*" : origin) : "null",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin"
  };
}

function getProviders(env) {
  let list;
  try {
    list = JSON.parse(env.FREE_PROVIDERS || "[]");
  } catch {
    throw new Error("FREE_PROVIDERS должен содержать корректный JSON.");
  }

  if (!Array.isArray(list)) throw new Error("FREE_PROVIDERS должен быть массивом.");

  return list.filter(p =>
    p &&
    p.free === true &&
    p.id &&
    p.name &&
    p.model &&
    p.baseUrl &&
    p.keyEnv &&
    !/anthropic|claude/i.test(
      [p.id, p.name, p.model, p.baseUrl].join(" ")
    ) &&
    /^https:\/\//i.test(p.baseUrl)
  );
}

function cleanText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map(part => part.text || "").join("\n");
  }
  return "";
}

async function callModel(provider, messages, env) {
  const apiKey = env[provider.keyEnv];
  if (!apiKey) {
    return { status: "skipped", error: "Не настроен секрет API-ключа." };
  }

  const endpoint = provider.baseUrl.replace(/\/+$/, "") + "/chat/completions";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: provider.model,
        messages,
        temperature: 0.3,
        max_tokens: 1800
      })
    });

    if (response.status === 402) {
      return { status: "skipped", error: "Провайдер сообщил, что доступ платный. Запрос остановлен." };
    }
    if (response.status === 429) {
      return { status: "skipped", error: "Бесплатный лимит или ограничение запросов исчерпаны." };
    }
    if (!response.ok) {
      const details = (await response.text()).slice(0, 500);
      return { status: "error", error: `HTTP ${response.status}: ${details}` };
    }

    const data = await response.json();
    const text = cleanText(data?.choices?.[0]?.message?.content);

    if (!text) {
      return { status: "error", error: "Провайдер вернул пустой или неподдерживаемый ответ." };
    }
    return { status: "success", text };
  } catch (error) {
    return {
      status: "error",
      error: error.name === "AbortError" ? "Превышено время ожидания." : error.message
    };
  } finally {
    clearTimeout(timeout);
  }
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);

    if (url.pathname === "/api/models" && request.method === "GET") {
      try {
        const models = getProviders(env).map(p => ({
          id: p.id,
          name: p.name,
          provider: p.provider || "",
          tags: Array.isArray(p.tags) ? p.tags : []
        }));
        return json({ models }, 200, cors);
      } catch (error) {
        return json({ error: error.message }, 500, cors);
      }
    }

    if (url.pathname === "/api/run" && request.method === "POST") {
      try {
        const body = await request.json();
        const prompt = String(body.prompt || "").trim();
        const requested = Array.isArray(body.modelIds) ? body.modelIds : [];

        if (!prompt) return json({ error: "Пустой запрос." }, 400, cors);
        if (prompt.length > 12000) {
          return json({ error: "Слишком длинный запрос. Максимум 12 000 символов." }, 413, cors);
        }
        if (!requested.length || requested.length > 6) {
          return json({ error: "Выбери от 1 до 6 моделей." }, 400, cors);
        }

        const providers = getProviders(env);
        const chosen = providers.filter(p => requested.includes(p.id));

        if (!chosen.length) {
          return json({ error: "Нет доступных выбранных моделей." }, 400, cors);
        }

        const tasks = await Promise.all(chosen.map(async provider => {
          const result = await callModel(
            provider,
            [{ role: "user", content: prompt }],
            env
          );
          return {
            id: provider.id,
            name: provider.name,
            status: result.status,
            text: result.text || "",
            error: result.error || ""
          };
        }));

        const successful = tasks.filter(x => x.status === "success");
        let finalAnswer = "";
        let notice = "";

        if (!successful.length) {
          notice = "Ни одна модель не смогла ответить. Проверь бесплатные лимиты и настройки API.";
        } else {
          const synthesisProvider = providers.find(p => p.synthesizer === true);

          if (synthesisProvider) {
            const comparison = successful.map((item, index) =>
              `ОТВЕТ ${index + 1} — ${item.name}:\n${item.text}`
            ).join("\n\n---\n\n");

            const synthesis = await callModel(
              synthesisProvider,
              [{
                role: "system",
                content:
                  "Ты — независимый редактор и аналитик. Сравни ответы ИИ. " +
                  "Найди общие выводы, противоречия и возможные ошибки. " +
                  "Составь точный, полезный единый ответ. Не выдумывай факты. " +
                  "Если ответы расходятся, прямо укажи неопределённость. " +
                  "В конце кратко укажи, какие идеи каких моделей использованы."
              }, {
                role: "user",
                content: `ИСХОДНЫЙ ЗАПРОС:\n${prompt}\n\nОТВЕТЫ МОДЕЛЕЙ:\n${comparison}`
              }],
              env
            );

            if (synthesis.status === "success") {
              finalAnswer = synthesis.text;
            } else {
              finalAnswer = successful[0].text;
              notice = "Синтезатор недоступен: показан первый успешный ответ. " +
                (synthesis.error || "");
            }
          } else {
            finalAnswer = successful[0].text;
            notice = "Синтезатор не настроен. Пока показан первый успешный ответ.";
          }
        }

        return json({
          answers: tasks,
          finalAnswer,
          notice
        }, 200, cors);
      } catch (error) {
        return json({ error: error.message || "Внутренняя ошибка." }, 500, cors);
      }
    }

    return json({ error: "Маршрут не найден." }, 404, cors);
  }
};

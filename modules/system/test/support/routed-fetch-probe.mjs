// Guard probe (kun test): kaller kjente leverandørverter (modell og Telegram) slik produksjonskoden gjør det, uten å vite om FakeWorld.
// Starter under sys-preload.mjs, som skal omdirigere kallene til FakeWorld (opprinnelig vert i x-sys-original-host). Skriver ett `PROBE_RESULT <json>`.
const results = {};

async function attempt(name, fn) {
  try {
    results[name] = await fn();
  } catch (error) {
    results[name] = { error: (error && (error.code ?? (error.cause && error.cause.code))) ?? String(error && error.message).slice(0, 80) };
  }
}

await attempt("model_hosted", async () => {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "probe-model", messages: [{ role: "user", content: "hei" }] })
  });
  const json = await res.json();
  return { status: res.status, content: json.choices?.[0]?.message?.content ?? null };
});

await attempt("telegram_get_me", async () => {
  const res = await fetch("https://api.telegram.org/bot123456:composed-at-runtime/getMe");
  const json = await res.json();
  return { status: res.status, ok: json.ok === true };
});

console.log(`PROBE_RESULT ${JSON.stringify(results)}`);
process.exit(0);

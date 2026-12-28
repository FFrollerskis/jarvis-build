import { describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { BOUND_DETAIL_MAX_CHARS, describeBoundCall, summarizeCall } from "../src/index.ts";
import { cardMasks, sanitizeParameterValue } from "../src/services/display-text.ts";

/**
 * WP-SECFIX31 (fiksrunde 1): det kortet skjuler. Der den tidligere rensingen av kortteksten ville skjult noe, viser kortet aldri mer enn den gjorde, uansett hvordan teksten er pakket inn eller delt opp.
 * Alle hemmeligheter og nøkkelblokker bygges ved kjøring (ingen hemmelighetslignende literal i kilden); syntetiske verter.
 */
const cp = (...codes: number[]): string => String.fromCodePoint(...codes);
const j = (...parts: string[]): string => parts.join("");
const NL = "\n";
const NBSP = cp(0xa0);

const detailOf = (parameters: Record<string, JsonValue>): string => {
  const r = describeBoundCall(parameters);
  if (!r.ok) throw new Error(`avvist: ${r.reason}`);
  return r.detail;
};
/** Teksten uten blanke, innpakning og kortets tegn: det en leser kan sette sammen igjen. */
const joined = (text: string): string => text.replace(/[\s`[\]()<>{}⏎␍⇥␣⍽]/g, "");
const WINDOW = 8;
function windows(secret: string): string[] {
  const s = joined(secret);
  const out: string[] = [];
  for (let i = 0; i + WINDOW <= s.length; i++) out.push(s.slice(i, i + WINDOW));
  return out.length > 0 ? out : [s];
}
const revealed = (card: string, secret: string): string[] => windows(secret).filter((w) => joined(card).includes(w));

const BODY = "Zq7Rk2Wm9Tx4Nb6Hv1Lc8Gd3Js5Py0Fa2Ue7Ko";
const DIGITS = "4827153960";
const AWS_BODY = j("Q7RK2WM9", "TX4NB6HV");
const PEM_LINES = [j("MIIBVgIBADANBgkqhkiG9w0BAQEFAASCAUAw", "ggE8AgEAAkEAtZ9pQk2mW4rT7yUe1Lc8Nb3Hv"), j("Xs6Jd0Gf5Aq2Rw9Et4Yu7Io1Pa3Sd8Fg5Hj0Kl", "6Zx2Cv9Bn4Mq7We1Rt3Yu8Io5Pa0Sd2Fg6Hj"), "Lm4Nb7Vc1Xz9"];
const BEGIN = j("-----BEGIN ", "PRIVATE ", "KEY-----");
const END = j("-----END ", "PRIVATE ", "KEY-----");
const pem = (end: string = END, begin: string = BEGIN): string => [begin, ...PEM_LINES, end].join(NL);

/** `text` er det som står i verdien, `secret` det kortet aldri skal vise. `token` = gjenkjennes på formen (ikke av et navn foran). */
const SECRETS: ReadonlyArray<{ name: string; text: string; secret: string; token: boolean }> = [
  { name: "github", text: j("gh", "p_", BODY.slice(0, 36)), secret: BODY.slice(0, 36), token: true },
  { name: "openai", text: j("s", "k-", BODY), secret: BODY, token: true },
  { name: "stripe", text: j("sk_", "live_", BODY.slice(0, 30)), secret: BODY.slice(0, 30), token: true },
  { name: "slack", text: j("xox", "b-", DIGITS, "-", DIGITS, "-", BODY.slice(0, 24)), secret: BODY.slice(0, 24), token: true },
  { name: "aws", text: j("AK", "IA", AWS_BODY), secret: AWS_BODY, token: true },
  { name: "google", text: j("AI", "za", BODY.slice(0, 35)), secret: BODY.slice(0, 35), token: true },
  { name: "telegram", text: j("123456789", ":", BODY.slice(0, 35)), secret: BODY.slice(0, 35), token: true },
  { name: "jwt", text: j("ey", "JhbGciOiJIUzI1NiJ9", ".", "ey", "JzdWIiOiJwLTE4MjcifQ", ".", BODY.slice(0, 32)), secret: BODY.slice(0, 32), token: true },
  { name: "passord", text: j("password: ", BODY.slice(0, 14)), secret: BODY.slice(0, 14), token: false },
  { name: "api-nøkkel", text: j("api_key=", BODY.slice(0, 26)), secret: BODY.slice(0, 26), token: false },
  { name: "bearer", text: j("Authorization: ", "Bearer ", BODY.slice(0, 32)), secret: BODY.slice(0, 32), token: false },
  { name: "nøkkelblokk", text: pem(), secret: PEM_LINES.join(""), token: false }
];

type Wrap = readonly [string, (s: string) => string];
const WHOLE: ReadonlyArray<Wrap> = [
  ["parentes", (s) => `(${s})`], ["hakeparentes", (s) => `[${s}]`], ["vinkel", (s) => `<${s}>`], ["klamme", (s) => `{${s}}`], ["bakfnutt", (s) => `\`${s}\``], ["anførsel", (s) => `"${s}"`]
];
const SEPARATORS = ["(", ")", "()", "[]", "<>", "{}", "`", ")(", "][", ">`<", NL, " ", "  ", "\t", NBSP, " ( ", `)${NL}(`, cp(0x200d), "&amp;", "&x;"];
const cut = (s: string, at: number, sep: string): string => `${s.slice(0, at)}${sep}${s.slice(at)}`;
const chunks = (s: string, size: number): string[] => Array.from({ length: Math.ceil(s.length / size) }, (_, i) => s.slice(i * size, (i + 1) * size));
const SPLIT: ReadonlyArray<Wrap> = [
  ...SEPARATORS.flatMap((sep): Wrap[] => [
    [`delt tidlig med ${JSON.stringify(sep)}`, (s) => cut(s, 2, sep)],
    [`delt midt i med ${JSON.stringify(sep)}`, (s) => cut(s, Math.floor(s.length / 2), sep)]
  ]),
  ["to parenteser", (s) => `(${s.slice(0, 9)})(${s.slice(9)})`],
  ["to hakeparenteser", (s) => `[${s.slice(0, 9)}] [${s.slice(9)}]`],
  ["to bakfnutter", (s) => `\`${s.slice(0, 9)}\` \`${s.slice(9)}\``],
  ["to klammer", (s) => `{${s.slice(0, 9)}}{${s.slice(9)}}`],
  ["to vinkler på hver sin linje", (s) => `<${s.slice(0, 9)}>${NL}<${s.slice(9)}>`],
  ["hvert sjette tegn", (s) => chunks(s, 6).join("()")],
  ["hvert sjette tegn med bakfnutt", (s) => chunks(s, 6).join("`")]
];
const FRAMES: ReadonlyArray<Wrap> = [["alene", (s) => s], ["i en setning", (s) => `se her: ${s} takk`]];

describe("kortet viser aldri mer enn den tidligere rensingen gjorde", () => {
  it.each(["note", "to", "url"])("der den tidligere rensingen skjulte noe, viser kortet ingen del av hemmeligheten (feltet %s)", (key) => {
    const failures: string[] = [];
    let compared = 0;
    for (const { name, text, secret } of SECRETS) {
      for (const [wrapName, wrap] of [...WHOLE, ...SPLIT]) {
        for (const [frameName, frame] of FRAMES) {
          const value = frame(wrap(text));
          const old = sanitizeParameterValue(value, BOUND_DETAIL_MAX_CHARS + 1);
          if (!old.includes("REDACTED")) continue;
          compared += 1;
          const card = describeBoundCall({ [key]: value });
          // Et avslått kort (for eksempel et usynlig tegn i et mottakerfelt) viser ingenting.
          if (!card.ok) continue;
          const extra = revealed(card.detail, secret).filter((w) => !joined(old).includes(w));
          if (extra.length > 0) failures.push(`${name} / ${wrapName} / ${frameName}: ${extra[0]}`);
        }
      }
    }
    expect(failures).toEqual([]);
    expect(compared).toBeGreaterThan(300);
  });

  it("en hemmelighet med gjenkjennelig form skjules også pakket inn eller delt opp med klammer, hakeparenteser, parenteser, vinkler og bakfnutter", () => {
    const failures: string[] = [];
    const marks = ["()", "[]", "<>", "{}", "`", ")(", "}{"];
    for (const { name, text, secret, token } of SECRETS) {
      if (!token) continue;
      const half = Math.floor(text.length / 2);
      const values: ReadonlyArray<readonly [string, string]> = [
        ...WHOLE.map(([n, w]) => [n, w(text)] as const),
        ...marks.flatMap((m) => [[`tidlig ${m}`, cut(text, 2, m)] as const, [`midt ${m}`, cut(text, half, m)] as const]),
        ["biter", chunks(text, 5).join("{}")]
      ];
      for (const [how, value] of values) if (revealed(detailOf({ note: value }), secret).length > 0) failures.push(`${name} / ${how}`);
    }
    expect(failures).toEqual([]);
  });

  it("bare hemmeligheten skjules: teksten rundt vises også når den er pakket inn eller delt opp", () => {
    const lost: string[] = [];
    for (const { name, text, secret, token } of SECRETS) {
      if (!token) continue;
      const half = Math.floor(text.length / 2);
      for (const [how, wrapped] of [...WHOLE.map(([n, w]) => [n, w(text)] as const), ["midt ()", cut(text, half, "()")] as const, ["midt {}", cut(text, half, "{}")] as const]) {
        const detail = detailOf({ note: `se her: ${wrapped} takk` });
        if (!detail.includes("se her: ") || !detail.includes(" takk") || revealed(detail, secret).length > 0) lost.push(`${name} / ${how}`);
      }
    }
    const labelled = detailOf({ note: `se brukernavn(password=${BODY.slice(0, 14)}) videre` });
    expect(labelled).toContain("videre");
    expect(labelled).toContain("se brukernavn(");
    expect(revealed(labelled, BODY.slice(0, 14))).toEqual([]);
    expect(lost).toEqual([]);
  });

  it("en verdi i anførselstegn (JSON) skjules alene, og en bokstavelig «[REDACTED:» i teksten skjuler ingenting", () => {
    const value = BODY.slice(0, 14);
    const json = detailOf({ note: `{"password": "${value}", "antall": 3}` });
    expect(json).toContain("antall");
    expect(json).toContain("password");
    expect(revealed(json, value)).toEqual([]);
    const literal = "se logg: [REDACTED:token] ferdig";
    expect(detailOf({ note: literal }).split("\n")[0]).toBe(`note: ${literal}`);
  });

  it("hver lesning av teksten trengs: en verdi bare én av dem finner skjules, og teksten rundt vises", () => {
    const code = j("4", "82");
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["mellomrom slått sammen", `CVC:${NL}${NL}${NL}${code}`],
      ["uten innpakning", `C()VC: ${code}${NL}kr`],
      ["uten innpakning, mellomrom slått sammen", `C()VC:${NL}${NL}${NL}${code}`],
      ["innpakning som mellomrom", `(password)(${BODY.slice(0, 32)})`]
    ];
    for (const [how, value] of cases) {
      const detail = detailOf({ note: `se her: ${value} videre` });
      const shown = detail.split("\n")[0]!;
      expect(shown, how).toContain("se her: ");
      expect(shown, how).toContain(" videre");
      expect(joined(shown), how).not.toContain(how === "innpakning som mellomrom" ? BODY.slice(0, 8) : code);
    }
  });

  it("en verdi som bare finnes med linjeskiftene slått sammen skjules, og teksten foran vises", () => {
    const line = detailOf({ note: j("notat", NL, "Authorization:", NL, "Digest (a)") }).split("\n")[0]!;
    expect(line).toContain("note: notat⏎Authorization:⏎");
    expect(line).toContain("SKJULT:");
    expect(line).not.toContain("(a)");
  });

  it("en nettadresse leses også etter at noe er skjult eller innpakningen er borte: et passord med «@» vises ikke delvis", () => {
    const [first, second] = [BODY.slice(0, 8), BODY.slice(8, 18)];
    for (const value of [`https://u:${first.slice(0, 4)}\`${first.slice(4)}@${second}@h.example.test/x`, `https://u:${first}"9@${second}@h.example.test/x`, `https://u:${first}<>@${second}@h.example.test/x`, `https://us<>er:${first}@${second}@h.example.test/x`]) {
      const line = detailOf({ note: `se ${value} takk` });
      expect(revealed(line, second), value).toEqual([]);
      expect(revealed(line, first), value).toEqual([]);
      expect(line).toContain("se ");
      expect(line).toContain(" takk");
    }
  });

  it("nøkkelnavn skjules på samme måte som verdier", () => {
    const [github] = SECRETS;
    const key = cut(github!.text, 10, "()");
    const detail = detailOf({ [key]: "v" });
    expect(revealed(detail, github!.secret)).toEqual([]);
    expect(detail).toContain("SKJULT:");
  });
});

describe("nøkkelblokk der END-linjen er delt", () => {
  const spaces = [NL, "\t", NBSP, "  ", " ", `${NL}${NL}`];
  const breaks: ReadonlyArray<readonly [string, string]> = [
    ...spaces.map((s) => [`mellom ordene: ${JSON.stringify(s)}`, END.replace("PRIVATE KEY", `PRIVATE${s}KEY`)] as const),
    ...spaces.map((s) => [`inni et ord: ${JSON.stringify(s)}`, END.replace("PRIVATE", `PRIV${s}ATE`)] as const),
    ["mellom strekene", END.replace("-----END", `---${NL}--END`)],
    ["etter strekene", END.replace("-----END", `-----${NL}END`)],
    ["før de siste strekene", END.replace("KEY-----", `KEY${NL}-----`)]
  ];

  it.each(breaks)("ingen nøkkellinjer vises (%s)", (_how, end) => {
    const value = `melding${NL}${pem(end)}${NL}hilsen`;
    const detail = detailOf({ body: value });
    for (const line of PEM_LINES) expect(revealed(detail, line), line).toEqual([]);
    expect(joined(detail)).not.toContain(PEM_LINES[2]!);
    expect(detail).toContain("melding");
    expect(detail).toContain("hilsen");
  });

  it("en delt END-linje også når BEGIN-linjen står i klammer eller er delt", () => {
    for (const begin of [BEGIN.replace("PRIVATE KEY", "PRIVATE (KEY)"), BEGIN.replace("PRIVATE KEY", `PRIVATE${NL}KEY`)]) {
      const detail = detailOf({ body: pem(END.replace("PRIVATE KEY", `PRIVATE${NL}KEY`), begin) });
      for (const line of PEM_LINES) expect(revealed(detail, line), begin).toEqual([]);
    }
  });

  it("to nøkkelblokker der den andre END-linjen er delt: ingen linjer fra noen av dem vises", () => {
    const value = j(pem(), NL, "mellomtekst", NL, pem(END.replace("PRIVATE KEY", `PRIVATE${NL}KEY`)));
    const detail = detailOf({ note: value });
    expect(revealed(detail, PEM_LINES.join(""))).toEqual([]);
    expect(detail).not.toContain(PEM_LINES[2]);
    expect(detail).toContain("mellomtekst");
  });

  it("uten END-linje skjules hodet og nøkkellinjene, og teksten etter vises", () => {
    const value = [BEGIN, PEM_LINES[0], PEM_LINES[1], "dette er vanlig tekst etterpå"].join(NL);
    const detail = detailOf({ body: value });
    expect(revealed(detail, PEM_LINES[0]!)).toEqual([]);
    expect(revealed(detail, PEM_LINES[1]!)).toEqual([]);
    expect(detail).toContain("dette er vanlig tekst etterpå");
  });
});

const lineOf = (key: string, detail: string): string => {
  const found = detail.split("\n").find((l) => l.startsWith(`${key}: `) || l.includes(`(${key}): `));
  if (found === undefined) throw new Error(`fant ikke linjen for ${key} i:\n${detail}`);
  return found;
};

describe("målfelt viser alltid domenet og verten", () => {
  const word = BODY.slice(0, 14);

  it("et e-postdomene vises selv om resten av adressen skjules", () => {
    const value = j("password: ", word, "@kunde.example.test");
    const line = lineOf("url", detailOf({ url: value }));
    expect(line).toContain("@kunde.example.test");
    expect(line).toContain("SKJULT:");
    expect(revealed(line, word)).toEqual([]);
    expect(lineOf("note", detailOf({ note: value }))).not.toContain("kunde.example");
  });

  it("verten i en nettadresse vises i målfelt, også når hele verdien ellers skjules", () => {
    const value = j("Cookie: sid=", word, " https://vert.example.test/side");
    const line = lineOf("url", detailOf({ url: value }));
    expect(line).toContain("https://");
    expect(line).toContain("vert.example.test");
    expect(revealed(line, word)).toEqual([]);
    expect(lineOf("note", detailOf({ note: value }))).not.toContain("vert.example");
  });

  it("i en liste av mål vises hvert domene", () => {
    const line = lineOf("url", detailOf({ url: [j("password: ", word, "@en.example.test"), "ola@to.example.test"] }));
    expect(line).toContain("@en.example.test");
    expect(line).toContain("ola@to.example.test");
    expect(revealed(line, word)).toEqual([]);
  });

  it("et domene eller en vert som ALENE ligner en hemmelighet, vises ikke", () => {
    const token = j("gh", "p_", BODY.slice(0, 36));
    for (const value of [`ola@${token}.example.test`, `https://${token}.example.test/side`]) {
      const line = lineOf("url", detailOf({ url: value }));
      expect(revealed(line, BODY.slice(0, 36)), value).toEqual([]);
    }
    // Et nøkkel-ID-format med bare bokstaver og tall er et gyldig domeneledd.
    const keyId = j("AK", "IA", AWS_BODY);
    const line = lineOf("url", detailOf({ url: `ola@${keyId}.example.test` }));
    expect(revealed(line, AWS_BODY)).toEqual([]);
    expect(line).toContain("SKJULT:");
  });

  it("merknaden om uvanlige tegn gjelder også et domene som vises ved siden av en skjult del", () => {
    const line = lineOf("url", detailOf({ url: j("password: ", word, `@${cp(0x430)}pple.example`) }));
    expect(line).toContain("U+0430");
    expect(revealed(line, word)).toEqual([]);
  });

  it("et domene-lignende stykke inne i en skjult del av en nettadresse vises ikke", () => {
    const line = lineOf("url", detailOf({ url: j("https://app.example.test/x?token=", BODY.slice(0, 20), "@mer.example.test") }));
    expect(line).toContain("app.example.test");
    expect(line).not.toContain("mer.example");
  });

  it("en tvetydig nettadresse med en hemmelighet viser ingen vert", () => {
    const line = lineOf("url", detailOf({ url: j("https://bank.example.test\\@annen.example.test/x?token=", BODY.slice(0, 26)) }));
    expect(line).not.toContain("example.test");
    expect(revealed(line, BODY.slice(0, 26))).toEqual([]);
  });

  it("delingsfeltene email_address og domain vises som mottakere, med merknad for uvanlige tegn", () => {
    const domain = `${cp(0x430)}pple.example`;
    for (const [key, value] of [["email_address", `kari@${domain}`], ["domain", domain]] as const) {
      const line = lineOf(key, detailOf({ file_id: "f-1", role: "reader", [key]: value }));
      expect(line.startsWith(`Mottaker (${key}): `), line).toBe(true);
      expect(line).toContain("U+0430");
      expect(line).toContain("xn--");
    }
    expect(detailOf({ file_id: "f-1", email_address: "kari@example.test" }).split("\n")[0]).toBe("Mottaker (email_address): kari@example.test");
    const zwj = cp(0x1f468, 0x200d, 0x1f469);
    expect(describeBoundCall({ email_address: `${zwj}@example.test` })).toEqual({ ok: false, reason: "hidden_characters" });
  });

  it("domain uten punktum (et situasjonsområde) er ikke en mottaker", () => {
    expect(detailOf({ domain: "finance", reason: "ferie" })).toContain("domain: finance");
    expect(detailOf({ domain: "finance" })).not.toContain("Mottaker");
  });
});

describe("en verdi under en tydelig hemmelighetsnøkkel som ligner én nøkkel skjules hel", () => {
  const value = "Zq7Rk2Wm9!";

  it.each(["password", "passord", "secret", "client_secret", "api_key", "access_token", "refresh_token", "token", "authorization", "private_key", "apiKey", "clientSecret", "db_password", "x-api-key", "Authorization", "private_key_pem", "password2", "apikey", "privatekey", "token_value"])("%s", (key) => {
    const detail = detailOf({ [key]: value });
    expect(detail).toContain(`SKJULT: ${value.length} tegn, sendes uendret`);
    expect(detail).not.toContain("Zq7");
    expect(detail).toContain("Skjult på kortet, men sendes uendret:");
  });

  it("fritekst, nettadresser, e-post, lange verdier og mottakere under en slik nøkkel vises (vanlig maskering)", () => {
    const long = "abc-".repeat(600);
    const detail = detailOf({
      token: "husk å sende rapporten fredag",
      password: "https://example.test/nedlasting",
      api_key: "www.example.test/side",
      client_secret: "example.test/a?b=1",
      access_token: "ola@example.test",
      refresh_token: long,
      inputs: { secret: { url: "https://example.test/report?id=7", to: "+4790000000", channel: "C0123456789", amount: 250, email_address: "kari@example.test" } }
    });
    for (const part of ["husk å sende rapporten fredag", "https://example.test/nedlasting", "www.example.test/side", "example.test/a?b=1", "ola@example.test", long, "https://example.test/report?id=7", "+4790000000", "C0123456789", "amount: 250", "kari@example.test"]) {
      expect(detail, part).toContain(part);
    }
    expect(detail).not.toContain("SKJULT");
  });

  it("en adresse uten skjema, en telefonlenke og et domene med www er ikke en nøkkel, men «Basic …» er det", () => {
    const detail = detailOf({ token: "//example.test/side", secret: "www.example.test", password: "tel:+4790000000" });
    for (const part of ["//example.test/side", "www.example.test", "tel:+4790000000"]) expect(detail).toContain(part);
    expect(detail).not.toContain("SKJULT");
    const encoded = j("dXNl", "cjpw", "YXNz");
    const auth = detailOf({ authorization: j("Basic ", encoded) });
    expect(auth).not.toContain(encoded);
    expect(auth).toContain("SKJULT: 18 tegn");
  });

  it("en gjenkjennelig hemmelighet i fritekst under en slik nøkkel skjules fortsatt, og teksten rundt vises", () => {
    const [github] = SECRETS;
    const detail = detailOf({ token: `bruk ${github!.text} i dag` });
    expect(revealed(detail, github!.secret)).toEqual([]);
    expect(detail).toContain("token: bruk ");
    expect(detail).toContain(" i dag");
  });

  it("et underfelt som ikke er en mottaker eller et mål arver skjulingen", () => {
    for (const parameters of [{ token: { value: "Zq7Rk2Wm9" } }, { secret: ["Zq7Rk2Wm9"] }, { password: { gammel: "Zq7Rk2Wm9", ny: "Zq7Rk2Wm9x" } }]) {
      expect(detailOf(parameters as Record<string, JsonValue>)).not.toContain("Zq7");
    }
  });

  it("også nøstet, i lister og som tall, med nøklene synlige", () => {
    const detail = detailOf({ headers: { "X-Api-Key": "Zq7Rk2", accept: "json" }, secret: { navn: "Rk2Wm9", antall: 41276 }, liste: [{ token: ["Wm9Tx4"] }] });
    for (const part of ["Zq7Rk2", "Rk2Wm9", "41276", "Wm9Tx4"]) expect(detail).not.toContain(part);
    expect(detail).toContain("accept: json");
    expect(detail).toContain("navn: ");
  });

  it("tellere, pagineringsmarkører, sannhetsverdier og tomme verdier vises", () => {
    const detail = detailOf({ token_count: 12, page_token: "side2", password: "", secret: true, secret_name: "deploy", access_token_expires_at: "2026-12-01" });
    for (const part of ["token_count: 12", "page_token: side2", 'password: ""', "secret: true", "secret_name: deploy", "access_token_expires_at: 2026-12-01"]) expect(detail).toContain(part);
    expect(detail).not.toContain("SKJULT");
  });

  it("merknaden om uvanlige tegn leser aldri en skjult verdi, men leser det som vises", () => {
    expect(detailOf({ url: { token: `ab${cp(0x430)}cdefgh`, navn: "Kari" } })).not.toContain("U+0430");
    expect(detailOf({ url: { token: `https://${cp(0x430)}pple.example/side` } })).toContain("U+0430");
  });

  it("forhåndsvisningen i sammendraget (når kortet ikke kan vise alt) holder de samme verdiene skjult, og bare dem", () => {
    const parameters = { token: 4827153960, password: ["Zq7Rk2"], nested: { api_key: { v: "Wm9Tx4" } }, secret: { note: "husk å sende rapporten", url: "https://example.test/x", channel: "C0123456789" }, zz: "x".repeat(BOUND_DETAIL_MAX_CHARS + 1000) };
    const summary = summarizeCall({ tool_id: "notes", action: "publish", parameters }, []) as Record<string, JsonValue>;
    expect(summary["detail"]).toBeNull();
    const preview = String(summary["parameters_preview"]);
    for (const part of ["4827153960", "Zq7Rk2", "Wm9Tx4"]) expect(preview).not.toContain(part);
    expect(preview).toContain('"nested":{"api_key":{"v":"REDACTED"}}');
    expect(preview).toContain("https://example.test/x");
    expect(preview).toContain("husk å sende rapporten");
    expect(preview).toContain("C0123456789");
  });
});

/** Sifre med gyldig Luhn-kontrollsiffer (bygges ved kjøring): kortnummerregelen treffer slike, også når de er id-er. */
function luhn(prefix: string, length: number): string {
  let body = prefix;
  while (body.length < length - 1) body += String((body.length * 7) % 10);
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    let digit = Number(body[body.length - 1 - i]);
    if (i % 2 === 0) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return body + String((10 - (sum % 10)) % 10);
}
const grouped = (digits: string): string => digits.match(/.{1,4}/g)!.join(" ");

describe("en mottaker der noe må skjules gir ikke noe kort", () => {
  const [github] = SECRETS;
  const hidden: ReadonlyArray<readonly [string, Record<string, JsonValue>]> = [
    ["nøkkel i lokaldelen", { to: `${github!.text}@example.test` }],
    ["passord i lokaldelen", { to: j("password: ", BODY.slice(0, 14), "@kunde.example.test") }],
    ["nøkkel som kanal", { channel: github!.text }],
    ["én av flere mottakere", { recipients: ["ola@example.test", `${github!.text}@example.test`] }],
    ["delingsadresse", { file_id: "f-1", email_address: `${github!.text}@example.test` }],
    ["hemmelighetsnøkkel inni mottakeren", { to: { token: "Zq7Rk2Wm9" } }],
    ["adresse med pålogging", { channel: j("https://u:", BODY.slice(0, 14), "@hook.example.test/x") }],
    ["hemmelighet som ligner et kontonummer", { to: j("AB12 PASS", "WORDIS1234") }]
  ];

  it.each(hidden)("%s", (_what, parameters) => {
    expect(describeBoundCall(parameters)).toEqual({ ok: false, reason: "recipient_hidden" });
  });

  const ordinary: ReadonlyArray<readonly [string, string]> = [
    ["e-post", "ola.nordmann@example.test"],
    ["e-post med pluss", "post+token@example.test"],
    ["e-post med hemmelighetsord", "password@example.test"],
    ["navn og e-post", "Kari Nordmann <kari@example.test>"],
    ["telefon", "+47 900 00 000"],
    ["telefon med 00", luhn("0049", 15)],
    ["telefon med pluss", `+${luhn("49", 15)}`],
    ["WhatsApp via leverandør", `whatsapp:+${luhn("49", 15)}`],
    ["gruppe-id med minus", `-${luhn("100", 13)}`],
    ["id på 19 sifre", luhn("23", 19)],
    ["WhatsApp-gruppe", `${luhn("120363", 18)}@g.us`],
    ["kontonummer (IBAN)", `DE89 ${grouped(luhn("3704", 18))}`],
    ["kanal-id", "C0123456789"],
    ["kanalnavn", "#ops-kunder"],
    ["brukernavn", "@ola"]
  ];

  it.each(ordinary)("vanlig mottaker vises hel: %s", (_what, value) => {
    // Et tall som tekst står i anførselstegn, så det aldri leses som et tall.
    const shown = String(Number(value)) === value ? `"${value}"` : value;
    expect(detailOf({ to: value }).split("\n")[0]).toBe(`Mottaker (to): ${shown}`);
  });

  it("er det eneste som ville vært skjult skjema og vert, vises mottakeren hel", () => {
    const value = "token=https://vert.example.test";
    expect(detailOf({ to: value }).split("\n")[0]).toBe(`Mottaker (to): ${value}`);
  });

  it("mellomrom foran eller etter et id-format gjør det ikke til noe annet", () => {
    const value = ` +${luhn("49", 15)} `;
    expect(detailOf({ to: value }).split("\n")[0]).toBe(`Mottaker (to): ␣${value.trim()}␣`);
  });

  it("et tall som ligner et kortnummer skjules fortsatt utenfor mottakerfelt", () => {
    const value = `-${luhn("100", 13)}`;
    expect(detailOf({ note: value })).toContain("SKJULT:");
    expect(detailOf({ url: value })).toContain("SKJULT:");
  });
});

describe("markdown-lenker og maler", () => {
  it.each([
    "[Reset password](https://example.test/reset)",
    "Se [API token](https://example.test/docs/tokens) her",
    "[client secret](https://example.test/apps)",
    "Rotate your [token](https://example.test/x) today",
    "[Send password](mailto:ola@example.test)",
    "[token](mailto:ola@example.test)",
    "(token) https://example.test/x",
    "password<https://example.test/reset>",
    "token(mailto:ola@example.test)",
    "[password](docs:section-12)",
    "schema: {\"password\":{\"type\":\"string\"},\"token\":{\"type\":\"string\"}}",
    "env: API_KEY={{ secrets.API_KEY }}",
    "config: {\"password\": \"${DB_PASSWORD}\", \"user\": \"app\"}"
  ])("%s vises uendret", (value) => {
    expect(detailOf({ body: value }).split("\n")[0]).toBe(`body: ${value}`);
  });

  it("en mal i en README skjuler ikke hele teksten", () => {
    const line = detailOf({ body: "README: set `password`: \"${PW}\" in .env" }).split("\n")[0]!;
    expect(line).toContain("README: set `password`: \"");
    expect(line).toContain("\" in .env");
  });
});

describe("kortets grense", () => {
  it("er 8000 tegn: en tekst på 5000 tegn vises hel", () => {
    expect(BOUND_DETAIL_MAX_CHARS).toBe(8000);
    const body = "ord og tekst. ".repeat(360);
    expect(body.length).toBeGreaterThan(5000);
    expect(detailOf({ to: "a@example.test", body })).toContain(body.trim());
  });
});

describe("store verdier maskeres i ett gjennomløp", () => {
  const token = j("gh", "p_", BODY.slice(0, 36));
  const url = j("https://u:", "pw", "123456789", "@vert.example.test/a?token=", "z".repeat(30));
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["mange nøkkelhoder", `${BEGIN} `.repeat(60_000)],
    ["mange nettadresser", `${url} `.repeat(20_000)],
    ["mange funn", `token ${token} slutt${NL}`.repeat(25_000)]
  ];

  it.each(cases)("%s (over 1 MB) maskeres raskt", (_name, value) => {
    const started = Date.now();
    const masks = cardMasks(value);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(masks.hidden.length).toBeGreaterThan(0);
  }, 180_000);
});

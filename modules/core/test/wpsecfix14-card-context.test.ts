import { describe, expect, it } from "vitest";
import { scanStructuredForSecrets } from "../src/services/secret-scan-structured.ts";
import { redactForLog, redactLogText, scanForSecrets, scanSecretSpans } from "../src/services/secret-scan.ts";

/**
 * WP-SECFIX14: kortnumre redigeres også når det står andre tall foran eller bak, og når gruppene står etter et navn. Testnumrene består Luhn og er satt sammen ved kjøring (ingen ekte kort).
 */
const luhn = (digits: string): boolean => {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
};

/** Testnumre i vanlige skrivemåter (gruppene skrives med mellomrom). */
const CARDS: ReadonlyArray<[string, string]> = [
  ["16 sifre i firergrupper", ["4111", "1111", "1111", "1111"].join(" ")],
  ["16 sifre sammenhengende", ["4111", "1111", "1111", "1111"].join("")],
  ["16 sifre med bindestrek", ["4111", "1111", "1111", "1111"].join("-")],
  ["15 sifre (4-6-5)", ["3782", "822463", "10005"].join(" ")],
  ["14 sifre (4-6-4)", ["3056", "930902", "5904"].join(" ")],
  ["13 sifre (4-4-5)", ["4222", "2222", "22222"].join(" ")],
  ["19 sifre", ["4111", "1111", "1111", "1110", "005"].join(" ")],
  ["2-serien", ["2221", "0000", "0000", "0009"].join(" ")]
];
const VISA = CARDS[0]![1];

/** Sifrene i kortet finnes ikke igjen i utdata (hverken første eller siste åtte). */
const expectGone = (out: string, card: string, note: string): void => {
  const digits = card.replace(/\D/g, "");
  const left = out.replace(/\D/g, "");
  expect(left.includes(digits.slice(0, 8)), `${note}: ${out}`).toBe(false);
  expect(left.includes(digits.slice(-8)), `${note}: ${out}`).toBe(false);
};

describe("kortnummer med tilleggsfelt etter", () => {
  const AFTER: ReadonlyArray<[string, string]> = [
    ["tre sifre", " 123"],
    ["ett siffer", " 7"],
    ["fire sifre", " 4821"],
    ["utløp med skråstrek", " 12/27"],
    ["utløp med mellomrom", " 12 27"],
    ["utløp med fire årssifre", " 12/2027"],
    ["utløp og tre sifre", " 12/27 123"],
    ["to tallfelt", " 123 456"],
    ["bindestrek og tre sifre", "-123"],
    ["komma, utløp og tre sifre", ", 12/27, 123"],
    ["tall og tekst", " 123 takk"],
    ["skråstrek og tre sifre", " / 123"]
  ];
  it.each(CARDS)("%s", (_name, card) => {
    for (const [label, after] of AFTER) {
      for (const before of ["", "kort ", "Nummeret er: "]) {
        const text = `${before}${card}${after}`;
        const r = scanForSecrets(text);
        expect(r.findings.map((f) => f.kind), `${label}: ${text}`).toContain("card_number");
        expectGone(r.text, card, label);
        expect(r.text.startsWith(before), label).toBe(true);
      }
    }
  });
});

describe("kortnummer etter andre tall", () => {
  const BEFORE: readonly string[] = ["1 ", "12 ", "123 ", "99999 ", "2026 ", "kl 12 ", "12/27 ", "rad 7-", "12 34 "];
  it.each(CARDS)("%s", (_name, card) => {
    for (const before of BEFORE) {
      const text = `${before}${card} takk`;
      const r = scanForSecrets(text);
      expect(r.findings.map((f) => f.kind), text).toContain("card_number");
      expectGone(r.text, card, before);
      expect(r.text.endsWith("takk")).toBe(true);
    }
  });

  /** Tallet foran er valgt slik at tallet og de tre første gruppene består Luhn (og ikke hele rekken): slutten av kortet må likevel med. */
  const lead = (): string => {
    const first12 = VISA.replaceAll(" ", "").slice(0, 12);
    for (let n = 10; n < 100; n += 1) if (luhn(`${n}${first12}`) && !luhn(`${n}${VISA.replaceAll(" ", "")}`)) return String(n);
    throw new Error("no lead");
  };
  const char = (codePoint: number): string => String.fromCodePoint(codePoint);
  const SEPARATORS: ReadonlyArray<[string, string]> = [
    ["fast mellomrom", char(0xa0)],
    ["smalt fast mellomrom", char(0x202f)],
    ["tallmellomrom", char(0x2007)],
    ["ideografisk mellomrom", char(0x3000)],
    ["ikke-brytende bindestrek", char(0x2011)],
    ["tankestrek", char(0x2013)],
    ["minustegn", char(0x2212)],
    ["fullbredde bindestrek", char(0xff0d)]
  ];
  it.each(SEPARATORS)("siste gruppe skilt med %s: hele nummeret redigeres", (_name, sep) => {
    const tail = `${VISA.slice(0, 14)}${sep}${VISA.slice(15)}`;
    const text = `${lead()} ${tail} takk`;
    const r = scanForSecrets(text);
    expect(r.findings.map((f) => f.kind), text).toContain("card_number");
    expect(r.text, text).not.toContain("1111");
    expect(r.text).not.toContain("4111");
    expect(r.text.endsWith("takk")).toBe(true);
  });

  it.each(SEPARATORS)("tall foran og %s med tall etter kortet", (_name, sep) => {
    const text = `${lead()} ${VISA}${sep}99999 takk`;
    const r = scanForSecrets(text);
    expect(r.text, text).not.toContain("1111");
    expect(r.text.endsWith("takk")).toBe(true);
  });
});

describe("kortnummer i uvanlige grupper etter et navn", () => {
  const groups = (digits: string, ...sizes: number[]): string => {
    let at = 0;
    return sizes.map((size) => digits.slice(at, (at += size))).join(" ");
  };
  const D16 = VISA.replaceAll(" ", "");
  const D19 = CARDS[6]![1].replaceAll(" ", "");
  const GROUPED: ReadonlyArray<[string, string]> = [
    ["4-4-8", groups(D16, 4, 4, 8)],
    ["8-8", groups(D16, 8, 8)],
    ["6-13", groups(D19, 6, 13)],
    ["4-12", groups(D16, 4, 12)],
    ["4-6-6", groups(D16, 4, 6, 6)],
    ["10-6", groups(D16, 10, 6)]
  ];
  const NAMES: ReadonlyArray<string> = [
    "password: ",
    "passordet er ",
    "secret: ",
    "PASSWORD=",
    "api_key=",
    "client_secret: ",
    "pin er ",
    "bankid-kode er ",
    "Authorization: ",
    "Authorization: Basic ",
    "password: token: ",
    '"secret": "kort": "',
    "Cookie: a="
  ];
  it.each(GROUPED)("%s: ingen del av nummeret står igjen", (_name, card) => {
    for (const name of NAMES) {
      for (const after of ["", " takk", " 123", " 12/27"]) {
        const text = `${name}${card}${after}`;
        const r = scanForSecrets(text);
        expectGone(r.text, card, text);
      }
    }
  });

  it.each(GROUPED.slice(0, 3))("%s etter et navn i et strukturert felt", (_name, card) => {
    for (const value of [`password: ${card}`, `pin er ${card} 123`]) {
      const r = scanStructuredForSecrets({ a: "x", b: value, c: "y" });
      expectGone(JSON.stringify(r.value), card, value);
    }
  });
});

describe("kortnummer rett etter en bokstavelig linjeskift-kode", () => {
  it.each(CARDS)("%s", (_name, card) => {
    for (const number of [card, card.replace(/\D/g, "")]) {
      for (const text of [JSON.stringify({ content: `Kort:\n${number}` }), JSON.stringify({ content: `Kort:\r\n${number} 123` }), `kort\\t${number} takk`, `data=\\n${number}`]) {
        const r = scanForSecrets(text);
        expect(r.findings.map((f) => f.kind), text).toContain("card_number");
        expectGone(r.text, number, text);
      }
    }
  });
});

describe("lange rekker med tall", () => {
  /** Andel rekker (av 1000) med minst ett funn. Tallene lages med en fast rekkefølge, så resultatet er det samme hver gang. */
  const flagged = (count: number, low: number, high: number): number => {
    let seed = 7;
    const next = (): number => (seed = (seed * 48271) % 2147483647) / 2147483647;
    let hits = 0;
    for (let i = 0; i < 1000; i += 1) {
      const row = Array.from({ length: count }, () => String(Math.floor(low + next() * (high - low)))).join(" ");
      if (scanForSecrets(`verdier: ${row}`).findings.length > 0) hits += 1;
    }
    return hits;
  };

  // Uten regelen er andelene 38 %, 68 % og 36 %; skanneren før denne pakken har ca. 20 %, 43 % og 21 %. Et kort i en rekke av bare firesifrede tall kan ikke skilles fra rekken og redigeres, så de rekkene ligger høyere enn før.
  it("ti og tjue firesifrede tall og blandede tall holder seg under taket", () => {
    expect(flagged(10, 1000, 9999)).toBeLessThan(360);
    expect(flagged(20, 1000, 9999)).toBeLessThan(680);
    expect(flagged(8, 1000, 999999)).toBeLessThan(250);
  });

  // Uten unntaket for fortløpende tall er andelene 78 % og 97 %; med det er de som i skanneren før denne pakken (36 % og 57 %).
  it("åtte og tjue fortløpende firesifrede tall holder seg under taket", () => {
    const rising = (count: number): number => {
      let seed = 7;
      let hits = 0;
      for (let i = 0; i < 1000; i += 1) {
        seed = (seed * 48271) % 2147483647;
        const first = 3000 + (seed % 4000);
        const row = Array.from({ length: count }, (_, k) => first + k).join(" ");
        if (scanForSecrets(`verdier: ${row}`).findings.length > 0) hits += 1;
      }
      return hits;
    };
    expect(rising(8)).toBeLessThan(450);
    expect(rising(20)).toBeLessThan(680);
  });

  it("en portliste står uendret", () => {
    const text = "for port in 22 53 80 111 139 443 445 2049 3306 5000 5001 5432 8080 9999; do";
    expect(scanForSecrets(text).text).toBe(text);
  });

  const DIGITS = VISA.replaceAll(" ", "");
  const UNUSUAL = `${DIGITS.slice(0, 4)} ${DIGITS.slice(4, 8)} ${DIGITS.slice(8)}`;

  it.each([
    ["kortet først i en lang rekke", `${UNUSUAL} 101 102 103 104 105 106`],
    ["radnummer foran og utløp og kode bak", `12 34 ${UNUSUAL} 12 2027 987`],
    ["årstall og radnummer foran", `2026 12 ${UNUSUAL} 987`],
    ["med kortord foran en lang rekke", `kortnummer 101 102 103 104 ${UNUSUAL} takk`],
    ["med passordord foran en lang rekke", `passord: 101 102 103 104 ${UNUSUAL}`]
  ])("%s: nummeret redigeres", (_name, text) => {
    const r = scanForSecrets(text);
    expect(r.findings.map((f) => f.kind), text).toContain("card_number");
    expectGone(r.text, VISA, text);
  });
});

describe("fortløpende rekker av firesifrede tall", () => {
  /** Tall fra og med `first`, med disse stegene mellom. */
  const numbers = (first: number, steps: readonly number[]): number[] => steps.reduce((row, step) => [...row, (row.at(-1) as number) + step], [first]);
  /** Fire firesifrede tall fra 4000-serien og opp med disse stegene som går opp i kontrollsifferet, og som ikke gjør det sammen med `lead` foran (da finner den vanlige lesningen av hele rekken ingenting). */
  const four = (lead: string, steps: readonly number[]): string => {
    for (let first = 4000; first < 6000; first += 1) {
      const row = numbers(first, steps);
      if (row.some((n) => String(n).length !== 4)) continue;
      if (luhn(row.join("")) && !luhn(`${lead}${row.join("")}`)) return row.join(" ");
    }
    throw new Error("no row");
  };

  it.each([
    [1, 1, 1],
    [1, 2, 3],
    [10, 10, 10],
    [100, 100, 100]
  ])("steg %i, %i og %i oppover etter et annet tall: står uendret", (...steps) => {
    const text = `verdier: 7 ${four("7", steps)}`;
    expect(scanForSecrets(text).text).toBe(text);
  });

  it.each([
    ["like grupper", [0, 0, 0]],
    ["synkende", [-1, -1, -1]],
    ["steg over hundre", [101, 101, 101]],
    ["bare de første gruppene stiger", [1, 1, 500]],
    ["bare de siste gruppene stiger", [500, 1, 1]]
  ])("%s etter et annet tall: redigeres", (_name, steps) => {
    const row = four("7", steps);
    expectGone(scanForSecrets(`verdier: 7 ${row}`).text, row, row);
  });

  it("like grupper i et kjent testnummer etter et annet tall: redigeres", () => {
    const card = Array.from({ length: 4 }, () => "4242").join(" ");
    expectGone(scanForSecrets(`verdier: 7 ${card}`).text, card, card);
  });

  it("en lang rekke der bare et utsnitt lenger ut går opp: står uendret", () => {
    let first = 3400;
    const row = (): number[] => numbers(first, Array.from({ length: 7 }, () => 1));
    const valid = (offset: number): boolean => luhn(row().slice(offset, offset + 4).join(""));
    while (valid(0) || valid(4) || ![1, 2, 3].some(valid)) first += 1;
    const text = `verdier: ${row().join(" ")}`;
    expect(scanForSecrets(text).text).toBe(text);
  });

  it("rekkens fire første, med mer bak, redigeres", () => {
    let first = 4000;
    const row = (): number[] => numbers(first, [1, 1, 1]);
    while (!luhn(row().join(""))) first += 1;
    let tail = 10;
    while (luhn(`${row().join("")}${tail}`)) tail += 1;
    const start = row().join(" ");
    expectGone(scanForSecrets(`verdier: ${start} ${tail}`).text, start, start);
  });

  it("med et kort foran i teksten regnes også fortløpende tall etter det", () => {
    // Tallet foran gjør at den vanlige lesningen ikke starter på nytt ved tallene etter kortet. Uten kortdata, som ellers redigerer tallene rett etter et kort.
    let first = 4000;
    const row = (): number[] => numbers(first, [1, 1, 1]);
    const last = VISA.slice(-4);
    while (!luhn(row().join("")) || luhn(`${last}${row().slice(0, 3).join("")}`)) first += 1;
    const text = `77777 ${VISA} ${row().join(" ")}`;
    const found = scanSecretSpans(text, { cardData: false }).filter((span) => span.kind === "card_number");
    expect(found.map((span) => text.slice(span.start, span.end))).toEqual([VISA, row().join(" ")]);
  });

  it("fortløpende tall rett foran et kort etter mange korte tall: kortet redigeres", () => {
    let first = 4000;
    const row = (): number[] => numbers(first, [1, 1, 1]);
    while (!luhn(row().join(""))) first += 1;
    const text = `11 22 33 44 55 66 77 ${row().join(" ")} ${VISA} 1500`;
    expectGone(scanForSecrets(text).text, VISA, text);
  });

  it("andre gruppestørrelser enn fire omfattes ikke av unntaket", () => {
    let first = 40000;
    const row = (): number[] => numbers(first, [1, 1]);
    while (!luhn(row().join("")) || luhn(`12${row().join("")}`)) first += 1;
    const five = row().join(" ");
    expectGone(scanForSecrets(`verdier: 12 ${five}`).text, five, five);
  });
});

describe("kortnummer på linjer med andre tall", () => {
  const solid = VISA.replaceAll(" ", "");
  const group = (...sizes: number[]): string => {
    let at = 0;
    return sizes.map((size) => solid.slice(at, (at += size))).join(" ");
  };
  const SHAPES: readonly string[] = [VISA, CARDS[3]![1], group(8, 8), group(4, 4, 8), group(4, 12)];
  const CODE = "987";
  const EXPIRY = ["12", "27"].join("/");
  /** [foran, bak, det i tillegg til nummeret som ikke skal stå igjen] */
  const LINES: ReadonlyArray<[string, string, readonly string[]]> = [
    ["2026-12-24 ", "", []],
    ["24-12-2026 ", " 1230 1500", []],
    ["2026-12-24 10 ", ` ${EXPIRY} ${CODE}`, [EXPIRY, CODE]],
    ["ordre 12345678 ", ` ${EXPIRY} ${CODE}`, [EXPIRY, CODE]],
    ["ref 1234567 ", " takk", []],
    ["tlf +47 91 23 45 67 ", ` ${EXPIRY}`, [EXPIRY]],
    ["ring 912 34 567 ", "", []],
    ["0047 9123 4567 ", " 1500", []],
    ["1234 5678 ", ` 12 27 ${CODE}`, [CODE]],
    ["1042 ", " 1230 1500 2000", []],
    ["3 ", ` 1230 1500 2000 ${CODE}`, []],
    ["24.12.2026 ", " 1230 1500 2000", []],
    ["0047 9123 4567 ", " 2026-12-24", []],
    ["linje 4 7 24-12-2026 ", " 1230 1500", []],
    ["1001 1002 1003 1004 ", " 1500", []],
    ["1001 1002 1003 1004 1005 1006 ", "", []],
    ["24.12.2026 ", " 1230 1500 2000 1001 1002", []],
    ["101 1001 1002 1003 ", " 1500", []],
    ["1042 ", " 1230 1500 2000 1001 1002", []],
    ["0047 9123 4567 ", " 1230 1500 2000", []],
    ["2026-4821 ", ` 1230 1500 2000 ${CODE}`, []],
    ["1001 1002 1003 1004 1005 ", " 1230 1500", []],
    ["47 91 23 45 67 1001 1002 1003 ", " 1500 1600", []],
    // Seks korte tall foran er ikke nok til å være en liste.
    ["11 22 33 44 55 66 1001 1002 ", " 1500 1600", []],
    // Mange korte tall foran (som i en portliste), men ikke firesifrede tall tett på begge sider.
    ["11 22 33 44 55 66 77 1001 ", " 1500 1600", []],
    ["11 22 33 44 55 66 77 1001 1002 12 ", " 1500 1600", []],
    ["11 22 33 44 55 66 77 7001 7002 ", " 150 1600", []],
    ["11 22 33 44 55 66 77 1001 1002 1003 ", ", 1500 1600", []],
    ["11 22 33 44 55 66 77 88 1001 ", " 1500 1600", []]
  ];
  const sinks = (text: string): string[] => [scanForSecrets(text).text, redactForLog(text), redactLogText(text), JSON.stringify(scanStructuredForSecrets({ linje: text }).value)];

  it.each(LINES)("linje %#", (before, after, rest) => {
    for (const card of SHAPES) {
      const text = `${before}${card}${after}`;
      expect(scanForSecrets(text).findings.map((f) => f.kind), text).toContain("card_number");
      for (const out of sinks(text)) {
        expectGone(out, card, text);
        for (const part of rest) expect(out, text).not.toContain(part);
      }
    }
  });

  it("to kort etter hverandre med tall rundt", () => {
    for (const before of ["", "2026-12-24 ", "ordre 12345678 "]) {
      for (const [after, gone] of [[" 1230 1500", "1500"], [` 1230 ${CODE}`, CODE]] as const) {
        const text = `${before}${VISA} ${VISA}${after}`;
        for (const out of sinks(text)) {
          expectGone(out, VISA, text);
          if (before === "ordre 12345678 ") expect(out, text).not.toContain(gone);
        }
      }
    }
  });

  it("to kort etter hverandre bak mange korte tall, med et firesifret tall etter: begge er kort", () => {
    // Uten kortdata (slik den strukturerte skanningen gjør noen ganger), som ellers redigerer sifrene rett etter det første kortet.
    const text = `11 22 33 44 55 66 77 ${VISA} ${VISA} 1500`;
    const found = scanSecretSpans(text, { cardData: false }).filter((span) => span.kind === "card_number");
    const exposed = [...text].filter((_c, at) => !found.some((span) => span.start <= at && at < span.end)).join("");
    expectGone(exposed, VISA, text);
    for (const out of sinks(text)) expectGone(out, VISA, text);
  });

  it("andre grupperinger enn fire og fire midt i en lang rekke", () => {
    for (const card of [group(8, 8), group(4, 4, 8), group(4, 12), CARDS[3]![1]]) {
      for (const text of [`0047 9123 4567 ${card} 1230 1500 2000`, `11 22 33 44 55 66 77 1001 1002 ${card} 1500 1600`]) {
        for (const out of sinks(text)) expectGone(out, card, text);
      }
    }
  });

  it("en portliste med små tall mellom de store står uendret", () => {
    const text = "for port in 22 53 80 111 139 443 25 3306 4001 5000 5001 5432 8080 9999; do";
    expect(scanForSecrets(text).text).toBe(text);
  });
});

describe("utløp og kode blant andre tall", () => {
  const sinks = (text: string): string[] => [scanForSecrets(text).text, redactForLog(text), redactLogText(text), JSON.stringify(scanStructuredForSecrets({ linje: text }).value), JSON.stringify(scanStructuredForSecrets({ a: text, b: "x" }).value)];
  const CODE = "987";
  const EXPIRY = ["11", "34"].join(" ");
  /** Andre tall som gir overlappende treff med kortet. */
  const three = (): string => {
    for (let third = 9000; third < 10_000; third += 1) if (luhn(`12345678${third}${VISA.slice(0, 4)}`)) return `1234 5678 ${third}`;
    throw new Error("no numbers");
  };

  it("kort med overlappende treff: utløp og kode redigeres", () => {
    // Kort og måned velges slik at kortet og tallene rundt gir flere overlappende treff.
    const pick = (): { card: string; month: string } => {
      for (let n = 0; n < 1000; n += 1) {
        const card = withCheck(`41115500${String(n).padStart(4, "0")}000`);
        for (let m = 1; m <= 12; m += 1) {
          const month = String(m).padStart(2, "0");
          const rest = `${card.slice(4)}${month}`;
          if (luhn(rest) && !luhn(`${rest}33`) && !luhn(`${rest}33${CODE}`)) return { card: fours(card), month };
        }
      }
      throw new Error("no card");
    };
    const { card, month } = pick();
    const text = `${three()} ${card} ${month} 33 ${CODE}`;
    for (const out of sinks(text)) {
      expectGone(out, card, text);
      expect(out, text).not.toMatch(/(?<!\d)33(?!\d)/);
      expect(out, text).not.toContain(CODE);
    }
  });

  it("kort og nummererte verdier i samme tekst: utløp og kode redigeres", () => {
    let first = 6000;
    const row = (): number[] => [first, first + 1, first + 2, first + 3];
    while (!luhn(row().join(""))) first += 1;
    const text = `kort ${VISA}, ref 7 ${row().join(" ")} ${EXPIRY} ${CODE}`;
    for (const out of sinks(text)) {
      expectGone(out, VISA, text);
      expect(out, text).not.toContain(EXPIRY);
      expect(out, text).not.toContain(CODE);
    }
  });

  it.each([`ref 7 ${[6009, 6010, 6011, 6012].join(" ")}`, three(), `ordre ${three()}`])("tilfelle %#: kort, utløp og kode redigeres", (before) => {
    const text = `${before} ${VISA} ${EXPIRY} ${CODE}`;
    for (const out of sinks(text)) {
      expectGone(out, VISA, text);
      expect(out, text).not.toContain(EXPIRY);
      expect(out, text).not.toContain(CODE);
    }
  });
});

describe("samme resultat ved gjentatt skanning", () => {
  it.each(CARDS)("%s", (_name, card) => {
    for (const text of [`kort ${card} 123`, `12 ${card} 12/27`, `password: ${card}`, `${card} 12 27 takk`]) {
      const once = scanForSecrets(text).text;
      expect(scanForSecrets(once).text, text).toBe(once);
    }
  });
});

/** Sjekksifferet som gjør `body` til et nummer som består Luhn. */
const withCheck = (body: string): string => {
  for (let d = 0; d < 10; d += 1) if (luhn(`${body}${d}`)) return `${body}${d}`;
  throw new Error("no check digit");
};
const fours = (digits: string): string => (digits.match(/.{1,4}/g) as string[]).join(" ");

describe("overlappende og sammenlimte treff", () => {
  it("et firesifret tall foran som går opp med de tre første gruppene: hele kortet redigeres", () => {
    const first12 = VISA.replaceAll(" ", "").slice(0, 12);
    let lead = 4000;
    while (!luhn(`${lead}${first12}`)) lead += 1;
    const r = scanForSecrets(`${lead} ${VISA} 123`);
    expect(r.text).not.toContain("1111");
    expect(r.text).not.toContain("4111");
  });

  it("to kort rett etter hverandre gir én markør", () => {
    expect(scanForSecrets(`${VISA} ${VISA}`).text).toBe("[REDACTED:card_number]");
  });

  it("et kort etter et passordnavn redigeres i sin helhet", () => {
    const groups = fours(withCheck("411112345500000")).split(" ");
    let tail = 1000;
    while (!luhn(`${groups[2]}${groups[3]}6789${tail}`)) tail += 1;
    const text = `password: ${groups.join(" ")} 6789 ${tail}`;
    for (const out of [scanForSecrets(text).text, redactForLog(text), JSON.stringify(scanStructuredForSecrets({ linje: text }).value)]) {
      for (const group of groups) expect(out, text).not.toContain(group);
    }
  });

  it("en kode foran et kort gir en markør for koden og en for kortet", () => {
    const code = "480000";
    expect(scanForSecrets(`engangskode: ${code} ${VISA} sendt`).text).toBe("engangskode: [REDACTED:spoken_code] [REDACTED:card_number] sendt");
  });
});

describe("det som ikke er et kort blant andre tall", () => {
  it("uten utstedersiffer", () => {
    const other = fours(withCheck("111111111111111"));
    let suffix = 100;
    while (luhn(`${other}${suffix}`.replace(/\D/g, ""))) suffix += 1;
    const text = `${other} ${suffix}`;
    expect(scanForSecrets(text).text).toBe(text);
  });

  it("tolv sifre i grupper på fire", () => {
    const text = `${fours(withCheck("41111111111"))} stk`;
    expect(scanForSecrets(text).text).toBe(text);
  });

  it("sifrene i en UUID", () => {
    const uuid = ["41111111", "1111", "1111", "8111", "111111111111"].join("-");
    expect(scanForSecrets(`ref ${uuid} ok`).text).toBe(`ref ${uuid} ok`);
  });
});

describe("vanlige tall er uendret", () => {
  it.each([
    "Møtet er 2026-12-24 15:32:01",
    "2026-12-24T15:32:01.123456+01:00",
    "24.12.2026 kl 10 til 12",
    "Ring +47 912 34 567 eller 48 76 54 32 1",
    "Telefon 0047 91 23 45 67",
    "Beløp kr 4 500 000,00 (inkl. mva 900 000)",
    "Kontonummer 1503 12 34567 og org.nr. 923 456 789",
    "Ordre 2026-001234 og 2026-001235, faktura 100200300",
    "UUID 11111111-2222-3333-4444-555555555555",
    "id=123e4567-e89b-12d3-a456-426614174000",
    "IPv4 192.168.100.200 port 8080",
    "Ordrenummer 123456 7890123 sendt",
    "Årene 2019 2020 2021 2022 2023 er fine",
    "Versjon 4.5.6 bygget 1766620800 ms"
  ])("%s", (text) => {
    expect(scanForSecrets(text).findings).toEqual([]);
  });

  it("en dato etter et kort blir stående", () => {
    const date = "2026-12-24";
    expect(scanForSecrets(`kort ${VISA} ${date}`).text).toContain(date);
  });

  it("måned og år i en dato står når nummeret har tatt med dagen", () => {
    // Dagen velges slik at nummeret og dagen sammen består kontrollsifferet.
    const solid = VISA.replaceAll(" ", "");
    const day = Array.from({ length: 28 }, (_, i) => String(i + 1).padStart(2, "0")).find((d) => luhn(`${solid}${d}`)) as string;
    for (const year of ["2028", "28"]) {
      const out = scanForSecrets(`kort ${solid} ${day}.10.${year} kl 12`).text;
      expect(out, out).toContain(`.10.${year} kl 12`);
    }
  });
});

describe("kort og kortdata i loggtekst", () => {
  const CODE = "987";
  const EXPIRY = ["11", "34"].join(" ");
  const wide = (value: string): string => value.replace(/\d/g, (d) => String.fromCharCode(0xff10 + Number(d)));
  const gone = (text: string): void => {
    const out = redactLogText(text);
    for (const group of VISA.split(" ")) for (const part of [group, wide(group)]) expect(out, text).not.toContain(part);
    for (const part of [CODE, EXPIRY]) expect(out, text).not.toContain(part);
  };

  it.each(["password: ", "token: ", "API_KEY: ", "API_KEY=", "Bearer "])("tilfelle %#: kort, utløp og kode redigeres", (before) => {
    gone(`${before}${VISA} ${EXPIRY} ${CODE}`);
    gone(`${before}${wide(VISA)} ${CODE}`);
  });

  it("utløp og kode på neste linje redigeres", () => {
    gone(`Authorization: ${VISA}\n${EXPIRY} ${CODE}`);
  });

  it("utløp og kode etter andre tall redigeres", () => {
    gone(`password: ${VISA} ${[3016, 3017, 3018, 3019].join(" ")} ${EXPIRY} ${CODE}`);
  });

  it("markørene følger typen", () => {
    expect(redactLogText(`password: ${VISA} 12/27 ${CODE}`)).toBe("password: [REDACTED] [REDACTED:card_number] [REDACTED:card_data]");
    expect(redactLogText(`Authorization: ${VISA}\n12/27 ${CODE}`)).toBe("Authorization: [REDACTED]\n[REDACTED:card_data]");
  });

  it("tekst etter kortet står igjen", () => {
    const out = redactLogText(`password: ${VISA} 12/27 ${CODE} ble avvist, prøv igjen i morgen`);
    expect(out.endsWith(" ble avvist, prøv igjen i morgen"), out).toBe(true);
  });
});

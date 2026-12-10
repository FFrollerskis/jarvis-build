import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEVICE_ID_MAX_LENGTH, MC_DEVICE_TRUST_ENV } from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { parseDeviceTrustCliArgs, runDeviceTrustCli, terminalSafe } from "../src/device-trust-cli.ts";

/**
 * WP-MC4a fiks-runde 2 (N-L4, N-L1, og CLI-delen av N-H1): eier-CLI-en mot EKTE Postgres med en ADMIN-pool.
 *  - N-L4: DB-hentede id-er med styretegn (ESC, linjeskift, CR, retningsstyring, usynlige tegn, DEL, C1, tag-tegn) forfalsker aldri eierens utskrift: hver linje er fri for slike tegn, ingen ekstra linjer oppstår, og tegnene vises som `\u{hex}` (æøå og emoji vises uendret).
 *  - N-L1: `set-state --to limited` lover ikke lenger «aldri klasse D»: den sier ærlig at signering av klasse D-godkjenninger og bildeopplasting er PARTIAL til MC-7, og anbefaler tilbakekalling for en mistenkt enhet.
 *  - N-H1: `--device` er et OPPSLAG og har ingen øvre grense (en eldre id utover taket på 512 tegn kan nedgraderes); en id på selve taket (512, inkompressibel) virker i `status` og `set-state`.
 *  - N2-L3 (fiks-runde 3): planteksten og MERK-linjen sier at `limited` håndheves først med `enforce` (observe logger kun), at MC-7-unntaket gjelder også med enforce, og at NAS-CLI kun har revoke-all.
 *  - N2-I4 (fiks-runde 3): et uventet unntak fra tjenestekallet i `set-state` skrives ut REDIGERT som en avvisning (exit 3), ikke ubeskyttet til Node.
 * Kontrolltegn bygges med `String.fromCharCode`/`fromCodePoint` (ingen rå kontrolltegn i kildekoden).
 */
const OWNER = "p-fix2cli-owner";
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let n = 0;
const pemOf = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();
const cp = (code: number): string => String.fromCodePoint(code);
const ESC = cp(0x1b);

/** Deterministisk, INKOMPRESSIBEL tekst (SHA-256-blokker i base64url). */
function incompressible(length: number, seed: string): string {
  let out = "";
  for (let i = 0; out.length < length; i += 1) out += createHash("sha256").update(`${seed}:${i}`).digest("base64url");
  return out.slice(0, length);
}
/** Uavhengig orakel (ikke importert fra kildekoden): inneholder teksten et tegn som kan forfalske en terminalutskrift? */
function hasUnsafe(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) as number;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || (code >= 0x200b && code <= 0x200f) || (code >= 0x2028 && code <= 0x202e) || (code >= 0x2060 && code <= 0x206f) || code === 0xfeff || (code >= 0xe0000 && code <= 0xe007f) || (code >= 0xd800 && code <= 0xdfff)) return true;
  }
  return false;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-fix2cli-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 6 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [OWNER]);
}, 240_000);
afterAll(async () => { await admin?.end(); await stop?.(); }, 120_000);

async function cli(argv: string[]): Promise<{ code: number; outLines: string[]; errLines: string[]; out: string; err: string }> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const code = await runDeviceTrustCli(argv, { owner: { owner_person_id: OWNER, owner_tenant_id: "t-eier" }, pool: admin, io: { out: (l) => outLines.push(l), err: (l) => errLines.push(l) } });
  return { code, outLines, errLines, out: outLines.join("\n"), err: errLines.join("\n") };
}
async function newTenant(): Promise<string> {
  n += 1;
  const t = `t-fix2cli-${n}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member')", [OWNER, t]);
  return t;
}
async function addDevice(tenant: string, id: string): Promise<void> {
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4)", [id, tenant, OWNER, pemOf(generateKeyPairSync("ed25519"))]);
}
const state = async (id: string): Promise<string> => (await admin.query("SELECT trust_state FROM devices WHERE device_id = $1", [id])).rows[0].trust_state as string;

describe("terminalSafe: styre-, retnings- og usynlige tegn vises som \\u{hex}; alt annet er uendret", () => {
  it("trygge tegn (ASCII, mellomrom, æøå, kinesiske tegn, emoji som surrogatpar) er uendret", () => {
    for (const safe of ["", "x", "Min iPhone", "telefon-æøå", "中文", "tenant-1: 5 enheter", "a/b", "a'b\"c", cp(0x1f600), `x${cp(0x1f600)}y`]) expect(terminalSafe(safe), safe).toBe(safe);
  });

  it("hvert styretegn og usynlig tegn vises som \\u{hex}: C0 (ESC, linjeskift, CR, tab, NUL), DEL, C1 (CSI), myk bindestrek, retningsstyring, nullbredde, linje- og avsnittsskille, ordfuge, BOM og tag-tegn", () => {
    const cases: Array<[number, string]> = [
      [0x1b, "\\u{1b}"], [0x0a, "\\u{a}"], [0x0d, "\\u{d}"], [0x09, "\\u{9}"], [0x00, "\\u{0}"], [0x1f, "\\u{1f}"], [0x7f, "\\u{7f}"], [0x80, "\\u{80}"], [0x9b, "\\u{9b}"], [0x9f, "\\u{9f}"],
      [0xad, "\\u{ad}"], [0x61c, "\\u{61c}"], [0x180e, "\\u{180e}"], [0x200b, "\\u{200b}"], [0x200d, "\\u{200d}"], [0x200e, "\\u{200e}"], [0x200f, "\\u{200f}"],
      [0x2028, "\\u{2028}"], [0x2029, "\\u{2029}"], [0x202a, "\\u{202a}"], [0x202e, "\\u{202e}"], [0x2060, "\\u{2060}"], [0x2066, "\\u{2066}"], [0x2069, "\\u{2069}"], [0x206f, "\\u{206f}"], [0xfeff, "\\u{feff}"],
      [0xfff9, "\\u{fff9}"], [0xfffb, "\\u{fffb}"], [0xe0000, "\\u{e0000}"], [0xe0041, "\\u{e0041}"], [0xe007f, "\\u{e007f}"]
    ];
    for (const [code, expected] of cases) {
      expect(terminalSafe(`a${cp(code)}b`), `U+${code.toString(16)}`).toBe(`a${expected}b`);
    }
    // grensene rett utenfor: U+0020 (mellomrom), U+00A0..U+00AC og U+00AE (trygge), U+200A, U+2030, U+205F, U+FFFC, U+E0080 forblir uendret
    for (const code of [0x20, 0x7e, 0xa0, 0xa1, 0xac, 0xae, 0x200a, 0x2030, 0x205f, 0x2070, 0xfefe, 0xfff8, 0xfffc, 0xe0080]) expect(terminalSafe(cp(code)), `U+${code.toString(16)}`).toBe(cp(code));
  });

  it("en enslig surrogat (ugyldig UTF-16) vises som \\u{hex}, et gyldig surrogatpar beholdes, og et blandet innslag skrives uten at noe rå styretegn gjenstår", () => {
    const lone = String.fromCharCode(0xd800);
    expect(terminalSafe(`a${lone}b`)).toBe("a\\u{d800}b");
    expect(terminalSafe(`a${String.fromCharCode(0xdc00)}b`)).toBe("a\\u{dc00}b");
    expect(terminalSafe(`${cp(0x1f600)}${lone}`)).toBe(`${cp(0x1f600)}\\u{d800}`);
    const hostile = `x${ESC}[31m${cp(0x0a)}fake${cp(0x202e)}${lone}${cp(0xe0041)}ø`;
    const safe = terminalSafe(hostile);
    expect(hasUnsafe(safe)).toBe(false);
    expect(safe).toBe("x\\u{1b}[31m\\u{a}fake\\u{202e}\\u{d800}\\u{e0041}ø");
  });
});

describe("N-L4: `status` og `set-state` skriver aldri et rått styretegn fra en DB-hentet id", () => {
  const HOSTILE: Array<[string, string]> = [
    ["ESC (farge)", `esc-${ESC}[31mRED${ESC}[0m`],
    ["linjeskift med forfalsket enhetslinje", `nl-a${cp(0x0a)}  forged-device  person=x  type=iphone (enrollment_ticket)  nøkkel=ja${cp(0x0a)}    tillit=trusted (default/initial_enrollment, endret -)  posture: ingen`],
    ["CR (overskriver linjen)", `cr-a${cp(0x0d)}overwritten`],
    ["retningsstyring (U+202E)", `bidi-evil${cp(0x202e)}gpj.exe`],
    ["nullbreddemellomrom", `inv${cp(0x200b)}isible`],
    ["linjeskille (U+2028)", `ls-a${cp(0x2028)}b`],
    ["DEL", `del-a${cp(0x7f)}b`],
    ["C1 (CSI U+009B)", `c1-a${cp(0x9b)}31m`],
    ["tag-tegn (U+E0041)", `tag-a${cp(0xe0041)}b`],
    ["tab", `tab-a${cp(0x09)}b`]
  ];

  it("status: hver linje er fri for forfalskende tegn, ingen ekstra linjer oppstår (en id med linjeskift gir fortsatt nøyaktig to linjer), tegnene vises som \\u{hex}, og vanlige id-er (mellomrom, æøå, emoji) vises uendret", async () => {
    const t = await newTenant();
    const plain = [`Min iPhone æøå ${cp(0x1f600)}`, "vanlig-enhet"];
    for (const [, id] of HOSTILE) await addDevice(t, id);
    for (const id of plain) await addDevice(t, id);
    const result = await cli(["status", "--tenant", t]);
    expect(result.code).toBe(0);
    for (const line of [...result.outLines, ...result.errLines]) expect(hasUnsafe(line), line.slice(0, 80)).toBe(false);
    // tom linje + overskrift + (2 linjer pr enhet) + tom linje: et linjeskift i en id gir ALDRI en ekstra linje
    expect(result.outLines).toHaveLength(2 + 2 * (HOSTILE.length + plain.length) + 1);
    expect(result.out).not.toMatch(/^ {2}forged-device/m);
    expect(result.outLines.filter((l) => l.startsWith("  forged-device"))).toEqual([]);
    for (const expected of ["\\u{1b}[31mRED", "\\u{a}  forged-device", "cr-a\\u{d}overwritten", "bidi-evil\\u{202e}gpj.exe", "inv\\u{200b}isible", "ls-a\\u{2028}b", "del-a\\u{7f}b", "c1-a\\u{9b}31m", "tag-a\\u{e0041}b", "tab-a\\u{9}b"]) {
      expect(result.out, expected).toContain(expected);
    }
    for (const id of plain) expect(result.out, id).toContain(id);
  });

  it("set-state: plan, avvisning og utførelse med en fiendtlig id skriver aldri et rått styretegn (også feilmeldingen for en ukjent id)", async () => {
    const t = await newTenant();
    const hostile = `ss-${ESC}]0;tittel${cp(0x07)}${cp(0x0a)}Utført: trusted -> limited`;
    await addDevice(t, hostile);
    const plan = await cli(["set-state", "--tenant", t, "--device", hostile, "--to", "limited"]);
    expect(plan.code).toBe(0);
    for (const line of [...plan.outLines, ...plan.errLines]) expect(hasUnsafe(line), line.slice(0, 80)).toBe(false);
    expect(plan.out).toContain("ss-\\u{1b}]0;tittel\\u{7}\\u{a}Utført: trusted -> limited");
    // en dry-run har ingen ekte «Utført»-linje, og linjeskiftet i id-en kan ikke forfalske en
    expect(plan.outLines.some((l) => l.startsWith("Utført"))).toBe(false);
    expect(await state(hostile)).toBe("trusted");
    const done = await cli(["set-state", "--tenant", t, "--device", hostile, "--to", "limited", "--confirm", t]);
    expect(done.code).toBe(0);
    for (const line of [...done.outLines, ...done.errLines]) expect(hasUnsafe(line), line.slice(0, 80)).toBe(false);
    expect(await state(hostile)).toBe("limited");
    const ghost = await cli(["set-state", "--tenant", t, "--device", `finnes-ikke-${ESC}[2J${cp(0x0a)}x`, "--to", "limited"]);
    expect(ghost.code).toBe(3);
    for (const line of ghost.errLines) expect(hasUnsafe(line), line.slice(0, 80)).toBe(false);
    expect(ghost.err).toContain("finnes-ikke-\\u{1b}[2J\\u{a}x finnes ikke");
  });

  it("en bruker-oppgitt tenant eller person med styretegn (parse godtar enhver ikke-tom id) vises også escapet i feilen og i planen", async () => {
    const hostileTenant = `t-${ESC}[2J${cp(0x0a)}x`;
    const result = await cli(["revoke-all", "--tenant", hostileTenant, "--scope", "tenant", "--reason", "x"]);
    expect(result.code).toBe(3);
    for (const line of [...result.outLines, ...result.errLines]) expect(hasUnsafe(line), line.slice(0, 80)).toBe(false);
    expect(result.out).toContain("t-\\u{1b}[2J\\u{a}x");
  });
});

describe("N-L1: set-state sier ærlig hva `limited` ikke dekker før MC-7", () => {
  it("planen for --to limited nevner at klasse D-godkjenninger og bildeopplasting fortsatt kan signeres (PARTIAL til MC-7) og anbefaler tilbakekalling; den lover ikke lenger «aldri klasse D»; --to trusted har ingen slik advarsel", async () => {
    const t = await newTenant();
    const id = "n-l1-enhet";
    await addDevice(t, id);
    const down = await cli(["set-state", "--tenant", t, "--device", id, "--to", "limited"]);
    expect(down.code).toBe(0);
    expect(down.out).toContain("UNNTAK til MC-7");
    expect(down.out).toContain("klasse D-godkjenninger og bildeopplasting");
    expect(down.out).toContain("tilbakekall den (revoke-all)");
    expect(down.out).not.toMatch(/aldri klasse D/i);
    const up = await cli(["set-state", "--tenant", t, "--device", id, "--to", "trusted"]);
    expect(up.out).not.toContain("UNNTAK til MC-7");
  });
});

describe("N2-L3 (fiks-runde 3): `limited` håndheves først med `enforce`; `observe` logger kun; NAS-CLI har kun revoke-all", () => {
  it("planen for --to limited sier at sesjons- og grant-nektelsen gjelder med enforce, at observe kun logger, at unntaket til MC-7 gjelder også med enforce, og at NAS-CLI kun har revoke-all (ikke en enkelt-enhet-revoke); den gamle ubetingede «limited = ingen sesjon» er borte", async () => {
    const t = await newTenant();
    const id = "n2-l3-enhet";
    await addDevice(t, id);
    const down = await cli(["set-state", "--tenant", t, "--device", id, "--to", "limited"]);
    expect(down.code).toBe(0);
    expect(down.out).toContain("Med enforce gir limited ingen sesjon");
    expect(down.out).toContain("med observe logges det kun, og ingenting nektes");
    expect(down.out).toContain("UNNTAK til MC-7 (PARTIAL), også med enforce");
    expect(down.out).toContain("NAS-CLI har kun revoke-all (alle enheter i omfanget), ikke en enkelt-enhet-revoke");
    expect(down.out).toContain("verktøyet revoke_device");
    expect(down.out).not.toMatch(/limited = ingen sesjon/);
  });

  it("MERK-linjen (i begge retninger) sier at tilstanden håndheves først med enforce og at observe kun logger device.trust_would_deny og nekter ingenting; den gamle «observe eller enforce» er borte", async () => {
    const t = await newTenant();
    const id = "n2-l3-merk";
    await addDevice(t, id);
    const merk = `håndheves i utstedelse, verify og org-switch først når api og worker kjører med ${MC_DEVICE_TRUST_ENV}=enforce; observe logger kun (device.trust_would_deny) og nekter ingenting`;
    const plan = await cli(["set-state", "--tenant", t, "--device", id, "--to", "limited"]);
    expect(plan.out).toContain(merk);
    expect(plan.out).not.toMatch(/observe eller enforce/);
    // nedgrader av en ekte, så gjenopprett: planen for --to trusted skriver samme MERK-linje (og ingen MC-7-advarsel)
    expect((await cli(["set-state", "--tenant", t, "--device", id, "--to", "limited", "--confirm", t])).code).toBe(0);
    const restore = await cli(["set-state", "--tenant", t, "--device", id, "--to", "trusted"]);
    expect(restore.out).toContain(merk);
    expect(restore.out).not.toMatch(/observe eller enforce/);
    expect(restore.out).not.toContain("UNNTAK til MC-7");
  });
});

describe("N2-I4 (fiks-runde 3): et uventet unntak fra tjenestekallet i set-state skrives ut REDIGERT som en avvisning (exit 3), ikke ubeskyttet til Node", () => {
  it("en databasefeil (trigger) under selve overgangen gir exit 3 med «avvist:», tokenet er borte (skann først, kutt etterpå), og enheten er uendret (transaksjonen er rullet tilbake)", async () => {
    const t = await newTenant();
    const id = "n2-i4-enhet";
    await addDevice(t, id);
    const token = `${["gh", "p_"].join("")}${["AbCdEfGhIj", "KlMnOpQrSt", "UvWxYz0123", "456789ab"].join("")}`;
    const message = `${"x".repeat(284)} ${token} slutt`;
    await admin.query(`CREATE OR REPLACE FUNCTION zz_fix3cli_leak() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.tenant_id = '${t}' THEN RAISE EXCEPTION '%', '${message}'; END IF; RETURN NEW; END $$`);
    await admin.query("CREATE TRIGGER zz_fix3cli_leak_trg BEFORE INSERT ON audit_events FOR EACH ROW WHEN (NEW.type = 'device.trust_changed') EXECUTE FUNCTION zz_fix3cli_leak()");
    try {
      const r = await cli(["set-state", "--tenant", t, "--device", id, "--to", "limited", "--confirm", t]);
      expect(r.code).toBe(3);
      expect(r.err).toContain("avvist:");
      expect(r.err).toContain("ingenting er endret");
      expect(r.err).not.toContain(token);
      expect(r.err).not.toContain(token.slice(0, 12));
      expect(r.err).toMatch(/REDACTED/i);
      expect(r.out).not.toContain("Utført");
      expect(await state(id)).toBe("trusted");
    } finally {
      await admin.query("DROP TRIGGER zz_fix3cli_leak_trg ON audit_events");
    }
    // uten feilen virker samme kommando
    expect((await cli(["set-state", "--tenant", t, "--device", id, "--to", "limited", "--confirm", t])).code).toBe(0);
    expect(await state(id)).toBe("limited");
  });
});

describe("N-H1 (CLI): --device er et oppslag uten øvre grense; en id på taket virker", () => {
  it("parse godtar en --device på 513, 2000 og 20 000 tegn (en eldre enhet utover taket skal kunne nedgraderes), men aldri tom", () => {
    for (const length of [DEVICE_ID_MAX_LENGTH, DEVICE_ID_MAX_LENGTH + 1, 2000, 20_000]) {
      expect(parseDeviceTrustCliArgs(["set-state", "--tenant", "t", "--device", "q".repeat(length), "--to", "limited"]).flags["device"]).toHaveLength(length);
    }
    expect(() => parseDeviceTrustCliArgs(["set-state", "--tenant", "t", "--device", "", "--to", "limited"])).toThrow();
  });

  it("status og set-state virker for en id på taket (512 inkompressible tegn) og for en eldre id på 2000 inkompressible tegn (rå SQL): nedgradering, gjenoppretting og utlisting", async () => {
    const t = await newTenant();
    const ids = [incompressible(DEVICE_ID_MAX_LENGTH, "cli-512"), incompressible(2000, "cli-2000")];
    for (const id of ids) await addDevice(t, id);
    const status = await cli(["status", "--tenant", t]);
    expect(status.code).toBe(0);
    for (const id of ids) expect(status.out, `${id.length}`).toContain(id);
    for (const id of ids) {
      const down = await cli(["set-state", "--tenant", t, "--device", id, "--to", "limited", "--confirm", t]);
      expect(down.code, `${id.length}: ${down.err}`).toBe(0);
      expect(down.out).toContain("Utført: trusted -> limited");
      expect(await state(id)).toBe("limited");
      const up = await cli(["set-state", "--tenant", t, "--device", id, "--to", "trusted", "--confirm", t]);
      expect(up.code, `${id.length}: ${up.err}`).toBe(0);
      expect(await state(id)).toBe("trusted");
    }
  });
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { RecordingVaultSignalSink } from "../../../modules/core/test/support/vault-v2-fakes.ts";
import { startMc3Db, type Mc3Db } from "../../../modules/core/test/support/wpmc3-fix1-db.ts";
import { runVaultRefsCli, type VaultRefsCliContext } from "../src/vault-refs-cli.ts";

/**
 * WP-MC5b fiksrunde 1 (A-L3, B-L7, B-L8 og nodbremsens exit-kode): register-CLI-en mot EKTE Postgres med en ADMIN-pool.
 *  - A-L3: dry-run kjorer `SET CONSTRAINTS ALL IMMEDIATE` FOR tilbakerullingen, sa de utsatte hendelsesvaktene evalueres: det som en ekte kjoring avviser (exit 3), er ikke «lovlig» i dry-run.
 *  - B-L7: `retire` av et ref med statisk navn frigir navnet til den eldre stien: advarsel og en ekstra, typet bekreftelse (`--confirm-name`); for et tilbakekalt ref en egen advarsel.
 *  - B-L8: `revoke` av et ref med statisk navn peker pa `revoke_credential` (kall tilbake nokkelen ogsa).
 *  - en nodbrems-plan med en feilet rad gir exit 3 og utfores ikke.
 * Rod-forst: mot 4581553a ga dry-run exit 0 der den ekte kjoringen ga exit 3 (reviewerprobe CLI1), og `retire` av et tilbakekalt navn krevde ingen ekstra bekreftelse.
 */
const NOW = new Date("2026-12-01T12:00:00.000Z");
const T = "tenant-fix1-cli";
const OWNER = "person-fix1-owner";
let db: Mc3Db;
let signals: RecordingVaultSignalSink;
let seq = 0;

function context(over: Partial<VaultRefsCliContext>, io: { out: string[]; err: string[] }): VaultRefsCliContext {
  return {
    owner: { owner_person_id: OWNER }, pool: db.admin, env: { JARVIS_MC_VAULT_V2: "observe", JARVIS_ENV: "prod", INFISICAL_ENV: "prod" }, now: () => NOW, signals, io: { out: (l) => void io.out.push(l), err: (l) => void io.err.push(l) }, ...over
  };
}
async function cli(argv: string[], over: Partial<VaultRefsCliContext> = {}): Promise<{ code: number; out: string; err: string }> {
  const io = { out: [] as string[], err: [] as string[] };
  const code = await runVaultRefsCli(argv, context(over, io));
  return { code, out: io.out.join("\n"), err: io.err.join("\n") };
}
const baseRegister = (over: string[] = []): string[] => {
  seq += 1;
  return ["register", "--tenant", T, "--environment", "prod", "--purpose", "payments", "--name", `fix1-key-${seq}`, "--risk-class", "C", "--job-classes", "interactive,background_job", "--last-rotated", "2026-11-20", ...over];
};
async function registerRef(over: string[] = []): Promise<string> {
  const res = await cli([...baseRegister(over), "--confirm", T]);
  expect(res.code, res.err + res.out).toBe(0);
  return (res.out.match(/sref_[a-z2-7]{26}/) as RegExpMatchArray)[0];
}
const statusOf = async (id: string): Promise<string> => (await db.admin.query("SELECT status FROM secret_refs WHERE secret_ref_id = $1", [id])).rows[0].status as string;
const counts = async (): Promise<{ refs: number; events: number; audit: number }> =>
  (await db.admin.query("SELECT (SELECT count(*) FROM secret_refs)::int AS refs, (SELECT count(*) FROM secret_ref_events)::int AS events, (SELECT count(*) FROM audit_events WHERE type LIKE 'vault.%')::int AS audit")).rows[0] as never;

/** En pool som BRYTER en regel i skrivebanen (feilinjeksjon pa DB-grensen): spørringer som matcher `swallow` erstattes av `SELECT 1`, og `fail` kaster for en bestemt rad. */
function faultyPool(over: { swallow?: RegExp; failWhen?: (text: string, values: unknown[]) => boolean }): pg.Pool {
  return {
    connect: async () => {
      const client = await db.admin.connect();
      return {
        query: (text: unknown, values?: unknown) => {
          if (typeof text === "string" && over.swallow?.test(text) === true) return client.query("SELECT 1");
          if (typeof text === "string" && over.failWhen?.(text, (values as unknown[] | undefined) ?? []) === true) return Promise.reject(new Error("connection reset"));
          return client.query(text as never, values as never);
        },
        release: () => client.release()
      };
    }
  } as unknown as pg.Pool;
}

beforeAll(async () => {
  db = await startMc3Db("mc5b-fix1-cli");
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Fix1Cli', 'business')", [T]);
  signals = new RecordingVaultSignalSink();
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("A-L3: dry-run evaluerer de utsatte hendelsesvaktene (SET CONSTRAINTS ALL IMMEDIATE foer tilbakerullingen)", () => {
  const noEvents = /INSERT INTO secret_ref_events/;

  it("register: en registrering uten hendelse er IKKE lovlig i dry-run (exit 3 som ved utforelse), og ingenting blir staaende", async () => {
    const pool = faultyPool({ swallow: noEvents });
    const before = await counts();
    const dry = await cli(baseRegister(), { pool });
    expect(dry.code, dry.err + dry.out).toBe(3);
    expect(dry.err).toContain("avvist: input_invalid (db_check)"); // databasens utsatte vakt (secret_ref_registered_without_event) er avvist som en brutt regel
    expect(dry.out).not.toContain("DRY-RUN: ingenting er skrevet"); // en plan med brutt regel er aldri «lovlig»
    const real = await cli([...baseRegister(), "--confirm", T], { pool });
    expect(real.code).toBe(3);
    expect(await counts()).toEqual(before);
  });

  it("statusskifte (start-rotation): samme sak (hendelseskravet for en statusendring)", async () => {
    const id = await registerRef();
    const pool = faultyPool({ swallow: noEvents });
    const dry = await cli(["start-rotation", "--tenant", T, "--ref", id], { pool });
    expect(dry.code, dry.err + dry.out).toBe(3);
    expect(dry.err).toContain("avvist: input_invalid (db_check)"); // secret_ref_status_change_without_event
    const real = await cli(["start-rotation", "--tenant", T, "--ref", id, "--confirm", id], { pool });
    expect(real.code).toBe(3);
    expect(await statusOf(id)).toBe("active");
  });

  it("uten feil er dry-run uendret: exit 0, planen og bekreftelsesveiledningen, og ingenting skrevet", async () => {
    const before = await counts();
    const dry = await cli(baseRegister());
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("DRY-RUN: ingenting er skrevet");
    expect(await counts()).toEqual(before);
  });
});

describe("B-L7: retire av et ref med statisk navn krever en ekstra, typet bekreftelse (navnet frigis til den eldre stien)", () => {
  it("dry-run viser advarselen og hva som maa skrives; --confirm alene er exit 2; feil navn er exit 2; riktig navn utfoerer", async () => {
    const id = await registerRef(["--credential-ref", "FIX1_RETIRE_ME"]);
    const dry = await cli(["retire", "--tenant", T, "--ref", id, "--reason", "no_longer_needed"]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("ADVARSEL: avviklingen FRIGIR navnet FIX1_RETIRE_ME");
    expect(dry.out).toContain("den eldre verdien for navnet blir brukt igjen");
    expect(dry.out).toContain(`--confirm ${id} --confirm-name FIX1_RETIRE_ME`);
    expect(dry.out).not.toContain("TILBAKEKALT"); // ikke tilbakekalt: ingen ekstra lekkasje-advarsel
    const noName = await cli(["retire", "--tenant", T, "--ref", id, "--reason", "no_longer_needed", "--confirm", id]);
    expect(noName.code).toBe(2);
    expect(noName.err).toContain("--confirm-name må være NØYAKTIG FIX1_RETIRE_ME");
    for (const wrong of ["fix1_retire_me", "FIX1_RETIRE", id, "FIX1_RETIRE_ME "]) {
      const bad = await cli(["retire", "--tenant", T, "--ref", id, "--reason", "no_longer_needed", "--confirm", id, "--confirm-name", wrong]);
      expect(bad.code, wrong).toBe(2);
    }
    expect(await statusOf(id)).toBe("active");
    const ok = await cli(["retire", "--tenant", T, "--ref", id, "--reason", "no_longer_needed", "--confirm", id, "--confirm-name", "FIX1_RETIRE_ME"]);
    expect(ok.code, ok.err).toBe(0);
    expect(await statusOf(id)).toBe("retired");
  });

  it("et TILBAKEKALT ref med statisk navn: egen advarsel om at den lekkede legacy-verdien er i bruk igjen, og samme ekstra bekreftelse", async () => {
    const id = await registerRef(["--credential-ref", "FIX1_LEAKED_NAME"]);
    expect((await cli(["revoke", "--tenant", T, "--ref", id, "--reason", "leak", "--confirm", id])).code).toBe(0);
    const dry = await cli(["retire", "--tenant", T, "--ref", id, "--reason", "superseded"]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("TILBAKEKALT (mistenkt lekkasje)");
    expect(dry.out).toContain("den lekkede legacy-verdien i bruk igjen");
    expect(dry.out).toContain("--confirm-name FIX1_LEAKED_NAME");
    expect((await cli(["retire", "--tenant", T, "--ref", id, "--reason", "superseded", "--confirm", id])).code).toBe(2);
    expect(await statusOf(id)).toBe("revoked");
    expect((await cli(["retire", "--tenant", T, "--ref", id, "--reason", "superseded", "--confirm", id, "--confirm-name", "FIX1_LEAKED_NAME"])).code).toBe(0);
    expect(await statusOf(id)).toBe("retired");
  });

  it("uten statisk navn frigis ingenting til den eldre stien: ingen ekstra bekreftelse (og --confirm-name avvises, aldri stille ignorert); et tilbakekalt ref uten navn faar kun en merknad", async () => {
    const id = await registerRef();
    const withFlag = await cli(["retire", "--tenant", T, "--ref", id, "--reason", "no_longer_needed", "--confirm", id, "--confirm-name", "NOE"]);
    expect(withFlag.code).toBe(2);
    expect(withFlag.err).toContain("--confirm-name gjelder kun et ref med statisk navn");
    expect(await statusOf(id)).toBe("active");
    expect((await cli(["retire", "--tenant", T, "--ref", id, "--reason", "no_longer_needed", "--confirm", id])).code).toBe(0);
    const revokedNoName = await registerRef();
    await cli(["revoke", "--tenant", T, "--ref", revokedNoName, "--reason", "owner_decision", "--confirm", revokedNoName]);
    const dry = await cli(["retire", "--tenant", T, "--ref", revokedNoName, "--reason", "owner_decision"]);
    expect(dry.out).toContain("tilbakekalt og har ikke et statisk navn");
    expect(dry.out).not.toContain("--confirm-name");
    expect((await cli(["retire", "--tenant", T, "--ref", revokedNoName, "--reason", "owner_decision", "--confirm", revokedNoName])).code).toBe(0);
  });

  it("et allerede avviklet ref er en no-op uten ekstra bekreftelse; --confirm-name hoerer kun til retire", async () => {
    const id = await registerRef(["--credential-ref", "FIX1_NOOP_NAME"]);
    await cli(["retire", "--tenant", T, "--ref", id, "--reason", "owner_decision", "--confirm", id, "--confirm-name", "FIX1_NOOP_NAME"]);
    const again = await cli(["retire", "--tenant", T, "--ref", id, "--reason", "owner_decision", "--confirm", id]);
    expect(again.code, again.err).toBe(0);
    expect(again.out).toContain("Ingen endring");
    const other = await cli(["revoke", "--tenant", T, "--ref", id, "--reason", "leak", "--confirm-name", "X"]);
    expect(other.code).toBe(2);
    expect(other.err).toContain("ukjent flagg --confirm-name");
  });
});

describe("B-L8: revoke av et ref med statisk navn peker paa revoke_credential (registeret stopper kun per-org-oppslaget)", () => {
  it("planen sier at den eldre verdien og leverandorens nokkel er uendret og at nokkelen maa kalles tilbake ogsaa", async () => {
    const id = await registerRef(["--credential-ref", "FIX1_REVOKE_NAME"]);
    const dry = await cli(["revoke", "--tenant", T, "--ref", id, "--reason", "leak"]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("KUN løsningen via per-org-registeret");
    expect(dry.out).toContain("FIX1_REVOKE_NAME");
    expect(dry.out).toContain("revoke_credential");
    expect(dry.out).toContain("hos leverandøren/i Infisical");
    const noName = await registerRef();
    const plain = await cli(["revoke", "--tenant", T, "--ref", noName, "--reason", "leak"]);
    expect(plain.out).not.toContain("revoke_credential");
  });
});

describe("nodbremsen (require-rotation): en feilet rad er exit 3 og en plan med feil utfores ikke", () => {
  it("--all med en rad som feiler: dry-run og utforelse gir exit 3 med antallet, og INGEN ref flyttes (planen feilet foerst)", async () => {
    const t = "tenant-fix1-brake";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Brake', 'business')", [t]);
    const mk = async (): Promise<string> => {
      const argv = baseRegister().map((x, i, a) => (a[i - 1] === "--tenant" ? t : x));
      const res = await cli([...argv, "--confirm", t]);
      expect(res.code, res.err).toBe(0);
      return (res.out.match(/sref_[a-z2-7]{26}/) as RegExpMatchArray)[0];
    };
    const ids = [await mk(), await mk(), await mk()];
    const pool = faultyPool({ failWhen: (text, values) => /^UPDATE secret_refs SET status/.test(text) && values[2] === ids[1] });
    const dry = await cli(["require-rotation", "--tenant", t, "--trigger", "leak", "--all"], { pool });
    expect(dry.code, dry.err + dry.out).toBe(3);
    expect(dry.out).toContain("1 FEILET");
    expect(dry.out).not.toContain("DRY-RUN: ingenting er skrevet");
    const real = await cli(["require-rotation", "--tenant", t, "--trigger", "leak", "--all", "--confirm", t], { pool });
    expect(real.code).toBe(3);
    for (const id of ids) expect(await statusOf(id)).toBe("active");
    // uten feilen virker den som for: alle tre flyttes og exit er 0
    const ok = await cli(["require-rotation", "--tenant", t, "--trigger", "leak", "--all", "--confirm", t]);
    expect(ok.code, ok.err + ok.out).toBe(0);
    expect(ok.out).toContain("3 levende refs traff filteret, 3 endret til rotation_required.");
    expect(ok.out).not.toContain("FEILET");
    expect(ok.out).not.toContain("hoppet over");
    for (const id of ids) expect(await statusOf(id)).toBe("rotation_required");
  });
});

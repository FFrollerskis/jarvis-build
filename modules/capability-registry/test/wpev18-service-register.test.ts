import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CAPABILITY_ID_FORMAT } from "@jarvis/contracts";
import { specHash, parseSkillSpec } from "../src/skill.ts";
import { auditRows, countRows, DISCOVERY, EVOLUTION, expectReason, key, LEARNING, nextSlug, OWNER, RELEASE, SEED, specInput, startCtx, SUITE, TENANT_A, TENANT_B, versionView, register, type Ctx } from "./support/harness.ts";

/**
 * WP-EV18 K1/K2/K6: registrering av en NY skill og en NY versjon gjennom tjenesten (ekte embedded Postgres som app-rollen). Klassen utledes fra katalogen (aldri fra kalleren), E3 avvises, identitet og aktørmerking
 * er låst, og samme idempotensnøkkel gir samme resultat uten nye rader.
 */
let ctx: Ctx;
beforeAll(async () => {
  ctx = await startCtx("ev18-register");
}, 120_000);
afterAll(async () => {
  await ctx.db.stop();
});

const registerInput = (over: Record<string, unknown> = {}): Parameters<Ctx["service"]["registerSkill"]>[0] =>
  ({ tenant_id: TENANT_A, actor: DISCOVERY, source: "ev.test", idempotency_key: key("reg"), slug: nextSlug("reg"), version: "1.0.0", spec: specInput(), source_ref: "radar.item-1", ...over }) as Parameters<Ctx["service"]["registerSkill"]>[0];

describe("registerSkill: en ny skill starter alltid i DISCOVERED", () => {
  it("lagrer skill, versjon og første overgang; klassen er utledet fra katalogen", async () => {
    const input = registerInput();
    const result = await ctx.service.registerSkill(input);
    expect(result.ev_capability_id).toMatch(CAPABILITY_ID_FORMAT);
    expect(result.replayed).toBe(false);
    expect(result.classes).toEqual({ risk_class: "A", activation_class: "E1" });
    expect(result.entry.from_state).toBeNull();
    expect(result.entry.to_state).toBe("DISCOVERED");
    expect(result.entry.actor_kind).toBe("discovery");
    expect(result.entry.evidence).toEqual({ kind: "registration", source_ref: "radar.item-1" });

    const view = await ctx.reader.get(TENANT_A, result.ev_capability_id);
    expect(view?.slug).toBe(input.slug);
    expect(view?.origin).toBe("discovered");
    expect(view?.active_version).toBeNull();
    expect(view?.versions).toHaveLength(1);
    const v = view!.versions[0]!;
    expect(v.state).toBe("DISCOVERED");
    expect(v.spec_hash).toBe(specHash(parseSkillSpec(input.spec)));
    expect(v.head_hash).toBe(result.entry.entry_hash);
    expect(v.activation_class).toBe("E1");
  });

  it("er E2 når verktøyet skriver, sender eller har utgående nett (utledet, ikke hevdet)", async () => {
    const write = await ctx.service.registerSkill(registerInput({ spec: specInput({ tool_refs: [{ tool_id: "notes", action: "write_note" }] }) }));
    expect(write.classes).toEqual({ risk_class: "B", activation_class: "E2" });
    const send = await ctx.service.registerSkill(registerInput({ spec: specInput({ tool_refs: [{ tool_id: "mail", action: "send_mail" }] }) }));
    expect(send.classes).toEqual({ risk_class: "C", activation_class: "E2" });
    const net = await ctx.service.registerSkill(registerInput({ spec: specInput({ permissions: { outbound_domains: ["api.example.com"] } }) }));
    expect(net.classes.activation_class).toBe("E2");
    expect(net.classes.risk_class).toBe("C");
  });

  it("en skill med flere verktøy får den høyeste klassen (monotont)", async () => {
    const r = await ctx.service.registerSkill(registerInput({ spec: specInput({ tool_refs: [{ tool_id: "notes", action: "read_notes" }, { tool_id: "mail", action: "send_mail" }] }) }));
    expect(r.classes).toEqual({ risk_class: "C", activation_class: "E2" });
  });

  it("kan hevde en HØYERE klasse (vinner), men aldri en lavere", async () => {
    const higher = await ctx.service.registerSkill(registerInput({ spec: specInput({ claimed: { activation_class: "E2", risk_class: "C" } }) }));
    expect(higher.classes).toEqual({ risk_class: "C", activation_class: "E2" });
    const lower = await expectReason(ctx.service.registerSkill(registerInput({ spec: specInput({ tool_refs: [{ tool_id: "mail", action: "send_mail" }], claimed: { activation_class: "E1" } }) })), "class_understated");
    expect(lower.detail).toBe("activation_class");
    await expectReason(ctx.service.registerSkill(registerInput({ spec: specInput({ tool_refs: [{ tool_id: "mail", action: "send_mail" }], claimed: { risk_class: "A" } }) })), "class_understated");
  });

  it("avviser E3: authority-verktøy og erklærte beskyttede flater kan aldri registreres", async () => {
    await expectReason(ctx.service.registerSkill(registerInput({ spec: specInput({ tool_refs: [{ tool_id: "owner_controls", action: "kill_switch" }] }) })), "e3_rejected");
    await expectReason(ctx.service.registerSkill(registerInput({ spec: specInput({ permissions: { protected_surfaces: ["policy"] } }) })), "e3_rejected");
  });

  it("avviser en ukjent verktøyreferanse og ugyldige spesifikasjoner", async () => {
    await expectReason(ctx.service.registerSkill(registerInput({ spec: specInput({ tool_refs: [{ tool_id: "notes", action: "no_such_action" }] }) })), "tool_ref_unknown");
    await expectReason(ctx.service.registerSkill(registerInput({ spec: { tool_refs: [] } })), "spec_invalid");
    await expectReason(ctx.service.registerSkill(registerInput({ spec: { ...specInput(), instructions: "do something" } })), "spec_invalid");
    await expectReason(ctx.service.registerSkill(registerInput({ slug: "Not A Slug" })), "spec_invalid");
    await expectReason(ctx.service.registerSkill(registerInput({ unknown_field: 1 })), "spec_invalid");
  });

  it("avviser en spesifikasjon som ligner en hemmelighet (aldri lagret, aldri redigert)", async () => {
    const secretLike = ["gh", "p_", "A1b2".repeat(6)].join("");
    const before = await countRows(ctx.db.adminPool, "capability_registry_skills", TENANT_A);
    const e = await expectReason(ctx.service.registerSkill(registerInput({ spec: specInput({ eval_suite_ref: { suite_id: secretLike, digest: SUITE.digest } }) })), "spec_invalid");
    expect(e.detail).toBe("secret_shaped");
    expect(await countRows(ctx.db.adminPool, "capability_registry_skills", TENANT_A)).toBe(before);
  });

  it("avviser en bevisreferanse som ligner en hemmelighet", async () => {
    const secretLike = ["gh", "p_", "Z9y8".repeat(6)].join("");
    const before = await countRows(ctx.db.adminPool, "capability_registry_transitions", TENANT_A);
    await expectReason(ctx.service.registerSkill(registerInput({ source_ref: secretLike })), "evidence_invalid");
    expect(await countRows(ctx.db.adminPool, "capability_registry_transitions", TENANT_A)).toBe(before);
  });

  it("slug er unik per tenant (men samme slug kan finnes i en annen tenant)", async () => {
    const slug = nextSlug("dup");
    await ctx.service.registerSkill(registerInput({ slug }));
    await expectReason(ctx.service.registerSkill(registerInput({ slug })), "slug_taken");
    const other = await ctx.service.registerSkill(registerInput({ slug, tenant_id: TENANT_B }));
    expect(other.replayed).toBe(false);
  });

  it("samme idempotensnøkkel gir samme resultat uten nye rader; endret innhold med samme nøkkel avvises", async () => {
    const input = registerInput();
    const first = await ctx.service.registerSkill(input);
    const rows = await countRows(ctx.db.adminPool, "capability_registry_transitions", TENANT_A);
    const again = await ctx.service.registerSkill(input);
    expect(again.replayed).toBe(true);
    expect(again.ev_capability_id).toBe(first.ev_capability_id);
    expect(again.entry.entry_hash).toBe(first.entry.entry_hash);
    expect(await countRows(ctx.db.adminPool, "capability_registry_transitions", TENANT_A)).toBe(rows);
    await expectReason(ctx.service.registerSkill({ ...input, slug: nextSlug("other") }), "idempotency_conflict");
    await expectReason(ctx.service.registerSkill({ ...input, actor: EVOLUTION }), "idempotency_conflict");
  });

  it("en idempotensnøkkel er per tenant: samme nøkkel i en annen tenant er en egen registrering", async () => {
    const shared = key("shared");
    const a = await ctx.service.registerSkill(registerInput({ idempotency_key: shared }));
    const b = await ctx.service.registerSkill(registerInput({ idempotency_key: shared, tenant_id: TENANT_B }));
    expect(a.ev_capability_id).not.toBe(b.ev_capability_id);
    expect(b.replayed).toBe(false);
  });

  it("samme nøkkel med en ANNEN spesifikasjon avvises: en replay er kun lov for samme innhold", async () => {
    const input = registerInput();
    await ctx.service.registerSkill(input);
    await expectReason(ctx.service.registerSkill({ ...input, spec: specInput({ tool_refs: [{ tool_id: "notes", action: "list_notes" }] }) }), "idempotency_conflict");
  });

  it("en replay gir de LAGREDE klassene, også når katalogen har flyttet seg siden (aldri regnet på nytt)", async () => {
    const write = { tool_refs: [{ tool_id: "notes", action: "write_note" }] };
    const input = registerInput({ spec: specInput(write) });
    const first = await ctx.service.registerSkill(input);
    expect(first.classes).toEqual({ risk_class: "B", activation_class: "E2" });
    const before = ctx.catalog.catalogEntries.map((e) => ({ ...e }));
    try {
      ctx.catalog.catalogEntries = ctx.catalog.catalogEntries.map((e) => (e.action === "write_note" ? { ...e, risk: "D" as const } : e));
      const again = await ctx.service.registerSkill(input);
      expect(again.replayed).toBe(true);
      expect(again.classes).toEqual({ risk_class: "B", activation_class: "E2" });
    } finally {
      ctx.catalog.catalogEntries = before;
    }
  });

  it("samtidige registreringer med samme nøkkel gir nøyaktig én skill (resten er replay med samme id)", async () => {
    const input = registerInput();
    const runs = await Promise.all(Array.from({ length: 5 }, () => ctx.service.registerSkill(input)));
    expect(runs.filter((r) => !r.replayed)).toHaveLength(1);
    expect(new Set(runs.map((r) => r.ev_capability_id)).size).toBe(1);
    expect(new Set(runs.map((r) => r.entry.entry_hash)).size).toBe(1);
  });

  it("origin er `manual` for en eier og `discovered` ellers", async () => {
    const owner = await ctx.service.registerSkill(registerInput({ actor: OWNER }));
    expect((await ctx.reader.get(TENANT_A, owner.ev_capability_id))?.origin).toBe("manual");
    const evo = await ctx.service.registerSkill(registerInput({ actor: EVOLUTION }));
    expect((await ctx.reader.get(TENANT_A, evo.ev_capability_id))?.origin).toBe("discovered");
  });

  it("aktøren må være riktig merket: eier er `user:`, alt annet er `service:`", async () => {
    await expectReason(ctx.service.registerSkill(registerInput({ actor: { kind: "owner", ref: "service:owner-1" } })), "actor_not_allowed");
    await expectReason(ctx.service.registerSkill(registerInput({ actor: { kind: "discovery", ref: "user:owner-1" } })), "actor_not_allowed");
    await expectReason(ctx.service.registerSkill(registerInput({ actor: { kind: "discovery", ref: "someone" } })), "spec_invalid");
  });

  it("læring, release-pipeline og seed kan ikke registrere en skill", async () => {
    await expectReason(ctx.service.registerSkill(registerInput({ actor: LEARNING })), "learning_cannot_transition");
    await expectReason(ctx.service.registerSkill(registerInput({ actor: RELEASE })), "actor_not_allowed");
    await expectReason(ctx.service.registerSkill(registerInput({ actor: SEED })), "seed_not_allowed");
  });

  it("skriver revisjon (audit_events) merket med tenant, person, kilde og oppgave i samme transaksjon", async () => {
    const task = "task.reg-1";
    const session = "session.reg-1";
    const r = await ctx.service.registerSkill(registerInput({ actor: OWNER, task_id: task, session_id: session }));
    const rows = await auditRows(ctx.db.adminPool, TENANT_A, "capability_registry.transition");
    const mine = rows.find((row) => (row["payload"] as { entry_hash?: string }).entry_hash === r.entry.entry_hash);
    expect(mine).toBeDefined();
    expect(mine?.["person_id"]).toBe("owner-1");
    expect(mine?.["actor_kind"]).toBe("person");
    expect(mine?.["session_id"]).toBe(session);
    expect(mine?.["task_id"]).toBe(task);
    expect(mine?.["decision"]).toBe("allowed");
    expect(mine?.["tool_id"]).toBe("capability_registry");
    expect(mine?.["action"]).toBe("none->DISCOVERED");
    const payload = mine?.["payload"] as Record<string, unknown>;
    expect(payload["ev_capability_id"]).toBe(r.ev_capability_id);
    expect(payload["seq"]).toBe(r.entry.seq);
    expect(Object.keys(payload).sort()).toEqual(["actor_kind", "actor_ref", "approval_ref", "entry_hash", "ev_capability_id", "evidence_kind", "from_state", "seq", "source", "spec_hash", "to_state", "version"]);
  });

  it("en tjenesteaktør revideres som `system`", async () => {
    const r = await ctx.service.registerSkill(registerInput());
    const rows = await auditRows(ctx.db.adminPool, TENANT_A, "capability_registry.transition");
    const mine = rows.find((row) => (row["payload"] as { entry_hash?: string }).entry_hash === r.entry.entry_hash);
    expect(mine?.["person_id"]).toBe("system");
    expect(mine?.["actor_kind"]).toBe("system");
  });

  it("sender ingen hendelse ved opprettelse (ingen forrige tilstand)", async () => {
    const before = ctx.publisher.events.length;
    await ctx.service.registerSkill(registerInput());
    expect(ctx.publisher.events.length).toBe(before);
  });

  it("en avvist registrering etterlater ingen rader (alt-eller-ingenting)", async () => {
    const slug = nextSlug("atomic");
    const skills = await countRows(ctx.db.adminPool, "capability_registry_skills", TENANT_A);
    const versions = await countRows(ctx.db.adminPool, "capability_registry_versions", TENANT_A);
    const transitions = await countRows(ctx.db.adminPool, "capability_registry_transitions", TENANT_A);
    await expectReason(ctx.service.registerSkill(registerInput({ slug, spec: specInput({ tool_refs: [{ tool_id: "owner_controls", action: "kill_switch" }] }) })), "e3_rejected");
    expect(await countRows(ctx.db.adminPool, "capability_registry_skills", TENANT_A)).toBe(skills);
    expect(await countRows(ctx.db.adminPool, "capability_registry_versions", TENANT_A)).toBe(versions);
    expect(await countRows(ctx.db.adminPool, "capability_registry_transitions", TENANT_A)).toBe(transitions);
  });
});

describe("registerVersion: en ny versjon starter alltid i DISCOVERED og arver ingenting", () => {
  const versionInput = (id: string, version: string, over: Record<string, unknown> = {}): Parameters<Ctx["service"]["registerVersion"]>[0] =>
    ({ tenant_id: TENANT_A, actor: DISCOVERY, source: "ev.test", idempotency_key: key("ver"), ev_capability_id: id, version, spec: specInput(), source_ref: "radar.item-2", ...over }) as Parameters<Ctx["service"]["registerVersion"]>[0];

  it("legger til en strengt høyere versjon (DISCOVERED) uten å røre den forrige", async () => {
    const base = await register(ctx, TENANT_A);
    const next = await ctx.service.registerVersion(versionInput(base.id, "1.1.0"));
    expect(next.entry.to_state).toBe("DISCOVERED");
    expect(next.entry.from_state).toBeNull();
    const view = await ctx.reader.get(TENANT_A, base.id);
    expect(view?.versions.map((v) => [v.version, v.state])).toEqual([["1.0.0", "DISCOVERED"], ["1.1.0", "DISCOVERED"]]);
  });

  it("avviser en versjon som finnes og en som ikke er høyere enn alle eksisterende", async () => {
    const base = await register(ctx, TENANT_A, { version: "2.0.0" });
    await expectReason(ctx.service.registerVersion(versionInput(base.id, "2.0.0")), "version_exists");
    await expectReason(ctx.service.registerVersion(versionInput(base.id, "1.9.9")), "version_not_increasing");
    const ok = await ctx.service.registerVersion(versionInput(base.id, "10.0.0"));
    expect(ok.version).toBe("10.0.0");
    await expectReason(ctx.service.registerVersion(versionInput(base.id, "9.0.0")), "version_not_increasing");
  });

  it("en ukjent skill avvises, og en skill i en annen tenant er ukjent", async () => {
    await expectReason(ctx.service.registerVersion(versionInput("cap_" + "0".repeat(24), "1.0.0")), "skill_unknown");
    const base = await register(ctx, TENANT_A);
    await expectReason(ctx.service.registerVersion(versionInput(base.id, "1.1.0", { tenant_id: TENANT_B })), "skill_unknown");
  });

  it("klassen utledes på nytt for den nye versjonen (økt kapabilitet gir høyere klasse), og E3 avvises", async () => {
    const base = await register(ctx, TENANT_A);
    const up = await ctx.service.registerVersion(versionInput(base.id, "1.1.0", { spec: specInput({ tool_refs: [{ tool_id: "mail", action: "send_mail" }] }) }));
    expect(up.classes.activation_class).toBe("E2");
    expect((await versionView(ctx, TENANT_A, base.id, "1.0.0")).activation_class).toBe("E1");
    await expectReason(ctx.service.registerVersion(versionInput(base.id, "1.2.0", { spec: specInput({ permissions: { protected_surfaces: ["credentials"] } }) })), "e3_rejected");
  });

  it("er idempotent på nøkkelen", async () => {
    const base = await register(ctx, TENANT_A);
    const input = versionInput(base.id, "1.1.0");
    const first = await ctx.service.registerVersion(input);
    const again = await ctx.service.registerVersion(input);
    expect(again.replayed).toBe(true);
    expect(again.entry.entry_hash).toBe(first.entry.entry_hash);
    await expectReason(ctx.service.registerVersion({ ...input, version: "1.2.0" }), "idempotency_conflict");
  });

  it("samme nøkkel for en annen skill eller en annen spesifikasjon avvises (en replay er kun lov for samme registrering)", async () => {
    const a = await register(ctx, TENANT_A);
    const b = await register(ctx, TENANT_A);
    const input = versionInput(a.id, "1.1.0");
    await ctx.service.registerVersion(input);
    await expectReason(ctx.service.registerVersion({ ...input, ev_capability_id: b.id }), "idempotency_conflict");
    await expectReason(ctx.service.registerVersion({ ...input, ev_capability_id: "cap_" + "d".repeat(24) }), "idempotency_conflict");
    await expectReason(ctx.service.registerVersion({ ...input, spec: specInput({ tool_refs: [{ tool_id: "notes", action: "list_notes" }] }) }), "idempotency_conflict");
  });

  it("læring kan ikke registrere en versjon", async () => {
    const base = await register(ctx, TENANT_A);
    await expectReason(ctx.service.registerVersion(versionInput(base.id, "1.1.0", { actor: LEARNING })), "learning_cannot_transition");
  });
});

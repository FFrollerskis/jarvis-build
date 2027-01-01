import { experienceIdFor } from "@jarvis/learning";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { insertTask } from "../../../modules/learning/test/support/ci-db.ts";
import { FORBIDDEN_IDENTITY_BODY_KEYS } from "../src/http-guard.ts";
import { OWNER_UI_ENDPOINTS } from "../src/owner-ui/contract.ts";
import { renderStaticPage } from "../src/server.ts";
import { runPage, type PageHarness } from "./support/fake-dom.ts";
import { OWNER, OWNER_UI_EXPERIENCE_ENV, TENANT_A, pageRoute, startOwnerUiWorld, type OwnerUiServer, type OwnerUiWorld } from "./support/owner-ui-harness.ts";
import { OWNER_SOURCE, answerDialog, businessCalls, buttonsFor, callsTo, clickRow, dialogOpen, dialogState, loaded, messageOf, rowButton, setField, sleep, submitForm, waitDialog } from "./support/owner-ui-page.ts";

/**
 * WP-CI1b, FLYTTEST av eierskjermen `/owner#experience` mot den EKTE serveren (fake-DOM; enhetsbevis og `/session/authorize` besvart av testen, alt annet ekte HTTP mot det ekte erfaringsregisteret og embedded Postgres):
 * liste -> detaljer (radbundet, nestede felt) -> «dette stemmer ikke» (dialog, step-up) -> rettelsen vises -> glem (destruktiv, skrevet id).
 */
const CORRECT_PATH = "/owner/experience-ledger/correct";
const FORGET_PATH = "/owner/experience-ledger/forget";
const READ_PATH = "/owner/experience-ledger";

let world: OwnerUiWorld;
let server: OwnerUiServer;

beforeAll(async () => {
  world = await startOwnerUiWorld("ci1bui");
  server = await world.listen({ env: OWNER_UI_EXPERIENCE_ENV, experience: true });
}, 240_000);
afterAll(async () => { await world?.stop(); }, 120_000);

const HTML = renderStaticPage(OWNER_SOURCE, "TESTNONCE", { tenant_id: TENANT_A, person_id: OWNER });
const resultText = (page: PageHarness, id: string): string => page.byId(`res-${id}`).textContent;
const settled = async (page: PageHarness, id: string): Promise<void> => {
  await page.waitFor(() => { const el = page.document.getElementById(`res-${id}`); return el !== null && el.textContent !== "" && !el.textContent.includes("Laster"); }, `${id} har svart`);
};
const q = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await world.db.adminPool.query(sql, params)).rows as T[];
async function seed(): Promise<string> {
  const taskId = await insertTask(world.db.adminPool, { tenant: TENANT_A, person: OWNER });
  await server.experience!.projector.kick();
  return experienceIdFor(TENANT_A, "tasks", taskId);
}
async function press(page: PageHarness, action: string, rowId: string): Promise<void> {
  await page.waitFor(() => rowButton(page, action, rowId) !== undefined, `radknapp ${action}`);
  clickRow(page, action, rowId);
}
const experienceExists = async (id: string): Promise<boolean> => (await q("SELECT 1 FROM ci_experiences WHERE experience_id = $1", [id])).length === 1;

describe("FLYT erfaringer: liste -> detaljer -> rett -> vist -> glem", () => {
  it("hele reisen mot den ekte serveren: dialognivåene, kroppene, rettelsen på raden og skrevet bekreftelse", async () => {
    const a = await seed();
    const b = await seed();
    const { route } = pageRoute(world, server);
    const page = runPage(HTML, route, { pathname: "/owner", hash: "#experience" });
    await loaded(page);
    await settled(page, "experience-list");
    await settled(page, "experience-stats");
    // Oversikten viser de nestede listene som egne felt.
    expect(page.byId("res-experience-stats").findAll((el) => el.tagName === "dt").map((el) => el.textContent)).toEqual(expect.arrayContaining(["experiences", "source_id", "outcome_status"]));
    expect(page.byId("surface-nav").textContent).toContain("Erfaringer");
    const listText = (): string => resultText(page, "experience-list");
    expect(listText()).toContain(a);
    expect(listText()).toContain(b);
    // Rettelsen tilbys på begge radene, glem og detaljer på alle.
    for (const id of [a, b]) for (const action of ["experience.get", "experience.correct", "experience.forget"]) expect(rowButton(page, action, id), `${action} ${id}`).toBeDefined();

    // Detaljene (radbundet lesing): ingen dialog, id og felt vises.
    await press(page, "experience.get", a);
    await settled(page, "experience-get");
    expect(dialogOpen(page)).toBe(false);
    expect(resultText(page, "experience-get")).toContain(a);
    expect(callsTo(page, READ_PATH).at(-1)?.body).toMatchObject({ action: "get", experience_id: a });

    // Rett: klasse B, step-up, kan ikke angres; avbryt sender ingenting.
    await press(page, "experience.correct", a);
    await waitDialog(page);
    expect(dialogState(page)).toMatchObject({ cls: "klasse B", typedShown: false, reversible: "kan IKKE angres" });
    expect(dialogState(page).step).toContain("krever signert enhetsøkt");
    answerDialog(page, "cancel");
    await page.waitFor(() => messageOf(page, "experience.correct").includes("Avbrutt"), "avbrutt");
    expect(callsTo(page, CORRECT_PATH)).toHaveLength(0);

    await press(page, "experience.correct", a);
    await waitDialog(page);
    answerDialog(page, "ok");
    await page.waitFor(() => messageOf(page, "experience.correct").includes("Utført") && !dialogOpen(page), `rettet (${messageOf(page, "experience.correct")})`);
    expect(callsTo(page, CORRECT_PATH).map((c) => c.body)).toEqual([{ experience_id: a, confirm: true, grant_token: expect.any(String) }]);

    // Siden henter selv listen på nytt etter skrivingen, og raden står MED EN GANG som rettet uten rett-knapp (den andre har den fortsatt) - uten at testen sparker prosjektoren.
    await page.waitFor(() => rowButton(page, "experience.get", a) !== undefined && rowButton(page, "experience.correct", a) === undefined, "a står som rettet");
    expect(rowButton(page, "experience.correct", b)).toBeDefined();

    // Detaljenes rettelsesliste fylles av prosjektoren (ruten sparker den selv etter skrivingen).
    const deltaOfA = async (): Promise<number> => (await q("SELECT 1 FROM ci_session_deltas WHERE prior_ref = $1", [`experience:${a}`])).length;
    for (let i = 0; i < 400 && (await deltaOfA()) === 0; i += 1) await sleep(25);
    expect(await deltaOfA()).toBe(1);

    // Detaljene viser rettelsen som egne felt (nestede lister), ikke som avkortet JSON.
    await press(page, "experience.get", a);
    await page.waitFor(() => resultText(page, "experience-get").includes("memory_space"), "rettelsen vises i detaljene");
    const terms = page.byId("res-experience-get").findAll((el) => el.tagName === "dt").map((el) => el.textContent);
    expect(terms).toEqual(expect.arrayContaining(["corrections", "correction_scope", "confirmation", "prior_ref"]));
    expect(resultText(page, "experience-get")).toContain("confirmed");

    // Eldre erfaringer nås med feltet «Eldre enn» (listen er nyeste først: b står før a), og radknappene virker også der.
    setField(page, "experience.list", "before", b);
    submitForm(page, "experience.list");
    await page.waitFor(() => rowButton(page, "experience.get", b) === undefined && rowButton(page, "experience.get", a) !== undefined, "kun eldre enn b");
    expect(callsTo(page, READ_PATH).at(-1)?.body).toMatchObject({ action: "list", before: b });
    expect(rowButton(page, "experience.forget", a)).toBeDefined();
    // Oppfriskningen (knappen; det samme skjer hvert minutt og når fanen vises igjen) beholder visningen eieren valgte.
    const listReads = (): number => callsTo(page, READ_PATH).filter((c) => c.body["action"] === "list").length;
    const before = listReads();
    page.byId("refresh").dispatch("click");
    await page.waitFor(() => listReads() > before && rowButton(page, "experience.get", a) !== undefined, "listen hentet på nytt");
    expect(callsTo(page, READ_PATH).filter((c) => c.body["action"] === "list").at(-1)?.body).toMatchObject({ before: b });
    expect(rowButton(page, "experience.get", b)).toBeUndefined();
    setField(page, "experience.list", "before", "");
    submitForm(page, "experience.list");
    await page.waitFor(() => rowButton(page, "experience.get", b) !== undefined && rowButton(page, "experience.get", a) !== undefined, "begge igjen");

    // Glem: klasse D, skrevet id; feil id gir ingenting, riktig id fjerner raden.
    await press(page, "experience.forget", a);
    await waitDialog(page);
    expect(dialogState(page)).toMatchObject({ cls: "klasse D", typedShown: true, reversible: "kan IKKE angres" });
    expect(dialogState(page).typedLabel).toContain(a);
    answerDialog(page, "ok", "exp_feil");
    await page.waitFor(() => messageOf(page, "experience.forget").includes("Avbrutt"), "feil id avbryter");
    expect(callsTo(page, FORGET_PATH)).toHaveLength(0);
    expect(await experienceExists(a)).toBe(true);

    await press(page, "experience.forget", a);
    await waitDialog(page);
    answerDialog(page, "ok", a);
    await page.waitFor(() => messageOf(page, "experience.forget").includes("Utført") && !dialogOpen(page), `glemt (${messageOf(page, "experience.forget")})`);
    expect(callsTo(page, FORGET_PATH).map((c) => c.body)).toEqual([{ experience_id: a, confirm: true, grant_token: expect.any(String) }]);
    expect(await experienceExists(a)).toBe(false);
    expect(await experienceExists(b)).toBe(true);
    // Vent på den NYE listen (b står igjen med sin knapp, a er borte): en tom flate under omlasting teller ikke.
    await page.waitFor(() => rowButton(page, "experience.correct", b) !== undefined && !resultText(page, "experience-list").includes(a), "listen er oppdatert etter glem");
    // Detaljflaten for den glemte raden tømmes etter skrivingen.
    expect(page.document.getElementById("res-experience-get")?.textContent ?? "").not.toContain(a);
    expect(await q("SELECT 1 FROM ci_session_deltas WHERE prior_ref = $1", [`experience:${a}`])).toEqual([]);

    // Trafikken: kun den lukkede listen, ingen identitetsfelt i kroppene og grantet sist.
    const allowed = new Set<string>([...OWNER_UI_ENDPOINTS, "/owner/surfaces", "/devices/challenge", "/devices/register", "/session/authorize"]);
    for (const call of page.fetchCalls) expect(allowed.has(call.path), call.path).toBe(true);
    for (const call of businessCalls(page)) {
      for (const key of Object.keys(call.body)) expect(FORBIDDEN_IDENTITY_BODY_KEYS.includes(key), `${call.path}: ${key}`).toBe(false);
      if (call.path !== "/owner/surfaces") expect(Object.keys(call.body).at(-1), call.path).toBe("grant_token");
    }
    // Siden skriver aldri HTML fra serversvar, og ingen knapp finnes uten synlig rad.
    expect(buttonsFor(page, "experience.correct")).toHaveLength(1);
  });

  it("omlastingen etter en skriving beholder «Eldre enn»-visningen", async () => {
    const older = await seed();
    const newer = await seed();
    const { route } = pageRoute(world, server);
    const page = runPage(HTML, route, { pathname: "/owner", hash: "#experience" });
    await loaded(page);
    await settled(page, "experience-list");
    setField(page, "experience.list", "before", newer);
    submitForm(page, "experience.list");
    await page.waitFor(() => rowButton(page, "experience.get", newer) === undefined && rowButton(page, "experience.correct", older) !== undefined, "kun eldre enn den nyeste");
    await press(page, "experience.correct", older);
    await waitDialog(page);
    answerDialog(page, "ok");
    await page.waitFor(() => messageOf(page, "experience.correct").includes("Utført") && !dialogOpen(page), "rettet");
    await page.waitFor(() => rowButton(page, "experience.get", older) !== undefined && rowButton(page, "experience.correct", older) === undefined, "raden står som rettet i samme visning");
    expect(rowButton(page, "experience.get", newer)).toBeUndefined();
    expect(callsTo(page, READ_PATH).filter((c) => c.body["action"] === "list").at(-1)?.body).toMatchObject({ before: newer });
  });
});

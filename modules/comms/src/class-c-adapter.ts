/**
 * WP-AUTH2b: klasse C-adaptere for kommunikasjonsmodulen (egen policy, journal og credential-binding, så adapterne bor her og bruker KUN lesehandlinger som allerede finnes i `comms`-verktøyet): `comms.contacts_create`,
 * `comms.contacts_update` (Google Contacts, `JARVIS_COMMS_CONTACTS=on`) og `comms.edit_message` (Slack/Discord, `JARVIS_COMMS_OUTBOUND=on`). Alt er DORMANT bak `JARVIS_CLASS_C_PIPELINE` og NOT VERIFIED mot ekte leverandører.
 *
 * PERSONVERN: kontaktdata (navn, e-post, telefon, organisasjon) og meldingstekst er personopplysninger/fritekst, og revisjonsraden kan ikke slettes: bevis er KUN NØKLEDE avtrykk (`{hmac_12}`: HMAC-SHA-256 med en tilfeldig nøkkel per prosess,
 * over normaliserte, sorterte, duplikatfrie verdier; se `class-c-fingerprint.ts` i tool-gateway), flagg og tellinger - aldri selve verdiene, og ikke et usaltet avtrykk (B-F2: et telefonnummer eller en e-postadresse kan ellers finnes igjen
 * ved å hashe alle kandidater). Sammenligningen skjer mellom avtrykk innen ÉN kjøring (samme prosess, samme nøkkel). Rollback for endringer er derfor en MANUELL prosedyre (forrige verdier lagres ikke).
 *
 *   - `contacts_create`: ingen eksisterende mål å lese. Etterpå (`contacts_get` på ressursnavnet transporten returnerte) finnes kontakten, ressursnavnet stemmer, og hvert oppgitt felt har det oppgitte avtrykket (navn: kun at et visningsnavn
 *     finnes - Google beregner visningsformen, så den oppgitte verdien kan ikke forutsies; før opprettelsen fantes ingenting, så et visningsnavn er likevel ikke vakuumt). Ikke funnet rett etter skriving er UKJENT (`unverified`), aldri `mismatch` (forsinket lesing). Rollback: slett kontakten (`comms.contacts_delete`, ressursnavnet fra resultatet).
 *   - `contacts_update`: lese-endre-skriv med etag. Før: kontakten finnes og etag stemmer (ellers `etag_conflict`: tjenesten ville avvist kallet uansett). Etter: oppgitte felt (e-post, telefon, organisasjon) har det oppgitte avtrykket og IKKE oppgitte felt er uendret.
 *     Navn (B-F1): en oppgitt endring av for-/etternavn er `unobservable` (verdikt `unverified`, `coverage.complete=false`), fordi `contacts_get` kun viser Googles beregnede visningsnavn (en begrensning i Jarvis' `viewOf`, ikke i Googles `Name`; valgfri visning av for-/etternavn er DEFERRED, L4 fiksrunde 3); et navn som ikke ble rørt må være uendret.
 *   - `edit_message`: lesingen er den EKSISTERENDE `check_message_target` (allerede handlingens `preflight_action`, med den nye teksten så redigeringspolicyen vurderes). Før: meldingen finnes hos leverandøren (ellers `message_not_found`); et
 *     policyavslag er kun en ADVARSEL (trakten er autoriteten og journalfører selv avslaget). Etter: meldingen finnes fortsatt, og leverandøren bekreftet redigeringen av NØYAKTIG denne meldingen (`external_id` = mål-id). Selve teksten kan IKKE leses
 *     tilbake (leverandørlesing av innhold er kun for Discord og bak et eget flagg): `message_text` står i `unobservable` (`coverage.complete: false`), aldri påstått.
 */
import type { JsonValue } from "@jarvis/contracts";
import { classCKeyedFingerprint, type ClassCAdapter, type ClassCExpectation, type ClassCReads } from "@jarvis/tool-gateway";
import { ContactsCreateSchema, ContactsUpdateSchema } from "./contacts.ts";
import { EditParamsSchema } from "./funnel.ts";

type Obj = Record<string, JsonValue>;
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value);
/** B-F2: ALLE personopplysninger går gjennom det NØKLEDE avtrykket (aldri `textFingerprint`/SHA-256 av råverdien). Én fast etikett per felt (domeneseparasjon; vakttesten krever en streng-literal); lister er SETT (sortert, duplikatfrie: også A-L3 for e-post/telefon som skjemaet kan gi dobbelt). */
const nameFp = (text: string): Obj => classCKeyedFingerprint.value("contact_name", text) as unknown as Obj;
const organizationFp = (text: string): Obj => classCKeyedFingerprint.value("contact_organization", text) as unknown as Obj;
const emailsFp = (values: readonly string[]): Obj => classCKeyedFingerprint.set("contact_emails", values) as unknown as Obj;
const phonesFp = (values: readonly string[]): Obj => classCKeyedFingerprint.set("contact_phones", values) as unknown as Obj;
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

interface ContactFields { given_name?: string | undefined; family_name?: string | undefined; organization?: string | undefined; emails?: string[] | undefined; phones?: string[] | undefined }

/** Kontakten fra `contacts_get` (`{contact: ContactView | null}`): `null` = finnes ikke; `undefined` = ulesbar. */
function contactOf(reads: ClassCReads): Obj | null | undefined {
  const result = reads["contact"];
  if (result === undefined || !result.ok || !isObj(result.data)) return undefined;
  const contact = result.data["contact"];
  return isObj(contact) ? contact : contact === null ? null : undefined;
}

const touchesName = (f: ContactFields): boolean => f.given_name !== undefined || f.family_name !== undefined;

/** Tilstanden for de feltene `fields` gjelder (kun de oppgitte ved opprettelse; alle ved oppdatering, for å bevise at ingenting annet endret seg). */
function contactState(contact: Obj, include: { names: boolean; emails: boolean; phones: boolean; organization: boolean }): Obj {
  return {
    exists: true,
    resource_name: typeof contact["resource_name"] === "string" ? contact["resource_name"] : null,
    ...(include.names ? { name: typeof contact["display_name"] === "string" && contact["display_name"] !== "" ? nameFp(contact["display_name"]) : null } : {}),
    ...(include.emails ? { emails: emailsFp(strings(contact["emails"])) } : {}),
    ...(include.phones ? { phones: phonesFp(strings(contact["phones"])) } : {}),
    ...(include.organization ? { organization: typeof contact["organization"] === "string" ? organizationFp(contact["organization"]) : null } : {})
  };
}

const ALL = { names: true, emails: true, phones: true, organization: true } as const;
const providedOf = (f: ContactFields) => ({ names: touchesName(f), emails: f.emails !== undefined, phones: f.phones !== undefined, organization: f.organization !== undefined });

export const commsContactsCreateAdapter: ClassCAdapter = {
  key: "comms.contacts_create",

  validate: (p) => (ContactsCreateSchema.safeParse(p).success ? null : "contact_invalid"),

  before: {
    reads: () => [],
    judge: () => ({ block: null }),
    snapshot: () => ({ state: { contact: null }, context: {} })
  },

  after: {
    reads: (_p, mutation) => (mutation.external_id === null || mutation.external_id === "" ? null : [{ id: "contact", action: "contacts_get", parameters: { resource_name: mutation.external_id } }]),
    snapshot(p, _m, reads) {
      const contact = contactOf(reads);
      // Ikke funnet/ulesbar rett etter skriving er UKJENT utfall (forsinket lesing), ikke en feil verdi: `unverified` via adapterfeil, aldri `mismatch`.
      if (contact === undefined || contact === null) throw new Error("class_c_comms_contact_unreadable");
      const parsed = ContactsCreateSchema.safeParse(p);
      const fields: ContactFields = parsed.success ? parsed.data : {};
      return { state: { contact: contactState(contact, providedOf(fields)) }, context: { etag_present: typeof contact["etag"] === "string" } };
    }
  },

  expect(p, mutation) {
    const parsed = ContactsCreateSchema.safeParse(p);
    const f: ContactFields = parsed.success ? parsed.data : {};
    return [
      { path: "contact.exists", op: "equals", value: true },
      { path: "contact.resource_name", op: "equals", value: mutation.external_id },
      ...(touchesName(f) ? [{ path: "contact.name", op: "present" } as ClassCExpectation] : []),
      ...(f.emails !== undefined ? [{ path: "contact.emails", op: "equals", value: emailsFp(f.emails) } as ClassCExpectation] : []),
      ...(f.phones !== undefined ? [{ path: "contact.phones", op: "equals", value: phonesFp(f.phones) } as ClassCExpectation] : []),
      ...(f.organization !== undefined ? [{ path: "contact.organization", op: "equals", value: organizationFp(f.organization) } as ClassCExpectation] : [])
    ];
  },

  rollback(_p, mutation) {
    if (mutation.external_id === null || mutation.external_id === "") return { kind: "manual", steps: [], note: "Ingen ressursnavn ble returnert; undersøk i Google Contacts." };
    return { kind: "compensating_action", steps: [{ tool_id: "comms", action: "contacts_delete", parameters: { resource_name: mutation.external_id } }], note: "Slett den opprettede kontakten (ressursnavnet står i resultatet)." };
  }
};

const contactRead = (p: Record<string, JsonValue>) => [{ id: "contact", action: "contacts_get", parameters: { resource_name: p["resource_name"] ?? null } }];

export const commsContactsUpdateAdapter: ClassCAdapter = {
  key: "comms.contacts_update",

  validate: (p) => (ContactsUpdateSchema.safeParse(p).success ? null : "contact_update_invalid"),

  before: {
    reads: contactRead,
    judge(p, reads) {
      const contact = contactOf(reads);
      if (contact === undefined) return { block: "contact_unreadable" };
      if (contact === null) return { block: "contact_not_found" };
      if (typeof contact["etag"] !== "string") return { block: null, warnings: ["etag_unreadable"] };
      return contact["etag"] === p["etag"] ? { block: null } : { block: "etag_conflict" };
    },
    snapshot(_p, reads) {
      const contact = contactOf(reads);
      return contact === undefined || contact === null ? { state: { contact: null }, context: {} } : { state: { contact: contactState(contact, ALL) }, context: { etag_present: typeof contact["etag"] === "string" } };
    }
  },

  after: {
    reads: (p) => contactRead(p),
    snapshot(_p, _m, reads) {
      const contact = contactOf(reads);
      if (contact === undefined || contact === null) throw new Error("class_c_comms_contact_unreadable");
      return { state: { contact: contactState(contact, ALL) }, context: { etag_present: typeof contact["etag"] === "string" } };
    }
  },

  expect(p, _m, before) {
    const parsed = ContactsUpdateSchema.safeParse(p);
    const f: ContactFields = parsed.success ? parsed.data : {};
    const wasPresent = isObj(before.state["contact"]);
    // Uten en lest før-tilstand kan «uendret» ikke bevises: da kan verdiktet aldri bli `verified` (preflight blokkerer i `enforce`, men `observe` kjører videre).
    const rest = (path: string): ClassCExpectation => (wasPresent ? { path, op: "unchanged" } : { path, op: "unobservable", reason: "no_baseline" });
    return [
      { path: "contact.exists", op: "equals", value: true },
      { path: "contact.resource_name", op: "equals", value: String(p["resource_name"] ?? "") },
      // B-F1: en endring av for-/etternavn kan IKKE observeres. `contacts_get` viser kun Googles BEREGNEDE visningsnavn (ikke for-/etternavn), og et allerede satt visningsnavn finnes uansett («present» ble derfor sant også når leverandøren
      // ignorerte endringen). Ærlig svar: navnet står `unobservable` (`coverage.complete=false`, verdikt aldri `verified`); de øvrige feltene bevises som før, og et brudd der gir fortsatt `mismatch`.
      touchesName(f) ? { path: "contact.name", op: "unobservable", reason: "provider_computed_display_name" } : rest("contact.name"),
      f.emails !== undefined ? { path: "contact.emails", op: "equals", value: emailsFp(f.emails) } : rest("contact.emails"),
      f.phones !== undefined ? { path: "contact.phones", op: "equals", value: phonesFp(f.phones) } : rest("contact.phones"),
      f.organization !== undefined ? { path: "contact.organization", op: "equals", value: organizationFp(f.organization) } : rest("contact.organization")
    ];
  },

  // F-5: anvisningen først og under sladdegrensen (200 tegn; ellers `rollback.complete = false`). Ressursnavnet (`people/c<siffer>`) står ikke i notatet: det står i `state.contact.resource_name` i før- og etter-snapshotet og i parameterne.
  rollback: () => ({
    kind: "manual",
    steps: [],
    note: "Rett kontakten tilbake med comms.contacts_update (ny etag). Forrige verdier er personopplysninger og lagres ikke i bevis: hent dem fra Googles endringshistorikk eller eierens kopi."
  })
};

const EDITABLE_CHANNELS: readonly string[] = ["slack", "discord"];

function targetOf(reads: ClassCReads): Obj | null | undefined {
  const result = reads["target"];
  if (result === undefined || !result.ok) return undefined;
  return isObj(result.data) ? result.data : result.data === null ? null : undefined;
}

const targetRead = (p: Record<string, JsonValue>) => [{ id: "target", action: "check_message_target", parameters: p }];

export const commsEditMessageAdapter: ClassCAdapter = {
  key: "comms.edit_message",
  unobservable: ["message_text"],

  validate: (p) => (!EditParamsSchema.safeParse(p).success ? "edit_params_invalid" : !EDITABLE_CHANNELS.includes(String(p["channel"])) ? "channel_not_editable" : null),

  before: {
    reads: targetRead,
    judge(_p, reads) {
      const target = targetOf(reads);
      if (target === undefined) return { block: "message_unreadable" };
      if (target === null) return { block: "message_not_found" };
      // Trakten (`comms_outbound_log`) er autoriteten for policyen og journalfører et avslag selv: her kun en advarsel med de første kodene.
      const codes = strings(target["denial_codes"]).slice(0, 3).join(".");
      return { block: null, warnings: target["allowed"] === true ? [] : [`policy_would_deny:${codes === "" ? "unknown" : codes}`] };
    },
    snapshot(p, reads) {
      const target = targetOf(reads);
      return { state: { message: { exists: isObj(target) } }, context: { channel: typeof p["channel"] === "string" ? p["channel"] : null, policy_allowed: isObj(target) ? target["allowed"] === true : null } };
    }
  },

  after: {
    reads: targetRead,
    snapshot(p, mutation, reads) {
      const target = targetOf(reads);
      if (target === undefined) throw new Error("class_c_comms_message_unreadable");
      const status = isObj(mutation.data) ? mutation.data["status"] : null;
      return {
        state: { message: { exists: isObj(target) }, edit: { acknowledged: mutation.external_id !== null && mutation.external_id === p["target_message_id"] && status === "sent" } },
        context: { channel: typeof p["channel"] === "string" ? p["channel"] : null, ai_disclosure_applied: isObj(mutation.data) ? mutation.data["ai_disclosure_applied"] === true : null }
      };
    }
  },

  expect: () => [
    { path: "message.exists", op: "equals", value: true },
    { path: "edit.acknowledged", op: "equals", value: true }
  ],

  rollback: () => ({
    kind: "manual",
    steps: [],
    note: "Rediger meldingen tilbake med comms.edit_message. Originalteksten er IKKE lagret (journalen har kun hash og lengde): ta vare på den før en redigering."
  })
};

export const commsClassCAdapters = (): ClassCAdapter[] => [commsContactsCreateAdapter, commsContactsUpdateAdapter, commsEditMessageAdapter];

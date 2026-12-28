import { LOGIN_TIMEOUT_REASON } from "./auth-step.ts";
import { FINANCE_WITHHELD_REASON, isUnconfirmedOutcomeReason, isUnknownOutcomeReason } from "./gateway.ts";
import { REDACTION_WRITEBACK_REASON } from "./overwrite-actions.ts";
import { serviceLabel } from "./tool-catalog.ts";
import type { Surface } from "./tool-manifest.ts";

/**
 * D-389: deterministisk forklaring av et mislykket verktøykall - til MODELLEN, så Charlie kan si på vanlig norsk hva som gikk galt og
 * hva Tobias selv kan gjøre (f.eks. legge inn en nøkkel under Integrasjoner) i stedet for å gjette, prøve blindt på nytt eller påstå
 * at tjenesten ikke finnes. Teksten er kun veiledning: hvorvidt kallet ble avvist, avgjøres UENDRET i trusted lag (gateway/policy/
 * executor). Ingen hemmeligheter, ingen interne stier - kun kategori, tjeneste og handling.
 */
export interface ToolFailureExplanation {
  /** Hva som skjedde og hva Tobias kan gjøre - skrives for å gjengis til eieren. */
  message: string;
  /** Om modellen bør prøve igjen: aldri / senere (ikke i denne turen) / én gang til med rettede parametre. */
  retry: "never" | "later" | "with_corrected_parameters";
  /** Hvor problemet løses, når det er eierens sak. */
  fix_location?: "integrations_dashboard" | "owner_controls" | "owner_message";
  /** WP-SECFIX32: skrivingen kan være utført (`unknown`), ble akseptert uten bekreftet resultat (`unverified`) eller kontrollen viste et annet resultat (`mismatch`). Den faste chat-teksten sier da aldri «ikke utført», og ved `mismatch` aldri «utført». */
  outcome?: "unknown" | "unverified" | "mismatch";
}

export interface ToolFailureContext {
  tool_id?: string;
  action?: string;
  surface?: Surface;
  /** Tjenester som finnes på flaten (brukes når verktøyet ikke finnes). */
  available_services?: ReadonlyArray<string>;
  /** Q-50 B: repoet modellen ba om og repoet samtalen/jobben er låst til (kun for `GITHUB_REPO_LOCKED`). */
  repo_requested?: string;
  repo_allowed?: string;
  /** WP-SECFIX1 (F9): kallet har et stort innholdsfelt som ellers kunne vises som sammendragslinje, men turen har ubetrodd innhold, så kortet må vise alt og feltet er for stort. Kun for `CONFIRMATION_TOO_LARGE_FOR_CARD`. */
  bulk_blocked_by_taint?: boolean;
  /**
   * WP-K (delta-review L-1): kallet var en ren lesing (klasse A). En lesing har ingen bivirkning som «kan ha blitt utført», så ukjent utfall (tidsavbrudd) gir for den fortsatt det vanlige «prøv igjen senere»-rådet i stedet for «ikke
   * kjør på nytt». Utelatt = konservativt: ukjent utfall behandles som en handling som KAN ha gått gjennom.
   */
  read_only?: boolean;
}

/** WP-SECFIX32: etterkontrollen viste at endringen ikke ble slik den skulle (gatewayens `postcondition_mismatch` eller en transports egen `..._postcondition_mismatch`). */
const MISMATCH = /(^|[:_ ])postcondition_mismatch($|:)/;
const UNRESOLVED_HINT = " Står den under «Uavklarte handlinger» i dashbordet, skal den avklares der: et likt forsøk kan være sperret til det er gjort.";

const label = (ctx: ToolFailureContext) => (ctx.tool_id ? serviceLabel(ctx.tool_id) : "tjenesten");
/** HTTP-status i en transportfeil (`jira_http_401`, `HTTP 404`, `status=429`) - `\b` virker ikke rundt understrek. */
const hasStatus = (detail: string, codes: string) => new RegExp(`(^|\\D)(${codes})(\\D|$)`).test(detail);

function explainTransportError(detail: string, ctx: ToolFailureContext): ToolFailureExplanation {
  const svc = label(ctx);
  if (/home_assistant_base_url_not_configured|home_rooms_not_configured|home_rooms_invalid_json/.test(detail)) {
    return {
      message: `Hjemmet (Home Assistant) er ikke ferdig satt opp: adresse og/eller romkart (JARVIS_HA_BASE_URL/JARVIS_HA_ROOMS) mangler eller er ugyldig. Si til Tobias at han kan fylle dette inn under Integrasjoner → Home Assistant.`,
      retry: "never", fix_location: "integrations_dashboard"
    };
  }
  if (/home_room(_domain)?_not_mapped:/.test(detail)) {
    return {
      message: `Rommet/enheten finnes ikke i romkartet for hjemmet (${detail.replace(/^.*not_mapped:/, "")}). Spør Tobias hvilket rom han mener, eller si at rommet må legges inn i romkartet under Integrasjoner.`,
      retry: "with_corrected_parameters", fix_location: "integrations_dashboard"
    };
  }
  if (/_not_configured|not configured|missing_(base_url|team_id|workspace)/i.test(detail)) {
    return {
      message: `${svc} mangler en innstilling (${detail}). Si til Tobias at han kan fylle den inn under Integrasjoner i dashbordet.`,
      retry: "never", fix_location: "integrations_dashboard"
    };
  }
  if (detail === LOGIN_TIMEOUT_REASON) {
    return { message: `Innloggingen mot ${svc} svarte ikke i tide, så ingenting ble sendt. Si det kort til eieren og foreslå å prøve igjen senere - ikke i denne turen.`, retry: "later" };
  }
  if (hasStatus(detail, "401|403") || /unauthori[sz]ed|forbidden|invalid[_ ]token|token[_ ]expired|auth/i.test(detail)) {
    return {
      message: `${svc} avviste nøkkelen (ikke autorisert). Nøkkelen kan være utløpt eller mangle rettigheter - si til Tobias at han kan fornye den under Integrasjoner. Ikke prøv igjen nå.`,
      retry: "never", fix_location: "integrations_dashboard"
    };
  }
  if (hasStatus(detail, "404") || /not[_ ]found/i.test(detail)) {
    return {
      message: `${svc} fant ikke det du ba om (finnes ikke, eller feil id/navn). Sjekk id-en mot en liste-handling først, eller spør Tobias hva han mener.`,
      retry: "with_corrected_parameters"
    };
  }
  if (hasStatus(detail, "429") || /rate|too many/i.test(detail)) {
    return { message: `${svc} er midlertidig begrenset (for mange kall). Svar med det du har og si at det kan prøves igjen om litt.`, retry: "later" };
  }
  if (hasStatus(detail, "5\\d\\d") || /timeout|timed out|econn|enotfound|fetch failed|network|unavailable/i.test(detail)) {
    return {
      message: `${svc} svarer ikke akkurat nå (nettverk/tjenestefeil). Si det ærlig til Tobias og foreslå å prøve igjen senere - ikke i denne turen.`,
      retry: "later"
    };
  }
  if (/unsupported_action|unsupported/i.test(detail)) {
    return { message: `Handlingen støttes ikke av ${svc} sin tilkobling ennå (${detail}). Si det til Tobias; ikke prøv igjen.`, retry: "never" };
  }
  if (hasStatus(detail, "400|422") || /invalid|validation|bad request/i.test(detail)) {
    return {
      message: `${svc} avviste innholdet i kallet (${detail}). Sjekk feltene mot skjemaet og prøv én gang til med rettede verdier - ellers spør Tobias.`,
      retry: "with_corrected_parameters"
    };
  }
  return { message: `${svc} feilet: ${detail}. Si det ærlig til Tobias; prøv ikke samme kall på nytt i denne turen.`, retry: "later" };
}

export function explainToolFailure(category: string, ctx: ToolFailureContext = {}): ToolFailureExplanation {
  const svc = label(ctx);
  const act = ctx.action ? ` (${ctx.action})` : "";
  switch (category) {
    case "TOOL_NOT_FOUND":
    case "unknown_tool": {
      const list = (ctx.available_services ?? []).map(serviceLabel);
      return {
        message:
          `Verktøyet finnes ikke i denne runden. ` +
          (list.length > 0
            ? `Tjenester som finnes her: ${list.join(", ")}. Be Tobias nevne tjenesten han mener, så får du skjemaet neste melding.`
            : "Be Tobias nevne tjenesten han mener."),
        retry: "never", fix_location: "owner_message"
      };
    }
    case "TOOL_NOT_ON_SURFACE":
      return {
        message:
          `${svc}${act} er ikke tilgjengelig i ${ctx.surface === "voice" ? "talesamtalen" : ctx.surface === "telegram" ? "Telegram" : "denne kanalen"} ` +
          "(tale og Telegram har bare lesing av et lite utvalg). Si til Tobias at dette gjøres i chatten eller dashbordet.",
        retry: "never"
      };
    case "GITHUB_REPO_LOCKED": {
      // Navnet kommer fra modellen: kun et gyldig `eier/navn` gjengis (ingen fritekst inn i en melding som går tilbake til modellen).
      const slug = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
      const requested = ctx.repo_requested !== undefined && slug.test(ctx.repo_requested) ? `«${ctx.repo_requested}»` : "et annet repo";
      const allowed = ctx.repo_allowed !== undefined && slug.test(ctx.repo_allowed) ? ctx.repo_allowed : "eierens repo";
      return {
        message:
          `GitHub-kallet${act} gjaldt ${requested}, men samtaler og bakgrunnsjobber er låst til eierens repo «${allowed}». ` +
          `Prøv én gang til med «${allowed}» (ved lesing kan repo-feltet utelates). Trenger Tobias andre repo, kan han åpne for det i oppsettet (JARVIS_GITHUB_ALLOW_OTHER_REPOS=true).`,
        retry: "with_corrected_parameters", fix_location: "owner_message"
      };
    }
    case FINANCE_WITHHELD_REASON:
      // WP-N1 (K6): kort «holdt tilbake»-merknad - ingen tall, id-er, tellinger eller leverandørnavn (heller ikke tjenestenavnet), samme prinsipp som `withheldCenterData` i executive-transporten.
      return {
        message:
          "Finansdata er begrenset og holdes tilbake fra denne modellen fordi den kjører i skyen. Si det kort til Tobias, uten å gjette på innholdet, " +
          "og at spørsmålet kan stilles til den lokale modellen eller leses på kontrollsiden (/control). Ikke prøv igjen.",
        retry: "never", fix_location: "owner_message"
      };
    // WP-WIRE-FIN: målet for en pengehandling ble ikke funnet (eller ikke entydig) i eierens egne rom. Ingen bekreftelse er opprettet og ingenting er sendt.
    case "OWNER_PAYMENT_TARGET_NOT_FOUND":
      return {
        message: `${svc}${act}: fant ingen betalingsintensjon med den id-en i eierens egne rom, så ingen bekreftelse er laget og ingenting er sendt. Si det kort, og be eieren oppgi den nøyaktige id-en (fin-pi-…) fra dashbordet; ikke gjett en annen.`,
        retry: "with_corrected_parameters", fix_location: "owner_message"
      };
    case "OWNER_PAYMENT_TARGET_AMBIGUOUS":
      return {
        message: `${svc}${act}: id-en peker på mer enn én betalingsintensjon, så ingen bekreftelse er laget og ingenting er sendt. Si det til eieren og be hen bruke dashbordet; ikke velg selv.`,
        retry: "never", fix_location: "owner_message"
      };
    case "OWNER_PAYMENT_TARGET_UNAVAILABLE":
      return { message: `${svc}${act}: betalingsintensjonen kunne ikke slås opp akkurat nå, så ingen bekreftelse er laget og ingenting er sendt. Si det ærlig; prøv igjen senere.`, retry: "later" };
    case "TOOL_CALL_LIMIT":
      return {
        message: "Grensen for verktøykall i denne meldingen er nådd. Svar med det du har, og si at du fortsetter i neste melding om Tobias vil.",
        retry: "never"
      };
    // WP-SECFIX1 (F1-1, L2): eieren skal se HELE det som godkjennes. Et parametersett som ikke kan vises i sin helhet (for stort, eller med usynlige tegn) gir derfor ingen bekreftelse - aldri en kuttet visning.
    case "CONFIRMATION_TOO_LARGE_FOR_CARD":
      if (ctx.bulk_blocked_by_taint === true) {
        return {
          message: `${svc}${act} har for mye innhold til at eieren kan se alt på godkjenningskortet. Vanligvis vises store filer og regneark som lengde, kontrollsum og begynnelse, men det gjøres ikke når samtalen har brukt ubetrodd innhold (e-post, nettsider, filer fra utsiden), fordi eieren da må se alt som sendes. Ingen forespørsel er sendt. Si det kort til eieren; handlingen kan gjøres i en ny samtale uten ubetrodd innhold, eller med kortere innhold.`,
          retry: "never", fix_location: "owner_message"
        };
      }
      return {
        message: `${svc}${act} har for lang tekst til at eieren kan se hele handlingen på godkjenningskortet (grensen er ca. 8000 tegn til sammen), så ingen forespørsel er sendt. Prøv én gang til med kortere tekst, eller del opp i flere handlinger.`,
        retry: "with_corrected_parameters"
      };
    case "CONFIRMATION_TOO_COMPLEX_FOR_CARD":
      return {
        message: `${svc}${act} har en for dypt eller for omfattende struktur til at eieren kan se hele handlingen på godkjenningskortet (over 12 nivåer eller 2000 verdier), så ingen forespørsel er sendt. Prøv én gang til med en flatere og enklere struktur.`,
        retry: "with_corrected_parameters"
      };
    case "CONFIRMATION_HIDDEN_CHARACTERS":
      return {
        message: `${svc}${act} inneholder usynlige eller styrende tegn, og da kan ikke eieren se nøyaktig hva som godkjennes, så ingen forespørsel er sendt. Prøv én gang til med ren tekst uten slike tegn.`,
        retry: "with_corrected_parameters"
      };
    // WP-SECFIX31: noe i mottakeren måtte skjules, så to ulike mottakere kunne gitt samme kort: intet kort, ingenting sendt.
    case "CONFIRMATION_RECIPIENT_HIDDEN":
      return {
        message: `${svc}${act} har en mottaker der noe ser ut som en hemmelighet (for eksempel et passord, en nøkkel eller et kortnummer). Kortet må skjule slikt, og da kan ikke eieren se hvem handlingen går til, så ingen forespørsel er sendt. Prøv én gang til med mottakeren alene (adresse, nummer eller kanal).`,
        retry: "with_corrected_parameters"
      };
    // WP-SECFIX29: teksten i et utgående oppslag ser ut til å inneholde en hemmelighet. Kortet ville skjult den, så eieren kunne ikke sett hva som sendes: intet kort, ingenting sendt.
    case "OUTBOUND_READ_SECRET_TEXT":
      return {
        message: `${svc}${act} inneholder noe som ser ut som en hemmelighet (for eksempel et passord, en nøkkel eller et kortnummer). Slikt sendes ikke til en ekstern tjeneste: ingen godkjenningsforespørsel er laget, og ingenting er sendt. Prøv uten den delen, eller si det til eieren.`,
        retry: "with_corrected_parameters"
      };
    case "TOOL_NOT_IN_MANIFEST":
      return { message: `${svc}${act} mangler i verktøymanifestet (intern konfigurasjonsfeil). Si det til Tobias; ikke prøv igjen.`, retry: "never" };
    case "credential_unavailable":
    case "credential_revoked":
    case "credential_not_bound_to_identity":
      return {
        message:
          `${svc} er ikke koblet til ennå (nøkkel mangler eller er tilbakekalt). Si til Tobias at han kan legge inn nøkkelen under ` +
          "Integrasjoner i dashbordet - og bruk gjerne check_my_capabilities for å vise hva som faktisk er koblet til. Ikke prøv igjen nå.",
        retry: "never", fix_location: "integrations_dashboard"
      };
    case "connector_frozen":
      return {
        message: `Tobias har fryst ${svc} i eierkontrollene. Si det, og at han kan oppheve frysingen i dashbordet om han vil. Ikke prøv igjen.`,
        retry: "never", fix_location: "owner_controls"
      };
    // WP-MC6a (K4): org-scopet frys/revoke mot tilkoblingsregisteret. ÉN klientsikker kode: modellen får veiledning om hva eieren kan gjøre, ikke årsaken bak (status, delegasjon og verifisering ser like ut utenfra).
    case "connection_unavailable":
      return { message: `Tilkoblingen til ${svc} er ikke tilgjengelig for denne organisasjonen akkurat nå. Si det kort til eieren; ikke prøv igjen.`, retry: "never", fix_location: "owner_message" };
    // WP-MC6b: AI-grensen sa nei FØR noe ble sendt til AI-leverandøren. Ingen detaljer om vilkår/verifisering (eieren ser dem i registeret og revisjonsloggen).
    case "ai_egress_denied":
      return { message: `Reglene for AI-grensen tillater ikke å sende dette til ${svc} nå, så ingenting er sendt. Si det kort til eieren; ikke prøv igjen med samme innhold.`, retry: "never", fix_location: "owner_message" };
    case "rate_limited":
      return { message: `${svc} har nådd kallgrensen for dette minuttet. Svar med det du har og si at det kan prøves igjen om litt.`, retry: "later" };
    case "invalid_parameters":
      return {
        message: `Kallet til ${svc}${act} hadde feil eller manglende felt. Les skjemaet (påkrevde felt og typer) og prøv én gang til med riktige verdier - ellers spør Tobias om det som mangler.`,
        retry: "with_corrected_parameters"
      };
    case REDACTION_WRITEBACK_REASON:
      return {
        message:
          `${svc}${act} ble stoppet: teksten inneholder en redigeringsmarkør ([REDACTED:…]) fra en tidligere lesing. Jarvis fjernet en hemmelighet før du så teksten, så den ekte verdien er ikke i det du har, ` +
          "og å skrive teksten tilbake ville slettet originalen. Ikke prøv igjen; si det til Tobias og be ham gjøre endringen i tjenesten, eller skriv ny tekst uten den redigerte delen hvis den ikke skal bevares.",
        retry: "never", fix_location: "owner_message"
      };
    case "preflight_target_not_found":
      return { message: `Målet for ${svc}${act} finnes ikke (sjekk id/rom/navn med en lese-handling først).`, retry: "with_corrected_parameters" };
    case "confirmation_unavailable":
      return { message: "Bekreftelsesporten er ikke tilgjengelig, så handlingen kan ikke legges til godkjenning. Si det til Tobias; ikke prøv igjen.", retry: "never" };
    // WP-MC7 fiks-runde 1 (B-M1): authority v2 leverer KUN fem grove, klientsikre koder (`AUTHORITY_CLIENT_REASONS`); rolle, grense, enhetstillit og policy lekker aldri. Modellen får veiledning om hva eieren kan gjøre, ikke årsaken bak.
    case "approval_required":
    case "approval_invalid":
    case "approval_not_authorized":
      return {
        message: `${svc}${act} er en kritisk handling som krever en gyldig, signert godkjenning fra eieren (${category}). Forklar det kort for eieren; ikke prøv igjen her.`,
        retry: "never", fix_location: "owner_controls"
      };
    case "reauthorization_required":
      return {
        message: `${svc}${act} krever at eieren bekrefter på nytt (sterkere innlogging eller en godkjent enhet; ${category}). Si det kort til eieren; ikke prøv igjen før det er gjort.`,
        retry: "never", fix_location: "owner_message"
      };
    case "action_not_permitted":
      return { message: `Sikkerhetspolicyen tillater ikke ${svc}${act} (${category}). Si det kort til eieren; ikke prøv igjen.`, retry: "never" };
    // WP-SECFIX6 (R1): eier-kun lesing (kontrolloverflate, delegasjon, integrasjonsoversikt) for en samtalepart som ikke er den autentiserte eieren. ÉN fast, ærlig avvisning (aldri en feilmelding som innbyr til nytt forsøk) som ikke sier noe om innholdet.
    case "owner_only":
      return {
        message: "Dette er eierens egne opplysninger, og de vises bare til den autentiserte eieren. Si kort at du ikke kan vise det i denne samtalen. Det er ikke en feil, og du skal ikke prøve igjen.",
        retry: "never", fix_location: "owner_message"
      };
    default:
      break;
  }
  // WP-K (uavhengig delta-review L-1): UKJENT utfall (gateway-tidsavbrudd, `outcome_unknown:...`, rad som står reservert) er IKKE en vanlig feil. Tidligere falt `tool_failed:tool_timeout` og `tool_failed:outcome_unknown:...`
  // gjennom til `explainTransportError` («prøv igjen senere»), mens `postcondition_*` ga «ikke kjør på nytt»: modellen ble bedt om å gjenta en ikke-idempotent handling som KAN ha gått gjennom. Samme råd som ved uverifisert utfall.
  // WP-SECFIX32: også pakkede former (en ytre wrapper rundt et tidsavbrudd) er ukjent; `postcondition_*` uten ukjent-form (akseptert, ikke bekreftet) har sin egen gren under.
  if (ctx.read_only !== true && MISMATCH.test(category)) {
    return {
      message: `${svc}${act}: kontrollen etterpå viser at endringen ikke ble slik den skulle (postcondition_mismatch). Den skal ikke regnes som utført. Si det ærlig til eieren og be om en sjekk i tjenesten; ikke kjør handlingen på nytt.${UNRESOLVED_HINT}`,
      retry: "never", outcome: "mismatch"
    };
  }
  if (ctx.read_only !== true && (isUnknownOutcomeReason(category) || (isUnconfirmedOutcomeReason(category) && !category.startsWith("postcondition_")))) {
    // Kategorien kan bære en kort transportkode (aldri leverandørtekst): linjeskift/kontrolltegn fjernes og lengden kuttes, så den aldri kan forfalske linjer i forklaringen til modellen.
    // eslint-disable-next-line no-control-regex
    const code = category.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 100);
    // Et sperret gjentak (samme skriving, forrige utfall uavklart): eieren får vite hvor sperren avklares.
    const blocked = category === "execution_in_flight_or_outcome_unknown" || category.startsWith("postcondition_unverified:tool_timeout");
    return {
      message: `${svc}${act}: utfallet er UKJENT (${code}) - handlingen KAN ha blitt utført hos tjenesten selv om svaret uteble eller ikke kunne leses. Si det ærlig til Tobias og be ham sjekke i tjenesten; ikke kjør handlingen på nytt.`
        + (blocked ? " Et likt nytt forsøk er sperret til utfallet er avklart under «Uavklarte handlinger» i dashbordet." : UNRESOLVED_HINT),
      retry: "never", outcome: "unknown"
    };
  }
  if (category.startsWith("tool_failed:")) return explainTransportError(category.slice("tool_failed:".length), ctx);
  if (category.startsWith("preflight_failed:")) {
    return { message: `Forhåndssjekken før ${svc}${act} feilet (${category.slice("preflight_failed:".length)}). Si det til Tobias; ikke prøv igjen nå.`, retry: "never" };
  }
  if (category.startsWith("scope_mismatch:") || category.startsWith("job_") || category === "tool_not_in_job_contract") {
    return { message: `Kallet gjaldt noe utenfor det denne samtalen/jobben har lov til (${category}). Ikke prøv igjen; si det til Tobias.`, retry: "never" };
  }
  // WP-MC2 (HF3 MC-2): organisasjonens livssyklus stenger for skriving (suspendert/under avvikling). Lesing virker fortsatt; kun eieren åpner den igjen (eier-CLI-en), aldri modellen.
  if (category.startsWith("org_write_denied:") || category === "org_write_gate_unavailable") {
    return {
      message: `${svc}${act} endrer noe, men organisasjonen er ikke åpen for skriving akkurat nå (${category}: suspendert eller under avvikling av eieren, eller livssyklusen kunne ikke kontrolleres). Lesing virker fortsatt. Si det kort til eieren; ikke prøv igjen.`,
      retry: "never", fix_location: "owner_message"
    };
  }
  if (category.startsWith("class_d_")) {
    return {
      message: `${svc}${act} er en kritisk handling som krever Tobias sin signerte godkjenning i dashbordet (${category}). Forklar det kort; ikke prøv igjen her.`,
      retry: "never", fix_location: "owner_controls"
    };
  }
  if (category.startsWith("postcondition")) {
    return {
      message: `${svc}${act} ble utført, men resultatet kunne ikke verifiseres etterpå (${category}). Si det ærlig til Tobias og be ham sjekke i tjenesten - ikke kjør handlingen på nytt.${ctx.read_only !== true ? UNRESOLVED_HINT : ""}`,
      retry: "never", ...(ctx.read_only !== true ? { outcome: "unverified" as const } : {})
    };
  }
  if (/kill_switch|paused|halt/i.test(category)) {
    return { message: `Alt er satt på pause av Tobias (${category}). Si det, og at han kan oppheve pausen i dashbordet. Ikke prøv igjen.`, retry: "never", fix_location: "owner_controls" };
  }
  if (/denied|not_allowed|forbidden|policy/i.test(category)) {
    return { message: `Sikkerhetspolicyen avviste ${svc}${act} (${category}). Si det til Tobias; ikke prøv igjen.`, retry: "never" };
  }
  return { message: `${svc}${act} feilet (${category}). Si det ærlig til Tobias; prøv ikke samme kall på nytt i denne turen.`, retry: "later" };
}

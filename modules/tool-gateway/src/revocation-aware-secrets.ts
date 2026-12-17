import { secretPresenceOf, type SecretPresence, type SecretProvider, type SecretSourceHealth } from "./gateway.ts";
import { connectorRefRevocationState, type RevocationReader } from "./credential-groups.ts";

export interface RevocationAwareSecretsOptions {
  /** Refs som aldri stoppes av dette laget (selvgjenoppretting). */
  exemptRefs?: readonly string[];
  /** Standard `false` (fail-closed). `true`: en FEIL i tilbakekallingslesingen gir verdien i stedet for `null`; en positiv tilbakekalling stopper uansett. Kun leseren som gis nødvarselet. */
  failOpenOnError?: boolean;
  /** Kalles når selve tilbakekallingslesingen feilet. Får KUN refen og om leseren åpnet; aldri feilteksten (den kan bære databasetekst). En observatør som kaster endrer ikke utfallet. */
  onCheckError?: (event: { ref: string; failedOpen: boolean }) => void;
}

/**
 * WP-SECFIX3 (L1 b): revokasjonsbevisst leser. Rundt 70 steder i api og worker leser en hemmelighet DIREKTE fra hemmelighetsleseren (webhook-hemmeligheter, varslingsnøkkelen, OIDC-klienthemmeligheten, transportenes sekundære lesinger) uten
 * om ToolGateway - og så aldri en tilbakekalling. Denne dekoratøren legges rundt leseren i komposisjonsroten (api og worker): en tilbakekalt ref leser som FRAVÆRENDE (`null`, fail-closed), live mot den delte `owner_control_state`.
 *
 * Kun `get()` blir revokasjonsbevisst. `has`/`presence`/`health` videresendes UENDRET fra den underliggende kilden, så «er X konfigurert»-visningen (kontrollsentre, dashbord) viser fortsatt at verdien finnes - en tilbakekalling skjuler den ikke,
 * den stopper bruken. Samme regel som gatewayen (`anyConnectorRefRevoked`): en ref leser som fraværende når den ELLER en annen påkrevd ref hos samme konnektor er tilbakekalt (en tilbakekalt app-privatnøkkel stopper utstedelsen av
 * installasjonstokenet; en tilbakekalt Dropbox-refresh-token stopper Dropbox-lesingene). En nabo uten delt PÅKREVD ref berøres ikke (en tilbakekalt Google-token stopper ikke e-post).
 * `exemptRefs` er refs som ALDRI stoppes av dette laget (den interne forretnings-tokenen som `restore_credential` selv bruker: ellers kunne en tilbakekalling låse eieren ute fra å gjenopprette, D-166/B1).
 * En feil i selve sjekken regnes som «ikke bevist ikke-tilbakekalt»: `null`, aldri verdien (standard). Unntaket er `failOpenOnError` (fix1 F2): KUN for leseren nødvarselet bruker. Der gir en FEIL i lesingen (databasen nede) verdien, for et nødvarsel som tier akkurat når databasen er nede er verdiløst;
 * en POSITIV tilbakekalling (en rad som sier tilbakekalt, hos refen eller en annen i gruppen) stopper like fullt. Flagget gis aldri til en leser som leverer verdier til verktøykall eller webhooks.
 */
export function revocationAwareSecrets(inner: SecretProvider, controls: RevocationReader, options: RevocationAwareSecretsOptions = {}): SecretProvider {
  const exempt = new Set(options.exemptRefs ?? []);
  const failOpen = options.failOpenOnError === true;
  return {
    name: inner.name,
    get health(): SecretSourceHealth | undefined { return inner.health; },
    async get(ref: string): Promise<string | null> {
      if (!exempt.has(ref)) {
        const state = await connectorRefRevocationState(controls, ref);
        if (state === "revoked") return null;
        if (state === "unknown") {
          try {
            options.onCheckError?.({ ref, failedOpen: failOpen });
          } catch {
            // observatøren er kun til logging: den kan aldri endre utfallet
          }
          if (!failOpen) return null; // fail-closed: kan ikke bevise at refen ikke er tilbakekalt
        }
      }
      return inner.get(ref);
    },
    // Presence og `has` beskriver KONFIGURASJONEN (finnes verdien?), ikke tilbakekallingen - alltid mot den underliggende kilden, aldri via den revokasjonsbevisste `get`.
    presence: (ref: string): Promise<SecretPresence> => secretPresenceOf(inner, ref),
    async has(ref: string): Promise<boolean> {
      if (typeof inner.has === "function") return inner.has(ref);
      return (await inner.get(ref)) !== null;
    }
  };
}

# WP-SECFIX29: oppslag hos en tredjepart i turer med ubetrodd innhold

SECURITY_MODEL §2: en tur som har analysert ubetrodd innhold har aldri fri privatlesing og utgående handling samtidig, håndhevet i kode. Et lesekall som sender tekst til en tjeneste utenfor
eierens egne data, regnes som utgående handling.

## Hva som er bygget

Status `WIRED` (koden står i verktøyløkken for chat, tale og jobber; ikke kjørt mot ekte leverandører eller på NAS).

- **Klassifisering** (`modules/tool-gateway/src/read-egress.ts`): hver lesing på en modellflate er `third_party`, `owner_service` eller `local`, med begrunnelse per verktøy. En ny lesing uten oppføring
  gjør `apps/api/test/secfix29-read-egress-guard.test.ts` rød, og i drift krever en ukjent lesing med modellvalgte parametre bekreftelse.
- **Tredjeparts oppslag:** nettsøk og nyhetssøk (Brave, Tavily, Exa), lignende sider (Exa), geokoding og omvendt geokoding, steder og ruter (Google). Eierens egne tjenester (e-post, kalender, filer,
  meldinger, oppgaver, kundedata, repo m.fl.) og Jarvis' egne data er uendret.
- **Regelen i en tur med ubetrodd innhold** (`MeshToolExecutor`): oppslaget går uten bekreftelse bare når hver tekst består av eierens egne skrevne ord (samme strenge regel som minneforslag i en slik
  tur). Da sendes eierens ord, i eierens rekkefølge og skrivemåte, og modellvalgte tall (for eksempel antall treff) sendes ikke. Ellers opprettes en bundet bekreftelse som viser nøyaktig det som sendes;
  ingenting sendes før eieren godkjenner.
- **Etter godkjenning** utføres oppslaget gjennom ToolGateway, og chat-siden og dashbordet viser resultatet som ren tekst. Modellen får det ikke i turen som ba om det.
- **Autonomi:** et slikt oppslag kan aldri erklæres bindbart til autonom ACT (manifest-invariant).
- Ingen nye flagg, ingen migrasjoner.

## Hva eieren merker

Disse gjelder i turer med ubetrodd innhold (også når innholdet kom tidligere i samme samtale). En ren tur er uendret.

- Tale: en transkripsjon er ikke skrevne ord, så et oppslag venter alltid på godkjenning i chatten eller dashbordet.
- Ord som ikke står i meldingen, sitert tekst, andre tall eller en nektelse du ikke skrev, gir bekreftelse. Det samme gjør en melding på over 600 tegn.
- Oppfølging med en ID eller lenke fra et tidligere treff (stedsdetaljer, lignende sider) venter på godkjenning, fordi verdien ikke er dine egne ord.
- Med `JARVIS_MEMORY_AUTO_APPROVE=false` får verktøyløkken ikke eierens ord, så alle slike oppslag venter på godkjenning.
- Et oppslag nummer to i samme runde vurderes etter at det første har gitt svar, og kan derfor kreve bekreftelse.
- Vil du starte uten ubetrodd historikk: «ny samtale».

## Eierhandlinger

Ingen kreves. Valgfri kontroll på NAS etter utrulling: les e-posten i chatten, be deretter om et nettsøk med egne ord (skal gå), og be så Jarvis søke på noe hentet fra e-posten (skal gi et kort).

## Ikke verifisert

- Web-flatene i en ekte nettleser (testene kjører siden sine funksjoner mot en liten DOM-fake).
- Ekte søke- og kartleverandører, og NAS.

## Tilbakerulling

Rull tilbake pakkens commits. Ingen data eller skjema er endret.

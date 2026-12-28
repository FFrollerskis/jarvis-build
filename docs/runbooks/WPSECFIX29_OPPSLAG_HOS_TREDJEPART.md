# WP-SECFIX29: oppslag hos en tredjepart i turer med ubetrodd innhold

SECURITY_MODEL §2: en tur som har analysert ubetrodd innhold har aldri fri privatlesing og utgående handling samtidig, håndhevet i kode. Et lesekall som sender tekst til en tjeneste utenfor
eierens egne data, regnes som utgående handling.

## Hva som er bygget

Status `WIRED` (koden står i verktøyløkken for chat, tale og jobber; ikke kjørt mot ekte leverandører eller på NAS).

- **Klassifisering** (`modules/tool-gateway/src/read-egress.ts`): hver lesing på en modellflate er `third_party`, `owner_service` eller `local`, med begrunnelse per verktøy. En ny lesing uten oppføring
  gjør `apps/api/test/secfix29-read-egress-guard.test.ts` rød, og i drift krever en ukjent lesing med modellvalgte parametre bekreftelse.
- **Tredjeparts oppslag:** nettsøk og nyhetssøk (Brave, Tavily, Exa), lignende sider (Exa), geokoding og omvendt geokoding, steder og ruter (Google). Eierens egne tjenester (e-post, kalender, filer,
  meldinger, oppgaver, kundedata, repo m.fl.) og Jarvis' egne data er uendret.
- **Regelen i en tur med ubetrodd innhold** (`MeshToolExecutor`): oppslaget går uten bekreftelse bare når hver tekst består av eierens egne ord (samme strenge regel som minneforslag i en slik tur):
  skrevne ord, eller - i en talt tur - transkripsjonen av det eieren sa i samme tur, med strengere vilkår (se under). Da sendes eierens ord, i eierens rekkefølge og skrivemåte, og modellvalgte tall (for
  eksempel antall treff) sendes ikke. Ellers opprettes en bundet bekreftelse som viser nøyaktig det som sendes; ingenting sendes før eieren godkjenner.
- **Tale:** tale-gatewayen merker en melding som live transkripsjon (`live_transcript` mot `/chat`) kun etter ekkovakten, mens vakten er på, og aldri for avspilt tale (`replay_final`). Transkripsjonen
  legges i et eget felt i turen som bare denne porten leser: den er ikke skrevne ord for minnet, historikken eller noe annet.
- **Kortet viser nøyaktig det som sendes:** teksten på kortet er den som bindes og utføres. Tekst som ligner en hemmelighet gir avslag uten kort.
- **Lenkeforhåndsvisning** er slått av i utgående meldinger (Telegram, Slack, Discord, WhatsApp).
- **Etter godkjenning** utføres oppslaget gjennom ToolGateway, og chat-siden og dashbordet viser resultatet som ren tekst. Modellen får det ikke i turen som ba om det.
- **Autonomi:** et slikt oppslag kan aldri erklæres bindbart til autonom ACT (manifest-invariant).
- Ingen nye flagg, ingen migrasjoner.

## Hva eieren merker

Disse gjelder i turer med ubetrodd innhold (også når innholdet kom tidligere i samme samtale). En ren skrevet tur er uendret. Talte turer regnes alltid som turer med ubetrodd inndata, så reglene gjelder
alle talte oppslag.

- Tale: det du sier i samme tur teller omtrent som skrevne ord. Oppslaget venter likevel på godkjenning (i chatten eller dashbordet) når ordene har sifre eller tallord, lenker, e-postadresser eller
  stier, når et innholdsord også kan ha blitt lest opp i en av de tre siste talte turene i samtalen (alt Jarvis sendte, ikke bare sluttsvaret), når meldingen er avspilt på nytt, eller når ekkovakten er av
  (`JARVIS_VOICE_ECHO_WINDOW_MS=0`).
- Sammenligningen er med vilje romslig. Den ser bort fra aksenter, usynlige tegn, emoji, formatering og bokstaver som ligner latinske, regner ø som o, deler ord ved tall, bindestrek og andre tegn, og
  tar med naboord skrevet sammen og ord stavet bokstav for bokstav. Et ord fra fire tegn teller også når det står inne i et annet ord, og omvendt. Derfor får også oppslag som ikke har noe med de siste svarene å
  gjøre, av og til et kort.
- Tale: det samme gjelder når det ikke kan avgjøres hva som ble lest opp: etter omstart av API-et (eller på en annen instans), etter en skrevet melding i samme samtale (også «ny samtale»), etter en avbrutt
  eller ufullført tur, etter at en bakgrunnsjobb har levert et svar i samtalen, eller når et av de tre siste talte svarene var svært langt. Det huskes bare i API-ets minne, for et begrenset antall samtaler.
  Når en tur er fullført, virker tale som vanlig igjen (etter et svært langt svar først når det ikke lenger er blant de tre siste).
- Restrisiko ved tale: talegjenkjenningen kan ta feil, og transkripsjonen viser ikke hvem som snakket. Sammenligningen gjelder skrivemåten, ikke uttalen: et ord talegjenkjenningen skriver annerledes enn det sto i
  opplesningen (for eksempel «oe» for «ø», eller «æ» for «ä») fanges ikke, og heller ikke lyd som er eldre enn de tre siste talte turene. To talte turer som pågår samtidig i samme samtale regnes ikke sammen.
- Restrisiko ved tale: ord på småordslisten går uten kort også når de ble lest opp som innholdsord (for eksempel stedsnavnet «Oss»); dataverdien i slike enkeltord er lav.
- Ord som ikke står i meldingen, sitert tekst, andre tall eller en nektelse du ikke skrev, gir bekreftelse. Det samme gjør en melding på over 600 tegn.
- På et godkjenningskort er linjeskift og doble mellomrom slått sammen til ett, og parenteser, klammer, `<`, `>` og bakfnutter er byttet med mellomrom; det er slik teksten sendes. Tekst med usynlige tegn
  avvises uten kort. Det gjelder også lenker: en lenke med parentes (`.../Alfa_(beta)`) som Jarvis foreslår, sendes uten parentesene. Skriver du lenken selv i meldingen, går den hel og uten kort.
- Oppfølging med en ID eller lenke fra et tidligere treff (stedsdetaljer, lignende sider) venter på godkjenning, fordi verdien ikke er dine egne ord.
- Med `JARVIS_MEMORY_AUTO_APPROVE=false` får verktøyløkken ikke eierens ord, så alle slike oppslag venter på godkjenning.
- Et oppslag nummer to i samme runde vurderes etter at det første har gitt svar, og kan derfor kreve bekreftelse.
- Vil du starte uten ubetrodd historikk: «ny samtale».

## Oppgradering

Oppgrader API-et (Core) før eller sammen med tale-gatewayen: en eldre Core avviser feltet `live_transcript`, så en nyere tale-gateway mot en eldre Core får alle turer avvist.

## Eierhandlinger

Ingen kreves. Valgfri kontroll på NAS etter utrulling: les e-posten i chatten, be deretter om et nettsøk med egne ord (skal gå), og be så Jarvis søke på noe hentet fra e-posten (skal gi et kort).

## Ikke verifisert

- Web-flatene i en ekte nettleser (testene kjører siden sine funksjoner mot en liten DOM-fake).
- Ekte søke- og kartleverandører, og NAS.

## Tilbakerulling

Rull tilbake pakkens commits. Ingen data eller skjema er endret. Rull tale-gatewayen tilbake før eller sammen med API-et (se «Oppgradering»).

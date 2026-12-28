# WP-SECFIX30: innlimt innhold er ikke eierens egne ord

SECURITY_MODEL §2: ubetrodd innhold er data, aldri instruksjoner, og en tur som bygger på det har aldri fri utgående handling. Innhold eieren limer inn (e-post, sitat, dokument) kommer fra andre, og regnes
derfor på samme måte.

## Hva som er bygget

Status `WIRED` (enhetstester og systemflyten ME-02 med falske leverandører; ikke kjørt mot ekte leverandører eller på NAS). Ingen nye flagg, ingen migrasjoner, ingen nye leverandører.

- **Gjenkjenning** (`modules/tool-gateway/src/pasted-content.ts`, deterministisk). Dette utløser regelen, også i meldinger eieren skriver selv:
  - e-posthoder (minst to, hvorav ett emne- eller sendt-felt eller en adresse) og videresendt-linjer;
  - svarlinjer: en linje med «skrev» eller «wrote» som slutter med kolon og har en adresse i «< >» eller begynner med dato, med årstall eller månedsnavn når den starter med tall (også brutt over to–tre linjer);
  - hilsen fulgt av en avslutning («Hei …» og senere «Mvh»). Etter avslutningsfrasen kan det stå et kort, fritt navn (høyst 60 tegn) som ikke begynner med et småord, så «Cheers for that» og «Hilsen til familien» teller ikke.
    En hilsen som slutter med punktum, teller bare med høyst fire ord;
  - et kopiert meldingshode uten hilsen: to av avsenderlinje («Navn <adresse>»), tidspunkt og «til meg», innen tre linjer og i den rekkefølgen, med annen tekst etter (en kopiert e-post har en kropp);
  - signatur fra et e-postprogram, for eksempel «Sendt fra min iPhone» (da regnes hele meldingen);
  - siterte linjer («>»): to eller flere, eller én med minst tre ord;
  - kodeblokker over 400 tegn, og eierens egen del over 4000 tegn.

  Har teksten utenfor det innlimte en rest av et e-posthode, regnes ingen del av meldingen som eierens ord. Rester er: en hodelignende linje (med «<adresse>» eller høyst tre andre ord) med en adresse eller dato og klokkeslett,
  mottakerlinjen alene («til meg», «to me, Kari»), «Til:»/«To:», eller bare et klokkeslett. En vanlig setning med en adresse eller en frist i, beholdes.
- **Turen** (`createTurnContext`, web og Telegram): den starter ubetrodd (`untrusted_input:pasted`), og bare teksten utenfor det innlimte går i `user_message`. Kortet sier «innlimt tekst» og at merket varer til «ny samtale».
- **Utgående handlinger og oppslag:** samme regler som ellers i en ubetrodd tur. Skriving og handling krever bekreftelse; et oppslag hos en tredjepart går uten bekreftelse bare med eierens egne ord (WP-SECFIX29).
  En bakgrunnsjobb bestilles fra hurtigbanen bare når frasen står i eierens egne ord; ellers sier svaret at ingen jobb ble startet.
- **Modellvalg:** en frase i det innlimte («bruk Claude», «bruk alle AI-ene») velger ingen modell og starter ikke AI-rådet. Rådets automatiske vurdering leser bare eierens egne ord. Fraser som gjør turen strengere
  (bare lokale modeller, ingen betalte, ikke noe råd) gjelder. Blir et ønske om modell eller råd ikke brukt fordi det ikke regnes som eierens, sier svaret det.
- **Senere turer:** samtalen regnes som ubetrodd så lenge den innlimte meldingen er i historikkvinduet eller et svar bygget på den ligger der. Merket utløper ikke av seg selv: svar som bygger på det merkes, så
  kjeden fortsetter til «ny samtale».
- **Minne:** uttrekket av en melding med innlimt innhold blir karantene (som før). `suggest_memory` kan bare bli aktivt minne når eierens egne ord dekker det, og aldri når hele meldingen er over 600 tegn; da lagres
  eierens egne ord. Uttrekket er strengere enn turen: det regner også en melding over 1500 tegn, to hodefelter (også bare «Fra:»/«Til:») og en kodeblokk over 400 tegn som innlimt. Tidligere meldinger sendes til
  uttrekket uten det innlimte, og nivået deres teller fortsatt.

## Hva eieren merker

- «husk at jeg liker te» skrevet over en kort innlimt e-post virker som før. Er hele meldingen over 600 tegn, blir det karantene: si «husk …» i en egen melding.
- Skriv egne ønsker **over** det du limer inn. Tekst under en innlimt e-post regnes som en del av den.
- Ber du om et søk med ord som bare står i det innlimte, får du et bekreftelseskort som viser hva som sendes.
- Etter en innlimt melding gjelder reglene for resten av samtalen; skriv «ny samtale» for å starte rent.
- Brevlignende egne meldinger (hilsen og «Mvh»), to e-postfelter eller over 4000 tegn regnes også som innlimt. «Hei Jarvis … Mvh» regnes bevisst som brevform. Det er bevisst strengt: skriv ønsket over brevet
  eller i en egen melding.

## Kjente rester

- Kort tekst uten formkjennetegn kan ikke skilles fra egne ord.
- Ved en svarlinje («... skrev:») eller et kopiert meldingshode regnes teksten over, for eksempel en emnelinje, som eierens, med mindre den har en rest av et e-posthode (se over).
- Kanalens egen videresendingsmerking (Telegram) leses ikke; flaten er uansett lesende, uten minneskriving.
- «Hei Ola, takk for sist.» med «Mvh» merkes ikke, fordi en hilsen med punktum har høyst fire ord.
- En avslutning der teksten etter frasen begynner med et småord («Mvh på vegne av …»), teller ikke.
- En Outlook-kopi uten adresse og hilsen merkes ikke.
- I en Gmail-kopi uten adresse regnes avsendernavnet over tidspunktet som eierens.
- «Cheers, thanks …» kan telle som en avslutning. En bestilling med adresse og tidspunkt på egne linjer og mer tekst under kan regnes som et kopiert meldingshode.
- Regelen for kopiert meldingshode krever annen tekst etter hodet; noen korte kopier uten andre kjennetegn oppdages derfor ikke.

## Verifisering på NAS (eieren, `NOT VERIFIED` til utført)

1. Lim inn en e-post med «Fra:» og «Emne:» i web-chatten, og be om et nettsøk på ord fra den: et kort skal dukke opp, og ingenting skal være sendt før du godkjenner.
2. Skriv «husk at jeg liker te» over en innlimt e-post: minnet skal inneholde dine ord, ikke e-postens.

## Tilbakerulling

Gå tilbake til forrige versjon. Ingen data må flyttes.

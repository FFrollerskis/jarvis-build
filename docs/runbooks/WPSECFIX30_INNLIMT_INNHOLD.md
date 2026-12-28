# WP-SECFIX30: innlimt innhold er ikke eierens egne ord

SECURITY_MODEL §2: ubetrodd innhold er data, aldri instruksjoner, og en tur som bygger på det har aldri fri utgående handling. Innhold eieren limer inn (e-post, sitat, dokument) kommer fra andre, og regnes
derfor på samme måte.

## Hva som er bygget

Status `WIRED` (enhetstester og systemflyten ME-02 med falske leverandører; ikke kjørt mot ekte leverandører eller på NAS). Ingen nye flagg, ingen migrasjoner, ingen nye leverandører.

- **Gjenkjenning** (`modules/tool-gateway/src/pasted-content.ts`, deterministisk). Dette utløser regelen, også i meldinger eieren skriver selv:
  - e-posthoder (minst to, hvorav ett emne- eller sendt-felt eller en adresse) og videresendt-linjer;
  - svarlinjer: en linje med «skrev» eller «wrote» som slutter med kolon og har en adresse i «< >» eller begynner med dato (også brutt over to–tre linjer);
  - hilsen fulgt av en avslutning («Hei …» og senere «Mvh»);
  - signatur fra et e-postprogram, for eksempel «Sendt fra min iPhone» (da regnes hele meldingen);
  - siterte linjer («>»): to eller flere, eller én med minst tre ord;
  - kodeblokker over 400 tegn, og eierens egen del over 4000 tegn.

  Har teksten utenfor det innlimte en adresse, mottakerlinjen («til meg»/«to me») eller dato og klokkeslett på samme linje, regnes ingen del av meldingen som eierens ord.
- **Turen** (`createTurnContext`, web og Telegram): den starter ubetrodd (`untrusted_input:pasted`), og bare teksten utenfor det innlimte går i `user_message`. Kortet sier «innlimt tekst» og at merket varer til «ny samtale».
- **Utgående handlinger og oppslag:** samme regler som ellers i en ubetrodd tur. Skriving og handling krever bekreftelse; et oppslag hos en tredjepart går uten bekreftelse bare med eierens egne ord (WP-SECFIX29).
  En bakgrunnsjobb bestilles fra hurtigbanen bare når frasen står i eierens egne ord; ellers sier svaret at ingen jobb ble startet.
- **Modellvalg:** en frase i det innlimte («bruk Claude», «bruk alle AI-ene») velger ingen modell og starter ikke AI-rådet. Rådets automatiske vurdering leser bare eierens egne ord. Fraser som gjør turen strengere
  (bare lokale modeller, ingen betalte, ikke noe råd) gjelder.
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
- Brevlignende egne meldinger (hilsen og «Mvh»), to e-postfelter eller over 4000 tegn regnes også som innlimt. Det er bevisst strengt: skriv ønsket over brevet eller i en egen melding.

## Kjente rester

- Kort tekst uten formkjennetegn kan ikke skilles fra egne ord.
- Ved en svarlinje («... skrev:») regnes teksten over den som eierens, med mindre den har en adresse, mottakerlinje eller dato og klokkeslett.
- Kanalens egen videresendingsmerking (Telegram) leses ikke; flaten er uansett lesende, uten minneskriving.

## Verifisering på NAS (eieren, `NOT VERIFIED` til utført)

1. Lim inn en e-post med «Fra:» og «Emne:» i web-chatten, og be om et nettsøk på ord fra den: et kort skal dukke opp, og ingenting skal være sendt før du godkjenner.
2. Skriv «husk at jeg liker te» over en innlimt e-post: minnet skal inneholde dine ord, ikke e-postens.

## Tilbakerulling

Gå tilbake til forrige versjon. Ingen data må flyttes.

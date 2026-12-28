# WP-SECFIX31: skrivebekreftelser utfører nøyaktig det kortet viste

## Hva som var galt

Teksten på bekreftelseskortet ble renset for visning (mønstre maskert, linjeskift og flere mellomrom slått sammen, klammer fjernet, lange nøkler kuttet), mens godkjenning utførte de lagrede parameterne uendret.
Eieren kunne derfor godkjenne noe annet enn det som sto på kortet.

## Hva som er bygget

Status `WIRED` (koden står i alle kortveier; ikke kjørt mot ekte leverandører eller på NAS, se «Ikke verifisert»).

Alle skrivekort bygges av `describeBoundCall` (chatten, rådets forslag, lagret sammendrag/dashbordet). Den gjengir nå verdiene ordrett:

| Kortet viser | Betyr |
| --- | --- |
| `⏎` `␍` `⇥` | linjeskift, vognretur, tabulator |
| `␣` | mellomrom som ellers ville blitt borte (flere på rad, først eller sist) |
| `⍽` | hardt mellomrom |
| `⟦U+XXXX⟧` | annet usynlig tegn, eller et av kortets egne tegn skrevet inn i en verdi |
| `"…"` | teksten ville ellers blitt lest som tall, `true`/`null`, liste eller objekt |
| `⟦SKJULT: N tegn, sendes uendret⟧` | en skjult del (hemmelighetsmønster), på plassen den står |
| `⟦OBS⟧ …` / `⟦Tegn⟧ …` | hvilke felt som har skjulte deler, og tegnforklaring |

Klammer, vinkler, bakfnutter og HTML-entiteter står som de er. Alt mellom `⟦` og `⟧` kommer fra kortet, aldri fra en verdi.

Ellers:

- Nøkler over 80 tegn vises med lengde og sha256. Masseinnhold vises som før med lengde, sha256 og de første 500 tegnene, nå gjengitt ordrett.
- Grensen på 4000 tegn gjelder verdilinjene; merknadene nederst teller ikke.
- Et kort som ikke kan vise handlingen i sin helhet (`detail: null`) kan bare avvises: `POST /confirmations` svarer 409 `card_not_shown`, ingenting utføres, og dashbordet viser bare «Avvis».
- AI-rådets merknad i chatten viser kortet i et kodegjerde, så markdown i en verdi ikke tolkes.

Ingen nye flagg, ingen migrasjoner, ingen nye avhengigheter.

## Valget for skjulte deler: merkes, avslås ikke

Kravet ga to veier: avslå handlingen, eller si uttrykkelig at den skjulte delen sendes uendret. Vi merker (D-41): eieren har lov til å sende en nøkkel eller en lenke med hemmelighet, og et avslag ville fjernet en handling som virker i dag.
Kortet sier hvor delen står, hvor lang den er og at den sendes uendret, og verten i en nettadresse står alltid.

## Hva eieren merker

- Kort med linjeskift, tabulator eller flere mellomrom har nå synlige tegn og en tegnforklaring.
- Noen verdier står i anførselstegn der de før sto uten.
- Verdier som før fikk plass fordi mellomrom og tegn ble fjernet i det stille, kan nå bli for store for kortet. Da avslås handlingen (ingen kuttet visning).

## Ikke verifisert / kjente begrensninger

- Ikke kjørt mot ekte leverandører, i nettleser med øyne på, eller på NAS. Flatene er testet med ekte side-skript i Node, ikke i en nettleser.
- Ventende kort opprettet før utrulling har gammel tekst til de utløper (høyst 30 minutter).
- Listesvaret fra `/confirmations` har fortsatt feltene `recipient`/`target`/`amount` i sammendraget uten merking; ingen flate viser dem (`DEFERRED`).
- Verdier under nøkler som `password` uten gjenkjennbart mønster vises i klartekst, som før.
- Rådets kodeblokk i chatten ruller sidelengs ved lange linjer (kortet under brytes).
- Chatten viser koden `confirmation_cannot_be_shown_in_full` ved 409; den har ingen egen norsk tekst.

## Forholdet til WP-SECFIX1

For skrivekort erstatter dette SECFIX1s rensede visning (`REDACTED` for adresser med hemmelighet, fjerning av klammer, `[OBS …]`-merknader). URL-reglene (hva som skjules) er uendret; nå merkes det skjulte med lengde.
Oppslagsporten fra SECFIX29 er uendret.

## Tilbakerulling

`git revert` av pakkens commits. Ingen skjema- eller dataendringer.

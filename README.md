# Weishaupt WTC (lokaal) – Homey-app

Leest een **Weishaupt WTC-gasketel** (WTC-GW / WTC-GB 15/25/32-B …) rechtstreeks via het lokale netwerk uit,
**zonder WEM-portaal**. Alleen lezen: de app stuurt de ketel niet aan.

Niet verbonden met of goedgekeurd door Weishaupt. Het protocol (`/ajax/CanApiJson.json`) is door de community
in kaart gebracht, zie de bronnen onderaan. Gebruik op eigen risico.

## Wat je krijgt

| Waarde | Bron (MI/OX) |
|---|---|
| Brander aan/uit + branderfase | 07 / 2541 |
| Ketelwatertemperatuur | 07 / 2532 |
| Aanvoertemperatuur verwarming, kring 1 (ist / soll) + modus | 02 (MX 00) / 2507, 2559, 257e |
| Idem voor **kring 2** (alleen als de ketel die heeft) | 02 (MX 01) / 2507, 2559, 257e |
| Warmwatertemperatuur (ist / soll) | 03 / 2529, 252c |
| Buitentemperatuur | 01 / 26b1 |
| Warmtevermogen (W), debiet (l/h), installatiedruk (bar) | 09 / 2631, 2613, 2614 |
| Bedrijfsfase ketel | 09 / 2639 |
| Storing (alarm alleen bij een echte storing; waarschuwingen/info alleen als tekst) | 01 / 263f |
| Warmte gisteren (totaal / verwarming / warm water) | 09 / 2628, 2626, 2627 |

Niet elke installatie levert elke waarde. Geeft de ketel drie keer een foutmelding op een register,
dan wordt dat register niet meer opgevraagd en toont Homey er geen waarde voor.
Homey maakt voor elke waarde automatisch flow-kaarten (bv. "brander gaat aan", "druk is lager dan …").

## Twee verwarmingskringen

Bij het koppelen controleert de app of de ketel een tweede kring doorgeeft. Zo ja, dan krijg je aanvoertemperatuur,
aanvoersetpunt en modus voor beide kringen. Geef de kringen in de apparaatinstellingen een eigen naam
(bv. *Radiatoren* en *Vloerverwarming*); die naam komt in de titels van de waarden.
Welke kring welke is, zie je op het ketelscherm of in de WEM-instellingen.
Heb je versie 1.0 al toegevoegd, verwijder dan het apparaat en voeg het opnieuw toe om kring 2 te krijgen.

## Vereisten

* **Homey Pro** of **Homey Self-Hosted Server** (de app praat met het lokale netwerk; Homey Cloud en Bridge kunnen dat niet).
  Op een Self-Hosted Server moet die het IP-adres van de ketel kunnen bereiken (Docker: `--network host`, in een VM: bridged netwerk).
* **Node.js 24 of hoger** op de computer waarvan je installeert (voor de Homey CLI).
* In het ketelmenu staat de **JSON-interface aan** (Fachmann → Inbetriebnahme → Netzwerk) en het **WEM-portaal uit**.
* Een **vast IP-adres** voor de ketel (DHCP-reservering in je router).

## Installeren

```
npm install -g homey
homey login          # kies daarna je Homey (Pro of Self-Hosted Server); wisselen kan met: homey select
cd weishaupt-wtc
homey app run        # testen, met logs (stopt als je het venster sluit)
homey app install    # blijvend op je Homey installeren
```

Start `homey app run` een lokale Docker-container in plaats van de app op je Homey te zetten, probeer dan
`homey app run --remote` (zie `homey app run --help`).

Daarna: *Apparaten → + → Weishaupt WTC (lokaal)*, vul IP-adres, gebruikersnaam en wachtwoord van de
webinterface van de ketel in.

## Instellingen en belasting van de ketel

De ingebouwde webserver van de ketel is klein; een forumgebruiker meldt dat regelmatig pollen hem deed vastlopen.
De app is daarom voorzichtig:

* één verzoek tegelijk, minstens 300 ms tussen verzoeken, maximaal 5 waarden per verzoek;
* *snelle* waarden (brander, ketel-, aanvoer- en warmwatertemperatuur) elke **60 s** (instelbaar, minimum 30 s),
  de overige waarden half zo vaak, dagtotalen elke 10 minuten;
* bij fouten steeds langer wachten (tot 10 min); na 3 mislukte pogingen staat het apparaat op "niet beschikbaar"
  en herstelt het vanzelf.

## Sturen (vanaf versie 1.2.0)

Standaard leest de app alleen de metingen. Zet in de apparaatinstellingen **Wijzigingen op de ketel toestaan** aan om te sturen:

- **Modus instellen kring 1 / kring 2**: Standby, Tijdprogramma 1/2/3, Zomer, Comfort, Normaal, Verlaagd.
- **Bedrijfsmode systeem**: Standby, Zomer, Automatisch.
- **Kamertemperatuur comfort / normaal / verlaagd** per kring (5–30 °C, stappen van 0,5 °C).

Elke wijziging wordt gecontroleerd: na het schrijven leest de app de waarde terug uit de ketel en toont enkel wat de ketel zelf meldt. Neemt de ketel de wijziging niet over, dan krijg je een foutmelding. Dezelfde instelling kan maximaal één keer per minuut worden gewijzigd. De instellingen (modi, kamertemperaturen) worden alleen uitgelezen als deze optie aanstaat. Geeft de ketel antwoorden die bij andere vragen horen (een vastgelopen WEM), dan toont de app die niet, wacht hij langer en schrijft hij niets. De acties zijn ook beschikbaar in flows.

Let op: Standby (kring of systeem) schakelt de verwarming uit. Laat flows de instellingen niet in een snelle lus wijzigen: de regelaar bewaart ze in geheugen met beperkt aantal schrijfcycli.

## Thermostaat per kring (vanaf versie 1.3.0)

Naast het hoofdapparaat kun je per verwarmingskring een thermostaat toevoegen (Apparaat toevoegen → Weishaupt WTC → Verwarmingskring). Daar hoeft niets voor ingevuld te worden; de thermostaten gebruiken de verbinding van het hoofdapparaat.

- **Ingestelde temperatuur**: de kamersetpoint die de regelaar nu toepast. Verschuif je de schuif, dan wordt de temperatuur gewijzigd die op dat moment actief is (Comfort, Normaal of Verlaagd, volgens "Status Heizkreis"). Staat de modus vast op Comfort, Normaal of Verlaagd, dan is het altijd die temperatuur, ook als de status iets anders meldt, zoals de verwarmingsgrens wanneer de kamer al warm genoeg is (vanaf versie 1.11.2). Is er geen van die drie actief (bijvoorbeeld vorstbescherming of zomerbedrijf), dan gebeurt er niets en krijg je een melding. Wijzigen vraagt dat "Wijzigingen op de ketel toestaan" aanstaat.
- **Modus**: dezelfde kiezer als op het hoofdapparaat.
- **Gemeten temperatuur**: de thermostaat toont de kamertemperatuur die de kamerapparaten aan de ketel doorgeven (register `02/00|01/258b/02`, 0,1 °C; ook op het ketelapparaat als *Kamertemperatuur kring 1/2 (ketel)*). De luchtvochtigheid van een kamerthermostaat met vochtsensor (WEM-RG2) staat in `02/00|01/25b6/02` (0,1 %) en wordt getoond als *Kamervochtigheid kring 1/2 (ketel)*; de thermostaat van de kring krijgt er pas een vochtigheidswaarde bij als de ketel een waarde meldt. Deze registers zijn niet gedocumenteerd, maar gevonden door te scannen en vergeleken met de kamerapparaten. De drie kamertemperaturen (comfort, normaal, verlaagd) staan per kring als schuifregelaars in de apparaatweergave van de ketel, allemaal tegelijk zichtbaar, met de gemeten kamertemperatuur van de kring ernaast. De draaiknop met setpoint en gemeten temperatuur staat op het thermostaatapparaat van elke kring. Bij de draaiknop van het ketelapparaat hoort bij elke selectie (comfort, normaal, verlaagd, per kring) een waarde *Gemeten temperatuur …* met hetzelfde achtervoegsel; Homey toont die samen met de gekozen kamertemperatuur. Meldt de ketel geen waarde (`8000`), dan blijft de laatste waarde staan. Wil je liever een eigen sensor, vul dan in de instellingen van de thermostaat bij **Temperatuursensor in Homey** de naam in van het Homey-apparaat (zoals getoond in Homey, eventueel met de zone ervoor). Die sensor heeft voorrang op de ketelwaarde. Onder "Gekoppelde sensor" zie je welk apparaat gevonden is. Daarvoor vraagt de app toestemming om apparaten te lezen (`homey:manager:api`). Alternatief zonder naam: de flow-actie **Gemeten kamertemperatuur doorgeven**.

De flow-actie **Kamersetpunt instellen** zet het setpunt van de voorinstelling die nu actief is (comfort, normaal of verlaagd) op een getal of een tag, bv. een setpunt dat een flow berekent uit de radiatorkranen. De waarde wordt afgerond op 0,5 °C en begrensd tot 5–30 °C; is ze gelijk aan het huidige setpunt, dan schrijft de app niets. Schrijf zo weinig mogelijk (enkel bij een echte wijziging), want het geheugen van de regelaar heeft een beperkt aantal schrijfcycli.

## Dashboard-widget (vanaf versie 1.6.0)

De app bevat een widget **Kamertemperaturen** (vereist Homey-software 12.3.0 of nieuwer). Per kring toont ze de gemeten kamertemperatuur (en de luchtvochtigheid, als de kamerthermostaat die meet) met daaronder de drie kamertemperaturen comfort, normaal en verlaagd, allemaal tegelijk. De waarde die de ketel nu toepast is gemarkeerd. Met − en + pas je een waarde aan in stappen van 0,5 °C; na een korte pauze wordt ze naar de ketel gestuurd en door die teruggelezen. Onder de naam van elke kring staan de status en de actuele modus zoals de ketel ze meldt. Draait een kring op een tijdprogramma en geeft de status geen bruikbare code, dan markeert de widget de rij waarvan de temperatuur gelijk is aan het setpoint dat nu geldt (alleen als dat precies één van de drie is). Met het rondje links van een rij zet je de modus van die kring vast op comfort, normaal of verlaagd; in de keuzelijst per kring kies je ook standby, een tijdprogramma of zomer. − en + wijzigen alleen de temperatuur en nooit de modus. Aanpassen werkt alleen als *Wijzigingen op de ketel toestaan* aanstaat. Voeg de widget toe via het dashboard: *Widget toevoegen* → *Weishaupt WTC (lokaal)* → *Kamertemperaturen*.

## Warmwater-instelpunt (vanaf versie 1.9.0)

Het instelpunt van het sanitaire warm water is instelbaar voor *Normaal* (`03/00/2539/02`) en *Verlaagd* (`03/00/2538/02`), in hele graden tussen 10 en 65 °C (de ketel kan een waarde nog steeds weigeren). Op het ketelapparaat staan ze als *Warmwater instelpunt (normaal)* en *(verlaagd)*; de draaiknop van het normale instelpunt toont daarbij de gemeten warmwatertemperatuur. De widget heeft een blok *Warm water* met de gemeten temperatuur, het instelpunt dat nu geldt (`252c`) en − en + voor beide instelpunten. De ketel accepteert per waarde één wijziging per minuut en dit werkt alleen als *Wijzigingen op de ketel toestaan* aanstaat.

## Warmwater-push (vanaf versie 1.10.0)

Een warmwater-push (`03/00/2549/02`, schrijf 1) laat de ketel eenmalig het warm water opwarmen. De knop *Warmwater-push starten* staat op het ketelapparaat (bruikbaar in flows) en onderaan het blok *Warm water* van de widget. De ketel staat dit maximaal om de 30 seconden toe. Het is een commando: de app leest de waarde niet uit en beschouwt de bevestiging van de ketel als voldoende. Werkt alleen als *Wijzigingen op de ketel toestaan* aanstaat.


Vanaf versie 1.12.0 is er ook een flow-actie **Warmwater-push starten** op het ketelapparaat, bv. voor een push op vaste tijden of na het douchen.

## Volgorde van de tegels (vanaf versie 1.11.0)

Het ketelapparaat toont zijn waarden in vaste volgorde: eerst de ketelgegevens per soort (status, temperaturen, druk en vermogen, opbrengst, storing en systeemmodus), dan kring 2 (vloerverwarming), dan kring 1 (radiatoren) en tot slot het warm water. Homey kan een volgorde niet wijzigen. Daarom verwijdert en herplaatst een bestaand apparaat zijn waarden eenmalig bij de eerste start na de update. De Insights-historie van die waarden begint daarna opnieuw; de eerste poll vult de waarden weer.

Homey koppelt een gemeten temperatuur aan een instelpunt met hetzelfde achtervoegsel, toont ze dan in de draaiknop en laat de losse tegel weg. De warmwatertemperatuur staat daarom twee keer op het ketelapparaat: gekoppeld aan het instelpunt (`measure_temperature.dhw`) en als losse tegel *Warmwatertemperatuur (gemeten)* (`measure_temperature.dhw_actual`).

## Beperkingen

* Alleen lezen. De tabel kent ook schrijfopdrachten (bv. warmwater-push), die zijn bewust niet ingebouwd.
* De ketel gebruikt HTTP Basic-authenticatie zonder versleuteling. Hou hem in je eigen netwerk.
* Het storingsregister is gecontroleerd op één echt antwoord (een infomelding); een echte storing of waarschuwing is niet getest.
* Niet getest op een echte Homey; wel op een nagebootste ketel met de voorbeeldtelegrammen uit de tabel (`npm test`).

## Een waarde toevoegen

1. Voeg een regel toe aan `lib/registers.js` (MI, MX, OX, OS, VS uit de tabel en hoe de waarde omgezet wordt).
2. Voeg de capability toe aan `app.json` (driver `capabilities`, eventueel een titel in `capabilitiesOptions`).
3. `npm test` controleert of beide overeenkomen en of het verzoek in de tabel voorkomt.

## Bronnen

* Community-tabel "Weishaupt CAPI CanApiJson table": https://github.com/BorgNumberOne/Weishaupt_CanApiJson
* Uitleg van het protocol: https://community.home-assistant.io/t/weishaupt-wtc-weishaupt-capi-vg-canapijson/997400

## Flowkaart: buitentemperatuur is veranderd (vanaf 1.13.0)

Bij het ketelapparaat staat de trigger **Buitentemperatuur is veranderd** met de tag *Temperatuur*. Homey zelf biedt voor deze waarde alleen de kaarten "wordt meer dan" en "wordt minder dan" aan.

## Flowkaarten voor pendelbeveiliging (vanaf 1.14.0)

- **De brander is gestart** (trigger, ketelapparaat): gaat af telkens als de brander van uit naar aan gaat. Handig om brander-starts per half uur te tellen.
- **Modus van de verwarmingskring instellen** (actie, circuit-apparaat): zet bijvoorbeeld de vloerverwarming op *Verlaagd* als de kamer warm genoeg is. Er wordt niets geschreven als de kring al in die modus staat.

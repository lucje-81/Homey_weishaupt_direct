# Weishaupt WTC (lokaal) – Homey-app

Leest een **Weishaupt WTC-gasketel** (WTC-GW / WTC-GB 15/25/32-B …) rechtstreeks via het lokale netwerk uit,
**zonder WEM-portaal**, en kan ook instellingen wijzigen: de modus per verwarmingskring, de bedrijfsmode van het
systeem en de kamertemperaturen (comfort, normaal, verlaagd). Sturen staat standaard uit en moet je zelf aanzetten,
zie "Sturen".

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
| Storing (alarm alleen bij een echte storing; waarschuwingen/info alleen als tekst; "Info 1" = Onderhoud nodig) | 01 / 263f |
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

- **Ingestelde temperatuur**: de kamersetpoint die de regelaar nu toepast. Verschuif je de schuif, dan wordt de temperatuur gewijzigd die op dat moment actief is (Comfort, Normaal of Verlaagd, volgens "Status Heizkreis"). Is er geen van die drie actief (bijvoorbeeld vorstbescherming of zomerbedrijf), dan gebeurt er niets en krijg je een melding. Wijzigen vraagt dat "Wijzigingen op de ketel toestaan" aanstaat.
- **Modus**: dezelfde kiezer als op het hoofdapparaat.
- **Gemeten temperatuur**: de ketel meldt die niet via de gedocumenteerde registers. Vul in de instellingen van de thermostaat bij **Temperatuursensor in Homey** de naam in van het Homey-apparaat dat de kamertemperatuur meet (zoals getoond in Homey, eventueel met de zone ervoor). De thermostaat volgt die sensor dan zelf. Onder "Gekoppelde sensor" zie je welk apparaat gevonden is. Daarvoor vraagt de app toestemming om apparaten te lezen (`homey:manager:api`). Alternatief zonder naam: de flow-actie **Gemeten kamertemperatuur doorgeven**.

## Beperkingen

* Sturen is beperkt tot de modus per kring, de bedrijfsmode van het systeem en de kamertemperaturen (comfort, normaal, verlaagd). De tabel kent ook andere schrijfopdrachten (bv. warmwater-push); die zijn bewust niet ingebouwd.
* De ketel gebruikt HTTP Basic-authenticatie zonder versleuteling. Hou hem in je eigen netwerk.
* Het storingsregister is gecontroleerd op één echt antwoord (een infomelding); een echte storing of waarschuwing is niet getest.
* Getest op een Homey Pro met een WTC-GW 25-B met twee kringen (radiatoren en vloerverwarming), en op een nagebootste ketel met de voorbeeldtelegrammen uit de tabel (`npm test`). Andere uitvoeringen zijn niet getest.

## Protocol en zelf testen

De app praat met het Systemgerät (WEM-SG) via `POST http://<ip>/ajax/CanApiJson.json` met HTTP Basic-authenticatie. Aanvraag en antwoord zijn JSON met een hexadecimaal telegram (`VG`):

```json
{"ID":"12345678","SRC":"DDC","CAPI":{"NN":1,"N01":{"VG":"010200257e04000100"}}}
```

Een telegram is `CM MI MX OX OS VS VA`:

| Veld | Grootte | Betekenis |
|---|---|---|
| CM | 1 byte | commando: `01` lezen, `02` antwoord, `03` schrijven, `04` bevestiging, `05` fout |
| MI, MX | 1 + 1 byte | module en index (bijvoorbeeld module `02` = verwarmingskring, index `00` = kring 1, `01` = kring 2) |
| OX, OS | 2 + 1 byte | object en subobject |
| VS | 2 bytes | lengte van de waarde in bytes |
| VA | VS bytes | de waarde (bij een leesopdracht nullen) |

Temperaturen zijn een getal met teken in 0,1 °C, `8000` betekent "geen waarde". Het voorbeeld hierboven leest de actuele modus van kring 1; een antwoord `020200257e04000106` betekent modus 6 (Tijdprogramma 1).

### De WEM is kieskeurig

- Stuur alleen de headers `Host`, `Authorization`, `Referer`, `Content-Length` en `Connection: keep-alive`. Met de gewone headers van curl (`User-Agent`, `Accept`, `Content-Type`) antwoordde de WEM in onze tests met een **oud antwoord op een andere vraag**. Controleer daarom altijd dat de header van het antwoord (MI, MX, OX, OS) overeenkomt met de vraag; de app doet dat ook.
- Eén verzoek tegelijk, met minstens 300 ms ertussen, en maximaal 5 telegrammen per verzoek. Een tweede client (bijvoorbeeld deze app en een handmatige test tegelijk) laat antwoorden door elkaar lopen. Zet de app stil voor handmatige tests.
- Te vaak vragen kan de WEM laten vastlopen. Dan helpt alleen een herstart (ketel even stroomloos maken).
- Schrijf een instelling niet vaker dan eens per minuut: de regelaar bewaart ze in geheugen met beperkt aantal schrijfcycli.

### Handmatig testen in PowerShell

```powershell
function Send2($vg) {
  $b = '{"ID":"12345678","SRC":"DDC","CAPI":{"NN":1,"N01":{"VG":"' + $vg + '"}}}'
  Set-Content -Path body.json -Value $b -NoNewline -Encoding ascii
  curl.exe -sS --max-time 20 -u "admin:WACHTWOORD" -X POST "http://IP-VAN-DE-WEM/ajax/CanApiJson.json" `
    -H "User-Agent:" -H "Accept:" -H "Content-Type:" -H "Referer: http://IP-VAN-DE-WEM/" -H "Connection: keep-alive" `
    --data-binary "@body.json"
  ""
}
Send2 "010200257e04000100"   # actuele modus kring 1
```

Test een schrijfactie eerst met de waarde die er al staat: lees het register, schrijf exact dezelfde waarde terug (`03` in plaats van `01` en de waarde achteraan) en lees opnieuw. Een geslaagde schrijfactie wordt bevestigd met een telegram dat met `04` begint.

### Registers die de app gebruikt

Gebaseerd op de community-tabel van het Systemgerät (zie Bronnen). Groepen: `fast` = elke poll, `medium` = om de twee polls, `slow` = zeldzaam (dagtotalen).

| Register | MI MX OX OS VS | Groep | Schrijfbaar | Capability |
|---|---|---|---|---|
| boiler_temp | 07 00 2532 00 2 | fast | nee | measure_temperature.boiler |
| burner_phase | 07 00 2541 00 1 | fast | nee | burner_phase, burner_active |
| wtc_phase | 09 01 2639 00 1 | fast | nee | wtc_phase |
| system_pressure | 09 01 2614 02 2 | medium | nee | system_pressure |
| flow_rate | 09 01 2613 02 2 | medium | nee | flow_rate |
| heat_power | 09 01 2631 02 4 | medium | nee | measure_power |
| heat_yesterday_total | 09 01 2628 02 4 | slow | nee | heat_yesterday_total |
| heat_yesterday_heating | 09 01 2626 02 4 | slow | nee | heat_yesterday_heating |
| heat_yesterday_dhw | 09 01 2627 02 4 | slow | nee | heat_yesterday_dhw |
| outdoor_temp | 01 00 26b1 02 2 | medium | nee | measure_temperature.outdoor |
| flow_temp | 02 00 2507 02 2 | fast | nee | measure_temperature.flow |
| flow_target | 02 00 2559 02 2 | medium | nee | measure_temperature.flow_target |
| dhw_temp | 03 00 2529 02 2 | fast | nee | measure_temperature.dhw |
| dhw_target | 03 00 252c 02 2 | medium | nee | measure_temperature.dhw_target |
| heating_mode | 02 00 257e 04 1 | medium | nee | heating_mode |
| flow_temp_2 | 02 01 2507 02 2 | fast | nee | measure_temperature.flow2 |
| flow_target_2 | 02 01 2559 02 2 | medium | nee | measure_temperature.flow_target2 |
| heating_mode_2 | 02 01 257e 04 1 | medium | nee | heating_mode2 |
| room_setpoint | 02 00 2558 02 2 | medium | nee | measure_temperature.setpoint |
| room_setpoint_2 | 02 01 2558 02 2 | medium | nee | measure_temperature.setpoint2 |
| heating_status | 02 00 257e 05 1 | medium | nee | heating_status |
| heating_status_2 | 02 01 257e 05 1 | medium | nee | heating_status2 |
| heating_preset | 02 00 2533 02 1 | medium | ja | heating_mode_set |
| heating_preset_2 | 02 01 2533 02 1 | medium | ja | heating_mode_set2 |
| system_mode | 01 00 261e 00 1 | medium | ja | system_mode |
| room_comfort | 02 00 253b 02 2 | slow | ja | target_temperature.comfort |
| room_normal | 02 00 253a 02 2 | slow | ja | target_temperature.normal |
| room_reduced | 02 00 2539 02 2 | slow | ja | target_temperature.reduced |
| room_comfort_2 | 02 01 253b 02 2 | slow | ja | target_temperature.comfort2 |
| room_normal_2 | 02 01 253a 02 2 | slow | ja | target_temperature.normal2 |
| room_reduced_2 | 02 01 2539 02 2 | slow | ja | target_temperature.reduced2 |
| fault | 01 00 263f 00 8 | medium | nee | alarm_generic.fault, fault_info |

Nog niet gedocumenteerd, en dus niet in de app: de gemeten kamertemperatuur van een kring. Gebruik daarvoor een Homey-sensor (zie "Thermostaat per kring").

## Een waarde toevoegen

1. Voeg een regel toe aan `lib/registers.js` (MI, MX, OX, OS, VS uit de tabel en hoe de waarde omgezet wordt).
2. Voeg de capability toe aan `app.json` (driver `capabilities`, eventueel een titel in `capabilitiesOptions`).
3. `npm test` controleert of beide overeenkomen en of het verzoek in de tabel voorkomt.

## Bronnen

* Community-tabel "Weishaupt CAPI CanApiJson table": https://github.com/BorgNumberOne/Weishaupt_CanApiJson
* Uitleg van het protocol: https://community.home-assistant.io/t/weishaupt-wtc-weishaupt-capi-vg-canapijson/997400

## Licentie

MIT, zie [LICENSE](LICENSE).

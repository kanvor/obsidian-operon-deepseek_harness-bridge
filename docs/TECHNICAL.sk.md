# Technický popis — Obsidian × Operon most pre DeepSeek Harness

Verzia 0.1.0 · december 2026 · MITNC-1.1

Plugin vo forme DeepSeek Harness (DSH) bundle. Registruje nástroje, ktorými DSH
agent pracuje s Obsidian vaultom a s Operon úlohami uloženými v jeho Markdown
súboroch.

- [English technical description](TECHNICAL.md)
- [README (SK)](../README.sk.md) · [README (EN)](../README.md)

## 1. Štruktúra repozitára

| súbor | úloha |
|---|---|
| `index.js` | celý plugin (~53 kB, jeden ESM modul, bez závislostí) |
| `package.json` | manifest bundle: `dsh.bundle.patch → ./cordis.patch.yml`, exporty `index.js`, `locale`, `icon` |
| `cordis.patch.yml` | bundle patch — vkladá riadky pluginu s `config` (jeden riadok = jeden vault) |
| `locale/en.json`, `locale/sk.json` | názov a popis pluginu pre DSH Plugins UI |
| `icon.svg` | ikona pluginu |
| `test-local.mjs` | read-only smoke test proti živému vaultu s mock `ctx` |
| `docs/TECHNICAL.sk.md`, `docs/TECHNICAL.md` | tento popis po slovensky / anglicky |
| `README.sk.md`, `README.md` | prehľad, inštalácia, konfigurácia, obmedzenia |

Modul exportuje:

```js
export const name = 'obsidian-operon-tools'
export const inject = ['tools']
export function apply(ctx, rawConfig) { … return { registered } }
```

`apply` vytvorí jeden runtime na inštanciu (`createRuntime(rawConfig)`),
zaregistruje nástroje cez `ctx.tools.register({name, description, parameters,
timeoutMs, output, execute})` a vráti `registered` (zoznam názvov nástrojov).

## 2. Architektúra a tok dát

```
                    DSH agent
                       │  volanie nástroja (JSON args)
                       ▼
        ┌──────────────────────────────┐
        │  obsidian-operon-tools       │  jedna inštancia = jeden vault
        │  index.js (ESM, bez deps)    │  + voliteľný toolPrefix
        └───────┬───────────────┬──────┘
                │               │
      child_process.spawn  child_process.spawn
                │               │
                ▼               ▼
      Obsidian CLI        operon CLI (JSON)
      (bežiaca appka)     (Operon Runtime plugin v Obsidiane)
                │               │
                └──── vault ────┘
                 poznámky + úlohy = tie isté Markdown súbory
```

- **Jedna inštancia = jeden vault.** `vaultPath` je koreň vaultu. Druhý vault je
  druhý riadok v `cordis.patch.yml` (ten istý modul, iné `id` a `config`).
- **Žiadna priama mutácia súborov.** Poznámky sa čítajú cez `fs.readFile`; zápisy
  do poznámok idú cez Obsidian CLI (`property:set`, `command`). Úlohy sa menia
  výhradne cez `operon` CLI (Agent Runtime) — nikdy ručným prepisom Markdownu.
- **Bez stavu.** Plugin drží len per-process cache (katalóg na 5 min, meno
  vaultu, daily-notes config). Nič sa neperzistentňuje.
- **Procesy** sa spúšťajú cez `spawn(bin, args)`; `exec.signal` ich preruší,
  časovač stráži `timeoutMsObsidian` / `timeoutMsOperon`, stdout/stderr sa
  zbierajú a orežú na `maxOutputChars`.

### Ako sa volá CLI

- **Obsidian CLI:** meno vaultu sa zistí z `basename(vaultPath)` (porovnanie po
  NFC normalizácii proti záznamu v nadradenom priečinku — funguje aj s NFD
  názvami na macOS) a ide ako prvý argument: `vault=<meno> …`.
  Príklady: `obsidian vault=<vault-name> search query=Operon limit=3 format=json`,
  `obsidian vault=… backlinks path=Notes/Example.md format=json`,
  `obsidian vault=… tabs ids`,
  `obsidian vault=… property:set name=… value=… path=…`.
- **Operon CLI:** `operon <príkaz> … --json --profile <operonProfile>`.
  `operon plan show|apply|recover|discard` **`--profile` neprijímajú** — plugin
  ho tam neposiela (`operon_do`, `operon_plan_recover`).
- Typované čítania posielajú JSON request na stdin (`--input - --json`):

```json
{ "contractVersion": 1, "requestId": "q-…", "kind": "task-query",
  "consistency": "live-verified", "limit": 5,
  "filters": { "checkbox": ["open"] } }
```

Filtre `task-query`: `checkbox: ["open"|"done"|"cancelled"]`, `statusIds: [...]`,
`parentOperonId`, `text`, `filePath`, `due: {from, to}`, `cursor`.
Výsledok: `result.tasks[]`, `result.page {actualCount, returnedCount, truncated,
nextCursor}`, `result.contextRevision`.

`operon_get` s `includeFields: true` používa typovaný `task-get` request so
`selector: {kind: "operon-id", operonId}` a
`include: ["writable-fields", "reminder-items"]`.

Obálka je štandardná CLI obálka: `ok`, `result`, `failure.error {code, reason,
action, retryable}`, `warnings[]`, `timing`, `client.planRef`,
`recovery.planRef`.

## 3. Požiadavky a testované prostredie

| komponent | testované |
|---|---|
| macOS | 27.2.1, arm64 (žiadne macOS-only API; na Linuxe by to malo tiež ísť) |
| DeepSeek Harness | 0.3.0-rc.4 (Electron 44.11.5, Node 24.22.3) |
| Obsidian | 1.15.1 s oficiálnym Obsidian CLI |
| Operon plugin | 4.11.1 → 4.11.3 (API 1, 59 schopností) |
| operon CLI | `@stratejya/operon-cli` 1.3.2 |
| Node.js | 24 (len built-ins: `node:child_process`, `node:fs/promises`, `node:fs`, `node:path`, `node:os`) |

Plugin deklaruje `inject: ['tools']` a potrebuje DSH tools službu. Na hostiteľovi
musia byť binárky `obsidian` a `operon` a Obsidian musí bežať.

## 4. Konfigurácia

`config` v riadku `cordis.patch.yml` (všetky kľúče voliteľné, `vaultPath` je
prakticky povinný):

| kľúč | default | význam |
|---|---|---|
| `vaultPath` | `~/ObsidianVault` | koreň vaultu; všetky cesty sa riešia v ňom |
| `obsidianBin` | `/usr/local/bin/obsidian` | oficiálne Obsidian CLI |
| `operonBin` | `/opt/homebrew/bin/operon` | Operon CLI |
| `operonProfile` | `main` | alias z `operon profile list` |
| `timeoutMsObsidian` | 15000 | timeout subprocesu |
| `timeoutMsOperon` | 30000 | timeout subprocesu |
| `maxOutputChars` | 14000 | dĺžka orezaného výstupu |
| `denyGlobs` | nižšie | glóby ciest, ktoré sa nikdy nečítajú ani nevracajú |
| `commandAllowlist` | `["operon:rebuild-index", "operon:show-index-stats"]` | jediné id, ktoré prijme `obsidian_command` |
| `disabledTools` | `[]` | skryje menované nástroje tejto inštancie |
| `toolPrefix` | `''` | predpona pred každým názvom nástroja |

Default `denyGlobs`: `.obsidian/plugins/**/data.json`, `.env`, `.trash/**`,
`copilot/copilot-conversations/**`, `.opencode/**`, `.copilot/**`.

### Viac vaultov / `toolPrefix`

DSH hľadá nástroj podľa mena v jednej scope. Dve definície toho istého mena
skončia ako `INVALID_TOOL_COMPOSITION`, takže druhá inštancia musí registrovať
iné názvy — `toolPrefix` sa pridá v `register()`:

```js
const toolName = `${prefix}${def.name}`
ctx.tools.register({ name: toolName, … })
```

Priložený príklad má dve inštancie:

```yaml
- insert:
    - id: obsidian-operon-tools-journal       # prvý vault
      name: '@local/obsidian-operon-tools'
      config:
        vaultPath: /path/to/your/first-vault
        operonProfile: main
        toolPrefix: journal_
        # …
    - id: obsidian-operon-tools-work          # druhý vault
      name: '@local/obsidian-operon-tools'
      config:
        vaultPath: '/path/to/your/second-vault'
        operonProfile: work
        # bez prefixu → predvolené nástroje
```

Výsledok: `operon_query` … → druhý vault, `journal_operon_query` … → prvý vault.
Cesty a profily si nahraď vlastnými.

## 5. Nástroje — referencia (20 na inštanciu)

### 5.1 Obsidian — živý stav (7)

| nástroj | args | poznámka |
|---|---|---|
| `obsidian_active` | — | JSON `{type, file, mode, title}` z `.obsidian/workspace.json`; `file` môže byť `null` pre pohľad |
| `obsidian_tabs` | — | textové riadky z `obsidian tabs ids` |
| `obsidian_search` | `query` (pov.), `path?`, `limit?` (1–100, default 20) | cesty z indexu Obsidianu; **neaplikuje `denyGlobs`** (viď Známe obmedzenia) |
| `obsidian_backlinks` | `path` (pov.) | spätné odkazy, odrážky |
| `obsidian_unresolved` | `limit?` | nerozlúštené wikilinky, prvých N |
| `obsidian_property_set` ✍ | `path`, `name`, `value`, `type?` | **write**: `obsidian property:set`; cesta vnútri vaultu a nie denied |
| `obsidian_command` ✍ | `id` | **write**: len id z `commandAllowlist` (default `operon:rebuild-index`, `operon:show-index-stats`) |

### 5.2 Operon — čítanie (5)

| nástroj | args | poznámka |
|---|---|---|
| `operon_health` | — | verzia pluginu, lifecycle phase, admission, freshness, capabilities n/n, warnings |
| `operon_catalog` | — | presné `Pipeline.Status` hodnoty (`Project.Brainstorming`, …) s id, priority label → id; mapuje vstup `status` a `priority` |
| `operon_query` | `checkbox?` (`open|done|cancelled`), `status?` (presný label ako `Project.Prebieha`), `parentId?`, `text?`, `filePath?`, `dueFrom?`, `dueTo?`, `limit?` (1–250, default 25), `cursor?` | TSV: `id status priority due parent file:line description`; prvý riadok `# N of M matching task(s)` + cursor; `live-settling` retry až 3 pokusy |
| `operon_get` | `id`, `includeFields?` | JSON úlohy; s `includeFields` pribudne `writableFields` a `reminderItems` (typovaný `task-get`) |
| `operon_find` | `text?`, `checkbox?`, `limit?` (1–50, default 10) | Task Finder → TSV kandidáti |

### 5.3 Operon — zápis (3)

| nástroj | args | poznámka |
|---|---|---|
| `operon_do` ✍ | `action`: `create|update|complete|transition|reminder`; `id?`, `description?`, `fields?`, `to?` | jediný mutačný nástroj. preview → apply v jednom volaní; ak plán potrebuje kontrolu (destructive / confirmation / blokujúce warnings) vráti `planRef` a **neaplikuje**; `outcome-unknown` vráti `planRef` na recovery |
| `operon_adopt` ✍ | `path`, `line`, `status?`, `reopen?` | **write**: prevzme existujúci Markdown checkbox ako Operon inline task (`operon task adopt --preview-only` → `plan apply`). `line` je 1-based; `status` je presný `Pipeline.Status` (rozloží sa cez katalóg); `reopen` povolí terminálny checkbox. Vráti nové `operonId`. |
| `operon_plan_recover` ✍ | `planRef` | jediná recovery cesta po `outcome-unknown`; volá `operon plan recover <planRef>` **bez `--profile`** |

Akcie `operon_do`:

- `create` — `operon task create inline "<popis>" key::value … --json`.
  `fields` používa **compact** názvy Operonu (`parentTask`, `status`,
  `priority`, `note`, `dateDue`, `tags`, `assignees`, …). V agent mode treba
  explicitný target; keď Operon žiada cestu, nástroj vráti hint na
  `fields.parentTask`.
- `update` — `operon task update --id <id> key::value … --json`.
- `complete` — `operon task complete --id <id> --json`.
- `transition` — typovaný `mutation-intent` (`operation: transition`,
  `targetStatusId`, `expectedStatusId`) cez `operon task transition --input -
  --json`; vrátený sealed plán ide cez `triageAndApply`.
- `reminder` — `operon reminder add --id <id> reminderRules::… --json`;
  plán ide cez rovnaký triage.

`operon_adopt` prevzme checkbox **na mieste** (bez duplicity): Operon na existujúci
riadok doplní `{{operonId:: …}}` a súvisiace polia. Aby nová úloha bola pod
projektom alebo mala prioritu, potom zavolaj `operon_do` update
(`fields.parentTask`, `fields.priority`) a/alebo `transition`.

`compactTokens()` prevádza `fields` na argv páry `key::value`. **Hodnoty idú
bez úvodzoviek z JSON** — Operon argv parser berie všetko po `::` doslovne
(úvodzovky v dokumentácii sú shell quoting). Staršie buildy používali
`JSON.stringify`, ktorý uložil úvodzovky do textových hodnôt a enum hodnoty
(`status`, `priority`, `parentTask`) boli neplatné; opravené 21. 12. 2026.

### 5.4 Cross-domain (4)

| nástroj | args | čo robí |
|---|---|---|
| `context_for_note` | `path` | jeden call pre poznámku: frontmatter (na JSON objekt), do 25 nadpisov, backlinky z Obsidianu a **Operon úlohy v tejto poznámke** (`tasks.query` s `filePath`, `limit: 250`, TSV) |
| `daily_brief` | — | dnešná denná poznámka z `.obsidian/daily-notes.json` (prvých 25 neprázdnych riadkov, alebo „neexistuje“), otvorené úlohy s `due <= today` (query limit 100; tlačí prvých 40), stav timera |
| `task_from_note` ✍ | `path`, `line?`, `description?`, `parentId?`, `fields?` | vytvorí Operon úlohu (inline) s citáciou riadku: popis je zadaný text alebo text riadku; default note `zo poznámky: <path> #L<n> — "<citát>"`; `parentId` treba, ak neexistuje explicitný target |
| `note_from_task` | `id`, `contextLines?` (0–40, default 8) | úloha + okno zdrojovej poznámky okolo locator riadku, riadok úlohy označený `>` |

### 5.5 Vault search (1)

| nástroj | args | čo robí |
|---|---|---|
| `vault_search` | `query`, `path?`, `glob?`, `regex?`, `limit?` (1–200, default 40) | full-text na disku (Markdown), hity `path:line: text`, vynechá `denyGlobs`; nepotrebuje index |

## 6. Chyby, retry a recovery

- **Výnimky sa modelu nehádžu.** `register()` obalí `execute` try/catch a vráti
  `{ text: "ERROR: …" }`; výstup je vždy deklarovaný objekt `{ text: string }`
  (DSH `output.schema`). Dôsledok: DSH vidí takéto volanie ako normálny výsledok
  (`isError: false`).
- **Text chyby** = `failureText(doc)`: `code: reason [action: …]`, plus
  `— call operon_plan_recover with planRef=…`, ak ho obálka ponúka.
- **`live-settling`** v `queryTasks` → až 3 pokusy (sleep 2500 ms, potom 5000 ms).
  Retry nepomáha pri filePath prípade (každý pokus zase zdiftuje).
- **`stale-cursor`** → nástroj vráti inštrukciu začať od strany 1 (zahodiť cursor).
- **`outcome-unknown`** → nikdy sa neopakuje; text povie zavolať
  `operon_plan_recover` s `planRef`.
- **`planNeedsReview`** — `riskLevel: destructive`, `requiresConfirmation`,
  `requiredAcknowledgements` alebo iný warning ako `apply-time-values-projected`
  blokuje automatické apply; vráti sa `planRef`.
- Limity vstupov sa validujú v `execute` (`limit`, znaky cesty), lebo DSH JSON
  Schema subset nemá `minimum`/`maximum`.

## 7. Bezpečnostný model a cesty

- **Path containment** — `insideVault(rt, p)` rieši cestu proti `vaultPath`
  a odmietne absolútne cesty mimo a `..` úniky (`relative()` nesmie začínať
  `..`). **Je len lexikálny**: symlink vnútri vaultu smerom von sa nezachytí
  (chýba `realpath`).
- **`denyGlobs`** — glob → RegExp matcher. Aplikuje sa pred čítaním vo
  `vault_search`, `context_for_note`, `task_from_note`, `obsidian_property_set`.
  **Neaplikuje sa** na výsledky `obsidian_search`, `obsidian_backlinks`,
  `obsidian_unresolved`, `obsidian_tabs` (cesty sú z Obsidianu).
- **Allowlist príkazov** — `obsidian_command` prijme len id z
  `commandAllowlist` (default `operon:rebuild-index`, `operon:show-index-stats`).
- **Operon plány** — všetky mutácie idú cez Operon sealed plan/receipt tok;
  destruktívne/neisté plány vyžadujú explicitný `operon_plan_recover`.
- **Žiadne tajomstvá** — plugin nečíta env premenné ani credential súbory.

## 8. Overenie (21.–23. 12. 2026, doplnené 24. 12. 2026)

Prostredie: DSH 0.3.0-rc.4, Obsidian 1.15.1, Operon 4.11.1 (neskôr 4.11.2, 4.11.3),
operon CLI 1.3.2; vaulty prvý (profil `main`) a druhý (profil `work`).
Nižšie sú placeholdery: ID úloh a názvy poznámok z reálneho testu sú nahradené
anonymnými príkladmi.

Read-only checklist (prvý vault; 20 nástrojov → 13 read-only + write):

| volanie | výsledok |
|---|---|
| `operon_health` | ✅ 4.11.1, ready, reads+writes, 59/59, 0 warnings |
| `operon_catalog` | ✅ 9 statusov, 7 priorít |
| `operon_query {checkbox:"open", limit:5}` | ✅ `5 of 525`, TSV + cursor |
| `operon_get {id:"abc1234"}` | ✅ JSON úlohy, inline `Notes/Example.md` riadok 25 |
| `operon_find {text:"example"}` | ✅ 10 kandidátov vrátane `xyz9876` |
| `obsidian_active` | ✅ z workspace.json |
| `obsidian_search {query:"Operon", limit:3}` | ✅ 3 cesty |
| `obsidian_backlinks {path:"Notes/Example.md"}` | ✅ 2 |
| `obsidian_unresolved {limit:3}` | ✅ 560 unresolved |
| `context_for_note {path:"Notes/Example.md"}` | ❌ (prvý vault) `live-settling` pred 4.11.3; ✅ v druhom vaulte; ✅ v prvom po 4.11.3 |
| `daily_brief` | ✅ `100 of 135` + timer |
| `note_from_task {id:"abc1234"}` | ✅ úloha + 17-riadkové okno okolo riadku 26 |
| `vault_search {query:"example", limit:3}` | ✅ 3 hity |
| `operon_do update` no-op | ✅ po oprave: `no-change` (predtým applied s úvodzovkami — bug opravený) |
| `task_from_note` (parentId `parent1`) | ✅ vytvoril `newtask` (Brainstorming, NORMAL); potom `operon_do complete` → applied, checkbox done |
| `obsidian_property_set`, `obsidian_command` | v teste nespustené (nebolo treba meniť poznámku) |

Druhý vault (2 úlohy): `operon_health` ✅, query ✅,
`context_for_note` na `Notes/Tasks.md` aj `2026-01-01.md` ✅,
`operon_query {filePath, limit:250}` ✅ (1 of 1), `daily_brief` ✅,
`obsidian_search` / `vault_search` ✅.

Časy z CLI JSON (`handlerMs`): malé dotazy ~20–50 ms; `due` limit 100 ~86 ms;
`statusIds` limit 30 ~865 ms.

Dňa 24. 12. 2026 boli oba vaulty na Operone 4.11.3 a reprodukcie issue #393 prešli:
`tasks.query` s `filters.filePath` na `Notes/Example.md` s limitmi 28, 29, 30, 40 a 250 → `ok:true`
(250 vrátil všetkých 42 úloh); druhá poznámka s limitmi 30, 60, 100 a 250 → `ok:true` (89 úloh);
`operon task get` na úlohy s duplicitnými hashtagmi → `ok:true`; `context_for_note`
na `Notes/Example.md` funguje bez `live-settling` / `runtime-revision-drift`.

## 9. Známe obmedzenia

1. **VYRIEŠENÉ v Operone 4.11.3:** `filePath` drift (`live-settling`) pri
   duplicitných hashtagoch. S Operonom 4.11.1/4.11.2 `tasks.query`
   s `filters.filePath` na `Notes/Example.md` (40 úloh) zlyhával pre limit
   nad ~28 so `live-settling` + warning `runtime-revision-drift` —
   verifikácia zdroja porovnávala surový zoznam hashtagov s deduplikovanými
   tagmi z indexu, takže inline úloha s opakovaným hashtagom spustila
   reindex. Nahlásené upstream:
   https://github.com/hasanyilmaz/operon/issues/393.
   Znovu overené na 4.11.3 (24. 12. 2026): limity 28–250 aj `operon task get`
   na postihnuté úlohy vracajú `ok:true`; `context_for_note` funguje na
   veľkých poznámkach. Detaily v §8.

2. **`obsidian_search` ignoruje `denyGlobs`** — `obsidian_search "Operon"`
   v druhom vaulte vrátil cesty `copilot/copilot-conversations/agent__….md`.
   `vault_search` filtruje správne. Oprava: filtrovať výsledky (`isDenied`)
   v `obsidian_search` (a pravdepodobne aj v `obsidian_backlinks` /
   `obsidian_unresolved`).

3. **`insideVault()` je len lexikálny** — chýba `realpath` containment; symlink
   vnútri vaultu môže ukazovať von. (Nález z recenzie, neopravené.)

4. **Chyby sú úspech** — `execute` chytí všetko a vráti text `ERROR: …`; DSH
   zaznamená `isError: false`. Ak by hádzal výnimku, pipeline by chybu videli.

5. **`ctx.tools.register` nie je v `ctx.effect`** a disposer sa ignoruje; po
   reloade spolieha registrácia na vlastný cleanup DSH.

6. `obsidian_active` číta `.obsidian/workspace.json`, čo je aproximácia živého
   stavu (môže zaostávať za UI).

7. Pôvodný README hovoril „18 nástrojov“; správny počet je **20** na inštanciu.

## 10. Vývoj

```bash
node test-local.mjs                 # všetky read-only smoke testy
node test-local.mjs operon_health operon_query   # vybrané nástroje
node --check index.js               # syntax
```

`test-local.mjs` vytvorí mock kontext:
`const ctx = { tools: { register(t) { tools[t.name] = t } } }`, zavolá
`apply(ctx, {})`, potom púšťa jednotlivé read-only nástroje proti živému vaultu
a tlačí trvanie a prvých 14 riadkov. Žiadne zápisy.

- Nie je build — edituje sa `index.js`.
- Bundle nainštalovaný z lokálneho priečinka je link; po zmene jeho súborov DSH
  hlási `consent-required` v **Settings → Plugins**, kým používateľ neschváli
  (je to bezpečnostná brána hostiteľa, nie bug).
- Po schválení sa bundle prekomponuje; zmeny prefixu/configu začnú platiť.
- Nepíš do `copilot/` (excluded folder) — chat archívy môžu mať tajomstvá;
  Operon index ich tiež nepokrýva.

## 11. História verzií

- **26. 12. 2026** — pridaný `operon_adopt` (prevzatie existujúceho Markdown checkboxu na mieste); 20 nástrojov.
- **0.1.0** (21. 12. 2026) — prvý MVP: 19 nástrojov, jedna inštancia na vault,
  `operon_do` preview→apply, recovery, cross-domain nástroje.
- **opravy 21. 12. 2026** — `compactTokens` už neobaluje hodnoty úvodzovkami;
  voliteľný `toolPrefix`; druhá inštancia pre druhý vault; predvolená inštancia
  prehodená na ten druhý vault (prvý má prefix `journal_`).

## 12. Licencia

MITNC-1.1 — viď [../LICENSE](../LICENSE).

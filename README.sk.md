# Obsidian × Operon most pre DeepSeek Harness

**DeepSeek Harness** (DSH) plugin vo forme bundle, ktorý dá DSH agentovi prístup
k Obsidian vaultu a k **Operon** úlohám, ktoré žijú v tých istých Markdown
súboroch.

Je to tenký lokálny most: každé čítanie aj zápis ide cez oficiálne
**Obsidian CLI** a **Operon CLI** (Agent Runtime, JSON obálky). Plugin nikdy
neprepisuje Markdown ručne a nedrží si vlastný stav — pravdou ostáva vault.

- **20 nástrojov na inštanciu** — 7 Obsidian, 8 Operon, 4 cross-domain, 1 vault search
- **Jedna inštancia = jeden vault** — viac vaultov beží vedľa seba s prefixom nástrojov
- **Bez závislostí** — jeden ESM súbor, len vstavané moduly Node.js
- **Read-only vs. zapisovacie nástroje**, mutácie `preview → apply`, recovery plánu
- **Všetko lokálne** — žiadne tajomstvá, žiadne vlastné sieťové volania

[English README](README.md) · [Technický popis (SK)](docs/TECHNICAL.sk.md) · [Technical description (EN)](docs/TECHNICAL.md)

## Čo agent vie

| Oblasť | Nástroje |
|---|---|
| **Obsidian — živý stav** | `obsidian_active`, `obsidian_tabs`, `obsidian_search`, `obsidian_backlinks`, `obsidian_unresolved`, `obsidian_property_set` (write), `obsidian_command` (write, len allowlist) |
| **Operon — úlohy** | `operon_health`, `operon_catalog`, `operon_query`, `operon_get`, `operon_find`, `operon_do` (write), `operon_adopt` (write), `operon_plan_recover` (write) |
| **Cross-domain** | `context_for_note` — kontext poznámky + Operon úlohy v nej · `daily_brief` — dnešná denná poznámka + po termíne + timer · `task_from_note` (write) — vytvorí úlohu s citáciou riadku poznámky · `note_from_task` — úloha + výsek jej zdrojovej poznámky |
| **Vault search** | `vault_search` — full-text na disku, vynecháva zakázané cesty |

Presné parametre a správanie: [docs/TECHNICAL.sk.md](docs/TECHNICAL.sk.md).

## Požiadavky

- **DeepSeek Harness** s podporou bundle pluginov (testované `0.3.0-rc.4`)
- **Obsidian** beží, oficiálne Obsidian CLI je dostupné (`obsidianBin`)
- **Operon** plugin vo vaulte + `operon` CLI (`@stratejya/operon-cli` 1.3.2 testované)
- Node.js 24 (DSH má kompatibilný runtime); žiadne npm závislosti

## Inštalácia

1. Tento priečinok daj kdekoľvek na disk (alebo naklonuj repo).
2. V DSH nainštaluj bundle a zapni ho:

   - **Plugins → Add plugin** a vyber tento priečinok, alebo
   - z agenta: `plugin_manager` → `install_bundle` s absolútnou cestou.

3. Nastav `vaultPath` a `operonProfile` v `cordis.patch.yml` (nižšie).
4. Keď DSH požiada, schváľ bundle v **Settings → Plugins**.

> DSH si po zmene súborov bundle vyžiada schválenie používateľa
> (consent-required). Je to normálne.

## Konfigurácia — `cordis.patch.yml`

Jedna inštancia = jeden vault. Priložený súbor je príklad s dvomi inštanciami
(prvý a druhý vault); cesty a názvy profilov si nahraď svojimi.

```yaml
- insert:
    - id: obsidian-operon-tools-work
      name: '@local/obsidian-operon-tools'
      config:
        vaultPath: /path/to/your/vault
        operonProfile: work
        obsidianBin: /usr/local/bin/obsidian
        operonBin: /opt/homebrew/bin/operon
```

| kľúč | default | význam |
|---|---|---|
| `vaultPath` | `~/ObsidianVault` | koreň vaultu; každá cesta sa rieši vnútri neho |
| `operonProfile` | `main` | profil `operon` CLI (`operon profile list`) |
| `obsidianBin` / `operonBin` | `/usr/local/bin/obsidian`, `/opt/homebrew/bin/operon` | binárky CLI |
| `timeoutMsObsidian` / `timeoutMsOperon` | 15000 / 30000 | timeouty subprocesov (ruší ich aj `exec.signal`) |
| `maxOutputChars` | 14000 | výstup sa oreže na toľko znakov |
| `denyGlobs` | `.obsidian/plugins/**/data.json`, `.env`, `.trash/**`, `copilot/copilot-conversations/**`, `.opencode/**`, `.copilot/**` | cesty, ktoré sa nikdy nečítajú ani nevracajú |
| `commandAllowlist` | `operon:rebuild-index`, `operon:show-index-stats` | jediné id, ktoré prijme `obsidian_command` |
| `disabledTools` | `[]` | skryje vybrané nástroje tejto inštancie |
| `toolPrefix` | `''` | predpona všetkých názvov nástrojov inštancie |

### Dva vaulty naraz — `toolPrefix`

DSH hľadá nástroje podľa mena v jednej scope: dve definície toho istého mena
skončia ako `INVALID_TOOL_COMPOSITION`. Každá ďalšia inštancia preto potrebuje
vlastný prefix (napr. `journal_operon_query`, `work_operon_query`); preferovaný
vault nechaj bez prefixu.

Príklad v configu:

- `obsidian-operon-tools-journal` (prvý vault) → `toolPrefix: journal_`
- `obsidian-operon-tools-work` (druhý vault) → bez prefixu (predvolené)

## Bezpečnostný model

- **Čítacie nástroje nič nezapisujú.** Zápisy idú cez `operon_do`,
  `task_from_note`, `operon_plan_recover`, `obsidian_property_set`,
  `obsidian_command`.
- **Operon mutácie** používajú vlastný plánovací/receiptový tok Operonu
  (preview → apply). Plán, ktorý potrebuje kontrolu, vráti `planRef` a
  **neaplikuje** sa. Po `outcome-unknown` je jediný povolený retry
  `operon_plan_recover`.
- **Žiadne ručné prepisovanie task Markdownu.** CLI hovorí s Operon Runtime,
  takže index, dátumy, roll-upy a pripomienky zostanú konzistentné.
- **`obsidian_command`** prijme len id z `commandAllowlist`.
- **`denyGlobs`** drží pluginové dáta, `.env`, koš a AI chat archívy mimo
  čítania aj full-text searchu.
- Žiadne tajomstvá sa nečítajú a nie sú potrebné.

## Známe obmedzenia (v0.1.0)

- **Vyriešené:** `context_for_note` na veľkej poznámke padal s
  `live-settling: Runtime state changed during both coherent-read attempts`
  (Operon 4.11.1/4.11.2, issue #393 — duplicitné hashtagy). **Operon 4.11.3**
  to opravil; 24. 12. 2026 overené vo oboch vaultoch.
  Viac v [docs/TECHNICAL.sk.md](docs/TECHNICAL.sk.md#9-známe-obmedzenia).
- **`obsidian_search` neaplikuje `denyGlobs` na výsledky** (v teste vrátil cesty
  `copilot/copilot-conversations/…`). `vault_search` ich filtruje.
- `insideVault()` je len lexikálna kontrola — chýba `realpath` containment.
- Chyby sa modelu vracajú ako text (`ERROR: …`), nie výnimkou, takže DSH ich
  vidí ako úspešný výsledok nástroja.
- Registrácie nástrojov nie sú v `ctx.effect`; disposer sa neuchováva.
- `obsidian_active` číta `.obsidian/workspace.json`, nie živý stav UI.

## Vývoj

Žiadny build. `index.js` je celý plugin.

```bash
node test-local.mjs                           # všetky read-only smoke testy
node test-local.mjs operon_health operon_query
```

`test-local.mjs` volá nástroje proti živému vaultu s mock `ctx` (iba read-only
nástroje; žiadne zápisy). Na svoje dáta ho nasmeruješ cez premenné prostredia:

```bash
TEST_VAULT=/cesta/k/vaultu TEST_PROFILE=main \
TEST_TASK_ID=abc1234 TEST_NOTE=Notes/Example.md TEST_SEARCH=example \
node test-local.mjs
```

## Licencia

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

MIT + No Capture License 1.1 (MITNC-1.1) — viď [LICENSE](LICENSE).

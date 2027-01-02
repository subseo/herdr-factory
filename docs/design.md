# herdr-factory – Design

> In English: this is the running log of design decisions, kept in German. The ideas in short are in [concepts.md](concepts.md).
> Specs, plans and run reports it names (`docs/superpowers/`, `docs/runs/`) are not part of the public repo. The projects are called project-a to project-d.

Stand: 2026-12-10. Grundlage: die Review der Factory in project-d.

## Ziel

Die Multi-Agent Software Factory auf herdr wird ein **CLI-Tool `factory`**, das per
`pnpm add -g github:<user>/herdr-factory` installiert wird und in jedem Projekt läuft:

- `factory init` richtet die Factory in einem bestehenden oder neuen Repo ein.
- `factory update` bringt ein Projekt auf den Stand des installierten CLI, ohne lokale
  Anpassungen zu überschreiben.
- Die **mechanischen Schritte** (Worktree, Task starten, mergen, prüfen, Reviewer wählen,
  Follow-ups sammeln, nach main mergen, aufräumen) sind Befehle des CLI. Agents rufen einen
  Befehl auf und urteilen nur noch, wo ein Urteil nötig ist.

**Warum:** In project-d gingen rund 90 % der Tokens in Koordination und Prüfung und nur
etwa 10 % ins Bauen; der Lead allein brauchte 2,3–3,4 M Tokens pro Job, meist für
Mechanik. Außerdem bekam jedes Projekt eine eigene Kopie der Factory, die auseinanderläuft.

**Phase 2** (0.3.0) brachte Größenstufen S/M/L, den Bootstrap für leere Repos (Walking
Skeleton), `factory gate` statt des Approvers für S und M, `factory overlap` und den Merge bei
ungestagten Änderungen im Hauptcheckout. Plan: `docs/superpowers/plans/2026-12-10-herdr-factory-phase-2.md`.

## Entscheidungen

- **Sprache:** reines ESM-JavaScript mit JSDoc-Typen, geprüft mit `tsc --noEmit`
  (`checkJs`). Kein Build-Schritt: Node entfernt TypeScript-Typen nicht in `node_modules`,
  und pnpm 10 führt Skripte von Paketen nur aus, wenn sie ausdrücklich erlaubt sind
  (`allowBuilds`). Ohne Build funktioniert die Installation aus GitHub ohne Umwege. Wie
  die herdr-Mods.
- **Keine Laufzeit-Abhängigkeiten.** `node:util` `parseArgs`, `node:test`,
  `node:child_process` `execFile`. Dev: `typescript`, `@types/node`.
- **Node ≥ 22.**
- **Verteilung:** privates GitHub-Repo, `pnpm add -g github:<user>/herdr-factory`.
- **Externe Befehle** (git, hc, herdr-app) laufen immer als argv-Array, nie über eine Shell.
  Nur die Projektbefehle aus `project.json` laufen mit `sh -c`.
- **Ein generischer Kern, Projektwissen in zwei Dateien:**
  `factory/project.json` (Befehle, Komponenten, Pfade → Reviewer) und
  `factory/architecture.md` (Stack, Konventionen, Text für die Agents).
- **Ein generischer `factory-developer`** statt backend-dev/frontend-dev. Was eine Komponente
  besonders macht (Befehle, Konventionen, UI-Tests), steht in
  `factory/components/<name>.md`; der Lead nennt die Komponente beim Start.
- **Agent-Namen mit Präfix `factory-`**, damit sie nicht mit eigenen Agents des Projekts
  kollidieren.
- **Verwaltete Dateien vs. Projektdateien:**

  | verwaltet (von `init`/`update` geschrieben, in `factory/kit.lock.json` mit Hash) | gehört dem Projekt (nur angelegt, wenn sie fehlt) |
  |---|---|
  | `.claude/skills/factory/SKILL.md`, `names.txt` und die Dateien für seltene Abläufe (`intake.md`, `setup.md`, `capabilities.md`, …) | `factory/project.json` |
  | `.claude/agents/factory-*.md` | `factory/architecture.md` |
  | `factory/README.md`, `factory/review-format.md`, `factory/ui-tests.md` | `factory/backlog.md` |
  | `factory/.gitignore`, `factory/.gitattributes` | `factory/components/*.md`, `factory/local/*.md`, `factory/manager.json` |

- **Lokale Anpassungen** stehen in `factory/local/<agent>.md`. Jede verwaltete Agent-Datei
  sagt: „Wenn `factory/local/<agent>.md` existiert, gelten seine Regeln vor dieser Datei.“
  Das wird zur Laufzeit gelesen, ein Edit braucht also kein `update`.
- **Update-Regel:** Hash im Lock = Hash auf der Platte → überschreiben. Abweichend (von Hand
  geändert) → neue Fassung als `<datei>.kit-new` daneben, Meldung, Exit-Code 3; `--force`
  überschreibt. `update` überschreibt nie still.
- **`.claude/settings.json`** wird gemerged, nicht ersetzt: Die Allow-Einträge der Factory
  kommen dazu (Vereinigungsmenge), `deny` bekommt `git push`. `defaultMode` wird nie angefasst. Pfade dieser Maschine stehen seit 0.44.0 in
  `.claude/settings.local.json` (siehe „Nichts von einer Maschine im Kit“).
- **Modelle und Effort pro Rolle** stehen optional in `project.json` (`models`, `effort`) und
  landen beim Rendern im Frontmatter. Standard: lead, code, ux, ui, recon = sonnet, alle anderen
  = opus; Effort security = high, alle anderen = medium (`DEFAULT_MODELS`, `DEFAULT_EFFORT`).
- **hc-Namen** (1–32 Zeichen, `a-z 0-9 - _`): Job-ID `NNN-<slug>` mit Slug ≤ 20 Zeichen,
  Umlaute transkribiert. Terminals: `lead-NNN`, `dev-NNN-<task-id>` (Task-ID ≤ 20),
  `tests-NNN[-<task-id>]`. Das CLI erzeugt und prüft alle Namen; das Board speichert sie,
  das Panel liest sie von dort statt sie zusammenzusetzen.
- **Lange Befehle blockieren nicht:** `factory check` läuft synchron. Agents starten ihn
  wie heute in einem eigenen Terminal
  (`hc run --bg --no-notify --name tests-NNN -- factory check ...`), warten mit `hc wait`,
  lesen das Ergebnis und entfernen das Terminal dann mit `hc rm`. Ohne `--rm`, denn ein Check,
  der alle Steps wiederverwendet, ist sonst schon weg, bevor `hc wait` startet. Das CLI muss
  dafür nichts über Hintergrundjobs wissen.
- **Ausgabe:** Jeder Befehl kennt `--json` (genau ein JSON-Objekt auf stdout). Exit-Codes:
  0 ok, 1 Fehler, 2 falscher Aufruf, 3 braucht Aufmerksamkeit (fremde Dateien, Konflikt,
  von Hand geänderte Datei).
- **JSON-Dateien** (Board, Status, Lock) werden atomar geschrieben (tmp + rename).
- **Report-Zustellung (013):** Der Lead meldet sich beim Manager nur mit
  `factory report <job> "<Zeile>"`. Anlass: project-c 043. Ein offener `AskUserQuestion`-Dialog
  im Manager ließ zwei `hc send` des Leads scheitern (`is blocked (question)`), der Lead gab nach
  zwei Versuchen auf, der Job stand 68 Minuten still. Das Retry sitzt im CLI, nicht als
  Prompt-Regel im Lead: Der Lead hat kein Warte-Primitiv für ein Backoff (`sleep` ist verboten,
  `hc wait <manager>` endet sofort, solange der Manager blockiert ist), eine Prompt-Regel würde
  also kreiseln oder aufgeben. Das CLI ist deterministisch und testbar und liest
  `managerAddress` vor jedem Versuch neu (ein neu gestarteter Manager). Wartezeiten 15, 30, 60,
  120, 240 s, eine Wartezeit nur, wenn sie spätestens 480 s nach dem Start endet: das bleibt
  auch mit hc sends eigener Wartezeit (bis 60 s) unter dem Bash-Timeout des Leads von 600 s.
  Kommt der Report nicht an, bleibt er als `pendingReport` in `JOB/status/lead.json` (Exit 3,
  der Lead beendet seinen Turn). Einen Kanal, der den Manager weckt, gibt es nicht: Er ruft
  `factory status --json` am Anfang und am Ende jedes Turns auf und beantwortet einen
  `pendingReport` wie einen angekommenen Report; `factory hold`, `approve` und `rework` löschen
  ihn, ein zugestellter `factory report` auch. Solange ein Lead läuft (`lead.live`), fragt der
  Manager den Menschen nur als Text, nie mit `AskUserQuestion`. Warten im CLI geht nur über
  `ctx.sleep`, damit Tests nie warten.
- **Zustellung der CLI-Nachrichten und Developer-Reports (017):** Anlass: Follow-up aus 013.
  Nach 013 waren die Nachrichten des CLI an einen Lead (`go`, `wait for …`,
  `go – apply <file>`, `rework – details in <file>`, die Rebase-Nachricht der Merge-Queue) und
  die `done`/`blocked`-Reports der Developer noch einzelne `hc send`s. Ein Lead, der in einem
  Dialog hängt, lehnt sie ab (`is blocked (question)`); der Developer hat seinen Turn dann schon
  beendet, und der Lead wartet auf eine Nachricht, die nie kommt. Die Retry-Schleife aus
  `factory report` liegt jetzt in `src/send.js` und gilt für alle Nachrichten des CLI an Agents,
  mit zwei Plänen. CLI-Nachrichten an einen Lead: neuer Versuch nach 3 und 10 s, höchstens 15 s
  pro Nachricht. Die Befehle laufen in der Session des Managers, deren Bash-Aufruf den
  Default-Timeout von 2 Minuten hat, und ein Befehl schickt oft mehrere Nachrichten
  (`factory merge` gibt wartenden Jobs `go` und startet den nächsten Rebase); 8 Minuten wie beim
  Lead-Report gehen da nicht. Kommt die Nachricht nicht an, bleibt die Board-Änderung, und die
  Warnung nennt genau das `hc send`, das der Manager schicken soll, sobald der Lead frei ist;
  verlorene `go`-, Rebase- und Rework-Nachrichten fängt zudem der Resume-Check des Leads auf.
  Developer-Reports: `factory report <job> --task <task> "<Zeile>"` mit demselben Plan wie der
  Lead-Report (15–240 s innerhalb von 8 Minuten, der Developer ruft ihn mit 10 Minuten
  Bash-Timeout auf); der Empfänger ist der `lead` des Jobs aus `board.json`, vor jedem Versuch
  neu gelesen. `--task` statt `--to lead`: Das CLI muss wissen, *welcher* Developer sendet, und
  `--task` wird gegen `plan.md` geprüft, damit der Dateiname sicher ist. Ein nicht zugestellter
  Report bleibt als `pendingReport` in `status/developer-<task>.json`, der eigenen Statusdatei
  des Developers: Dort sucht der Lead ohnehin, wenn sein `hc wait` mit einem gestoppten
  Developer ohne Nachricht endet, und `lead.json` bleibt dem eigenen Report des Leads an den
  Manager vorbehalten. `factory task merge` löscht ihn, weil der Merge die Antwort auf `done`
  ist; ein Report, der zwischen zwei Versuchen seinen `pendingReport` gelöscht findet, hört auf.
- **Dateien, die Tests hinterlassen** (Testbed-Lauf 2026-12-14): ein Check (und `factory live`)
  merkt sich die ungetrackten Dateien, die seine Schritte geschrieben haben (`left`). Sie zählen
  nicht als uncommittete Änderung: nicht für `clean` späterer Checks im selben Worktree, nicht im
  Gate. Vorher blieb ein Job, dessen Tests eine nicht ignorierte Datei schrieben, am Gate hängen,
  und der Lead änderte `.gitignore` außerhalb seines Specs. Ungetrackte Dateien erreichen den
  Merge nie. Seit Lauf 3 zählt auch eine Datei, die schon da war und die die Schritte neu schreiben
  (mtime), z. B. der Report eines manuellen Testlaufs. Deshalb schreibt das Gate die Dateien in `decision.md`, und `cleanup` löscht nie mit
  `--force`: nichts geht verloren.
- **Neue Dateien in den `paths` einer Komponente sind keine Ausgabe** (0.33.1, Entscheidung des Menschen vom 2026-12-23). Eine echte
  Datei, die jemand anlegt, während ein Step läuft (oder eine Screenshot-Baseline, die Playwright beim ersten Lauf schreibt), sieht aus wie
  ein Report. Wurde sie nie committet, war der volle Check trotzdem `clean`, und ein roter Commit kam nach main. Jetzt nehmen Gate und
  Merge den Check erst, wenn die Datei committet ist oder git sie ignoriert. Vorher sprachen Projekte mit einer Komponente `**` gegen
  diesen Filter. Die Ergebnisse von project-b und project-a (1336 Checks, 198 Live-Läufe) zeigen aber: Er hätte zweimal
  gegriffen, beide Male bei vergessenem Code, nie bei einem Report. Preis: Schreiben Tests Reports in die `paths`, müssen diese in
  `.gitignore` stehen. Grenze: Außerhalb aller `paths` zählt eine neue Datei weiter als Ausgabe, und nur der Hinweis in `decision.md` nennt sie.
- **`(spec check)` im Backlog** (Testbed-Lauf 2026-12-14): eine Backlog-Zeile kann den Spec-Check
  als Tag tragen; `factory next` und der Autopilot setzen dann `specCheck` wie
  `factory job new --spec-check`. Vorher schrieb der Manager den Wunsch als Text in die Zeile, den
  niemand las. Der Tag-Parser schält `spec check` und `design` vom Ende ab (`parseTags`), statt
  einer Regex mit noch mehr Positionsgruppen.
- **Triage ändert nichts selbst:** der Manager setzte im Testbed einen Follow-up direkt auf main
  um (`project.json`, `architecture.md`). Jetzt wird alles, was eine Änderung braucht, eine
  Job-Zeile: Änderungen laufen durch Check und Review.
- **Gebaute Follow-ups** (Testbed-Lauf 3): ein Reviewer-Follow-up, das der Job in einer späteren
  Runde selbst gebaut hat, schreibt der Lead wörtlich in `JOB/built.md`; `factory followups` lässt
  es weg. Vorher landete es in der Triage, und der Manager musste es dort verwerfen.
- **Capability-Features zuerst:** in der Triage kommt eine neue Job-Zeile unter die offenen Zeilen
  einer Capability, außer sie behebt einen Fehler, den deren Features brauchen. In Lauf 3 gingen
  sonst 2 von 6 Autopilot-Jobs an Follow-ups vor den Features.

## `factory/project.json` (Version 1)

```json
{
  "version": 1,
  "mainBranch": "main",
  "maxParallel": 3,
  "components": {
    "core": {
      "paths": ["crates/**", "src-tauri/**"],
      "setup": null,
      "gate": ["cargo fmt --check", "cargo clippy --workspace --all-targets -- -D warnings"],
      "test": "cargo test --workspace"
    },
    "ui": {
      "paths": ["ui/**", "e2e/**"],
      "setup": "pnpm install --frozen-lockfile --prefer-offline",
      "gate": ["pnpm check"],
      "test": "pnpm test",
      "e2e": "pnpm e2e"
    }
  },
  "gate": [],
  "reviewers": {
    "code": { "always": true },
    "architecture": { "always": true },
    "ux": { "paths": ["ui/**", "e2e/**"] },
    "ui": { "paths": ["ui/**", "e2e/**"] },
    "security": { "paths": ["crates/**", "src-tauri/**"] }
  },
  "seed": [{ "dir": "target/debug", "lock": "target/debug/.cargo-lock" }],
  "screenshots": "test-results/e2e/**/*.png",
  "models": {}
}
```

- `components.*.paths`: Globs (`**`, `*`, `?`), relativ zum Repo. Eine Datei, die zu keiner
  Komponente passt, zählt zu allen (im Zweifel mehr prüfen).
- Reviewer ohne `always` und ohne passenden Pfad bekommen eine SKIPPED-Datei.
- `seed`: Verzeichnisse, die nach `git worktree add` per `cp -a --reflink=always` aus dem
  Eltern-Worktree kopiert werden, nach `flock` auf `lock`. Ohne Copy-on-Write: nichts
  kopieren, kein Fehler. Nie `--reflink=auto`, nie ein geteiltes Cache-Verzeichnis.

## Befehle

| Befehl | Wer ruft ihn | Was er tut |
|---|---|---|
| `factory init [--no-mod]` | Mensch | Stack erkennen, `project.json`-Entwurf, verwaltete Dateien, Settings mergen, das Band-Plugin für diesen Checkout installieren (`--scope local`), Panel installieren. Danach: committen und in herdr `/factory setup`. |
| `factory update [--force] [--dry-run]` | Mensch | verwaltete Dateien neu rendern (Update-Regel oben), Settings mergen, das Band-Plugin erneut installieren, ein laufendes `factory watch` neu starten, in `project.json` fehlende `queue`-Werte eintragen und `maxChecks` umziehen |
| `factory doctor` | Mensch, Manager | herdr-Terminal? hc/herdr-app/git da? Repo in Claude vertraut? Factory-Dateien auf main committed? `project.json` gültig? Kit-Version = CLI-Version? |
| `factory mod install` | init, Mensch | Panel nach `~/.config/herdr-app/mods/factory`, dann `herdr-app check` |
| `factory status [--for approve\|rework\|resume] [--json]` | Manager | Board + Live-Zustand aus `hc ls --json`, dazu jede Capability, die nicht done ist; `--for`: nur die Jobs, die zur Aktion passen (älteste zuerst), für das Auswahlmenü im Skill; `--for approve\|rework` listet auch Capabilities mit `[~]`-Zeilen (Stage `capability`, nach den Jobs); pro Job `specCheck`, `design`, `designPick`, `brief` und `pendingReport` (Text: `(design check)` nach der Stage bei einem Design-Job, sonst `(spec check)` bei `specCheck`; das Panel zeigt entsprechend eine `design`- oder `spec check`-Pill); pro Job `designer` aus `factory-designer.json`; `idle`, wenn kein Terminal eines aktiven Jobs arbeitet und seit 10 min keine Statusdatei geschrieben wurde (`src/idle.js`, im Panel kopiert) |
| `factory job new [--preset <name>] [--spec-check] [--design] "<feature>"` | Manager | Job-ID, Eintrag im Board (queued); `--spec-check`: Spec-Check durch den Menschen auch bei M; `--design`: Design-Check statt Spec-Check (`design: true`) |
| `factory job start <job>` | Manager | Job-Worktree + Seed, Lead in neuem Space starten, Space/Tab benennen, Board |
| `factory next [--auto]` | Manager | erste offene Backlog-Zeile → Job (abgehakt `- [x] … → <job>`), starten, wenn ein Slot frei ist; eine Zeile mit `brief: <slug>` braucht `factory/briefs/<slug>.md` als Plain File (sonst Exit 3, nichts geändert). `--auto`: nur bei Autopilot an, weniger als `maxParallel` Jobs `needs-human`, keiner in der Queue, Slot frei; zählt das Job-Budget herunter |
| `factory auto [on [--jobs <n>] \| off]` | Mensch (über `/factory auto`) | Autopilot in `board.json` (gitignored, macht das Repo nicht schmutzig); der Manager ruft am Ende jedes Turns `factory next --auto` |
| `factory task start <job> <task>` | Lead | Task-Worktree vom Feature-Branch + Seed, Developer in neuem Tab, `lead.json` |
| `factory task merge <job> <task>` | Lead | prüft, dass der Diff nur Dateien des Tasks berührt (sonst Exit 3 mit Liste), dann `merge --no-ff`; nimmt Dateien der eigenen Komponente an, die keine andere Task-Zeile nennt und die kein Hotspot, Manifest oder Lockfile sind (`accepted`) |
| `factory check <job> [--full] [--task <task>]` | Lead, Developer (in `hc run`) | Gate + Tests der betroffenen Komponenten (`--full`: alle + e2e), Log `JOB/check-<n>.log`, Ergebnis `JOB/check-<n>.json`, Screenshots nach `JOB/screenshots/`; jeder Schritt läuft in einem Slot seiner Queue, mit Zeitlimit und mit `CI=true` (`env -u CI` schaltet es für einen Befehl ab) |
| `factory reviewers <job> <round>` | Lead | Reviewer aus dem Diff wählen, SKIPPED-Dateien schreiben, `## Reviewers` in `integration.md`, die gewählten Lanes der Runde als `reviewerPicks` und den HEAD des Job-Worktrees als `reviewerHeads` aufs Board (ein zweiter Lauf ersetzt die Picks, behält aber den HEAD der Runde); ab Runde 2 nur die betroffenen Lanes: Code, die Lanes mit CHANGES in Runde n−1 und die, deren Pfade die Commits seit dem HEAD von Runde n−1 berühren (ohne diesen HEAD: Diff plus alle Picks von Runde 1 vom Board); ein Review-Job mit `fix`-Findings nimmt deren Lanes und den Code-Reviewer dazu und druckt `fix findings: F1, …` |
| `factory reviewers <job> audit` | Lead | Review-Job: Reviewer aus den Zieldateien wählen, `JOB/audit/targets.md`, SKIPPED-Dateien in `JOB/audit/`, `## Reviewers (audit)` |
| `factory findings <job> [F<n>=<decision>…]` | Lead, Manager | Audit-Dateien in `JOB/findings.md` sammeln; mit Argumenten Entscheidungen setzen (`fix`, `backlog` oder `drop`, alle oder keine); Exit 3 ohne Änderung, sobald der Findings-Check freigegeben ist (`approvedFix` im Board) und der Job nicht wieder auf ihn wartet |
| `factory rework <job> <note-file> [F<n>=fix\|backlog\|drop …] [--design <v\|none>]` | Manager | Rework des Menschen: im Spec-Check `go – apply <file>`, im Design-Check nur mit `--design`, im Findings-Check `audit again – details in <file>` (löscht `approvedFix`), sonst zurück nach `review` mit `rework – details in <file>`. `F<n>=…` (nur Review-Job) schreibt die Entscheidungen zuerst in `findings.md` und hält `approvedFix` mit (`fix` fügt die Id hinzu, `backlog`/`drop` entfernt sie); unbekannte Id oder Entscheidung: Exit 3, nichts geändert, nichts gesendet |
| `factory followups <job>` | Lead | alle `## Follow-ups` aus Plan-Check und Reviews nach `follow-ups.md` (oder `None.`); ein mehrzeiliger Punkt ist ein Punkt; gleiche Punkte (gleiche Datei, gleiche Code-Spans, ≥ 80 % gleiche Wörter) nur einmal: der mit dem stärkeren Tag, sonst der erste; nennt Punkte ohne Beleg, Tag oder Datei |
| `factory brief <job> [--task <task> \| --files <path>…] [--page <n>]` | Lead, Architect, Developer, Test-Writer, Reviewer | was `architecture.md`, die Component-Dateien und `lessons.md` des Worktrees zu den Dateien sagen, in Seiten bis 28.000 Zeichen; liest nur |
| `factory later <job>` | Architect, Lead | die Einträge aus `factory/later.md`, deren Datei der Plan des Jobs ändert; liest nur |
| `factory triage later "<Titel>"` | Manager | verschiebt eine offene oder neue Backlog-Zeile nach `factory/later.md`; nie die einer Capability oder eines Briefs, nie ein Finding des Menschen |
| `factory job rebase <job>` | Lead | `git merge <main>` in den Job-Branch (kein echter Rebase: der würde die Task-Merges verwerfen); meldet, ob sich HEAD geändert hat (unverändert → kein neuer Testlauf nötig) |
| `factory overlap <job>` | Manager | Muss der Job auf einen anderen warten? Nur bei gemeinsamen Hotspot-Dateien (`hotspots` in `project.json`), bei Dateien, die beide in ihrem Contract-Task ändern, oder bei Migrationen im selben Ordner; nie auf Jobs in `needs-human`. Ein wartender Job bekommt `go`, sobald der andere nicht mehr blockiert: bei dessen `merge`, `hold`, `split` oder wenn dessen eigenes `go` ihn warten lässt (`releaseWaiters` in go.js) |
| `factory gate <job>` | Lead | mechanische Freigabe: voller Check grün auf HEAD, letzte Runde ohne CHANGES, ihre Picks auf dem Board (`reviewerPicks`) und keine dort gewählte Lane SKIPPED, jede Lane, die der Diff am HEAD braucht, hat ein PASS in der letzten Runde, die sie gewählt hat, und die Commits seit deren HEAD berühren ihre Pfade nicht; Code in der letzten Runde (sonst: `factory reviewers <job> <n+1>`; ein Board ohne `reviewerHeads`: der Diff am HEAD braucht keinen Reviewer, den die letzte Runde nicht gewählt hat), `follow-ups.md`, nichts uncommittet, beim Review-Job jedes `fix`-Finding in der letzten Runde mit `F<n> closed` (von einer eigenen Lane, wenn eine davon die Runde geprüft hat) → `decision.md`; sonst Exit 3 mit Liste. Passen die `fix`-Findings eines Review-Jobs nicht mehr zu `approvedFix`: nur `VERDICT: ESCALATE` mit den Unterschieden, Exit 3 |
| `factory report <job> <text...>` | Lead | Report an `managerAddress` (vor jedem Versuch neu gelesen); scheitert `hc send`, neuer Versuch nach 15, 30, 60, 120, 240 s, solange die Wartezeit innerhalb von 480 s endet; danach bleibt die Zeile als `pendingReport` in `lead.json`, Exit 3; stoppt, wenn der Manager den `pendingReport` schon beantwortet hat (Exit 0, kein zweites Senden). `factory status` zeigt sie (`report not delivered (<n> tries): <text>`), `factory hold`/`approve`/`rework` löschen sie |
| `factory report <job> --task <task> <text...>` | Developer | Report an den `lead` des Jobs aus `board.json` (vor jedem Versuch neu gelesen), `<task>` muss eine Task in `plan.md` sein (sonst Exit 2); gleiche Wartezeiten wie oben; danach bleibt die Zeile als `pendingReport` in `status/developer-<task>.json`, Exit 3; der nächste zugestellte Report und `factory task merge` löschen sie, ein wartender Report, der sie gelöscht findet, hört auf (Exit 0). `factory status` zeigt sie nach der Task-Zeile (`report to the lead not delivered (<n> tries): <text>`) |
| `factory merge <job>` | Manager | Merge nach main mit `factory/history/<job>/`, Follow-ups in die Triage oder nach `factory/later.md`. Ungestagte und untracked Dateien des Menschen bleiben unberührt; gestagte → Exit 3; ändert der Job eine solche Datei, verweigert git den Merge (Exit 3). Bei Konflikt `merge --abort`, Exit 3 |
| `factory prepare [<job>] [--component <c>]…` | Manager | `setup` der Komponenten aus main's `project.json` in REPO oder im Job-Worktree; `merge` (geänderte, schon bekannte Komponenten) und `hold … manual check` (alle, im Worktree) rufen es auf |
| `factory ask <job\|-> "<text>" [--option <o>]… [--link <l>]…` | Lead (eigener Job), Manager (`-` oder ein Job); jedes andere Terminal Exit 3 | Frage an den Menschen als `q<n>` aufs Board; das Band zeigt sie (siehe „Factory-Band über dem Prompt“) |
| `factory questions [<id>] [--job <id>]` | Lead, Manager, Band | offene `q<n>` plus je eine Frage pro Entscheidung, auf die das Board wartet (`<job>:spec`, `:design`, `:manual`, `:escalate`, …, `setup:<c>`) |
| `factory answer <id> <option…> [--note <text>] [--resend]` | Manager, Band | Antwort des Menschen: `q<n>` an den Fragenden (`--resend`, wenn sie nicht ankam), sonst der Command des Managers (`approve`, `rework`, `prepare`); `managerTurn` im JSON |
| `factory band --json` | Band | alles, was das Band zeichnet, in einem Aufruf; außerhalb des Manager-Terminals nur `{manager: false}` |
| `factory app <job>` | Manager, Band | `app.start` von main im Job-Worktree in einem neuen Terminal, `FACTORY_DATA_DIR` ein neuer leerer Ordner |
| `factory config --max-parallel <n>` | Manager, Band | `maxParallel` in `project.json` ändern und nur diese Datei committen |
| `factory config --queue auto`, `--queue <c>.<test\|e2e>=<q>` | Manager, Band | fehlende Queues aus gemessenen Zeiten füllen oder eine setzen |
| `factory config --rerun <c>.e2e=<on\|off>` | Manager, Band | `off`: auch während eines Jobs nach einem roten Lauf den ganzen Playwright-Step wiederholen |
| `factory cleanup <job>` | Lead, Manager | Terminals des Jobs beenden, Worktrees und Task-Branches entfernen, Space schließen |
| `factory capability new "<Titel>"` | Manager | Capability-ID (`cap-` + Slug) und leeres Dokument `factory/capabilities/<cap-id>.md` (`Status: proposed`) |
| `factory capability add <cap-id>` | Manager | prüft `## Features` (2–6 Features, Titel mit 1–5 Wörtern, jedes `After:` löst auf, kein Zyklus, das letzte Feature nach allen anderen) und schreibt je Feature eine `- [~]`-Zeile; bei Rework ersetzt es nur die `[~]`/`[ ]`-Zeilen, an Ort und Stelle (`[x]` bleiben) |
| `factory capability approve <cap-id>` | Manager | `[~]` → `[ ]`, `Status: approved`, Commit nur von Dokument und `factory/backlog.md` (andere gestagte Dateien bleiben gestagt); REPO muss auf main stehen |
| `factory capability list` | Manager | alle Capabilities: Status, Features gesamt, gemergt, gestartet, wartend, verworfen |
| `factory split <job>` | Manager (auf den `split`-Report des Leads) | Job ist zu groß: Stage `split` (hält keinen Slot), `proposed` Capability aus dem Feature-Titel, Backlog-Zeile wird `- [-] … (split into <cap-id>)`, dann Cleanup; lehnt merged/split/Merge-Queue/merging und Jobs einer Capability ab |
| `factory design render <job>` | Designer | jedes Artboard in `JOB/design/` mit `design.render` aus `project.json` rendern: `<v>.png`, `render.json`, `render.log`, `canvas.html` (siehe Design-Check) |
| `factory seed <from> <to>` | intern, Mensch | warmer Start wie oben |

`/factory setup` ist ein Modus des Skills (kein CLI-Befehl): Claude untersucht das Repo,
schreibt `architecture.md`, verfeinert `project.json` und die Komponenten-Profile und
richtet UI-Tests ein, wo es eine UI gibt (dazu `## Design` in `architecture.md` und
`design.render` in `project.json`). Das ist der Teil, der ein LLM braucht.

## Repo-Aufbau

```
bin/factory.js            Einstieg
src/cli.js                Befehlstabelle, Argumente, Hilfe, Exit-Codes
src/ctx.js                Kontext: run (Befehle ausführen), env, cwd, now, Ausgabe; in Tests ersetzbar
src/names.js  glob.js  plan.js  config.js  affected.js  repo.js  files.js
src/detect/*.js           ein Modul pro Stack
src/kit/*.js              Rendern, Lock, Settings-Merge
src/commands/*.js         ein Modul pro Befehl
templates/                verwaltete Dateien (Skill, Agents, README, review-format)
mod/                      das herdr-Panel (aus ~/.config/herdr-app/mods/factory übernommen)
test/                     node:test, Fixtures, ein falsches hc für die Tests
```

## Größenstufen (Phase 2)

Der Lead bestimmt `size` (S/M/L) und `type` (feature, bugfix, refactor, chore, skeleton) und
schreibt sie in `JOB/status/lead.json`; das CLI liest sie. S: der Lead schreibt Spec und Plan,
ein Developer arbeitet direkt im Job-Worktree, nur der Code-Reviewer (plus Security auf ihren
Pfaden), Polish geht in die Follow-ups, Freigabe mit `factory gate`. M: der Architect schreibt
Spec und Plan in einem Lauf, Freigabe mit `factory gate`. L: Spec-Writer, Spec-Check durch den
Menschen, Architect plant, Gate und danach der Approver. Der Lead läuft standardmäßig auf
Sonnet; Opus bleibt für Architect, Developer, Spec-Writer, Security und Approver.

**Spec-Check auf Wunsch:** `factory job new --spec-check` setzt `specCheck: true` am Job im
Board; das Feld bleibt beim Start und beim Resume (ein Job ohne das Feld zählt als `false`).
Ein M-Job nimmt dann den Spec-Weg von L: Spec-Writer, Spec-Check durch den Menschen, danach
der Architect im Modus Plan, damit der Plan auf der entschiedenen Spec steht und nicht nach
dem Rework neu geschrieben wird. Der Rest bleibt M (Polish, `factory gate`, kein Approver);
S gibt es mit dem Flag nicht, denn wer die Spec sehen will, hat eine offene Designfrage. Der
Manager setzt das Flag, wenn der Mensch die Spec sehen will oder eine Frage an ihn noch offen
ist, und gibt eine späte Antwort beim Spec-Check mit `/factory rework` weiter. Anlass:
project-c 046, wo eine späte Antwort erst in Review-Runde 2 als Rework ankam.

**Leeres Repo:** `factory init` macht aus einem leeren Ordner ein Repo. `/factory setup` fragt
nach Zweck, Stack und ersten Features, schreibt `architecture.md` und `backlog.md` und startet
den Job „Walking skeleton“. Der baut die kleinste lauffähige App und trägt die echten
Komponenten in `project.json` ein; `factory check` liest `project.json` aus dem geprüften
Worktree. Der Autopilot startet erst danach Backlog-Jobs.

## Roadmap (nach Phase 2, grob)

Erledigt in Phase 2: 1 (ohne ux+ui-Zusammenlegung: laut Pilot nur 5–7 % der Kosten), 2, 3 (als
Merge mit ungestagten Änderungen statt `merge-tree`, weil `update-ref` auf dem ausgecheckten
Branch dessen Dateien veralten ließe), 4, 6 (`--keep`, ungetestet über einen echten Neustart),
7 (Größe im Panel). 5 in 0.4.0:
- **Lanes:** `factory reviewers` nennt `docs` (nur Doku geändert: nur der Code-Reviewer, der
  Architect bei `architecture.md`), `migrations` (Security und Architect kommen dazu) und `perf`
  (Pfade aus `lanes.perf.paths`). Der Lead gibt sie weiter; die Reviewer-Dateien sagen, was je
  Lane zu prüfen ist. Keine neuen Agents: Lanes kosten nur Prüfpunkte.
- **Lessons:** Der Lead schreibt `JOB/lessons.md` (0–3 Punkte), `factory merge` hängt sie an
  `factory/lessons.md` an (die neuesten 40). Die Agents sehen sie über `factory brief` (seit 0.43.0), der Architect liest sie ganz.
- **Triage:** Follow-ups landen als `- [?]` unter `## Triage` im Backlog, nicht als Jobs.
  `factory next` nimmt nur Zeilen darüber; der Autopilot wartet, solange etwas auf Triage
  wartet. Der Manager entscheidet je Punkt: Job (mit kurzem Titel vor „ – “, der die Job-ID
  ergibt), zusammenfassen oder verwerfen. Grund: Im Pilot verbrauchte der Autopilot sein
  ganzes Budget für kleine Follow-ups.
- Der Spec-Check für L war schon in Phase 2 drin.

Probelauf mit einem neuen Tool (md-toc, TypeScript-CLI), 0.4.0–0.4.2:
Setup → Walking Skeleton → 6 Backlog-Jobs (zwei parallel mit Konflikt in denselben Dateien,
per Rebase gelöst), Triage mit Rückfragen nur bei Nutzerverhalten, Docs-Lane bei der README,
8 Lessons. Kein Fehler im CLI. Gefunden und behoben: doppelte Herkunftsangaben in Follow-ups
und Lessons; ein Lead schrieb `lead.json` neu und verlor `size` (jetzt setzt `factory cleanup`
die Stage). Ungetestet bleibt nur `--keep` über einen echten Neustart.

**factory log** (0.5.0): `factory log on|off` schreibt alles mit, was die Agents tun, als
Rohdaten für eine genaue Analyse der Factory: jede Nachricht, jeder Tool-Call mit vollem Input,
Ergebnis und Dauer, Start und Ende von Sessions und Subagents, dazu eine Kopie jedes Transcripts.
Claude Code Hooks schreiben das; sie stehen einmal in `.claude/settings.json`, `on|off` legt nur
den Schalter `factory/log.on` im Haupt-Checkout an (gilt sofort für alle Worktrees). Im
Haupt-Checkout wird nur der Manager geloggt. Kein Report im CLI: erst Daten sammeln, dann
entscheiden, welche Fragen ein Report beantworten soll. Design:
`docs/superpowers/specs/2026-12-11-factory-log-design.md`, Plan:
`docs/superpowers/plans/2026-12-11-factory-log.md`.

**Pi-Subagents im Log** (Job 010): In project-c-Job 046 landeten 25 von 26 pi-Sessions als
`lead` im Log und die Datei wuchs auf 74 MB. Drei Entscheidungen: (1) Die `.pi/agents`-Kopien
bekommen `hooks: {}` im Frontmatter, weil pi-code 1.10.3 einem Child seinen Agent-Namen und seine
Run-ID (`PI_CODE_AGENT_HOOKS`, dazu `PI_CODE_SUBAGENT=1`) nur mitgibt, wenn die Agent-Datei ein
`hooks`-Objekt hat; ein leeres fügt keinen Hook hinzu. Der Hook loggt ein Child damit unter
`<agent>-<fg-…|bg-…>.jsonl`, derselben Datei wie das `SubagentStart` des Leads, und fragt für ein
Child nie hc (es erbt das Terminal des Leads). (2) Ein `tool_response`, dessen JSON länger als
32768 Zeichen ist, wird im Log durch einen kurzen Platzhalter mit den ersten 4096 Zeichen ersetzt:
das Ergebnis des Subagent-Tools enthält die ganze Unterhaltung des Childs ein zweites Mal, der
volle Text steht im Transcript. (3) Der pi-Lead soll Reviewer im Hintergrund starten
(`background: true`), damit ein Rework oder eine andere hc-Nachricht ihn während der Runde
erreicht; nur für pi, der Claude-Lead bleibt wie er ist.

## Capabilities (0.9.0)

Eine **Capability** ist eine Anfrage, die für einen Job zu groß ist: ein Planner zerlegt sie in
2–6 Features, jedes läuft als normaler Job und merged einzeln nach main (kein Capability-Branch).
Design: `docs/superpowers/specs/2026-12-12-capabilities-design.md`.

- **Zwei Wege hinein:** `/factory capability <text>` (Manager: `factory capability new`, Subagent
  `factory-capability-planner` im Modus Plan, `factory capability add`), oder der Lead meldet
  `split`; der Manager ruft dann `factory split <job>` und startet den Planner mit `JOB/split.md`.
- **Ablage:** ein Dokument `factory/capabilities/<cap-id>.md` (Goal, Acceptance mit `CAP-AC`,
  Contract, ein `### <Titel>` je Feature, `Status: proposed|approved|done`; nur das CLI schreibt
  `Status:`) plus markierte Backlog-Zeilen:
  `- [~] <Titel> – <Text> (cap: <cap-id>, after: <Titel> & <Titel>)`. Das Tag ist die letzte
  Klammer vor ` → <job-id>`, ` (split into <cap-id>)` oder ` (dropped: …)`. Titel werden ohne
  Groß-/Kleinschreibung verglichen und haben 1–5 Wörter; `add` lehnt ` – `, ` & `, `, `, `(`,
  `)` und ` → ` im Titel ab.
- **`[~]`** wartet auf die Prüfung durch den Menschen (`/factory approve <cap-id>`). `factory next`
  startet es nie, der Autopilot pausiert, solange eine Capability wartet.
- **Reihenfolge:** `factory next` nimmt die erste offene Zeile, deren `after:`-Vorgänger gemergt
  sind (gemergt = `factory/history/<job>/` existiert). Ein `after:`, das keine oder mehrere
  Zeilen trifft, oder ein Zyklus: Exit 3 mit der Zeile, nichts startet. Hinter einer verworfenen
  Zeile (`- [-]`) ist eine Zeile `blocked`: nur sie wartet, der Rest und der Autopilot laufen
  weiter. Jedes Ergebnis von `next` druckt `blocked: <Titel> after dropped <Titel>` (JSON
  `blocked` nur, wenn nicht leer); bleibt nichts anderes übrig, Exit 3 mit
  `all open lines are blocked: …`.
- **Jobs:** ein Job aus einer Capability-Zeile bekommt `capability: <cap-id>`; Lead, Architect und
  Spec-Writer lesen das Dokument. Ändert das Feature, was das Dokument annimmt, schreibt der
  Architect schon beim Planen ein `## capability update` in `plan.md`; der Developer wendet es im
  Diff des Jobs an.
- **Rework:** nach der Prüfung oder auch nach `approve`. Gestartete Features (`[x]`) bleiben
  fest, verworfene (`[-]`) fallen aus dem Dokument. Schreibt der Rework `[~]`-Zeilen zurück, ist
  `Status: proposed` wieder gesetzt.
- **Abschluss:** `factory merge` des letzten offenen Features setzt das Dokument im selben Commit
  auf `Status: done` (mit `CAP-ACs not proven: <Titel> dropped`, wenn das letzte Feature
  verworfen wurde); die Edits des Jobs am Dokument bleiben dabei erhalten. Der Text kommt aus
  git, nicht aus REPOs Working Tree: uncommittete Änderungen bleiben draußen, mit einer Warnung.
- **Anzeige:** `factory status` und das Panel zeigen `cap-x 3/5`; das Gesamt zählt verworfene
  Zeilen mit, in beiden gleich. `factory status --for approve|rework` listet auch Capabilities.
  Ein gesplitteter Job ist wie ein gemergter gedimmt.
- **Tag-Klammer:** eine letzte Klammer `(cap: …)` / `(after: …)` ist seit 0.9.0 ein Tag; ist sie
  nicht die exakte Form (`(After: A)`, `(after:A)`, kein Leerzeichen davor), meldet `next`
  `line <n>: tag bracket not understood: <bracket>` (Exit 3), auch bei einer alten Zeile.
  Seit Job 023 gibt es den dritten Key `design` ohne Wert, immer als letzten: `(design)`,
  `(cap: <cap-id>, design)`, `(after: <Titel>, design)`; `next` macht daraus einen Design-Job.
  Eine Klammer, die mit `design` und `:`, `,` oder `)` beginnt (`(Design)`, `(design: yes)`),
  aber nicht exakt so aussieht, stoppt `next` ebenso; `(design system work)` bleibt Text. Ein
  Feature mit der Zeile `Design: yes` bekommt den Key von `factory capability add`.
- **Ohne Capabilities** (kein Tag, kein `[~]`, kein `factory/capabilities/`) verhält sich alles
  wie vorher. Modell: `capability-planner` standardmäßig `opus`.

Nach Phase 2 erledigt (0.3.1), aus dem Abschluss-Review:
- `factory reviewers` und `factory check` lesen `project.json` aus dem Job-Worktree; der
  Skeleton-Job bekommt die Reviewer, die er selbst einrichtet.
- `factory gate` lehnt einen Job ab, der Checks von main in `project.json` entfernt oder ändert
  (Komponente weg, Befehl geändert, `paths` enger, Gate-Schritt oder Reviewer-Regel weg).
  Hinzufügen ist erlaubt. Der Lead eskaliert dann zum Menschen. Verglichen wird mit dem Stand,
  von dem der Job abzweigt (`merge-base`), nicht mit dem aktuellen main; ein anderer
  `mainBranch` und entfernte `hotspots` zählen auch (0.3.2).
- Ein S-Job mit mehr als einer Taskzeile: `factory task start` lehnt ab (exit 2). Tasks dürfen
  Komponenten nutzen, die ihr eigener Job hinzufügt (0.3.2).
- `needs-human` hält keinen Slot (seit 0.12.0, siehe „Wer auf den Menschen wartet, gibt den Slot frei“); `factory overlap` wartet nicht auf solche Jobs.
- `factory job start` nimmt den Slot unter einer Board-Sperre (`factory/board.json.lock`,
  ein Ordner; nach 5 s gilt sie als verwaist), bevor der langsame Teil läuft. Läuft der Lead
  schon, wenn danach etwas schiefgeht, bleibt der Job gestartet (0.3.2). Wird `job start`
  mittendrin abgebrochen (Ctrl-C), steht der Job ohne Lead in `spec`: `/factory` zeigt ihn als
  verwaist und startet ihn auf Ja neu. Die Übernahme einer verwaisten Sperre prüft den Besitzer
  (0.4.0).
- Task-Abhängigkeiten: `task start` prüft zusätzlich mit git, ob die Task-Branch wirklich im
  Job-Branch ist (0.4.0).
- `factory init` in einem Unterordner eines anderen Repos lehnt ab; `factory next` ohne
  Komponenten lehnt ab (exit 3).
- Runde 2 nimmt die Reviewer aus dem aktuellen Diff plus alle, die Runde 1 laut Board
  (`reviewerPicks["1"]`) gewählt hat (Job 029; vorher: alle, deren Runde-1-Datei nicht SKIPPED war).
- Das Panel nutzt nur POSIX-Optionen von `find`; `init`/`update` schreiben `*.kit-new` in
  `.claude/.gitignore`.
- Doku: `screenshots/tasks/`, Job-Worktree bei S-Konflikten, `waitingFor: null` beim späten „go“.


1. **Größenstufen S/M/L und Job-Typen** (feature, bugfix, refactor, chore): S ohne
   spec-writer, Developer direkt im Job-Worktree, ein kombinierter Reviewer, Approver nur
   als Gate. ux+ui zu einem Reviewer. Lead auf Sonnet, Planen beim Architect (Opus).
2. **Lockere Overlap-Regel:** warten nur bei Contract-, Typ- und Migrationsdateien und
   Hotspots aus `project.json`; nie hinter einem Job in needs-human.
3. **Merge ohne sauberen Hauptcheckout** (`git merge-tree --write-tree` + `update-ref`).
4. **Bootstrap für leere Repos:** Job 000 „walking skeleton“.
5. **Weitere Lanes nach Diff:** Doku, Migrationen, Performance; Checkpoint der Spec für L;
   `factory/lessons.md` nach jedem Job; Backlog-Triage.
6. **Reboot:** `hc run --keep` für Leads und Developer testen (herdr stellt Terminals mit
   Resume-Befehl wieder her).
7. **Panel:** Chip für den Plan-Check nach Korrektur, Größenstufe anzeigen.

## Benutzer-Settings und Pi

`factory settings` legt einmal pro Rechner fest, ob die Factory nur mit Claude oder mit
Claude + Pi arbeitet. Gespeichert wird in `~/.config/factory/settings.json`
(`{"pi": true|false, "piCodeByFactory": true|false}`), außerhalb jedes Repos: die Wahl gehört
zum Rechner und zur Installation von pi, nicht zu einem Projekt. Unbekannte Felder bleiben beim
Schreiben erhalten; eine kaputte Datei wird nie überschrieben (Exit 1 mit „fix or delete it“).

- **Kein postinstall-Menü:** pnpm 10 führt Build-Skripte globaler Pakete aus Git nur aus, wenn
  sie ausdrücklich erlaubt sind, und bei der Installation gibt es kein TTY. Deshalb fragt ein
  eigener Befehl. Bis eine Wahl getroffen ist, zeigen `factory init` und `factory doctor` einen
  Hinweis (ändert nie den Exit-Code); die Quick-Start-Anleitung nennt `factory settings` direkt
  nach `pnpm add -g`.
- **Menü nur im TTY:** `ctx.ask` ist `null`, wenn stdin oder stdout kein TTY ist; mit `--json`
  gibt es nie ein Menü. Agents und Skripte nutzen `--pi on|off` oder lesen mit `--json`.
- **Die Factory entfernt nur, was sie installiert hat:** `--pi on` installiert pi-code
  (`pi install npm:pi-code@1.10.3`) nur, wenn `pi list` es nicht schon zeigt, und merkt sich das
  in `piCodeByFactory`. `--pi off` ruft `pi remove` nur auf, wenn `piCodeByFactory` gesetzt ist
  und `pi list` pi-code noch zeigt, mit der Quelle so, wie `pi list` sie zeigt (z. B.
  `npm:pi-code@1.10.3`); fehlt pi-code dort, gibt es nichts zu entfernen (sonst schlüge
  `pi remove` fehl und `--pi off` käme nie durch). Ein selbst installiertes pi-code bleibt. Wer
  nur Claude wählt, bekommt nichts installiert, und es läuft kein einziger `pi`-Aufruf.
- **pi-code ist gepinnt** (`PI_CODE_VERSION` in `src/pi.js`, Job 003): pi-code ist ein
  Paket eines Dritten von npm und führt mit Pi die `.claude`-Hooks jedes Repos unter pi mit den
  Rechten des Users aus. Ohne Pin bekäme jeder Rechner die gerade neueste Version, also Code,
  den niemand angesehen hat. Der Pin legt nur pi-code selbst fest, nicht seine Dependencies:
  die löst npm bei der Installation auf. `factory doctor` vergleicht die Version aus `pi list`
  mit dem Pin. `pi list` zeigt die konfigurierte Quelle; ohne Version ist das eine Installation
  ohne Pin (so ist jeder Rechner aus Job 001), die `pi update` weiterzieht, also schlägt der
  Check fehl wie bei einer anderen Version. Ein pi-code,
  das die Factory installiert hat, bringt `--pi on` auf den Pin; ein selbst installiertes ändert
  die Factory nie, `doctor` nennt dann `pi install npm:pi-code@1.10.3`. Einen neuen Pin setzt ein
  Job, nachdem jemand die neue Version angesehen hat.
- **Erst pi, dann die Datei:** schlägt `pi install` oder `pi remove` fehl, wird nichts
  geschrieben. Alle `pi`-Aufrufe laufen mit dem Home-Ordner als cwd, damit pi die
  Installation auf Benutzerebene verwaltet und keine `.pi/`-Settings eines Repos.
- **Agents in pi:** seit den Presets (unten) startet die Factory Lead und Developer eines Jobs
  in pi, wenn der Job ein pi-Preset hat.

## Resume nach einem Reboot

herdr-core holt nach einem Reboot jedes Terminal mit `keep` an seinen Platz zurück und startet
darin den Befehl, den das Programm vorher mit OSC 7577 (Program Resume Protocol) gemeldet hat,
sonst eine Shell. Claude Code meldet noch keinen (anthropics/claude-code#112408).

- **Eigener Hook statt pip-Paket `osc7577`:** `templates/claude/hooks/factory-resume.mjs` läuft
  bei `SessionStart` und `SessionEnd`, nur mit `node:`-Modulen (keine Laufzeit-Abhängigkeit).
  Er meldet `claude … --resume <session id>` und behält `--permission-mode`, `--agent`, `--model`,
  `--effort` und `--dangerously-skip-permissions` aus `/proc/<pid>/cmdline`. Das Paket meldet nur
  `claude --resume <id>`: ein Lead käme ohne Agent und ohne Auto-Modus zurück.
- **Schalter pro Rechner, zur Laufzeit gelesen:** `resume` in `~/.config/factory/settings.json`
  (`factory settings --resume on|off`). Der Hook ist in jedem Repo installiert und liest den
  Schalter selbst; Umschalten braucht kein `factory update`. herdr-core läuft pro Rechner.
- **Umfang:** jede Claude-Session in einem Repo mit Kit, auch die eigenen des Menschen; keine
  Nachricht an resumed Factory-Agents, kein pi, nur Linux. Gelöscht wird die Meldung nur beim
  normalen Beenden (`prompt_input_exit`, `logout`, `exit`); `hc kill` und ein geschlossenes Pane
  sind für herdr-core ohnehin endgültig.
- **Nur durch Shells:** der Hook sucht den Claude-Prozess vom Hook-Elternprozess an und geht nur
  durch `sh`, `bash`, `dash`, `zsh`. Sonst würde ein pi-Lauf in einer Claude-Bash für die äußere
  Session melden oder löschen. Die `session_id` und Werte aus dem Event müssen ein einfaches Wort
  sein (kein `-` vorne), damit daraus kein zusätzliches Flag wird.
- **npm-Claude** setzt `process.title` und löscht damit seine Argumente in `/proc`. Dann kommen
  Modus, Agent und Modell aus dem Hook-Event (`permission_mode`, `agent_type`, `model`).
- **Grenze:** `OSC7577_TOKEN` steht in Claudes Umgebung, also auch in jedem Bash-Aufruf eines
  Agents. Ein Agent kann damit selbst einen Resume-Befehl melden, mit oder ohne Hook. Das ist eine
  Frage an herdr-core (Backlog), keine, die der Hook lösen kann.
- **Geschrieben wird ins Terminal des Claude-Prozesses** (`/dev/pts/N` aus `/proc/<pid>/fd`), denn
  ein Hook hat kein `/dev/tty`. Am 2026-12-17 von Hand gegen herdr-core geprüft: Report mit der
  Claude-pid angenommen, Clear setzt den Eintrag auf `null`.

## Presets (Harness und Modell)

Ein Preset nennt den Harness (`claude` oder `pi`) und ein Modell pro Rolle (lead, developer,
architect, spec-writer, die Reviewer, approver). Der Manager bleibt immer die Claude-Code-Session
des Menschen; der Capability-Planner läuft in ihr und ist deshalb keine Rolle.

- **Presets liegen außerhalb des Repos** (`~/.config/factory/presets.json`, von Hand
  geschrieben, die Factory liest nur): welche Modelle jemand bezahlt und welche Zugänge pi hat,
  gehört zum Rechner, nicht zum Projekt. Ein Preset im Repo würde Teamkollegen Modelle
  aufzwingen, die sie nicht haben. Das aktive Preset steht in `settings.json`. Die Datei wird
  streng geprüft (Name, Harness, jede Rolle, Modell-IDs nur aus `A-Za-z0-9._:/~@+-`), weil
  Modell-IDs in argv und in Frontmatter landen: kein `-rf`, kein Zeilenumbruch, keine
  zusätzliche Frontmatter-Zeile.
- **Das eingebaute Preset `Claude Code`** (seit 0.37.0 `Claude Code low`, siehe „Zwei eingebaute Presets“) liest seine Modelle aus `DEFAULT_MODELS` in
  `src/config.js`, der einzigen Liste. Es braucht keine Datei: eine kaputte `presets.json`
  blockiert nie einen Claude-Job. Seit 0.21.0 gelten auch Modell und Effort eines Claude-Presets
  (siehe „Gemischte Presets“); ohne Angabe bestimmen die Agent-Dateien beides.
- **Effort der Claude-Agents (0.20.0):** ohne Angabe liefen dieselben Opus-Rollen mal auf `high`,
  mal auf `medium`. Der Effort steht deshalb pro Rolle neben dem Modell (`effort` in
  `project.json`), nicht im Preset: Claude-Presets ändern auch keine Modelle, und die Subagents
  bräuchten sonst kopierte Agent-Dateien pro Worktree wie bei pi. Nötig sind Frontmatter **und**
  Flag, ausprobiert mit Claude Code 2.1.354:

  | Start | Frontmatter | Läuft auf |
  |---|---|---|
  | `claude --agent x` | `effort: high` | medium (ignoriert) |
  | `claude --agent x --effort low` | `effort: high` | low |
  | Subagent einer Session mit `--effort low` | `effort: high` | high |
  | Subagent einer Session mit `--effort low` | keins | low |

  `agentCommand` liest den Wert aus der Agent-Datei des Worktrees und gibt nur bekannte Stufen
  weiter; ohne Datei, Zeile oder gültigen Wert startet der Agent ohne Flag. Kopien für pi lassen
  die Zeile weg. **Grenze:** hat npm-Claude seine Argumente gelöscht, kennt der Resume-Hook den
  Effort nicht, und die Session läuft auf Claudes Standard weiter.
- **Der Job behält sein Preset:** `factory job new --preset` legt es fest, sonst bekommt der Job
  beim ersten `factory job start` das dann aktive Preset, und `board.json` speichert es. Ein
  Resume nimmt immer das gespeicherte, nie das aktive. Sonst würde ein Job mitten im Bau den
  Harness wechseln (Lead in pi, neue Developer in Claude), und nach einem Reboot liefe er
  anders weiter. Preset und Pi werden geprüft, bevor ein Slot belegt oder ein Worktree
  angefasst wird; ein abgelehnter erster Start lässt den Job unverändert in der Queue.
- **Preset pro Projekt (0.23.0):** `factory settings --preset <name> --project` speichert es als `preset` auf
  `board.json`. Nicht in `project.json`: die Presets gibt es nur auf dieser Maschine, ein Name im Git zeigte
  anderswo ins Leere. Nicht als Pfad in `settings.json`: der bricht, wenn das Repo umzieht. Das Board ist
  gesperrt und für Agents tabu, und nur der Manager darf den Befehl ausführen. Reihenfolge: Job, Projekt, Maschine.
- **`--pi off` setzt ein pi-Preset auf `Claude Code low` zurück**, damit das aktive Preset nie einen
  ausgeschalteten Harness braucht. Jobs mit pi-Preset behalten es und werden abgelehnt, bis Pi
  wieder an ist.
- **Subagents über `.pi/agents`-Kopien:** pi-code liest die Agent-Dateien aus `.claude/agents`;
  deren `model:` gilt für Claude. Für einen pi-Job schreibt die Factory bei jedem Start des Leads
  Kopien nach `<job worktree>/.pi/agents/`, in denen die `model:`-Zeile auf das Modell des
  Presets gesetzt ist (und `hooks: {}` ergänzt, siehe „Pi-Subagents im Log“). Die getrackten
  Agent-Dateien bleiben unberührt. Ein `.gitignore` in `.pi/agents/` hält die Kopien aus git,
  ohne eine getrackte `.gitignore` oder `info/exclude` (das alle Worktrees teilen) zu ändern. Ein
  `.pi`-Symlink oder eine getrackte Kopie wird abgelehnt, damit die Factory nie außerhalb des
  Worktrees oder in Dateien des Repos schreibt.
- **Trust nur für den genauen Pfad:** pi lädt Projekt-Agents, Skills und Hooks nur in einem
  vertrauten Ordner, und Agents beantworten keine Dialoge. Die Factory trägt deshalb
  `"<worktree>": true` in `~/.pi/agent/trust.json` ein, für genau den Worktree, in dem der
  pi-Agent läuft (Job- oder Task-Worktree), nie für einen gemeinsamen Elternordner, `$HOME` oder
  das Repo. Andere Einträge bleiben; ein `false` (für den Pfad oder den nächsten Elternordner)
  ist die Entscheidung des Menschen: die Factory ändert es nicht und bricht ab. Geschrieben wird
  mit demselben mkdir-Lock-Mechanismus wie `board.json` (`withLock` in `src/lock.js`), aber in
  einem eigenen Lock-Ordner (`~/.cache/factory/locks/pi-trust.lock`), weil zwei Starts
  gleichzeitig laufen können, auch aus verschiedenen Repos. Einträge werden nie entfernt.
- **No-Push-Hook für beide Harnesses:** pi hat kein Permission-System, pi-code wendet
  `permissions.deny` nicht an, führt aber PreToolUse-Hooks mit Claudes `permissionDecision`
  aus. Der Kit installiert deshalb `.claude/hooks/factory-no-push.mjs` als PreToolUse-Hook auf
  `Bash`: er zerlegt den Befehl wie die Shell in Wörter (Quotes, `;`, `&&`, `|`,
  `$(…)`, `sh -c`) und verweigert `git push`, auch `git -C x push`. Die Deny-Regeln bleiben für
  Claude. Unlesbare Hook-Eingaben (kein JSON) lassen den Hook schweigen, damit ein kaputtes Event
  nie aus Versehen blockiert. Einen Befehl, den der Parser nicht lesen kann (er wirft einen Fehler,
  oder die Verschachtelung ist zu tief), verweigert er dagegen (fail closed), denn unter pi ist der
  Hook der einzige Schutz auf Befehlsebene. `factory doctor` prüft Regel und Hook.
- **Push-Guard auf git-Ebene:** Der Hook liest nur Befehlstext und lässt sich durch Skripte,
  `node -e`, Aliase oder `eval` umgehen. Deshalb bekommt jeder Job- und Task-Worktree vor dem
  Start eines Agents für jeden Remote die Push-URL `/factory-no-push: …` in seine eigene
  `config.worktree` (`guardPushes` in `src/push-guard.js`); jeder `git push` dort scheitert in
  git selbst, egal wie der Befehl aussieht und unter welchem Harness. Eine Push-URL statt einer
  Umgebungsvariable, weil hc-Terminals die Umgebung des Aufrufers nicht erben, und pro Worktree
  statt in der gemeinsamen `.git/config`, weil der Mensch aus dem Haupt-Checkout weiter pushen
  muss. Eine Push-URL aus der gemeinsamen, globalen oder System-Config wird im Worktree mit einem
  leeren `pushurl` zurückgesetzt; danach liest die Factory die wirksamen Push-URLs zurück und
  bricht ab (Exit 3), wenn sie nicht genau die Guard-URL sind (z. B. ein `insteadOf`, das sie
  umschreibt). Den leeren Reset beachtet git erst ab 2.46.0, und erst 2.46.0 bringt die
  `git config`-Subcommands `get`/`set`/`unset` (die alten Modi `--get`, `--add`, `--unset-all`
  sind dort deprecated). Deshalb ist **git 2.46 das Minimum** der Factory: `guardPushes` prüft
  zuerst die git-Version (`src/git-version.js`) und verweigert auf einem älteren oder nicht
  lesbaren git den Start mit Exit 3, bevor es etwas liest oder schreibt, statt sich darauf zu
  verlassen, was ein altes git zufällig tut; `factory doctor` meldet dasselbe unter `tools`
  (Ubuntu 24.04 liefert 2.43: ppa:git-core/ppa). Ein Repo ohne Remote braucht keinen Guard und
  keine Prüfung. `extensions.worktreeConfig` ist für den
  Haupt-Checkout harmlos: er liest dieselbe gemeinsame Config wie vorher, solange dort weder
  `core.worktree` noch `core.bare = true` steht. Genau dann müsste git diese Werte in die
  `config.worktree` des Haupt-Worktrees verschoben haben; die Factory verschiebt die Config des
  Menschen nicht, sondern verweigert den Start und sagt, was zu tun ist. Ebenso, solange die
  Extension aus ist und schon eine `.git/config.worktree` existiert: das Einschalten würde sie für
  den Haupt-Checkout wirksam machen. Schlägt der Guard in einem gerade angelegten Worktree fehl,
  entfernt die Factory ihn wieder, damit der nächste Start ihn neu anlegt. Die Extension wird nie
  wieder ausgeschaltet: der nächste Job braucht sie wieder, `repositoryformatversion` bleibt 0,
  und ein Ausschalten könnte die Worktree-Configs laufender Jobs plötzlich wirkungslos machen. Der
  Guard schützt vor Versehen, nicht vor einem Agent, der ihn absichtlich umgeht (`git push
  <url>`, `git -c remote.<r>.pushurl=…`, Config-Datei ändern); das bleibt Sache von Regeln und
  Hook. `factory doctor` meldet Factory-Worktrees ohne Guard, etwa nach einem neuen Remote.

## Review-Jobs

Ein **Review-Job** lässt bestehenden Code prüfen statt neuen zu bauen:
`factory job new --review <ziel> [--review <ziel>…] "<anfrage>"` (im Manager:
`/factory review src/foo <anfrage>`). Der Job bekommt `review: [...]` im Board, der Lead eine
Zeile `Review: …` in der ersten Nachricht (auch beim Resume). Capability:
`factory/capabilities/cap-review-job-type.md`; Job 014 baute das Audit, Job 018 `fix`.

Ablauf: Lead-Stage `audit`, `type: review`. `factory reviewers <job> audit` wählt Reviewer und
Lanes aus den Zieldateien (ohne die S-Regel) und schreibt `JOB/audit/targets.md`; jeder Reviewer
liest die Zieldateien seiner Lane und schreibt `JOB/audit/review-<key>.md` (`VERDICT: FINDINGS`
oder `VERDICT: CLEAN`, Pflichtabschnitt `## Checked`). `factory findings <job>` sammelt alle
Punkte in `JOB/findings.md` (`F<n>`, Datei, Severity = Abschnitt, Lanes, Decision). Dann der
**Findings-Check**: der Manager hält den Job (`factory hold <job> findings check`), der Mensch
entscheidet je Finding `fix`, `backlog` oder `drop` (`factory findings <job> F2=drop`;
Vorschlag: `fix` für `changes` und `polish`, `backlog` für `follow-up`) und gibt frei
(`factory approve` speichert die Fix-Ids als `approvedFix` im Board, danach sind die
Entscheidungen gesperrt); ein Rework heißt „noch einmal auditieren“
(`audit again – details in <file>`, löscht `approvedFix`). Ohne Fix endet
der Job **audit only**: `factory followups` übernimmt die Backlog-Findings
(`(finding F<n>, <lanes> audit)`), `factory gate` gibt ohne Check und ohne Review-Runde frei,
`factory merge` merged ohne Rebase und vollen Check, legt die Findings unter `## Triage` und
`findings.md` in die History. Der Manager verwirft solche Triage-Zeilen nie: der Mensch hat sie
schon in den Backlog gelegt.

Mit mindestens einem `fix`-Finding baut der Job sie: der Lead bestimmt die Größe aus den
Fix-Findings (die üblichen Regeln, nie XL) und lässt die Spec nach Größe schreiben. Die Spec
deckt nur die Fix-Findings ab, jedes in einem AC als `(F<n>)` genannt; `factory go` prüft das
und nennt mit Exit 3 die fehlenden Ids. Build und Check wie in jedem Job. In jeder Review-Runde
nimmt `factory reviewers` die Lanes der Fix-Findings und den Code-Reviewer dazu (auch bei S) und
druckt `fix findings: F1, F2`; der Lead gibt die Zeile jedem Reviewer mit. Jeder Reviewer liest
`JOB/findings.md` und schreibt `## Findings` mit `- F<n> closed – <wo und wie>` oder
`- F<n> open – <was fehlt>` für die Fix-Findings seiner Lanes (der Code-Reviewer für alle); ein
offenes ist auch ein CHANGES-Punkt. `factory gate` gibt nur frei, wenn die letzte Runde jedes
Fix-Finding mit einer `F<n> closed`-Zeile und ohne `F<n> open`-Zeile bestätigt, und schreibt
`fix findings closed: F1, F2` in `decision.md`. Bei ESCALATE listet der Lead die offenen in
`decision.md`, der Manager zeigt sie dem Menschen. Backlog-Findings landen in der Triage, Fix-
und Drop-Findings nur in `factory/history/<job>/findings.md`.

Entscheidungen (offene Fragen der Spec):
- **Ein einzelner Commit** `C` wird als `C^..C` gespeichert, damit Board und Lead-Nachricht
  sagen, was geprüft wird.
- **Pfad oder Commit?** Ein Ziel mit `..` ist ein Range; sonst ein Pfad, wenn `git ls-files`
  Dateien dafür listet; sonst ein Commit. Pfade gewinnen: Menschen nennen öfter einen Ordner.
- **Ein Range** zählt mit dem heutigen Stand seiner Dateien auf main; seit dem Range gelöschte
  Dateien fallen weg, der Diff des Range ist nur Kontext.
- **Nach „audit again“** gilt die neue Audit-Datei: ein Finding, das keine Datei mehr meldet,
  fällt weg; neue Findings bekommen Ids über allen alten. Gleiche Findings behalten Id und
  Entscheidung.
- **Reihenfolge der Lanes** in `findings.md` wie bei `factory reviewers` (security, ux, ui,
  code, architecture).
- **`## Checked` ist Pflicht** für jede Audit-Datei außer SKIPPED, auch für FINDINGS: so ist
  sichtbar, was ein Reviewer wirklich gelesen hat.
- **Audit-only-Merge**, auch wenn main inzwischen weiter ist: ein Branch ohne eigene Commits
  fügt main nichts hinzu, also gibt es nichts zu prüfen und nichts zu rebasen.
- **Entscheidung nach `factory followups` geändert:** `followups` baut die Finding-Zeilen bei
  jedem Lauf neu aus `findings.md`, eine verworfene verschwindet.
- **Wo steht `(F<n>)`?** Irgendwo in `spec.md`, in einer Klammer, die mehrere Ids und andere
  Verweise halten darf (`(F1, F3)`, `(CAP-AC7, F1)`); die Templates setzen sie in die AC-Zeile.
  `see F2` außerhalb einer Klammer oder `(F12)` für F1 zählen nicht.
- **Code-Reviewer immer dabei**, sobald der Job ein Fix-Finding hat und `project.json` `code`
  kennt: er prüft alle Fix-Findings. Ohne `code` zählen nur die Lanes der Findings.
- **Wessen Zeilen zählen?** Eine `open`-Zeile aus irgendeiner Review-Datei der letzten Runde
  blockiert ein Finding, auch wenn eine andere `closed` sagt. Bestätigen muss es ein Reviewer
  einer seiner eigenen Lanes, wenn mindestens eine davon die Runde geprüft hat (ihre Datei ist
  nicht SKIPPED); eine davon reicht. Sonst würde der Code-Reviewer allein einen Security-Fix
  schließen, den der Security-Reviewer in derselben Runde gar nicht bestätigt hat (Job 021).
  Hat keine eigene Lane die Runde geprüft (kein Reviewer dafür in `project.json`), zählt die
  `closed`-Zeile jedes Reviewers. Nur die letzte Runde zählt, nur Zeilen unter `## Findings`.
- **Die Picks einer Runde stehen auf dem Board** (`reviewerPicks`, Job 027), nicht in
  `integration.md`: die Datei kann jeder Agent schreiben, und eine Runde, die ein Agent von Hand
  anlegt, hatte gar keinen `## Reviewers`-Block. So ließ sich security per SKIPPED umgehen und
  der Code-Reviewer schloss den Security-Fix allein. Nur `factory reviewers <job> <n>` setzt das
  Feld (im Board-Lock); das Gate liest die Picks nur dort und lehnt eine letzte Runde ohne Picks
  ab. Kein Fallback für ältere Jobs: jeder Fallback auf eine Datei öffnet die Lücke wieder, und
  die Abhilfe ist ein Befehl (`factory reviewers <job> <n>`, er überschreibt keine Review-Datei).
- **Das Gate prüft die Lanes am HEAD nach** (Job 029). Die Picks stehen fest, wenn
  `factory reviewers` läuft; Polish committet danach ohne neue Runde und darf auch Dateien
  außerhalb der Task-Zeile ändern. Ein Polish-Commit, der als erster einen Security- oder
  UI-Pfad anfasst, kam so ohne diesen Review durchs Gate. Jetzt rechnet `factory gate` die
  Reviewer des Diffs am HEAD mit derselben Funktion aus wie `factory reviewers` (`diffChoice` in
  `src/affected.js`: `reviewersFor`, Lanes, die S-Regel – nur dort, damit beide nicht
  auseinanderlaufen) und lehnt ab, wenn die letzte Runde einen davon nicht gewählt hat. Die
  Abhilfe ist `factory reviewers <job> <n+1>`, nicht ein zweiter Lauf von Runde n: der würde
  ihre Picks ersetzen, aber ihre SKIPPED-Dateien behalten, und das Gate verlangte dann Reviewer
  von Hand. Eine neue Runde prüft den Polish-Commit mit dem Carry-over und ist eine normale
  Runde (CHANGES ab Runde 2 eskaliert). Eine Lane, die die Runde schon gewählt hat, prüfte das
  Gate nach Polish damals nicht noch einmal (heute: „Runde 2+ nur die betroffenen Lanes“).
  Runde 2+ übernimmt die Picks von Runde 1 nur vom Board (`roundPicks` in `src/board.js`), nie
  aus den Runde-1-Dateien, die jeder Agent auf SKIPPED umschreiben kann; ohne
  `reviewerPicks["1"]` gibt es keinen Carry-over.
- **Runde 2+ nur die betroffenen Lanes** (project-a Lauf 1, Entscheidung des Menschen). Runde 2
  ließ jede Lane von Runde 1 noch einmal laufen; der Architect sagte im Review nie CHANGES.
  `factory reviewers <job> <n>` speichert jetzt neben `reviewerPicks[n]` den HEAD des
  Job-Worktrees (`reviewerHeads[n]`, im selben Board-Lock). Ein zweiter Lauf von Runde n ersetzt
  die Picks, behält aber den HEAD: ihre Review-Dateien bleiben, und ein neuer HEAD würde Commits
  nach dem Review ohne Review durchs Gate lassen (fail closed; ein Rerun vor dem Review kostet
  höchstens eine Runde mehr). Runde n ≥ 2 nimmt Code, die Lanes,
  deren Datei in Runde n−1 CHANGES sagt (oder fehlt bzw. nicht PASS ist, obwohl Runde n−1 sie
  gewählt hat: sonst verlangte das Gate sie in jeder weiteren Runde), die Lanes, die
  `diffChoice` für die Dateien von `reviewerHeads[n−1]...HEAD` wählt (eine Lane mit `paths` nach
  ihren Pfaden, auch wenn sie `always` ist; eine `always`-Lane ohne `paths` nicht), dazu wie
  bisher Fix-Finding-Lanes und ui bei einem Design-Pick. Weil die Runden die Config des Jobs lesen, zählt für `weakenedChecks` jeder Pfad von main, auch
  wenn der Job die Lane auf `always` stellt: sonst nähme ein Job eine `paths`-Lane ohne den
  Menschen aus allen späteren Runden. Das Gate rechnet pro
  Lane mit derselben Funktion (`laneReviews` in `src/review-rounds.js`), damit es nie eine Lane
  verlangt, die die nächste Runde nicht wählt: jede Lane, die der Diff am HEAD braucht, zählt in
  der letzten Runde, die sie gewählt hat; sie braucht dort PASS, und die Commits seit dem HEAD
  jener Runde dürfen sie nicht berühren (dieselbe Regel, `touchedLanes`). Code muss in
  der letzten Runde sein. Das gilt auch für die letzte Runde selbst: ein Polish-Commit in den
  Pfaden einer Lane braucht jetzt eine neue Runde (Code plus die berührten Lanes) – die neue Runde
  ist billig, und Style-Polish geht ohnehin in die Follow-ups. Ein HEAD, der kein sha ist oder
  kein Vorfahre von HEAD (umgeschriebener Branch), gilt als „alles berührt“ (fail closed):
  `factory reviewers` fällt dann auf die alte Regel zurück (Diff plus Picks von Runde 1), das
  Gate verlangt die Lanes jener Runde neu. Nach `factory job rebase` enthalten die Commits seit
  dem HEAD auch die Änderungen von main; es zählen nur Dateien, die auch im eigenen Diff des Jobs
  gegen main stehen (`filesSince`): eine Datei, die der Job wie main lässt, bringt nichts Neues in
  den Merge, und sonst holte jeder Rebase Lanes zurück, deren Pfade nur main geändert hat.
  Boards ohne `reviewerHeads` (Jobs von vor dem Update) behalten die alte Gate-Regel. Die Picks und Heads
  kommen nur vom Board; die Verdicts der Runden liest das Gate wie bisher aus den Dateien.
- **Alte `findings.md`** (Job 014 schlug für alles `backlog` vor) bleiben, wie sie sind: die
  neuen Vorschläge gelten nur für neue Findings.
- **Gate braucht `findings.md`** auch bei einem Review-Job mit Commits, mit gültigen
  Entscheidungen, wie das Audit-only-Gate.
- **Größe** aus den Fix-Findings, nie XL: der Mensch wählt am Findings-Check weniger Fixes.
- **ESCALATE**: der Lead listet jedes offene Fix-Finding (`F<n> open – …`) in `decision.md`; der
  Mensch entscheidet mit einer Rework-Note und setzt die Entscheidung selbst im selben Aufruf:
  `factory rework <job> <note-file> F<n>=backlog`. Der Lead ändert nach dem `go` keine
  Entscheidung mehr (`factory findings` lehnt ab).
- **Freigegebene Fix-Findings auf dem Board** (`approvedFix`, Job 021): `factory approve` im
  Findings-Check speichert die Ids der `fix`-Findings im Board, wie `designPick` beim Design-Check.
  `findings.md` liegt im JOB-Ordner, den Lead und jeder Agent schreiben können: ein Recollect
  hätte ein Finding fallen lassen, ein `F<n>=drop` es still aus dem Job genommen, und das Gate
  hätte nur den Rest geprüft. `board.json` schreibt nur der Manager mit dem CLI, also hält es,
  was der Mensch freigegeben hat. Danach lehnt `factory findings` jede Änderung ab (außer der
  Job wartet wieder auf den Findings-Check); eine spätere Entscheidung setzt nur der Mensch mit
  `factory rework … F<n>=…`, das `approvedFix` mitführt. Nur `fix` steht im Board: `backlog`
  gegen `drop` zu tauschen nimmt nichts aus dem Job (offen als Follow-up).
- **Gate eskaliert statt nur abzulehnen**, wenn `findings.md` nicht mehr zu `approvedFix` passt:
  ein Exit 3 mit Liste ließe den Lead die Datei „reparieren“, also genau die Entscheidung
  treffen, die dem Menschen gehört. `VERDICT: ESCALATE` mit einer Zeile je Unterschied bringt den
  Job zum Menschen, der mit `factory rework … F<n>=…` antwortet. Das Gate prüft dann nichts
  weiter, auch nicht den Audit-only-Weg. Ein Review-Job ohne `approvedFix` (nie mit diesem CLI
  freigegeben) eskaliert ebenso.

## Design-Check

Für UI-Arbeit, deren Aussehen noch offen ist, hält der Job vor dem Plan für einen
**Design-Check**: der Mensch wählt ein gerendertes Artboard, statt dass der Job nach einer Spec
mit angenommenen Antworten baut. Capability: `factory/capabilities/cap-design-stage-for-ui.md`;
Job 015 baut den Kern, Job 020 „Build to design“ und Job 023 „Design triggers“ (unten). Anlass:
project-c 044 (ein „schickeres“ Design nach angenommener Tabelle gebaut und verworfen) und 045
(Entwürfe ungerendert, Artboard von Hand kopiert, der Bau wich davon ab).

Ablauf: `factory job new --design` setzt `design: true`. Der Lead nimmt mindestens M, lässt den
Spec-Writer die Spec mit `## Design brief` schreiben und meldet `design check`. Der Manager hält
den Job (`factory hold <job> design check`, setzt auch `design: true`) und startet den Subagent
`factory-designer`: 2–5 Artboards (`<v>.html` + `<v>.md` mit `Viewport: <w>x<h>`),
`factory design render <job>`, jedes PNG lesen und korrigieren, ein Canvas pro Job. Der Mensch
wählt (`factory approve <job> --design B`, mit Notiz `factory rework <job> <file> --design B`)
oder wünscht Änderungen (`JOB/design/notes-<n>.md`, neue Buchstaben, der Job bleibt gehalten).
Die Wahl kopiert `B.*` nach `chosen.html|png|md`, setzt `designPick: "B"` im Board, der Lead
bekommt `go – design JOB/design/chosen.md` und plant dagegen.

Entscheidungen:
- **Der Manager besitzt die Stage**, nicht der Lead: nur die Manager-Session ist sicher Claude Code
  mit den claude-artifacts-Tools, also läuft der Designer dort, für Claude- und Pi-Leads gleich.
  Der Designer hat keine `tools`-Zeile und erbt so die Tools des Managers (auch MCP), ohne
  `Agent`. Modell-Key `designer` (Default opus); die Presets ändern sich nicht.
- **Auf dem Spec-Check aufgebaut, kein zweiter Mechanismus:** Hold-Grund `design check`,
  `approve`/`rework` mit `--design <v|none>`, Stage zurück auf `spec`. Ohne `--design` lehnen
  beide mit Exit 3 ab, und `factory go` lehnt einen Design-Job ohne Wahl im Board ab: kein Agent
  kann die Stage überspringen. Nur das ausdrückliche Wort des Menschen (`--design none`) verzichtet
  darauf.
- **Die Wahl steht im Board, nicht in einer Datei** (Job 019): `designPick` (Buchstabe oder
  `none`) setzen nur `approve`/`rework --design`, im Board-Lock, nachdem `chosen.*` geschrieben
  sind; `factory hold <job> design check` entfernt es. `factory go` prüft nur dieses Feld, denn
  jeder Agent kann `chosen.md` schreiben; `chosen.md` bleibt die Eingabe des Leads. Eine Wahl
  mit dem Code von 015 (nur `chosen.md`) zählt nicht: der Job wird neu gehalten und neu gewählt,
  ein Fallback würde die Lücke wieder öffnen. Dasselbe gilt seit Job 022 für `pickState`
  (`factory reviewers`, `factory gate`): auch dort zählt nur `designPick`.
- **Auch der Spec-Check steht im Board** (Code-Review 2026-12-14): `specApproved` setzen nur
  `approve`/`rework` im Spec-Check, `hold <job> spec check` entfernt es. `factory go` lehnt einen
  Job in Stage `spec` (bei einem Review-Job, der seine Fix-Findings baut, `audit`) ohne das Feld ab, wenn er einen Spec-Check braucht (`specCheck` im Board
  oder Größe L in `JOB/status/lead.json`). Die Größe schreibt der Lead selbst: das stoppt Fehler,
  keinen Lead, der über die Größe lügt. Ein Design-Job ist ausgenommen (der Design-Check mit
  `designPick` ersetzt den Spec-Check), ebenso ein Job in `waiting` (er hat `go` schon passiert).
- **Nur plain files** (Job 019, Hard Links seit dem Code-Review 2026-12-14): was das CLI in `JOB/design/` hasht, liest oder kopiert
  (`<v>.html|md|png`), prüft es vorher mit `irregularFiles` (`isPlainFile`, ein `lstat` mit `nlink` 1). Ein
  Symlink (z. B. `B.png -> ~/.ssh/id_ed25519`), ein Ordner oder ein FIFO wird abgelehnt, bevor
  etwas gelesen wird; ein FIFO blockiert so nie. Eine Wahl löscht alte `chosen.html|png` vor dem
  Kopieren (`COPYFILE_EXCL`), `chosen.md` ersetzt ein Rename: nie wird durch einen alten Link
  geschrieben. Seit dem Code-Review 2026-12-14 prüft die Kopie die geöffnete Datei noch einmal
  (`copyPlainFile`/`readPlainBytes`: `O_NOFOLLOW`, `fstat`, `nlink` 1), so dass kein Link
  zwischen Prüfung und Kopie untergeschoben werden kann; gegen das Überspringen schützt weiter
  das Board-Feld.
- **Auch die Ordner sind echt** (Job 022): `JOB` und `JOB/design` müssen echte Ordner sein
  (`irregularDesignDir` in `src/design.js`, ein `lstat`: kein Symlink, auch nicht auf einen
  Ordner, keine Datei, kein FIFO), bevor `factory design render`, eine Wahl, der Gate-Check von
  `chosen.md` und die History-Kopie in `factory merge` etwas im Ordner lesen oder schreiben. Ein
  verlinkter Ordner (`JOB/design -> ~/`) lässt jede Datei-Prüfung bestehen, denn die Dateien
  darin sind regulär; ohne die Ordner-Prüfung würde eine Wahl `chosen.*` dort schreiben und
  `factory merge` sie in git kopieren. Render und Wahl enden mit Exit 3
  (`JOB/design is not a real folder (a symlink, file or FIFO): …`), `factory merge` merged weiter,
  behält kein `chosen.*` und warnt. Ein fehlendes `JOB/design` ist kein Problem.
  Seit Job 026 gilt das auch für `factory/jobs` (`irregularJobDir` in `src/repo.js`, von
  `irregularDesignDir` zuerst gefragt) und für die History-Kopie von `spec.md`, `plan.md`,
  `findings.md`, `decision.md`, `follow-ups.md` und `lessons.md`: `factory merge` kopierte sie
  mit `exists` + `copyFile`, die beide Symlinks folgen, so dass ein `JOB/spec.md ->
  ~/.ssh/id_ed25519` in git landete und ein FIFO den Merge blockierte. Jetzt kopiert er nur
  plain files (`readPlainBytes` mit `O_NOFOLLOW`, dann `writeFile` mit `wx`; seit dem Code-Review
  2026-12-14 vergleicht er vorher und nachher Gerät und Inode von `factory/jobs`, `JOB` und
  `JOB/design` (`jobFolderIds`) und behält bei einer Änderung nichts. Node hat kein `openat`:
  ein Tausch hin und wieder zurück genau während des Lesens bleibt eine bekannte Grenze) aus einem echten
  `factory/jobs` und `JOB` in einen frisch geleerten `factory/history/<job>/` (`rm` folgt keinem
  Link, ein dort gepflanzter Link oder eine alte Datei verschwindet). Follow-ups und Lessons
  liest er aus den behaltenen Kopien, nie aus `JOB`: in Backlog und `factory/lessons.md` kommt
  nur, was auch im History-Commit steht. Eine unpassende Datei oder ein verlinkter Ordner ist
  kein Abbruch, sondern ein Skip mit Warnung: der Merge läuft weiter, die Merge-Queue bleibt in
  Bewegung, und der Mensch sieht die Warnung (wie 022 für `JOB/design`).
  Job 028 schließt drei Lücken, die 026 offen ließ. Erstens liest der Full-Check-Gate von
  `factory merge` `JOB` und dessen `check-<n>.json` vor jeder Ordner-Prüfung: ein verlinktes
  `JOB` oder `factory/jobs` mit einem gepflanzten grünen Check öffnete den Gate. Jetzt fragt der
  Gate zuerst `irregularJobDir` und endet bei einem Link mit Exit 3 (`… factory merge reads no
  check from it …`), ohne Rebase an den Lead, denn ein Rebase repariert keinen Ordner; ein
  `check-<n>.json`, das keine reguläre Datei ist, zählt als fehlend (ein FIFO blockiert nie).
  Ein Branch, der nichts hinzufügt (Audit-Job), braucht keinen Check und merged wie in 026 mit
  Warnung. Zweitens folgt `rm(factory/history/<job>)` einem verlinkten `factory/history` und
  löschte `<ziel>/<job>` außerhalb von REPO: `factory/history` muss fehlen oder ein echter Ordner
  sein und `factory` selbst ein echter Ordner, geprüft vor `git merge` (Exit 3). Der Job-Branch
  kann `factory`, `factory/history` oder `factory/capabilities` zum Link machen, und `git merge`
  würde den echten Ordner in REPO dadurch ersetzen (und die ignorierten `factory/jobs` und
  `factory/board.json` darin löschen): deshalb prüft `factory merge` vor dem Merge mit
  `git cat-file -t <tip>:<pfad>`, dass jeder davon am Tip ein Tree ist, sonst Exit 3. Dasselbe
  gilt für jeden Symlink unter `factory/` am Tip (`git ls-tree -r`: Modus `120000`; ein
  verlinktes Capability-Dokument würde sonst mit `Status: done` seinen Zielinhalt in git
  schreiben) und für jeden Pfad am Tip, den REPO ignoriert und main nicht trackt
  (`git check-ignore --no-index -z --stdin` in REPO über den ganzen Tree, nicht nur `factory/`):
  `git merge` behandelt ignorierte Dateien als entbehrlich und würde alle Job-Ordner oder die
  Logs in `factory/log/` löschen, das Board ersetzen, `factory/log.on` einschalten oder die `.env`
  des Menschen überschreiben. `factory/jobs` und `factory/board.json` werden auch ohne
  passende `.gitignore`-Zeile abgelehnt. Ebenso eine Datei am Tip, wo REPO einen Ordner nur
  mit ignorierten Dateien hat (`secrets` über `secrets/prod.key`): der Ordnername passt auf kein
  Muster, aber der Merge würde die Dateien darin löschen; `git ls-files --others --ignored
  --exclude-standard` in REPO findet sie. Was main trackt, ist für git nicht ignoriert und merged
  normal, auch wenn es zu einem Ignore-Muster passt. Seit 2026-12-15 liest der Check auch die
  `.gitignore`-Dateien des Branches (am Tip, in einem Scratch-Ordner): eine Datei, die main ignoriert
  und der Branch selbst wieder erlaubt (`!.env.example`), merged, wenn REPO an dem Pfad nichts hat
  und kein Vorfahre des Pfads in REPO eine Datei oder ein Link ist. Alles unter `factory/` und alles,
  was REPO selbst hat, bleibt verboten. Verworfen: jeden Pfad durchlassen, den REPO nicht hat; dann
  käme ein committetes `factory/log.on` durch, und die Garantie, dass nur `factory log on` das
  Logging einschaltet, wäre weg. Gemerged wird der geprüfte
  `tip`, nicht der Branch-Name, damit kein späterer Commit ungeprüft durchrutscht; das
  Capability-Dokument liest und schreibt `factory merge` nur als Plain-File. Nach
  `git merge` prüft er `factory/history` noch einmal (dann `git merge --abort`, Exit 3); auch
  das `rm` beim Abbruch läuft nur auf einem echten Ordner. Drittens besteht ein Hardlink (`ln ~/.ssh/id_ed25519 JOB/spec.md`)
  den `lstat`-Test, denn er ist eine reguläre Datei: was in git geht (History-Dateien und
  `chosen.*`), muss `isPlainFile` erfüllen, also regulär mit `nlink` 1 sein. Eine Warnung für
  jede übersprungene Art (`is not a plain file (a symlink, hard link, folder or FIFO)`) statt
  einer eigenen für Hardlinks hält Meldungen und Tests einfach. `isRegularFile` selbst lässt
  Hardlinks weiter durch: der Design-Check hasht und liest Artboards nur, in git kommt davon nur
  `chosen.*`.
- **Die Wahl braucht einen aktuellen Render:** `render.json` hält pro Artboard den `sha256` des
  gerenderten HTML; ein danach geändertes, nie oder fehlerhaft gerendertes Artboard wird
  abgelehnt (`render B again: factory design render <job>`). So steht eine Wahl nie auf einer
  bloßen Beschreibung.
- **Platzhalter über Umgebungsvariablen:** `{html}`, `{png}`, `{width}`, `{height}` werden zu
  `${FACTORY_DESIGN_HTML}` usw., die Werte kommen in die `env` von `ctx.sh`, nie in den
  Befehlstext. Ein Pfad mit Leerzeichen, Quotes oder `$` wird so nie als Shell-Code gelesen;
  der Autor des Befehls quotet den Platzhalter selbst (`"file://{html}"`).
- **Das CLI schreibt `canvas.html`** bei jedem Render aus den PNGs: es passt immer zu den Renders
  und existiert auch ohne claude-artifacts. `render.log` hält die Ausgabe des letzten Laufs, die
  Meldung zeigt nur deren Ende.
- **Kein eingebauter Renderer**, denn das CLI hat keine Runtime-Abhängigkeiten. Das Projekt
  setzt `design.render` (z. B. Playwrights `screenshot`-CLI); es läuft in REPO, weil die
  Artboards statische Dateien sind und REPO die installierten Tools des Menschen hat. Ohne
  `design.render` geht nur `--design none`.

**Build to design (Job 020).** Nach der Wahl ist das Artboard für den Rest des Jobs bindend: der
Lead macht aus `chosen.md` ein `[e2e]`-AC mit den Größen des Artboards (aus den computed styles
am `Viewport:` geprüft) und ein `[review]`-AC, der Plan nennt in `## Design reference` das
Artboard als Referenz der UI-Tasks und verteilt die `New token:`-Zeilen, der Developer baut gegen
`chosen.html`/`chosen.png`.

Entscheidungen:
- **Der Pick-Zustand an einer Stelle:** `pickState` in `src/design-chosen.js` entscheidet
  `picked`, `waived` oder `missing` für `factory reviewers` und `factory gate`, und zwar nur aus
  dem Board-Feld `designPick` (Job 019): ein Buchstabe ist `picked`, `none` ist `waived`, alles
  andere `missing`. Der `chosen.md`-Fallback (für die Merge-Reihenfolge von 019 und 020) ist seit
  Job 022 weg: jeder Agent kann `chosen.md` schreiben, und `Picked: none` würde aus einer
  fehlenden Wahl einen Verzicht machen und den ui-Review streichen. `chosen.md` bleibt die
  Eingabe des Leads und der Beleg in der History. `factory gate` meldet eine fehlende Wahl als
  `has no pick on the board` und bei einem echten Pick ein fehlendes `chosen.md` (oder einen
  unechten Ordner) als `JOB/design/chosen.md is missing`.
- **Der ui-Review ist erzwungen, nicht nur empfohlen:** `factory reviewers` wählt ui bei einem
  echten Pick immer, egal welcher Diff und auch ohne `ui` in `project.json`; `factory gate`
  lehnt einen Design-Job ohne Wahl im Board ab, bei einem echten Pick auch ohne `chosen.md` und
  mit einem SKIPPED `review-ui.md` der letzten Runde. Ein Prompt allein würde bei einem Diff
  ohne UI-Pfade still übersprungen. Ein verzichtetes Design (`Picked: none`) läuft wie jeder Job.
- **`chosen.*` in der History, in git:** `factory merge` kopiert die regulären Dateien unter
  `chosen.html`, `chosen.png`, `chosen.md` nach `factory/history/<job>/design/` im
  Merge-Commit; ein Symlink wird nie gelesen und nie kopiert (Warnung), aus einem unechten
  `JOB/design` (oder `JOB`) wird nichts kopiert (Warnung, Job 022). Beim verzichteten Design
  bleibt `chosen.md` als Beleg des Verzichts.
- **Eine `design question` geht über den Manager zum Menschen:** einen Wert, den der Developer
  nicht treffen kann, rundet er nie still auf eine nahe Stufe. Developer → Lead
  (`## Design questions` in `integration.md`) → Manager → Mensch; die Antwort steht wörtlich in
  `JOB/design/answer-<n>.md` und kommt per `hc send` zum Lead. Kein neuer CLI-Befehl, der Job
  wird nicht gehalten, andere Tasks laufen weiter.
- **Kein Pixel-Diff im CLI:** es hat keine Runtime-Abhängigkeiten, und Abweichungen in Größe,
  Hierarchie und Abstand beurteilt der ui-Reviewer aus `JOB/screenshots/` neben `chosen.png`
  besser als eine Schwelle.

**Design triggers (Job 023).** Der Design-Check startet auch ohne `--design`: auf drei Wegen.
Der Lead erkennt eine offene Look-Frage in der Anfrage (die Regel heißt im Template **open look
choice**: „schicker“, ein neues Layout, Varianten, „A oder B“ beim Aussehen, X zeigen oder
nicht), nimmt mindestens M, lässt den `## Design brief` schreiben und meldet `design check`; der
Manager setzt mit `factory hold <job> design check` das Flag. Eine Backlog-Zeile mit `(design)`
wird über `factory next` ein Design-Job, und ein Capability-Feature mit `Design: yes` bekommt den
Key über `factory capability add`; der Capability-Planner schreibt die Zeile für Features mit
offener Look-Frage. `/factory setup` schreibt für ein Projekt mit UI `## Design` in
`factory/architecture.md` und `design.render` in `project.json`.

Entscheidungen:
- **Die Regel des Leads statt einer Prüfung im CLI:** ob eine Anfrage das Aussehen offen lässt,
  ist ein Urteil über Sprache und Geschmack, das das CLI nicht lesen kann. Das CLI erzwingt nur,
  was am Board hängt: `factory go` lehnt weiter jeden Job mit `design: true` ohne `designPick` ab.
- **Der Tag-Key `design` hat keinen Wert und steht als letzter** (`cap`, `after`, `design`): so
  bleibt das 0.9.0-Format, und `after:` liest `, design` nicht als Teil des letzten Titels.
  `(design: yes)`, `(Design)` oder `design` an anderer Stelle stoppen `next` laut, statt still
  keinen Design-Job zu machen.
- **`Design: yes|no` streng:** `factory capability add` lehnt jeden anderen Wert ab
  (`Design: must be yes or no, not "Yes"`, Exit 3, Backlog unverändert); ein stilles `Yes`, das
  den Design-Check verliert, wäre schlimmer als eine klare Meldung. Gestartete Features prüft es
  nicht, ihr Abschnitt bleibt wörtlich.
- **Doctor-Hint statt Check:** `factory doctor` meldet
  `hint: this repo has a UI but factory/project.json has no design.render: …`, schlägt aber nie
  fehl, denn ein Repo ohne Design-Jobs braucht keinen Renderer. „Hat eine UI“ heißt: eine
  `ui`-Reviewer-Regel, `screenshots` oder ein `e2e`-Befehl in `project.json`; `factory init`
  setzt `screenshots` schon für ein Playwright-Repo.
- **Ein Test über die ganze Stage:** `test/design-flow.test.js` läuft von `job new --design` über
  Hold, Render, Pick, `go`, `reviewers`, `gate` bis `merge` mit `chosen.*` in der History.

## Manager-only Commands

**Job 024.** Die Entscheidungen des Menschen (approve, rework, hold, Capability freigeben,
Findings entscheiden, Design wählen) stehen in `factory/board.json` und kommen von den Befehlen,
die sie setzen. Bis dahin hielt nur eine Prompt-Regel einen Lead, Developer oder Subagent davon
ab, `factory approve <id> --design B`, `factory rework <id> <note> F1=drop` oder
`factory capability approve` selbst aufzurufen oder `board.json` mit Write/Edit zu schreiben.
Jetzt gibt es zwei Guards.

**Der Manager-Check im CLI** (`src/manager.js`, `assertManager`): `factory approve`, `rework`,
`hold`, `capability approve`, `factory findings <id>` mit mindestens einer `F<n>=…`-Entscheidung
(und später weitere, zuletzt `factory panel`) vergleichen `HC_TERMINAL_ID` mit `managerAddress` im Board.
- `HC_TERMINAL_ID` leer oder nicht gesetzt (die eigene Shell des Menschen) → erlaubt; gleich
  `managerAddress` → erlaubt; sonst Exit 3 mit einer Meldung, die Terminal und Manager nennt und
  sagt, dass der Agent an den Manager berichten soll. Ohne `managerAddress` (oder ohne Board)
  heißt es: erst `/factory` im Terminal des Managers.
- Der Check kommt nach den Usage-Prüfungen und `repoRoot`, vor jedem anderen Lesen, Schreiben,
  git-Aufruf oder `hc send`. Er liest das Board ohne Lock (`readBoard`), damit eine Ablehnung
  nie auf einen fremden Lock wartet.
- `factory findings <id>` ohne Entscheidungen bleibt offen: der Lead sammelt damit die Findings.

**Der Board Guard** (`.claude/hooks/factory-board-guard.mjs`, PreToolUse, Matcher
`Write|Edit|MultiEdit|NotebookEdit`) lehnt Write/Edit auf einen Pfad ab, der auf
`/factory/board.json` endet (nach `..` und Symlinks), wenn ein Agent schreibt.
- **Agent heißt: Session in einem Worktree oder Subagent**, nicht `HC_TERMINAL_ID` ≠
  `managerAddress`. Nach einem Reboot steht im Board noch die alte Adresse; der neue Manager
  setzt seine eigene mit `factory manager claim` (Skill-Schritt 2; der Befehl schreibt unter dem
  Board-Lock, der Manager braucht dafür kein Edit auf `board.json` mehr). Ein Vergleich mit
  `managerAddress` würde genau diese Übernahme sperren. `factory manager claim` läuft nur im
  Main-Checkout (Exit 3 im Worktree) und verweigert eine Adresse, die noch ein lebendes Terminal
  ist, ohne `--takeover` (Exit 3: erst den Menschen fragen). Hat ein anderer Claim die Adresse
  zwischen Prüfung und Schreiben geändert, endet er mit Exit 3 (noch einmal ausführen). Leads und
  Developer laufen immer in einem Worktree (dort ist `.git` eine Datei), Subagents erkennt der
  Hook an `agent_id` im Event oder an `PI_CODE_SUBAGENT=1`. Die Subagents des Managers
  (capability-planner, designer) dürfen damit das Board auch nicht per Write/Edit schreiben; sie
  brauchen es nicht. Die Manager-Befehle sperrt das nicht (siehe Grenzen).
- **Ein Main-Checkout mit `.git`-Datei** (Submodule, `git worktree add`) zählt als Agent: dort
  wird auch das Edit des Managers auf dem Board abgelehnt. Der Manager läuft im Checkout mit
  `.git`-Ordner.
- **Fail closed:** wirft die Prüfung eines Board-Pfads einen Fehler, lehnt der Hook ab. Nur
  unlesbare Eingabe (kein JSON) lässt er durch, wie factory-no-push.
- **Auch für pi:** pi hat kein Permission-System, nur PreToolUse-Hooks schützen einen pi-Agent.
  pi-code prüft den Matcher gegen den pi-Namen (`write`, `edit`) und den übersetzten
  Claude-Namen; der Hook versteht auch die rohe pi-Form (`path` statt `file_path`).
- `factory init`/`factory update` installieren Skript und Eintrag in `.claude/settings.json`
  einmal (wie den no-push-Hook), `factory doctor` prüft beides (`board guard`).

**Grenzen.** Beide Guards halten Versehen und einfache Prompt-Injection auf, keinen Agent, der
sie mit Bash umgeht:
- **Schreiben über Bash** (`> factory/board.json`, `sed -i`, `cp`, `mv`, `jq`, ein Skript) sieht
  der Hook nicht; ein Hook auf Befehlstext bleibt best effort (Lehre aus dem no-push-Hook).
  Eine echte Garantie bräuchte etwas außerhalb der Reichweite des Agents, wie den
  git-Push-Guard.
- **Eine gefälschte Umgebung** (`env -u HC_TERMINAL_ID factory approve …` oder
  `HC_TERMINAL_ID=<Manager> …`) kommt am CLI-Check vorbei.
- **Die Subagents des Managers** (capability-planner mit Bash und WebFetch, designer) erben
  dessen `HC_TERMINAL_ID` und kommen so am CLI-Check vorbei; der Hook hält nur ihr Write/Edit auf
  das Board auf. Eine Prompt-Injection über WebFetch im Planner könnte also `factory approve`
  aufrufen.
- **Den Hook abschalten:** ein Agent kann per Edit `.claude/hooks/factory-board-guard.mjs` oder
  `.claude/settings.json` in seinem Worktree ändern; der Hook läuft aus dem Projektordner der
  Session (`$CLAUDE_PROJECT_DIR`), also aus dieser Kopie.
- **Nicht geschützt** sind andere Befehle, die Board oder main ändern: `factory merge`, `next`,
  `job new|start`, `split`, `cleanup`, `capability new|add`. Sie bleiben vorerst offen; ein
  eigener Job kann sie dazunehmen.

## Onboarding und Intake

Spec: `docs/superpowers/specs/2026-12-14-onboarding-intake-design.md`. Quelle ist das Konzept
`docs/concepts/onboarding.md`, das nur aus der README entstand; die Lücken wurden am Code
geprüft. Change 1 betrifft Setup und Kontextdateien, Change 2 Feature-Intake, Briefs und
`/factory discover` (unten).

Was die Analyse fand:
- **Setup eines neuen Tools** fragte Zweck, Stack und Features in einer Nachricht, schlug „einen
  aktuellen, langweiligen“ Stack vor, ohne Alternativen und ohne Anti-Goals.
- **Setup eines Repos mit Code** fragte den Menschen gar nichts; `architecture.md` hatte kein
  „kopiere das / kopiere das nicht“ und keine Stellen mit versteckten Contracts.
- **Wissen:** `factory/lessons.md` und `## architecture.md update` gab es schon. Es fehlten das
  Warum und Was des Produkts, Anti-Goals, ein Glossar und Entscheidungen, die kein späterer Job
  wegräumen darf.
- Die Weiche leeres Repo / Repo mit Code gab es schon (`components: {}` im Skill); dafür braucht
  es keine CLI-Änderung.

Entscheidungen:
- **Drei Kontextdateien:** `factory/product.md` (Warum und Was: Purpose, Users, Core flows,
  Rules, Anti-goals, Glossary, höchstens etwa zwei Seiten), `factory/decisions.md` (ein Eintrag
  pro Entscheidung, neueste zuletzt: was statt was, warum, wie schwer umkehrbar, Quelle) und
  `factory/architecture.md` (Wie) mit neuem `## Patterns`: Dateien, die neuer Code kopiert,
  Patterns, die er nicht kopiert, Careful Zones (externe Consumer, versteckte Contracts) und
  was die Tests wirklich sind. Die Formate stehen in `.claude/skills/factory/intake.md`.
- **Weder `factory init` noch `factory update` schreibt `product.md` oder `decisions.md`.** Ein
  leeres Template aus `init` würde „lies es, wenn es existiert“ immer wahr machen, und eine leere
  Datei wäre von einer fehlenden nicht zu unterscheiden. `/factory setup` schreibt sie ausgefüllt;
  `PROJECT_FILES` bleibt, nur das Architecture-Template bekommt `## Patterns`.
- **Nur vier Leser:** der Manager, der Capability-Planner, der Spec-Writer und der Architect lesen
  `product.md` und `decisions.md`, wenn es sie gibt. Developer, Reviewer, Approver, Designer und
  Lead nicht: jede Zeile kostet Tokens in jedem Job, und Spec und Plan tragen weiter, was davon
  für den Job zählt. Spec und Plan widersprechen den Dateien nie, ohne es zu sagen.
- **`## decisions.md update`** im Plan oder Review des Architects, wie `## architecture.md
  update`: der Developer des Tasks hängt den Eintrag an. Der Planner schreibt nur sein Dokument;
  eine Entscheidung des Menschen beim Capability-Check trägt der Manager selbst ein.
- **`factory-recon`**, ein read-only Subagent des Managers (Read, Grep, Glob, Bash nur zum Lesen;
  Modell-Key `recon`, Default sonnet, über `models.recon` änderbar, keine Preset-Rolle: `ROLES`
  bleibt bei 9). Er antwortet auf einen Fokus in höchstens etwa 40 Zeilen mit Dateipfaden. So
  fragt der Manager den Menschen nie, was der Code beantworten kann, und hält seinen eigenen
  Context klein.
- **Die Intake-Regeln stehen in `intake.md` im Skill-Ordner des Managers**, nicht in einem
  eigenen Skill (jeder Skill in `.claude/skills/` ist auch für Leads und Developer sichtbar) und
  nicht in `SKILL.md` (das kostet den Manager in jedem Turn Tokens). `SKILL.md` verweist nur
  darauf. Aus demselben Grund stehen die drei Setup-Fälle seit 2026-12-15 in `setup.md`.
- **Seltene Abläufe des Managers stehen in eigenen Dateien neben `SKILL.md`** (seit 2026-12-15,
  project-a Lauf 1: jedes getippte `/factory …` lädt `SKILL.md` neu). `capabilities.md`,
  `review-jobs.md`, `design-check.md`, `triage.md`, `pick-job.md` und `name.md`; `SKILL.md`
  nennt jede Datei in `## Rare flows` mit ihrem Trigger („On <trigger>: read … and follow it.“)
  und bleibt unter 16 000 Zeichen (`test/templates.test.js`). Die `after:`-Regel steht einmal in
  `SKILL.md` („Feature texts and notes“), weil der Manager Backlog-Zeilen an mehreren Stellen
  schreibt.
- **`/factory setup` hat drei Fälle:**
  - *Leeres Repo:* eine offene Runde ohne Optionen (Problem, Users, kleinste nützliche Version,
    Anti-Goals), bis zu 3 Runden mit Empfehlungen, dann 2–3 Ansätze mit Trade-offs; der Mensch
    wählt. Vor der Wahl keine Datei. Danach `product.md`, `architecture.md`, `decisions.md`,
    Backlog, Commit, Walking Skeleton wie bisher.
  - *Repo mit Code:* zuerst 2–3 Recon-Läufe parallel, bei einem großen Repo nur die oberste
    Ebene und die Bereiche der nächsten Features. Eine Zusammenfassung von etwa 10 Zeilen („is
    my picture right?“), dann bis zu 3 Runden nur zu dem, was nicht im Code steht. Dann die drei
    Dateien und Project Setup; der Mensch liest die Dateien wie Code, dann Commit und danach
    `factory doctor` (dessen „committed“-Check schlüge vor dem Commit fehl).
  - *Schon eingerichtet* (`architecture.md` ausgefüllt, etwa project-c): nur was fehlt
    (`product.md`, `decisions.md`, `## Patterns`), Recon und Fragen nur dafür.
  - Die Weiche ist die `## Stack`-Zeile des Templates: steht sie noch in `architecture.md`, ist
    nichts eingerichtet. Ein ausgefülltes `architecture.md` gewinnt immer, auch bei
    `components: {}` (ein neues Tool vor dem Merge des Walking Skeleton): ein zweiter Lauf
    wiederholt keine Runden, überschreibt `architecture.md` nicht und startet kein zweites
    Walking Skeleton.
- **`AskUserQuestion` nur ohne laufenden Lead:** der Dialog blockiert die Session, und herdr lehnt
  dann die Reports der Leads ab. Sonst fragt der Manager in Klartext.

### Feature-Intake (Change 2)

Was die Analyse fand: `--spec-check`, `--design`, der Tag `(spec check)` und der Spec-Check bei L
gab es schon. Die echte Lücke: der Manager klärt vor `job new` nichts, und die Annahmen eines
normalen M-Jobs bleiben bis zum Review stumm.

Entscheidungen des Menschen (2026-12-14):
- **`/factory <feature>` startet wie bisher.** Wirkt die Anfrage unklar oder groß (ein neuer
  User-Flow, eine Änderung am Datenmodell oder an einem Contract, Security, eine vage Idee) und
  hat der Mensch nicht „start“ gesagt, fragt der Manager in einem Satz: „Clarify first
  (`/factory discover`) or start now?“. Backlog-Zeilen und der Autopilot fragen nie: dort
  antwortet kein Mensch. Der Mensch wählte das statt „nur auf `/factory discover` klären“ und
  „immer selbst klären“; ein klarer Request bleibt ein Befehl.
- **`/factory discover <idea>` klärt immer:** Recon des berührten Codes, Runden nach
  `intake.md`, dann ein Brief `factory/briefs/<slug>.md` (eine Seite: Goal, Decisions,
  Anti-goals, Acceptance mit `B1`, `B2`, …, Code, Assumptions, Open questions). Ein Job: eine
  Backlog-Zeile `(brief: <slug>)`, die Einträge in `decisions.md`, ein Commit der drei Dateien;
  „start now“ setzt die Zeile nach oben und ruft `factory next`. Mehr als ein Job:
  `/factory capability` mit der Zeile `Brief: <path>` für den Planner, der Entscheidungen und
  Anti-goals ins Capability-Dokument trägt und den Pfad unter `## Goal` nennt (die Leads der
  Features lesen das Dokument, nicht den Brief).
- **Backlog-Zeile statt `job new --brief`:** ein Brief landet committet in `factory/briefs/`
  und als Zeile mit Tag `brief: <slug>` im Backlog, nicht direkt in einem Job
  (`JOB/brief.md`). So lassen sich mehrere Features im Voraus klären und im Backlog ordnen, und
  `factory next` und der Autopilot reichen den Brief ohne neuen Schritt weiter. Lead, `next`
  und `go` lesen ihn wie das Capability-Dokument über seinen REPO-Pfad
  (`Brief: <REPO>/factory/briefs/<slug>.md.` in der ersten Nachricht). Committet ist er, damit
  jede Änderung in git sichtbar wird und eine spätere Zeile oder Capability auf ihn verweisen
  kann. `cap` und `brief` stehen nie zusammen: die Zeilen einer Capability
  kommen aus `factory capability add`, ihr Brief ging an den Planner.
- **Der Spec-Check bleibt, die Lektüre wird kurz:** ein Job mit Brief behält den Spec-Check bei L
  (und bei M mit `spec check`), aber der Manager zeigt nur `## Beyond the brief` am Ende der Spec:
  ACs ohne `B`-Bezug, Entscheidungen, die der Brief nicht trifft, Annahmen. Abgelehnt: der Brief
  ersetzt den Spec-Check (eine Änderung am Gate von `factory go`); was die Spec über den Brief
  hinaus festlegt, soll der Mensch weiter sehen.
- **`(B<n>)` in der Spec:** Spec-Writer und Architect machen aus jedem `B<n>` ein AC mit `(B<n>)`
  in einer Klammer, wie `(F<n>)` bei Review-Jobs; `factory go` liest den Brief aus REPO und
  stoppt mit Exit 3, solange eins fehlt. Das ist eine Hilfe zur Vollständigkeit, kein Schritt,
  den kein Agent überspringen kann: der Brief ist committet, also zeigt sich jede Änderung durch
  einen Agent in `git status` und im Diff. Die B-Ids aufs Board zu kopieren, brächte ein Feld für
  wenig Gewinn.
- **Der Lead ändert seine Größenwahl nicht:** der Brief bindet Entscheidungen, Anti-goals und
  ACs, nicht die Größe. Ein Job mit Brief, den der Lead XL schätzt, wird wie bisher geteilt; der
  Split-Schritt gibt dem Planner die `Brief:`-Zeile mit.
- **Der Brief einer gestarteten Zeile (`- [x]`) bleibt unverändert:** der Job baut gegen ihn.

Nicht aus dem Konzept übernommen:
- Cross-Model-Critic über pi, ein Spike-Jobtyp, `factory/specs/<domain>.md` mit Spec-Sync beim
  Merge, `/factory audit-context` und ein Panel-Chip: später oder nie; jedes brächte eine Stage,
  ein Gate oder eine Config ohne echten Anlass.
- Briefs als ungetrackte Dateien in REPO: eine Änderung daran zeigte sich nirgends, und eine
  spätere Zeile oder Capability könnte sich nicht auf einen festen Stand verlassen. Committet
  zeigt git jede Änderung.

## Follow-ups aus Onboarding und Intake (2026-12-15)

Spec: `docs/superpowers/specs/2026-12-15-backlog-followups-design.md`.

- **`decisions.md` mit `merge=union`:** Der Kit legt `factory/.gitattributes` mit
  `/decisions.md merge=union` an, eine verwaltete Datei wie `factory/.gitignore`. Zwei Jobs, die
  je einen Eintrag ans Ende hängen, mergen so ohne Konflikt, in `factory merge` und im
  `factory job rebase` des Leads. Union behält beide Seiten; für eine Datei, an die nur angehängt
  wird, ist das richtig. Abgelehnt: eine Zeile in der `.gitattributes` des Projekts (eine
  fremde Datei, die `update` zusammenführen müsste), `.git/info/attributes` (lokal, unsichtbar,
  kommt bei einem Clone nicht mit) und nur eine Warnung in `factory overlap` (der Konflikt bliebe).
- **`factory merge` listet neue Entscheidungen:** jede `## `-Überschrift, die der Merge zu
  `factory/decisions.md` hinzufügt, als Zeile `decisions.md: …` (`decisions` in `--json`); der
  Manager zeigt sie dem Menschen. Ein Eintrag aus einem `## decisions.md update` des Architects
  bleibt so nicht unbemerkt. Kein Halt vor dem Merge: der Mensch kann den Eintrag danach ändern.
- **Recon und Planner nur read-only:** Beide sind Subagents des Managers, bekommen also
  `Bash(factory *)` aus der Allow-Liste und bestehen `assertManager`. Ein Text im gelesenen Code
  könnte sie `factory approve` ausführen lassen. Ein PreToolUse-Hook im Frontmatter der beiden
  Agent-Dateien (`.claude/hooks/factory-read-only.mjs`, der Manager ist immer Claude Code) lässt
  nur einen einfachen Befehl durch: `git log|show|ls-files|ls-tree|blame|diff|shortlog`, `ls`
  oder `wc`, ohne Shell-Zeichen (`; & | < > $` Backtick, Klammern, Zeilenumbruch) und ohne
  Glob- oder Brace-Zeichen (`{ } * ? [ ]`) außerhalb von Quotes, ohne globale
  git-Option vor dem Subcommand und ohne `--output`/`--ext-diff`. Eine Allow-Liste statt einer
  Deny-Liste: der no-push-Hook zeigte, dass eine Deny-Liste über Befehlstext in jeder Runde eine
  neue Form übersieht. Abgelehnt: Bash ganz entfernen (Recon braucht `git log` für die Hotspots)
  und alles lassen. Brace- und Glob-Expansion macht bash erst nach dem Hook: aus
  `{--output=x,-1}` oder einer Datei namens `--output=x` würde eine Option, darum sind diese
  Zeichen nur in Quotes erlaubt (git expandiert Pathspecs selbst). Der Planner hat weiter
  Write: eine Datei wie `.git/config` mit `core.fsmonitor` brächte ihn über ein erlaubtes
  `git diff` doch zu einem Programm. Darum läuft derselbe Hook bei ihm auch auf
  `Write|Edit|MultiEdit|NotebookEdit` und lässt nur `factory/capabilities/cap-<name>.md` im
  Main-Checkout durch (`cwd` ist dessen Top-Level, kein verlinkter Worktree), ohne `..`, als neue
  oder einfache Datei (kein Symlink, kein Hardlink), `factory/` und `factory/capabilities/` echte
  Ordner. Getrackt oder nicht ist egal: ein Rework nach `factory capability approve` ändert das
  committete Dokument; die Änderung bleibt uncommitted in REPO, bis `capability approve` sie per
  Pathspec committet, nachdem der Mensch sie gesehen hat. Der Hook erlaubt jedes `cap-*.md`, nicht
  nur das eigene: ein Planner kann auch das Dokument einer anderen Capability ändern, und deren
  Leads lesen den Text aus REPOs Working Tree. In git kommt so eine Änderung nur über
  `capability approve`: `factory merge` setzt `Status: done` auf den Text aus git (Index bzw.
  `HEAD`), schreibt ihn per `git hash-object -w` und `git update-index --cacheinfo` nur in den
  Index und lässt eine uncommittete Änderung im Working Tree stehen (dort nur die Status-Zeile auf
  `done`; schlägt der Commit fehl, setzt `factory merge` den Index-Eintrag vor `git merge --abort`
  zurück, sonst verweigert git den Abort)
  (`warning: factory/capabilities/<id>.md has uncommitted changes: they are not merged – show them
  to the human`). Die Gefahr sind Code und git-Config, nicht das Dokument. Bei Write/Edit lehnt jeder Fehler ab (fail closed); nur unlesbarer
  Hook-Input geht wie bei jedem Hook durch.
  `factory doctor` prüft, dass das Skript da ist (`read-only hook`): ein fehlendes Skript lässt
  den Hook durchfallen.
- **Briefs:** ein verlinkter `factory/briefs`-Ordner wird abgelehnt (`O_NOFOLLOW` deckt nur die
  letzte Komponente); `factory doctor` meldet einen committeten Brief mit lokalen Änderungen,
  ein neuer, ungetrackter Brief bleibt erlaubt (er wird gerade geschrieben).

## Status-Dateien: Schreiben nur über `factory status set` (2026-12-15)

Agents haben `JOB/status/<agent>.json` früher mit `sed`, `echo` oder dem Write-Tool geändert. Ein
`sed` auf der pretty-printed `lead.json` machte daraus `"round":1 0`; der Reader lieferte bei einem
Parse-Fehler `{}` und die CLI schrieb die Datei mit nur ihren neuen Feldern neu (`size`, `tasks`,
`pendingReport` weg). Jetzt ist eine kaputte Datei (kein JSON-Objekt) ein eigener Zustand: Schreiben
und Lesen, das etwas entscheidet, enden mit Exit 3, `factory status` und das Panel zeigen sie an.
`factory status set <job> <agent> <key>=<value>…` ändert nur die genannten Felder unter dem Lock der
Datei und behält alle anderen; `--reset` verschiebt eine kaputte Datei nach `<agent>.json.broken`.
Der Wert ist alles nach dem ersten `=`. `size` steht zusätzlich am Board-Job, gesetzt im Board-Lock:
die Größe bestimmt Reviewer und Rounds, ein Agent soll sie nicht per Datei ändern können. Nur der
Lead setzt sie, und sie wächst nur (S < M < L < XL): eine größere ersetzt die alte, eine kleinere ist
Exit 3 („keep L (a bigger size only adds checks)“), denn ein Lead entdeckt beim Planen oft mehr Arbeit, aber ein
kleinerer Job hieße weniger Checks. `factory go` schreibt die Größe aus `lead.json` aufs Board, wenn
dort noch keine steht; danach ändert ein Edit von `lead.json` von Hand sie nicht mehr. Ein XL am Board
zählt als L, die strengste Größe: bis der Manager den Job teilt, bekommt er jeden L-Check, auch den
Spec-Check.
Ein Pfad, der keine reguläre Datei ist (Link, Ordner, FIFO), zählt ebenfalls als kaputt: der Reader
öffnet mit `O_NOFOLLOW` und prüft die offene Datei, liest also nie durch einen Link, den ein Agent
dort hingelegt hat. Der Agent-Name im Dateinamen muss `^[a-z0-9-]+$` sein; `factory status` liest
eine Task-ID aus `lead.json`, die das nicht erfüllt, gar nicht erst.

## Check-Changes: der Mensch entscheidet, `factory merge` setzt es durch (2026-12-15)

Im project-a-Run 1 hielt der Manager saubere APPROVEs wegen Änderungen an `project.json` an, der
Walking Skeleton eskalierte, weil er die ersten `components` schrieb, und der Mensch gab dieselbe
Änderung im Spec-Check und am Gate frei. Die Regel steht jetzt an einer Stelle und hat einen
Mechanismus: nur ein schwächerer Check braucht den Menschen (`weakenedChecks` plus jede geänderte
`.gitattributes`, Key `gitattributes:<path>`), ein zusätzlicher Check nur eine Note, und solange
main keine Components hat, gibt es nichts abzuschwächen.
- **Freigabe pro Key, auf dem Board:** `approvedCheckChanges` setzt nur die CLI im Board-Lock:
  `factory approve` im Spec-Check und nach `factory hold <id> escalate`. `hold … spec check` liest
  `## Check changes` aus `spec.md` (HTML-Kommentare zählen nicht), druckt die Keys für den Menschen
  und speichert sie als `specCheckChanges`; das Approve übernimmt genau diese, nicht `spec.md` beim
  Approve. Ein Rework im Spec-Check gibt keinen Key frei: die Notiz des Menschen kann ihn ablehnen,
  und was der überarbeitete Spec noch braucht, kommt über das ESCALATE des Gates. Der Hold rechnet die Keys am Branch,
  druckt sie für den Menschen und speichert sie als `escalatedCheckChanges`; das Approve übernimmt
  nur diese, und nur, wenn der Branch sie noch abschwächt. Ein Key, den der Lead nach dem Hold
  committet, hat der Mensch nie gesehen: ihn lässt `factory merge` nicht durch. Kann der Hold die
  Keys nicht rechnen (kaputte Config, Branch fehlt), hält er trotzdem, mit Warnung und ohne Keys.
  Freigegebene Keys bleiben beim Job bis `hold … spec check`, auch über einen Rework. Eine Datei in
  `JOB/` zählt nicht, die schreiben Agents. Freigegeben wird der Key, nicht der Wert: darum zeigt
  der Manager die `Note: check changes approved:`-Zeilen (alt → neu) aus `decision.md` vor
  `factory approve`.
- **`factory merge` prüft selbst:** nach den Tree-Checks und vor `git merge` rechnet es die Keys
  am Tip, den es merged, gegen main an der Merge-Base (wie das Gate) und endet mit Exit 3 für
  jeden Key, der nicht in `approvedCheckChanges` steht. Das Gate allein reicht nicht: es läuft im
  Worktree des Leads, und ein Agent könnte `decision.md` ohne Gate schreiben oder nach dem Gate
  committen. Ein früher freigegebener Key, den der Branch nicht mehr ändert, stört nicht.
  Kein Rebase an den Lead: ein Rebase ändert daran nichts, der Mensch entscheidet. Abgelehnt:
  Freigabe pro Wert (jede kleine Änderung am Befehl hieße eine neue Runde beim Menschen) und die
  Prüfung nur im Gate (keine Garantie am Merge).
- **Main über den vollen Ref-Namen:** ein Tag `main` (jeder Worktree kann einen anlegen) gewinnt
  bei git über den Branch `main`, und die Merge-Base käme dann von einem Commit des Agents. Darum
  löst die CLI main einmal als `refs/heads/<mainBranch>` zu einem Sha auf (`mainSha`) und nimmt
  den in Gate, Merge, Approve/Hold und `job rebase`; Job-Branches als `refs/heads/<branch>`.

## Wartende Jobs geben ihren Slot frei (2026-12-15)

Ein Job in `waiting` (er wartet nach `factory go` auf einen überlappenden Job) arbeitet nicht und
belegt keinen Slot von `maxParallel` mehr (`holdsSlot`). `factory merge` merged main in den Branch
jedes freigegebenen Jobs, bevor er `go` bekommt, auch über `maxParallel` hinaus: der Job hatte
seinen Slot schon und soll nicht hinter neuen Jobs zurückfallen. Scheitert dieser Merge (Konflikt,
`git merge main failed`), bekommt der Lead trotzdem `go`, mit dem Hinweis
`factory job rebase <job> first`.

## Wer auf den Menschen wartet, gibt den Slot frei (2026-12-18)

Im Lauf von project-b (Kit 0.10.0) hielt ein Job in `needs-human` (meist ein Manual Check)
seinen Slot und hielt zugleich den ganzen Autopilot an: 007 und 008 starteten rund 2,5 h zu
spät, an Tag 2 arbeitete 254 von 518 Minuten kein Job. Seit 0.12.0 hält `needs-human` keinen
Slot mehr (`holdsSlot`), und `factory next --auto` stoppt erst, wenn `maxParallel` Jobs auf den
Menschen warten. Eine Zeile, die den Code eines wartenden Jobs braucht, wartet ohnehin über
`after:` (erst nach dem Merge). Preis: Gibt der Mensch alle wartenden Jobs frei, laufen kurz bis
zu 2 × `maxParallel` Jobs; ihre Leads warten bis dahin ohne Kosten. Keine neue Einstellung
(`maxWaiting`): die Grenze `maxParallel` hält die offenen Checks so klein wie die Slots.

## Warten zwischen Jobs nur auf dem Board (2026-12-18)

Im Lauf von project-b wartete 006 31 min auf 008, obwohl 008 selbst auf den Menschen
wartete: nur `factory merge` gab Wartende frei. 010 und 011 warteten 30–40 min aufeinander, weil
der Manager 011 per `hc send` warten ließ; das Board sah diese Wartezeit nie. Seit 0.12.0 gibt
`releaseWaiters` (go.js) die Wartenden frei, sobald der Job nicht mehr blockiert: bei `merge`
(mit main im Branch, wie bisher), `hold`, `split` und wenn sein eigenes `go` ihn warten lässt.
Ein Zyklus auf dem Board ist unmöglich, weil `factory overlap` wartende Jobs nicht mitzählt; ein
eigener Befehl `factory wait` wäre der einzige Weg zurück zu Wartezeiten außerhalb dieser Regel.
Darum verbietet die Manager-Skill Wartezeiten per Nachricht: braucht ein Rework Code eines anderen
Jobs, wird der Rest eine Backlog-Zeile mit `after:`.

## Installationen in REPO: `factory prepare` (2026-12-18)

Im Lauf von project-b wartete der Design-Check von 006 85 min, weil `design.render` in REPO
`ui/node_modules` brauchte; nach Merges fehlten in REPO neue Abhängigkeiten, und der Manager
installierte vor fast jedem Manual Check von Hand im Job-Worktree. Die Kit-Regel „Install nothing
outside your worktree“ bleibt für Agents. Neu ist `factory prepare [<job>] [--component <c>]…`
(nur der Manager): es führt das `setup` der Komponenten aus, immer aus der `project.json` von main
(nie ein Setup, das nur ein Job-Branch hat), in REPO oder im Job-Worktree. `factory merge` ruft es
für die Komponenten auf, die der Merge geändert hat (Dateien unter `factory/` zählen nicht), aber
nur mit einem Setup, das der Job nicht geändert hat. Das Setup einer neuen Komponente hat niemand
freigegeben (`addedChecks` sieht es nicht an), und bei einem geänderten Setup gibt der Mensch im
Spec-Check nur den Schlüssel frei (`components.<c>.setup`), nicht den Befehl, den der Lead später
schreibt. Beides zeigt der Merge nur an (`setup not run: <c> … <Befehl> – show the human …`); der
Manager führt es erst nach dem Ja des Menschen aus. Dateien einer neuen Komponente lösen kein
anderes Setup aus. Der Merge führt die Setups erst aus, nachdem er wartenden Jobs `go` geschickt
und den nächsten Rebase angestoßen hat: ein langsames `pnpm install` hält sonst beides auf, und
bricht der Bash-Timeout des Managers den Merge dort ab, schickt ein zweiter Lauf die Nachrichten
nicht mehr (der Job ist schon `merged`). Das Kit gibt `factory merge` und dem Manual-Check-Hold
darum `timeout: 600000`.
`factory hold <job> manual check` führt jedes Setup im Job-Worktree aus, weil der Mensch für den
Manual Check die ganze App startet. Ein Fehler ist in beiden Fällen nur eine Warnung.

## Triage-Commits schicken keinen Job zurück (2026-12-18)

Die Triage nach einem Merge committet `factory/backlog.md` auf main. Lag in diesem Moment schon
der nächste Job in `merging`, galt sein Branch als „behind“: neuer Rebase, neuer Full Check (015
in project-b). Seit 0.12.0 zählt ein Branch nicht als behind, wenn main seit der
Abzweigung nur `factory/backlog.md` geändert hat: git merged diese Änderung, und der grüne Check
des Jobs gilt weiter, weil das Backlog kein Code ist.

## Leerlauf sichtbar machen (2026-12-18)

An Tag 2 von project-b arbeitete 254 von 518 Minuten kein Job, und nichts sagte es: der
Mensch musste es selbst bemerken. `factory status` (Feld `idle`) und das Panel melden jetzt
„kein Job arbeitet – weil …“, wenn kein Terminal eines aktiven Jobs `working` meldet **und** seit
10 Minuten keine Statusdatei des Jobs ein neueres `updated` hat. Die Zeitschwelle ist nötig, weil
herdr einen Lead als `done` zeigt, während seine Subagents im Hintergrund arbeiten (Reviewer, der
Designer); sie schreiben ihre Statusdateien. Ohne `hc ls` gibt es kein `idle` (lieber keine Meldung
als ein falscher Alarm). Die Regel steht einmal in `src/idle.js`; das Panel hat eine Kopie, die
`test/mod.test.js` mit denselben Fällen gegen das Original prüft. Der Manager nennt dem Menschen
am Ende jedes Turns, was blockiert. Der Designer bekommt eine eigene Zeile in Status und Panel,
weil sonst ein Job im Design-Check aussieht, als arbeite niemand daran.

## Task-Zeilen: Dateien der eigenen Komponente (2026-12-18)

In project-b stoppten Developer für Dateien, die offensichtlich zu ihrem Task gehörten: einen
Test der eigenen Komponente (010 t3, 12 min) und einen Test, der Migrationen zählt (019 t2). Seit
0.12.0 nimmt `factory task merge` eine Datei außerhalb der Task-Zeile an, wenn sie zu den `paths`
der eigenen Komponente gehört, keine andere Task-Zeile sie nennt (gleiche Glob-Prüfung wie
`overlap`) und sie kein Hotspot ist; dazu `factory/components/<c>.md`. Andere Dateien unter
`factory/` nie: hängen zwei Tasks an `decisions.md` an, gibt es einen Konflikt. Auch keine
Dot-Pfade (`.claude/`, `.gitattributes`, `.github/`): eine Komponente mit `paths: ["**"]` würde
sonst die Kit-Hooks und Settings einschließen, und die soll ein Developer nie nebenbei ändern. Die Grenze schützt
weiter, was parallele Tasks trennt (Dateien anderer Tasks, Hotspots, andere Komponenten). Der
Architect listet bei einem neuen Eintrag in etwas, das ein Test zählt (Migrationen, Routen), diesen
Test in der Task-Zeile. `factory task start` sagt bei einer Komponente, die ein noch nicht
gemergter Task erst anlegt, welcher Task zuerst gemerged werden muss (Exit 3 statt Exit 2).

## Factory-Band über dem Prompt (2026-12-19)

Anlass ist Vorschlag 6 aus dem project-b-Lauf:
Fragen an den Menschen gingen verloren. Eine Frage stand mitten in einer Manual-Check-Nachricht,
der Mensch gab den Check frei, die Frage blieb offen, und der Manager verwies danach nur auf „die
Frage oben“. Dazu tippte der Mensch immer wieder dieselben Settings (`/factory auto on 4`). Seit
0.13.0 stehen offene Fragen, was man zum Antworten braucht, der Stand und die Settings direkt über
dem Prompt des Managers; ein Klick antwortet. Spec:
`docs/superpowers/specs/2026-12-18-factory-band-design.md`.

- **Warum ein Claude Code Plugin.** Der erste Click-Dummy war ein herdr-Pane unter dem Terminal
  des Managers; der Mensch wollte es als Teil des Chats, nicht als weiteres Panel. Ein Plugin aus
  function hooks zeichnet eine Zeile `AbovePrompt` direkt über dem Prompt: Buttons mit
  Ziffern-Hotkeys, ein Input, Collapse, ein Eintrag in der Status-Line. Eine reine Kit-Regel
  („Fragen immer ganz und zuletzt“) hätte in jedem Turn vom Modell abgehangen und keine Klicks
  gebracht.
- **Warum die Logik im CLI liegt.** Das Plugin ruft nur `factory band --json` (ein Aufruf liefert
  alles, was es zeichnet), `factory answer` und die Settings-Commands, immer als argv. Fragen
  liegen auf dem Board (`questions`, `nextQuestion`, `pendingSetups`) und werden unter dem
  Board-Lock geschrieben; die abgeleiteten Fragen (`<job>:spec`, `:design`, `:manual`, …) entstehen
  aus dem, worauf das Board schon wartet. `factory answer` ruft dieselben Commands wie der Manager
  (`approve`, `rework`, `prepare`), also endet das Board gleich. Ob der Manager einen eigenen Turn
  braucht, sagt das CLI (`managerTurn`), nicht das Plugin. So hat das Plugin keine Factory-Logik,
  und Chat und Band folgen denselben Regeln.
- **Warum direkte Antworten.** Der Mensch wollte „ja, direkt“: eine Antwort im Band führt ihren
  Command sofort aus. Die 5 s Undo verzögern nur; ein Approve, das gelaufen ist, hat `go` schon
  geschickt. Einen eigenen Turn (`[factory band] <id> answered: … – go on`) bekommt der Manager
  nur, wenn er etwas tun muss: Autopilot an, seine eigene Frage (`-`), ein Design-`Change`.
  Sonst geht ein Hinweis mit dem nächsten Prompt des Menschen mit, ohne zusätzliche Tokens
  (Entscheidung des Menschen: „Nur wenn er etwas tun muss“).
- **Design-`Change`.** „B, aber größer“ ist kein Pick, sondern ein Änderungswunsch; das Band hat
  dafür eine eigene Option (Entscheidung des Menschen). `factory answer` schreibt
  `JOB/design/notes-<n>.md`, der Job bleibt im Design-Check, der Manager lässt den Designer neu
  zeichnen.
- **Nur die Antwort auf dem Board zählt.** Leads fragen mit `factory ask <job>`, der Manager mit
  `factory ask -`, nie nur im Fließtext. Ein Lead liest die Antwort mit
  `factory questions q<n> --json`: die Nachricht `answer to q<n> from the human: …` allein kann
  gefälscht sein. Kommt sie nicht an, bleibt `delivered: false` auf dem Board, und
  `factory answer q<n> --resend` schickt sie noch einmal.
- **App starten.** `app.start` steht in der `project.json` von main, und der Mensch schreibt es:
  einen Start-Command aus `decision.md` auszuführen hieße, Text eines Agents in der Session des
  Menschen laufen zu lassen. Ein Job-Branch, der `app.start` ändert, braucht die Freigabe wie ein
  geschwächter Check. `{dataDir}` wird zu `$FACTORY_DATA_DIR`, einem neuen leeren Ordner im
  Temp-Ordner des Systems.
- **Warum project scope** (bis 0.43.0, seit 0.44.0 `--scope local`, siehe „Nichts von einer Maschine im Kit“). Der Mensch wollte die Erweiterung auf Projekt-Ebene: das Band gehört
  zum Kit des Repos, nicht zur Maschine. `factory init` und `update` legen die Dateien nach
  `.claude/plugins/factory-band/` und führen `claude plugin marketplace add … --scope project`
  und `claude plugin install factory-band@<name> --scope project` aus, danach `claude plugin update
  factory-band@<name> --scope project`: Claude Code lädt eine Kopie des Plugins aus seinem Cache,
  und `install` lässt ein schon installiertes Band dort unverändert (gesehen 2026-12-19: Repo auf
  0.14.0, Cache auf 0.13.0); erst `update` holt die neue Kit-Version. Der Marketplace-Name
  enthält den Ordnernamen und 6 Hex-Zeichen des Repo-Pfads, weil Claude Code Marketplace-Namen
  pro User führt, nicht pro Projekt. Fehlt `claude` oder scheitert ein Command, kommt eine Warnung
  mit den Commands; der Rest des Kits wird trotzdem installiert. Das Plugin lädt in jeder
  Session des Projekts, zeichnet aber nur im Terminal des Managers (`managerAddress`).
- **Spike** (2026-12-19, Claude Code 2.1.351, Temp-Repo, headless): die beiden Commands schreiben
  `extraKnownMarketplaces` (eine `directory`-Quelle mit absolutem Pfad) und `enabledPlugins` in
  `.claude/settings.json`, und das hooks module des Plugins läuft in jeder Session des Projekts.
  Settings-Einträge allein (relativer Pfad, ohne Install) und ein Plugin unter `.claude/skills/`
  luden headless nicht. Offen und ein Manual Check: ob Claude Code beim ersten interaktiven Start
  eine Trust-Frage zum Plugin stellt.
- **Datei-Links.** herdr-app hat keinen Command, der von außen eine Datei im Editor öffnet
  (`pane.split` mit geteiltem State geht nur in der herdr-Runtime). Ein Datei-Link ist darum ein
  `file://`-Link; herdr öffnet ihn per Ctrl/Cmd-Klick im Editor. Außerhalb von herdr öffnet ihn
  das System.
- Findings-Check und Capability-Check bleiben im Chat (eine Entscheidung pro Finding oder
  Feature); das Band zeigt sie mit ihren Links und „answer in the chat“.
- **Aus dem Review des Branches.** `factory ask -` ist Manager-only (die Antwort startet einen
  Manager-Turn), unter einer Job-ID fragt nur der Lead dieses Jobs oder der Manager. Das Escalate
  eines Review-Jobs geht immer in den Chat, nach dem Board-Feld `review`, nicht nach dem Text in
  `decision.md`. Ein Command, den ein Klick ausführt (`Run` eines Setups, ▶ mit `app.start`),
  steht ganz im Band, ohne Bidi-Zeichen; über 400 Zeichen oder 8 Zeilen gibt es den Klick nicht.
  Ein `q<n>` eines gemergten oder gesplitteten Jobs ist geschlossen. `factory update` installiert
  das Band nicht, wenn eine seiner Dateien von Hand geändert ist (z. B. auf einem Job-Branch).
- **Ein Klick antwortet** (0.14.0, Wunsch des Menschen: „erst Button auswählen, dann Enter“ war
  ein Schritt zu viel). Eine Option ohne Notiz sendet beim Klick, mit den 5 s Undo als
  Sicherheitsnetz; eine vorher getippte Notiz geht mit. Eine Option mit Pflicht-Notiz (Rework,
  Change, Other) wird nur gewählt, Enter in der Notiz sendet. Kosten: eine Ziffer im leeren Prompt
  antwortet sofort; das Undo fängt ein Versehen.
- **Other bei jeder Frage mit Optionen** (0.14.0, Wunsch des Menschen). Ein Lead kann die
  Antwort nicht vollständig vorhersehen; `Other` mit Pflicht-Notiz gibt dem Menschen eigene
  Worte, ohne die Optionen aufzuweichen: `factory answer q<n> Other --note …` speichert
  `Other – <text>`. Entscheidungen (Spec-, Design-, Manual-Check) bekommen kein Other: dort sind
  Rework und Change schon die Optionen mit Notiz.
- **Look** (0.13.1–0.14.2, nach einem Canvas-Mockup). Rahmen in gedämpftem Blau, eigener
  grau-blauer Grund, Tasten in der Farbe ihrer Aufgabe (weiter grün, zurück bernstein, warten
  grau, sonst blau). Die Tasten sind `plain`-Buttons mit einem `Text` auf getöntem Grund: normale
  Buttons zeichnet das Terminal mit `[ … ]`, und `inverse` ist auf eigenem Grund kaum lesbar. Die
  Farben sind fest (Hex), weil Claude Code einem Plugin nicht sagt, ob das Theme hell oder dunkel
  ist: das Band ist für dunkle Themes gemacht. Ohne Truecolor rechnet das Terminal sie auf 256
  Farben herunter, dann wird das Grau-Blau grau.

## Band-Layout: Bereiche, Settings-Tab, Autopilot-Badge, Befehls-Footer (2026-12-19)

Spec: `docs/superpowers/specs/2026-12-19-band-layout-design.md`.

- **Bereiche.** Das Band war gedrungen: Header, `now`, eine umbrechende Settings-Zeile und die
  Fragen ohne Trennung. Jetzt hat jeder Teil links ein Label (`NOW`, `OPEN`, `SETTINGS`) und
  dazwischen eine dünne Linie.
- **Settings als Tab im Header.** Der Mensch: „Settings könnten gut ein tab im header werden. Es
  sollte nur immer ersichtlich sein ob und wieviele jobs noch im autopilot kontingent vorhanden
  sind.“ Die Settings ändern sich selten und kosteten auf jedem Bildschirm zwei Zeilen; das
  Kontingent steht deshalb als Badge rechts im Header, auf jedem Tab (`auto ● 4 left`, amber bei
  `1 left`, `auto ● ∞ endless`, `auto ○ off`). Ein Klick auf das Badge öffnet den Settings-Tab.
  „Endlos“ ist `factory auto on` ohne `--jobs`: das CLI konnte es schon, das Band bietet es jetzt
  als eigene Wahl an. Tabs gibt es nun auch bei nur einem Fragenden, damit `Settings` immer
  denselben Platz hat.
- **Befehls-Footer.** Claude Code ergänzt `/factory`, aber nicht die Wörter danach. Der Footer
  zeigt die Befehle; tippt der Mensch `/factory …`, zeigt er die passenden mit Argumenten und
  einem Satz, ein Klick schreibt `/factory <name> ` in den Prompt (`$.prompt.fill`). Beim Tippen
  gehören Tab und Pfeile dem Prompt: gewählt wird per Klick, oder nach `ctrl+x tab` per Ziffer,
  Pfeil/Tab und Enter.
  Das Band liest den Prompt-Text über `prompt.edit` (Tippen), `prompt.change` (Leeren, History)
  und `prompt.fill`; gemerkt werden nur die ersten 64 Zeichen und nur, wenn der Text wie
  `/factory` beginnt, damit normales Tippen nichts neu zeichnet. Die Liste zeigt 6 Befehle auf
  einmal: im Vollbild hat das Band die halbe Terminalhöhe. Erreicht der Fokus die erste oder
  letzte sichtbare Zeile, rutscht die Liste eine Zeile weiter (`ui.focus`-Hook), so kommen Pfeile
  und Tab durch alle Befehle, auch die, deren Namen der Mensch nicht kennt. Das Band setzt den
  Fokus dabei nicht selbst: ein `$.ui.focus` nach dem Weiterrutschen kam im echten Terminal nur
  jedes zweite Mal an.
- **Liste im CLI.** Die Befehle liefert `factory band --json` (`commands`, aus
  `src/manager-commands.js`), nicht das Plugin: die Liste folgt dem installierten CLI (`factory doctor` meldet ein Kit,
  das zurückliegt), und ein Test hält sie gleich mit dem `argument-hint` des Manager-Skills
  (dabei kam `triage` in den Hint).
- **Testgrenze.** Das Test-Kit von Claude Code kann `prompt.edit` und `prompt.change` nicht
  auslösen; die Tests setzen den Prompt-Text über `$.prompt.fill`. Dass Tippen die Liste filtert,
  ist im echten Terminal geprüft (tmux, 2026-12-19).

## Manager-Start: ein Panel, die richtigen Ordner (2026-12-19)

- **Panel nur einmal.** `herdr-app ls` und `herdr-app status` zeigen keine Mod-Panes, der Manager
  konnte also nicht sehen, ob das Panel schon offen ist, und jedes `/factory` öffnete ein weiteres.
  `factory panel` merkt sich die Pane im Board (`panel: {pane, tab}`, nur das CLI schreibt es) und
  prüft sie mit `herdr-app do pane.rename` (eine unbekannte Pane: `no pane "…"`, Exit 1). Liegt sie
  im Tab des Managers, bleibt es dabei; sonst kommt ein neues Panel neben die eigene Pane des
  Managers (aus `herdr-app ls`), nicht neben die gerade fokussierte.
- **Ordner.** herdr gibt einem Space den Ordner, in dem er angelegt wurde, und startet einen Split
  oder Tab im *Start*-Ordner des fokussierten Terminals (`hc ls` `cwd`), nicht dort, wohin ein `cd`
  ging. In project-b war das Manager-Terminal in project-c gestartet und per `cd`
  umgezogen; die nächste Shell daneben landete in project-c. herdr kann den Ordner eines Space
  nicht ändern. Deshalb warnt `factory manager claim` (Exit bleibt 0), wenn Start-Ordner oder
  Space-Ordner nicht das Repo sind, und nennt den Weg: ein neuer Space mit `--folder` Repo, dort
  `/factory`, den alten schließen. Der Manager gibt die Warnung an den Menschen weiter. **Seit 0.52.1
  ist das überholt und die Warnung weg:** herdr öffnet neue Tabs und Panes dort, wo das fokussierte
  Terminal gerade steht, auch nach einem `cd` (mit herdr-app 0.1.21 geprüft).
- **Band nach `factory update`.** Eine laufende Claude-Session behält das Band, das sie geladen hat,
  und zeichnete nach dem Update gar keins mehr. `factory update` sagt deshalb, wenn sich eine
  Band-Datei geändert hat: `/reload-plugins` in den laufenden Sessions.

## Codex als dritter Harness (2026-12-20)

- **Ansatz.** Wie bei pi schreibt die Factory beim Start die Codex-Dateien in den Worktree
  (`.codex/config.toml`, `.codex/agents/factory-<rolle>.toml`, git-ignoriert); Prompts und
  Hook-Skripte gibt es nur einmal in `.claude/`. Ein vom Kit committetes `.codex/` mit allen
  Rollen-Dateien hätte jeden Prompt doppelt im Repo, und die Modelle hängen ohnehin am Preset des
  Jobs. Gemischte Presets (eine Rolle auf einem anderen Harness) sind Etappe 2.
- **Hooks nur im Haupt-Checkout.** Codex lädt Projekt-Hooks nur aus dem `.codex/` des Haupt-Checkouts,
  nie aus einem Worktree, und nur, wenn das Projekt vertraut ist. Deshalb schreibt das Kit
  `.codex/hooks.json` ins Repo; die Einträge rufen die Skripte des Haupt-Checkouts mit `codex`
  auf (über `git rev-parse --git-common-dir`). Nicht die Kopie im Worktree: Codex führt Hooks außerhalb
  seiner Sandbox aus, und ein Agent darf seinen Worktree schreiben; ein dort geändertes Skript liefe
  sonst ohne Sandbox und ohne den automatischen Reviewer (Security-Review 2026-12-20). Den
  Haupt-Checkout kann ein Agent nicht schreiben, nur `factory/`. Die Skripte nehmen dann den Projektordner aus dem `cwd` des Events (es gibt kein
  `CLAUDE_PROJECT_DIR`).
- **`--dangerously-bypass-hook-trust`.** Codex speichert pro Hook einen Trust-Hash, den nur ein
  Mensch im Codex-UI setzt. Der Haupt-Checkout ändert sich nur über `factory merge` und den Menschen,
  deshalb startet die Factory Agents mit dem Bypass. Er gilt auch für fremde Einträge in
  `.codex/hooks.json`; `factory doctor` nennt sie.
- **`--approve-for-me` mit Eskalation statt `.git` per `--add-dir`.** Im `workspace-write`-Sandbox ist
  `.git` auch mit `--add-dir` schreibgeschützt; ein Commit im Worktree braucht den Index im Haupt-`.git`.
  Ein Satz im Prompt lässt den Agent einen verweigerten `git`-, `factory`- oder `hc`-Befehl mit
  Eskalation wiederholen; Codex' automatischer Reviewer gibt ihn frei, kein Mensch wird gefragt
  (auch bei späteren `hc`-Nachrichten, im Test geprüft). `factory/` und der Worktree-Ordner sind wie
  bei Claude per `--add-dir` frei. Der Fallback `--dangerously-bypass-approvals-and-sandbox` ist eine
  Konstante (`CODEX_APPROVAL`), falls ein echter Lauf blockiert oder zu langsam wird.
- **Umgebung.** Die Codex-Config des Menschen kann Shell-Befehlen nur Kern-Variablen geben
  (`shell_environment_policy.inherit = "core"`); dann fehlt `HC_TERMINAL_ID`. Die Worktree-Config setzt
  `inherit = "all"`, wie Claude es ohnehin tut.
- **Trust.** Codex speichert ihn pro Haupt-Repo in `~/.codex/config.toml`. Die Factory hängt nur eine
  Tabelle an (echtes Append: Rechte und Symlink bleiben), denn Codex und die Codex-App schreiben die
  Datei selbst um, und eine doppelte Tabelle würde jede Codex-Session lahmlegen.
- **Reviewer.** Codex-Subagents dürfen wie Claudes Reviewer Befehle ausführen und Dateien ändern;
  eine Read-only-Sandbox pro Rolle hätte jedes Schreiben nach `JOB/` über Eskalation geschickt.
  Bekannte Grenze.
- **Claude-Import der Codex-App.** Beim Installieren der App kopierte Codex die Claude-Einstellungen in
  jedes Claude-Projekt (`AGENTS.md` als umgeschriebene `CLAUDE.md`, Skill-Kopien, ein eigenes
  `.codex/` mit alten Hook-Kopien). Weil Codex `AGENTS.md` vor `CLAUDE.md` liest und Hooks aus dem
  Haupt-Checkout lädt, kämpft die Factory nicht dagegen an, sondern macht es sichtbar:
  `factory doctor` schlägt fehl, solange der Import an ist oder seine Reste im Repo liegen.

## Manager auf Codex (2026-12-20)

- **Start über die CLI.** `factory manager start` startet den Manager je nach Preset als
  `claude "/factory"` oder als `codex … '$factory'`. Für Codex muss vorher einiges stimmen (Trust,
  Rollen-Dateien der Manager-Subagents, Rules), deshalb macht das ein Befehl und nicht der Mensch.
  Ein pi-Preset ist für den Manager nicht vorgesehen (exit 2).
- **Dateien im Haupt-Checkout.** Codex liest `.codex/config.toml` und die Rules nur aus dem Projekt
  der Session; der Manager läuft im Haupt-Checkout, also schreibt die Factory sie dorthin
  (git-ignoriert über `.codex/.gitignore`). Jede Datei beginnt mit `# Written by herdr-factory`; eine
  Datei ohne diese Zeile (eigene Config des Menschen, Rest des Claude-Imports) wird nie
  überschrieben: Start bricht mit exit 3 ab. Ein Worktree sieht diese Dateien nicht (geprüft).
- **Rules statt Eskalation.** Ohne Rules ginge jeder `factory`- und `hc`-Befehl über Codex'
  automatischen Reviewer (langsam, Kosten). Rules (`prefix_rule … decision="allow"`) lassen sie ohne
  Frage außerhalb der Sandbox laufen, wie Claudes Allow-Liste. Im Worktree nur `hc wait` und
  `hc ls`. Ursprünglich auch `hc send` und die Factory-Befehle ohne `ctx.sh`; der Security-Review
  zeigte: `factory gate`, `reviewers` usw. rufen `git status` im Worktree, und git startet, was dessen
  Config nennt (`core.fsmonitor`). Ein Agent kann das `.git` eines Worktrees auf ein eigenes Repo
  zeigen lassen. `hc send` tippt in jedes Terminal, auch eine Shell. Diese Befehle gehen deshalb wie
  in 0.17.0 über Codex' automatischen Reviewer. `git push` ist überall `forbidden`.
- **Skill-Stub statt Kopie.** Codex findet Skills in `.agents/skills/`. Der Stub ist kurz und
  verweist auf `.claude/skills/factory/SKILL.md`; so gibt es den Manager-Prompt nur einmal. Er
  nennt nur, was unter Codex anders ist (`$factory`, `spawn_agent`, kein Band).
- **Kein Band (Entscheidung des Menschen).** Fragen stehen im Chat; der Manager ruft
  `factory questions` am Anfang und Ende jedes Turns. Die Frage eines Leads erreicht einen
  Codex-Manager zusätzlich als Nachricht: `factory manager claim --harness codex` setzt
  `managerHarness` (ohne Flag gilt `FACTORY_MANAGER_HARNESS`, das `factory manager start` setzt; so
  verliert ein `--takeover` den Harness nicht), `factory ask` schickt dann eine Zeile (CLI_RETRY, ein Fehlschlag ist nur eine
  Warnung, die Frage bleibt auf dem Board).
- **Read-only-Hook.** Codex-Rollen haben keine eigenen Hooks. Der Eintrag in `.codex/hooks.json`
  gilt für alle Agents; das Skript wirkt nur bei `agent_type` `factory-recon` oder
  `factory-capability-planner`. Der Planner darf per `apply_patch` nur Capability-Dokumente anlegen
  oder ändern, nicht löschen oder verschieben.

## Projekt-Codes in Terminal-Namen (2026-12-21)

hc-Terminalnamen sind pro Rechner eindeutig, Job-Nummern nur pro Projekt. Im Run von
project-b blockierte `lead-051` von project-a den Job 051 für 44 Minuten; ein Cleanup, das nur
nach Namen beendet, hätte auch fremde Terminals treffen können. Deshalb tragen die Namen einen Code:
`lead-hm051`, `dev-hm051-t1-x`, `tests-hm051-t1-x`.
- **Warum maschinenlokal.** Kollisionen gibt es nur auf einer Maschine. Der Code steht in
  `~/.config/factory/codes.json` (Repo-Pfad → Code, unter `withLock`), nicht in `project.json`: kein
  Commit, kein Merge-Konflikt, und `factory update` bleibt unverändert. Verworfen: ein Hash des Pfads
  im Namen (in herdr unlesbar).
- **Warum 2 Zeichen.** Der längste Name (`tests-` + Code + 3 Ziffern + `-` + Task-Id mit 20 Zeichen)
  passt dann genau in hcs 32 Zeichen. Ab Job 1000 passt er nicht mehr; `factory task start` lehnt eine
  zu lange Task-Id mit exit 2 ab und nennt die längste, die passt. Das ist bewusst so entschieden.
- **Der Code** kommt aus dem Ordnernamen: Initialen der ersten zwei Wörter (`hm`, `dv`), bei einem
  Wort die ersten zwei Buchstaben. Ist er vergeben, kommt der erste Buchstabe mit einem späteren, dann
  mit einer Ziffer.
- **Laufende Jobs** behalten ihre Namen: die Namen kommen aus `job.lead` auf dem Board
  (`jobNames` in `src/names.js`, verankert an der Job-Nummer). Ein Name ohne Code kann auch zu einem
  anderen Projekt gehören, ein Name mit Code ebenso, wenn `codes.json` gelöscht oder von Hand
  geändert wurde oder `lead` auf dem Board gefälscht ist. Deshalb zählen Cleanup, Status und die
  Start-Prüfungen jeden Namen nur dann als eigenen Terminal, wenn dessen `cwd` in REPO oder einem
  Worktree des Jobs liegt (`ownTerminal`). Die Worktrees kommen aus `git worktree list` dieses Repos
  (`jobDirs`), nicht aus dem berechneten Pfad: zwei Repos mit gleichem Ordnernamen teilen sich die
  Worktree-Basis. Ohne `cwd` zählt der Name allein, wie bisher.
- **Eindeutig.** `codes.json` mit zwei Repos unter demselben Code wird abgelehnt (exit 1), und
  ein Code aus zwei Ziffern wird nie vergeben: `lead-12051` sähe sonst aus wie die alte Form.

## Faire Slots zwischen Projekten (2026-12-21)

Im selben Run hielt project-a die zwei Check-Slots 26-mal, project-b 10-mal; Checks warteten
zusammen etwa 70 Minuten. Seit 0.31.0 gilt diese Regel innerhalb eines Rangs, siehe „Check-Slots nach Wichtigkeit“.
Seit 0.32.0 gilt sie pro Queue, und jeder Step nimmt seinen eigenen Slot, siehe „Drei Queues für Checks“.
- **Gewählt (C):** ein Wartender trägt sich in `<pool>/.wait/<token>.json` ein (pid, Projekt, seit
  wann). Ein Slot geht an das Projekt, das gerade die wenigsten hält, bei Gleichstand an den, der
  länger wartet. Ein Neuankömmling nimmt einen freien Slot nur, wenn kein anderer lebender Wartender
  vor ihm steht. Ohne Konkurrenz ändert sich nichts. Ein Holder ohne `project` (vor dem Update
  geschrieben) zählt als eigenes Projekt.
- **Verworfen: `maxChecks` pro Projekt.** Schnell, aber zwei Projekte würden zusammen 4 Checks auf
  einer Maschine fahren und sich gegenseitig ausbremsen. Der Pool bleibt machine-wide; darum sollen
  alle Repos dasselbe `maxChecks`/`maxLive` haben (seit 0.32.0 dieselben Slots in `queues` statt
  `maxChecks`; die Fairness vergleicht Projekte in einem Pool einer Größe).
- **Verworfen: nur den Reuse-Bug beheben.** Spart etwa 6 Minuten; project-a nimmt weiter die meisten
  Slots. Der Reuse-Fix ist trotzdem drin: ein Check, der nur noch `setup` ausführt, nimmt keinen Slot.

## Gemischte Presets: Claude baut, Codex prüft (2026-12-22)

- **Warum.** Ein Modell übersieht im Review eher die Fehler, die es selbst macht. Ein Claude-Preset kann
  deshalb Rollen in einem `codex`-Block nennen: test-writer, die Reviewer und den Approver. Planung,
  Koordination und Code bleiben bei Claude.
- **Eigene Terminals statt `codex exec`.** Ein Claude-Lead kann keinen Codex-Agent als Subagent starten.
  Developer laufen unter Codex schon in eigenen Terminals; Start, Trust, Freigaben und Cleanup gibt es also.
  `codex exec` wäre ein zweiter Startweg mit eigenen Fragen zu Freigaben und Log, und man sähe die Agents nicht.
- **Die CLI schreibt die Nachricht der Reviewer**, aus `reviewerPicks` und `reviewerNotes` auf dem Board. Der
  Lead kann so keine Lane und kein Finding vergessen, und nur ausgewählte Reviewer starten.
- **`architecture-reviewer` ist eine eigene Rolle.** Diese Lane macht sonst der Architect, der auch den Plan
  geschrieben hat; er würde seinen eigenen Plan prüfen.
- **Kein stiller Wechsel zu Claude.** Ist Codex nicht nutzbar, fragt der Lead den Menschen. Nur der Manager
  kann `factory codex-off <job>` ausführen, und `decision.md` nennt die fehlende zweite Meinung. Sonst fiele
  sie unbemerkt weg.
- **Subagents von Claude bekommen Modell und Effort über `--agents`** (ausprobiert mit Claude Code 2.1.354:
  gewinnt gegen die Datei gleichen Namens, der Effort wirkt). Eine Agent-Datei mit Hooks oder
  `disallowedTools` wird abgelehnt statt ohne diese Schutzregeln gestartet; deshalb darf ein Claude-Preset
  Designer, Recon und Capability-Planner nicht nennen. Grenze: nach einem Reboot fehlt `--agents`.

### Der test-writer (0.22.0)

- **Warum.** Schreibt der Developer Code und Tests, passt ein falscher Test zum falschen Code, und niemand merkt
  es. Mit einem test-writer kommen die Tests der ACs von einem anderen Agent, aus Spec und Contract.
- **Blind und parallel.** Schriebe er nach dem Code, würde er den Code beschreiben statt die Spec. Schriebe er
  davor, müssten die Developer warten. Sein Worktree startet deshalb, bevor der erste Developer-Task gemergt
  ist (bei S vom Abzweig von main). Grenze: Alle Agents laufen unter demselben User; dass keiner beim anderen
  liest, ist eine Regel im Prompt.
- **Der Schutz hängt an Blobs auf dem Board, nicht an Dateien in `JOB/`.** `factory task merge` speichert pro
  Testdatei den Blob (`testFiles`); `task merge`, `gate` und `merge` vergleichen damit. `plan.md` und `lead.json`
  kann jeder Agent ändern, deshalb rechnet das Gate aus Spec, Board und Git neu aus, was fehlt.
- **Merge nur mit unveränderten Tests.** Hat der Job-Branch eine Testdatei geändert, lehnt `task merge` ab, bis der
  test-writer den Branch selbst gemergt hat. Sonst würde ein zweiter Test-Merge die Änderung eines Developers
  übernehmen.
- **`factory/acceptance-tests.json` für spätere Jobs.** Ohne die Liste könnte ein Developer im nächsten Job den
  Test eines früheren abschwächen. Nur `factory merge` schreibt sie, gelesen wird sie von main.
- **Streit entscheidet die Spec.** Der Lead entscheidet nicht, er hat ein Interesse an einem fertigen Job. Beim
  zweiten Streit um denselben Test wird der Mensch gefragt.
- **Nach `codex-off` sind die Tests des Jobs wieder offen,** sonst könnte ein falscher Test den Job für immer
  blockieren. `decision.md` nennt jede geänderte Datei.

## Zustellung und Stillstand (0.24.0, 2026-12-22)

- **Warum.** In project-a stand die Factory nachts 3,5 Stunden still. Ein
  Report verschwand in einem Dialog, obwohl die CLI „sent“ meldete, und ein Lead beendete seinen Turn zu früh.
- **„sent“ heißt: Der Empfänger arbeitet.** `hc send` meldet das mit `started`. `false` ist jetzt ein Fehler
  wie ein abgelehntes `hc send`, mit denselben Wiederholungen. Vorher prüft die Factory, ob der Empfänger
  doch noch angefangen hat, damit nichts doppelt ankommt.
- **`factory watch` als eigenes Terminal.** Es läuft mit jedem Harness und auch bei geschlossenem herdr. Das Panel
  läuft nur, solange es offen ist, das Band nur unter Claude, und die Automation des Codex-Managers hat in jener
  Nacht nie gegriffen.
- **Pro Job, nicht für alle zusammen.** `idle` in `factory status` heißt „kein Job arbeitet“. Ein hängender Job
  neben einem laufenden fällt damit nicht auf.
- **Auch der Schritt des Managers zählt.** `factory next --auto` läuft nur, wenn der Manager seinen Turn damit
  beendet. In project-a hörte er morgens bei „ich kläre noch zwei Follow-ups“ auf, und ohne aktiven Job hätte
  das Watch sich beendet. Bei eingeschaltetem Autopiloten läuft es deshalb weiter und meldet offene Triage,
  Jobs in der Queue und startbare Zeilen. Was auf den Menschen oder einen Slot wartet, meldet es nicht.
- **Der Watch meldet nur.** Neustart oder Antwort auf einen Dialog entscheidet der Manager oder der Mensch.

## Spec-Review (0.26.0, 2026-12-22)

- **Warum.** In der Nacht von project-a gab der Manager zwei Specs neun Sekunden nach dem Öffnen frei. Nachts liest
  kein Mensch mit, deshalb prüft ein frischer Agent die Spec, bevor gebaut wird. Es ist Teil 1 des Nachtlaufs
  (docs/superpowers/specs/2026-12-22-night-run-design.md); bis Teil 2 setzt kein Befehl `specReview`.
- **Der Hash steht in der Review-Datei.** Eine Spec ändert sich nach der Prüfung oft noch, etwa wenn der Lead ein
  fehlendes `(B<n>)` ergänzt. Ohne den Hash würde ein altes PASS für einen Text gelten, den niemand geprüft hat.
  `factory go` prüft deshalb erst die Namen in der Spec und dann das Review.
- **Kein Schutz gegen einen Agent, der fälscht.** `JOB/spec-review.md` kann jeder Agent schreiben. Die Prüfung
  fängt vergessene Schritte und alte Reviews ab, wie bei den anderen Review-Dateien.
- **Die Antwort des Menschen ersetzt das Review.** Danach arbeitet der Lead Notizen in die Spec ein; ein neues Review
  würde die Entscheidung des Menschen noch einmal infrage stellen.
- **`spec-reviewer` ist die erste optionale Rolle.** Bestehende `presets.json` sollen gültig bleiben. Fehlt sie, gilt
  der `code-reviewer`: In „Claude + Codex“ prüft damit Codex, was Claude geschrieben hat.
- **`rework --again`.** Bisher war jede Notiz im Spec-Check zugleich die Freigabe. Wer nur eine Korrektur will, hatte
  keinen Weg zurück; nachts braucht ihn der Manager, tagsüber hilft er dem Menschen. Danach gilt der Spec-Check auch
  für einen M-Job (`specCheck`), sonst würde er ohne die Antwort des Menschen bauen.
- **Im Zweifel kein PASS.** Steht unter den Annahmen etwas, das die CLI nicht einordnen kann, gilt das Review als nicht
  bestanden. Was offen blieb, druckt `factory hold`, weil die Freigabe des Menschen das Review ersetzt.

## Nachtlauf (0.27.0, 2026-12-22)

- **Warum.** In project-a bekam der Manager abends nur den Satz „frag nicht, lauf durch“. Er gab Specs ungelesen frei, und
  morgens war nicht zu sehen, was er entschieden hatte. Ein Skill-Text allein hält weder Regeln noch Entscheidungen fest.
- **Ein Auftrag auf dem Board, kein zweiter Manager.** `board.night` überlebt `/clear` und einen Neustart. Der normale
  Ablauf und alle Prüfungen bleiben; es ändert sich nur, wer eine Prüfung beantwortet, die sonst auf den Menschen wartet.
- **Zwei Flags statt eines Schalters.** `--night "<Grund>"` ist die Entscheidung des Managers, `--human` die des Menschen.
  Ohne eines von beiden lehnt die CLI ab. So kann keine nächtliche Entscheidung im Bericht fehlen, und eine Antwort über
  das Band gilt auch nachts als Antwort des Menschen.
- **Parken lässt die Prüfung stehen.** Ein geparkter Job wartet weiter in seinem Spec-Check oder Design-Check. Das `approve` am
  Morgen tut deshalb dasselbe wie am Tag und schickt ihn nicht aus Versehen in die Merge-Queue.
- **Die Fragen kommen vorher.** Der `spec-reviewer` liest abends alle offenen Features. Die Antworten binden die Jobs wie
  ein Brief (`Night:` im Auftrag), damit nachts weniger geraten und weniger geparkt wird.
- **`all` ist eine feste Liste.** Zeilen, die erst nachts entstehen, etwa aus Follow-ups, gehören nicht dazu. Sonst würde
  die Factory sich nachts selbst Arbeit geben. Seit 0.30.0 dürfen sie aber freie Slots füllen, siehe „Freie Slots nachts füllen“.
- **Kein Stopp bei einem Nutzungslimit.** Der Mensch will weder bei Codex noch bei Claude eine Warnschwelle. Es läuft
  weiter, bis ein Limit wirklich greift.
- **`--decide` hat Grenzen.** Der Manager nimmt den empfohlenen Weg, wo keine Quelle antwortet. Daten löschen, Rechte, öffentliche
  Schnittstellen und Kosten bleiben geparkt. Das steht nur im Prompt; die CLI kann die Art einer Frage nicht erkennen.
- **Manuelle Checks blockieren den Merge nicht.** Das hat der Mensch so entschieden: Er prüft morgens alles in einer Liste.

## Engere Overlap-Regel (0.28.0, 2026-12-23)

- **Warum.** Im Nachtlauf vom 22. auf den 23.12. wurde kein geplantes Feature fertig, weil fast jeder Job auf einen anderen
  wartete. Bisher reichte es, wenn eine Datei im Contract-Task **eines** der beiden Jobs stand.
- **Gemessen an 136 früheren Job-Paaren.** Die alte Regel ließ 17 Paare warten, bei 10 davon gab es höchstens zwei Dateien im
  Konflikt. Die neue lässt 8 warten, davon 2 mit so wenig Konflikt, und lässt kein weiteres Paar mit großem Konflikt durch.
- **„Nie warten“ ist abgelehnt.** In project-b hätten sich die Jobs dieser Nacht in 25 bis 50 Code-Dateien getroffen. Sie
  brauchen einen früheren Start (Teil B der Spec), keine fehlende Wartezeit.
- **Manifeste und Lockfiles sind kein Standard-Hotspot mehr.** Sie kollidierten einmal in 136 Paaren. Die Liste eines Projekts
  gehört dem Menschen: `factory doctor` gibt nur einen Hinweis.
- **`factory task merge` lehnt sie weiter ab,** wenn die Task-Zeile sie nicht nennt, jetzt nach Dateiname und damit auch in
  Unterordnern. Sonst hätte die kürzere Liste diesen Schutz zwischen parallelen Tasks aufgehoben.
- **Migrationen zählen nach Ordner.** `0017_a.sql` und `0017_b.sql` sind verschiedene Dateien mit derselben Nummer. Verschiedene
  Ordner teilen sich keine Nummern und blockieren nicht.

## Früher Start (0.29.0, 2026-12-23)

- **Warum.** Zwei Jobs, die sich wirklich in die Quere kommen, liefen bisher streng nacheinander: Der zweite wartete auch das ganze
  Review und die Merge-Queue des ersten ab. Jetzt beginnt er, sobald der erste gebaut ist und sein Review startet.
- **Gemessen.** Fixes nach der ersten Review-Runde treffen den nächsten Job selten: Von 254 früheren Paaren hatten 206 keine
  gemeinsame Datei, 31 eine oder zwei, 17 mehr. Bei den Jobs der langsamen Nacht waren es drei bis vier.
- **Ungeprüfter Code darf nicht nach main.** Der Branch des zweiten Jobs enthält Code, den noch niemand freigegeben hat. Darum steht
  `basedOn` auf dem Board, **bevor** git etwas zusammenführt, und nur die CLI entfernt es: wenn der andere Job gemerged ist und
  main im Branch steckt. Bis dahin lehnen `reviewers`, `gate`, `approve` und `merge` ab.
- **Nur eine Ebene.** Ein Job baut auf höchstens einem anderen auf. Er selbst bekommt solange kein `built`, also hängt sich niemand
  an ihn. Bei zwei Jobs im Weg wartet er, bis einer übrig ist.
- **Nicht nach einer eigenen Review-Runde.** Diese Runde hätte sonst für Code gezählt, den sie nie gesehen hat. Im Security-Review
  kam so ein verworfener Commit des ersten Jobs nach main.
- **Eigene Änderungen** des zweiten Jobs sind die Dateien, die sich von main **und** vom Stand des ersten Jobs unterscheiden. Nur ein
  Vergleich reicht nicht: main kann neuer sein als der Branch des ersten Jobs.
- **Niemand merged unter laufenden Developern.** Ist der andere Job gemerged, während dieser noch baut, bekommt der Lead nur eine
  Nachricht und führt `factory job rebase` selbst aus.
- **Bei einem Konflikt** mit dem gebauten Stand wartet der Job wie bisher auf den Merge.
- **Kein `split` für einen Job, auf dem ein anderer aufbaut.** Sein Code käme nie nach main, der andere hinge für immer fest.
- **Preis.** Wird der erste Job angehalten, hängt der zweite nach seinem Bau mit fest. Status und Nachtbericht nennen den Grund.

## Freie Slots nachts füllen (0.30.0, 2026-12-23)

- **Warum.** Im ersten echten Nachtlauf blieb ein Slot die ganze Nacht leer: Jede offene Zeile des Laufs wartete auf einen laufenden
  Job, während 5 und 12 andere Zeilen hätten starten können. Solche Zeilen laufen jetzt als Fill-Jobs mit.
- **Ein Slot bleibt frei.** Ein Fill-Job startet nur bei zwei freien Slots. Sonst müsste eine Zeile des Laufs, die gerade frei
  wird, auf ihn warten.
- **Nur einfache Zeilen.** Capability, `design` und `spec check` heißen: Der Mensch will mitreden. Über Fill-Jobs hat ihn abends
  niemand gefragt, darum parkt der Manager dort jede Frage zu Verhalten und Aussehen, auch mit `--decide`. Das steht nur im Prompt; die CLI
  kann die Art einer Frage nicht erkennen.
- **Follow-ups derselben Nacht zählen mit** (Entscheidung des Menschen). Braucht eines seine Entscheidung, bekommt es beim Triage
  `(spec check)`.
- **Der Lauf geht vor.** Seine Jobs warten nie auf einen Fill-Job und stehen vor ihm in der Merge-Queue: Jeder Merge kostet den
  nächsten Job einen Rebase und einen vollen Check.
- **Fill-Jobs halten den Lauf nicht auf und beenden ihn nicht.** Wartende Fill-Jobs zählen nicht als wartende Jobs des Laufs. Für
  weitere Fill-Jobs zählen aber alle, damit morgens nicht eine lange Reihe geparkter Jobs wartet.
- **Wartende Fill-Jobs zählen als belegter Slot.** Sonst starten bei Jobs, die sich oft überschneiden, immer neue, und nach dem
  nächsten Merge laufen alle zugleich.
- **`factory merge` übernimmt keine Backlog-Änderung aus einem Job-Branch.** Eine solche Zeile hätte niemand gesichtet, und der
  Autopilot würde sie starten. Neue Zeilen kommen nur über `follow-ups.md` und das Triage.
- **Check-Slots.** Fill-Jobs brauchen sie auch, und das hat den Lauf gebremst: siehe „Check-Slots nach Wichtigkeit“.

## Check-Slots nach Wichtigkeit (0.31.0, 2026-12-23)

Seit 0.32.0 nimmt jeder Step einen eigenen Slot in einer von drei Queues, auch das `gate` des Repos, siehe „Drei Queues für
Checks“. Die Reihenfolge hier gilt weiter, jetzt in jeder Queue.

- **Warum.** Am ersten Tag mit 0.30.0 hielt ein Check eines Fill-Jobs 56 Minuten lang einen der zwei Slots. Solange warteten in
  project-a ein Job beim Merge 67 Minuten und ein reiner Doku-Check 76 Minuten, der selbst 15 Sekunden brauchte. Den anderen
  Slot bekam immer project-b, weil project-a schon einen hielt.
- **Eine Reihenfolge, kein eigener Slot für Merges.** Der eigene Slot stünde meist leer oder brächte noch mehr Last. Die Load lag
  schon bei 60 bis 150 auf 24 Kernen, darum auch kein höheres `maxChecks`.
- **Der Merge geht auch vor die Checks des anderen Projekts** (Entscheidung des Menschen). Pro Projekt merged nur ein Job zur Zeit,
  darum blockiert das niemanden auf Dauer.
- **Laufende Checks werden nicht abgebrochen.** Das würfe Arbeit weg und könnte Container und Build-Locks zurücklassen.
- **60 Minuten.** Danach zählt ein Fill-Check als normal. Sonst käme er nie dran, solange tagsüber andere Checks warten.
- **Wartende Jobs behalten ihren Platz gegenüber Fill-Jobs.** Mit der Antwort des Menschen kommen sie über `maxParallel` hinaus zurück;
  so liefen bis zu 6 statt 3. Geparkte Jobs zählen nicht, sonst würde eine einzige Frage das Füllen bis zum Morgen stoppen.
- **Das `gate` des Repos allein braucht keinen Slot** (nur in 0.31.0). 38 solche Checks in zwei Projekten, der längste lief 16 Sekunden.
- **Eine ältere CLI sieht wartende Fill-Checks nicht** (eigener Dateiname). Sie kennt keine Ränge; sonst ließen beide einander den
  Vortritt, und ein freier Slot bliebe leer.
- **Die Nummer eines Checks ist reserviert, sobald er startet** (sein Log). Ohne Slot laufen öfter zwei Checks eines Jobs zugleich,
  und beide hätten dieselbe Datei geschrieben.
- **`factory update` startet den Watch neu.** Er läuft über Tage und behielt sonst den Code der alten Version.

## Drei Queues für Checks (0.32.0, 2026-12-23)

- **Warum.** Bei 600 Checks in zwei Tagen kamen 38 Stunden Warten auf einen Slot zusammen, während die CPU zu 59 bis 78 % frei war.
  Ein Check hielt seinen Slot für alle Steps. Ein `lint` von 3 Sekunden wartete
  deshalb hinter einem Test von 10 Minuten.
- **Drei feste Queues, ein Slot pro Step** (Idee des Menschen). Das Projekt legt in `project.json` fest, in welche Queue ein Step
  gehört. Die CLI rät nichts zur Laufzeit: Dieselbe Datei ergibt immer dieselbe Queue und dasselbe Zeitlimit.
- **Verworfen: zwei Queues.** Einfacher, aber ein e2e-Lauf von 2 Minuten wartet dann hinter Backend-Tests von 6 Minuten.
- **Verworfen: Slots nach CPU-Bedarf.** Jeder Step müsste sagen, wie viele Kerne er braucht. Diese Zahlen wären geschätzt, und
  niemand könnte die Reihenfolge der Starts nachvollziehen.

Simulation mit den 600 Checks, der schnelle Backend-Test mit höchstens 400 s. „Teil 2“ ist 0.33.0, siehe „Aktuelle Befehle, nur
rote Tests wiederholen“. Auch die 41,3 h für 0.31.0 sind simuliert, gemessen waren 38 h.

| | Warten auf Slots | Dauer aller Checks mit Warten | p90 |
|---|---|---|---|
| Vorher (0.31.0) | 41,3 h | 95,2 h | 23 min |
| Queues, alte Backend-Tests | 3,7 h | 57,8 h | 13 min |
| Queues, schnelle Backend-Tests | 2,3 h | 46,0 h | 10 min |
| Queues und Teil 2 | 2,0 h | 43,1 h | 10 min |
| Queues und Teil 2, jeder Step unter Last 30 % langsamer | 3,9 h | 57,3 h | 12 min |

Mit nur einem `long`-Slot statt zwei wären es 6,0 h Warten.

- **Ein Check hält nie zwei Slots.** Sonst könnten zwei Checks für immer aufeinander warten.
- **Der Platz in der Queue zählt ab dem Start des Checks.** Sonst müsste sich ein Check mit fünf Steps fünfmal hinten anstellen. Die 60
  Minuten, nach denen ein Fill-Job als normal gilt, sind dagegen nur Wartezeit, summiert über seine Steps.
- **Befehle aus dem Worktree, Queue und Zeitlimit aus REPO.** So wirkt eine Änderung sofort für alle offenen Jobs, und kein Job kann sein
  eigenes Limit ändern.
- **Ältere CLIs laufen noch mit.** `long` benutzt weiter den Pool-Ordner `check`, damit der Check einer älteren CLI dort
  mitzählt. Ein wartender Fill-Check heißt jetzt `<token>.fill2.json`: 0.31.0 würde die Zeit seit dem Start des
  Checks für seine Wartezeit halten, und beide könnten sich gegenseitig den Vortritt lassen.
- **Freier Speicher statt CPU.** Knapp war der Speicher (Swap voll), nicht die CPU. Ein `mid`- oder `long`-Step wartet deshalb unter
  `minFreeGb`, aber nur, solange ein anderer läuft. So wartet nichts für immer, wenn alle Repos dasselbe
  `minFreeGb` haben. Das begrenzt die Last, garantiert aber nichts: `mid` und `long` haben getrennte Locks, je ein Step kann im selben
  Moment starten.
- **Zeitlimit 10, 20 und 30 Minuten.** In zwei Tagen dauerten nur zwei einzelne Läufe über 30 Minuten, beide mit den alten Backend-Tests. Ein
  Step über dem Limit läuft kein zweites Mal, er würde wahrscheinlich wieder hängen.
- **Jede Prozessgruppe endet auf dieselbe Art:** SIGTERM, 10 Sekunden zum Aufräumen, dann SIGKILL. Das gilt beim Zeitlimit, nach
  jedem Step und bei einem Signal an die CLI. Vorher bekam ein Skript von `factory live` bei Ctrl-C sofort SIGKILL, und nach dem
  Schließen des Terminals lief es weiter.
- **Ein Step endet auch, wenn die CLI vorher stirbt.** `hc kill` schickt ihr SIGHUP, 0,5 Sekunden später SIGTERM und nach einer
  weiteren Sekunde SIGKILL. Die Steps laufen in einer eigenen Session und bekommen davon nichts. Ein Step, der SIGTERM ignoriert, liefe
  dann ohne Slot und ohne Zeitlimit immer weiter. Darum startet die CLI beim ersten Signal für jede Prozessgruppe einen kleinen
  eigenen Prozess. Er schickt der Gruppe nach 10 Sekunden SIGKILL. Ist sie schon vorher weg, endet er gleich.
- **Fertige Steps bleiben erhalten.** In einem Fall gingen mit einem abgebrochenen Check 129 Minuten verloren. Jetzt stehen die fertigen
  Steps nach jedem Step in `partial-check-<n>.json`. Gate und Merge zählen diese Datei nie als Check.
- **Ein Step zählt nur für den Code, auf dem er lief.** Vorher hielt der Check erst nach dem letzten Step fest, auf welchem Code er lief.
  Mit dem Warten zwischen den Steps wäre öfter ein Step für einen Commit grün gewesen, den er nie gesehen hat. Darum hat jetzt jeder Step
  seine eigene `treeId`. Ein Commit oder eine Änderung an einer getrackten Datei beendet den Check mit Exit 3.
- **Eine neue ungetrackte Datei beendet den Check nicht.** Sonst würde ihn schon ein Log stoppen, das jemand in den Worktree
  schreibt. Der Check gilt dann aber nicht als `clean`, und kein späterer Check übernimmt seine Steps. Ohne diese Regel hätte ein voller
  Check für einen Commit grün sein können, in dem die Datei fehlt.
- **Preis:** Ein Report, den ein Test schreibt und den git nicht ignoriert, gilt als geänderter Code. Die Steps davor laufen dann noch
  einmal. Solche Dateien gehören in `.gitignore`.
- **Änderungen, während ein Step läuft,** sehen aus wie dessen eigene Ausgabe. Sie beenden den Check deshalb nicht. Ist am Ende eine
  getrackte Datei anders als am Anfang, gilt der Check aber nicht als `clean`, denn die Steps danach liefen nicht auf dem Commit. Vorher
  konnte ein voller Check für einen roten Commit grün und `clean` sein. Seit 0.33.0 reicht es auch nicht, dass die Datei am Ende
  wieder wie vorher ist. Preis: Schreibt ein Step getrackte Dateien um, nimmt
  `factory merge` den Check erst, wenn diese Änderung committet ist. Schreibt er sie in jedem Lauf anders, z. B. mit einem
  Zeitstempel, hilft auch das nicht: Dann gehört die Datei in `.gitignore`.
- **Eine neue ungetrackte Datei, die jemand schreibt, während ein Step läuft,** zählt nur außerhalb aller `paths` als Ausgabe. Bis 0.33.0
  galt das nur für abgebrochene Checks, siehe „Neue Dateien in den `paths` einer Komponente“.
- **`factory doctor` gibt nur Hinweise.** Er vergleicht den Median der letzten 20 Läufe aus `factory/jobs` mit der Queue: unter 30 s
  `short`, unter 3 Minuten `mid`, sonst `long`. Einen gesetzten Wert ändert niemand von selbst, denn die Queue soll sich nicht verschieben.
  Seit 0.35.0 füllt `factory update` nur, was fehlt, siehe „Queues füllen sich selbst“.
- **`maxChecks` gilt weiter** als `queues.long.slots`, wenn das fehlt (seit 0.35.0 zieht `factory update` es dorthin um). So braucht kein Projekt sofort eine Änderung, und ohne eigene `queue` laufen
  nicht mehr Tests zugleich als vorher.

## Aktuelle Befehle, nur rote Tests wiederholen (0.33.0, 2026-12-23)

- **Warum.** Ein Check liest seine Befehle aus dem Worktree. Als main in project-a schnelle Backend-Tests bekam, liefen in den offenen
  Jobs weiter die alten. Und ein roter Test wiederholte die ganze Suite: 75-mal in zwei Tagen, zusammen 267 Minuten, im Median wegen
  eines einzigen Tests.

**Aktuelle Befehle**

- **Der Check hält an, statt selbst zu mergen.** Im Worktree arbeitet vielleicht gerade ein Agent. Der Check nennt nur den nächsten
  Schritt.
- **main kommt nur über den Job-Branch in einen Task.** Merged ein Task main selbst, zählen alle Änderungen von main als seine
  eigenen, und sein Check lässt jede Suite laufen.
- **Die Meldung darf nicht im Kreis führen.** Den Job-Branch soll ein Task nur mergen, wenn dieser den neuen Befehl wirklich
  mitbringt. Sonst ist erst der Lead mit `factory job rebase` dran. Verglichen wird deshalb mit dem `mainBranch` aus REPO, den der
  Rebase merged, und nicht mit dem des Jobs. Ist die `project.json` dort kaputt, scheitert auch der Rebase, also läuft der Check.
- **Ein test-writer soll vor dem Merge seiner Tests nichts mergen.** Im Job-Branch sähe er den Code der Developer.
- **Es zählen nur Steps, die wirklich laufen würden,** und nur Befehle, die main selbst geändert hat. Ein geändertes `rerun` hält nichts an:
  Ohne das neue tut der Branch, was er bisher tat.
- **`factory job rebase` verlangt `--full` nur noch in der Merge-Queue.** Mitten im Bau reicht der normale Check.

**Nur rote Tests wiederholen**

- **Grün heißt weiter: Jeder Test ist in einem der beiden Läufe grün gewesen.** Der Step bleibt `flaky`. Ist ein Test nur im ganzen Lauf
  rot, weil ein anderer vor ihm lief, wird er allein immer grün: Für solche Suiten verbietet das Handbuch `rerun`, der Check merkt es nicht.
  Seit 0.36.0 merkt es der `--full`-Check, siehe „Nur die roten Tests, aber nie vor dem Merge“.
- **Die Spec verlangte nur, dass `rerun` scheitert, wenn es nichts findet.** Das reicht nicht. So verhält sich Playwright 1.66.0 (im
  Quellcode geprüft):

  | Vor `--last-failed` | Dann |
  |---|---|
  | es gibt keine Liste | die ganze Suite läuft |
  | die Liste ist leer, z. B. weil der Webserver nicht startete | `No tests found`, Exit 1 |
  | der Lauf hielt beim ersten roten Test an (`-x`) | der rote und alle, die noch nicht dran waren; bei mehreren Workern fehlt der Test, der dabei abgebrochen wurde |
  | der Lauf stürzte ab, bevor er die Liste schrieb, und eine ältere liegt noch da | nur die Tests der älteren Liste laufen: grün, obwohl die Suite nie lief |
  | im Ausgabeordner liegen Screenshots | die der grünen Tests sind danach weg |

- **Darum ein neuer, leerer Ordner für jeden Step** (`FACTORY_RERUN_DIR`). Eine ältere Liste kann dort nicht liegen.
- **Im Zweifel läuft der ganze Step noch einmal:** ohne Liste, nach einem Signal (sie kann halb sein) und wenn sich der Code während des
  ersten Laufs geändert hat. Die grünen Tests haben den neuen Code nicht gesehen, und `rerun` lässt sie aus. Preis: Schreibt ein
  Test eine Datei in die `paths` einer Komponente, die git nicht ignoriert, läuft jedes Mal der ganze Step.
- **Ob die Liste vollständig ist, kann die Factory nicht prüfen.** Das kann nur der Befehl des Projekts garantieren: Fehlt ein roter Test
  darin, wird der Step grün. Darum sagt das Handbuch: im Zweifel kein `rerun`. Und darum gibt der Mensch jedes `rerun` frei, das ein Job
  neu setzt oder ändert. In einer neuen Komponente nicht: Deren `test` gibt auch niemand frei.
- **Die Screenshots des ersten Laufs bleiben.** Sonst sähen die Reviewer nur die der wiederholten Tests.

**Für welchen Code ein Step zählt**

- **Zwei Läufe sind zwei Gelegenheiten, den Code zu ändern.** Ein roter Commit wurde grün, wenn jemand die Datei nach dem ersten Lauf
  änderte und nach dem zweiten zurücksetzte. Darum schaut der Check vor jedem zweiten Lauf nach dem Code, auch ohne `rerun`.
- **War eine getrackte Datei zwischendurch anders, ist der Check nicht `clean`,** auch wenn sie am Ende wieder wie vorher ist. Gate und
  Merge nehmen ihn nicht. Dasselbe gilt für Änderungen, die beim Start nicht committet waren und am Ende weg sind (`git stash`).
  Auch für eine Datei, die git nicht kennt und die während eines Steps verschwindet: Sonst zählte der Step für HEAD, und ein Commit, dem
  diese Datei fehlt, kam bis nach main. Ausgenommen ist, was ein Check selbst geschrieben hat: Ein Step darf seinen alten Report ersetzen.
  Preis: Ein Projekt, in dem ein Step eine getrackte Datei ändert und ein späterer sie wiederherstellt, kommt weder durchs Gate noch
  durch den Merge.
- **Ändert sich während eines Steps eine getrackte Datei, zählt er nur noch für die Komponenten, deren Dateien die ganze Zeit gleich
  waren.** Seine Tests haben vielleicht noch die alte Datei gesehen. Ein `--full`-Check übernimmt ihn nie. Ein normaler Check übernimmt
  ihn, wenn die Datei nicht zu seiner Komponente gehört: Eine Suite von 20 Minuten soll nicht wegen einer Änderung in `docs/` noch
  einmal laufen. Preis: Der Step eines Formatters läuft im nächsten Check noch einmal.
- **Ein Step wird nur mit demselben `rerun` übernommen,** auch auf demselben Commit. Sonst bliebe ein Step grün, den nur ein `rerun`
  grün gemacht hat, das niemand freigegeben hat und das inzwischen wieder weg ist. Der Commit allein reicht nicht: Der Check liest seine
  Befehle beim Start. Verschwindet danach eine nicht committete Änderung an `rerun`, laufen die nächsten Steps schon auf dem Commit,
  aber noch mit diesem `rerun`. Preis: Nach einem geänderten `rerun` läuft der Step noch einmal, auch nach einem Ergebnis von 0.32.0.
  Seit 0.36.0 gilt das nur noch für einen Step, der durch einzelne Tests grün wurde, siehe „Nur die roten Tests, aber nie vor dem Merge“.

## Tests der Agents und Monitoring (0.34.0, 2026-12-24)

- **Warum.** Seit 0.32.0 haben die Steps eines Checks Slots und ein Zeitlimit. Tests, die Agents selbst starten, liefen daran vorbei. Und
  ob ein Step hängt, ein Check ewig wartet oder nach einem Check noch ein Prozess läuft, sah nur, wer selbst nachschaute.

Gemessen an den echten Läufen in project-b und project-a, 20. bis 23.12.2026:

| Frage | Antwort |
|---|---|
| Welche Loops schreiben Agents? | In 34.776 Shell-Aufrufen 41 Loops um Tests (95 min) und 40 Aufrufe mit `--repeat-each` (35 min), fast alle von Developern. Codex loggt keine Minuten, es sind also mehr. Viele Loops starten verschiedene Tests, nicht einen Test n-mal |
| Findet eine Textsuche sie? | Nein, sie trifft auch 51 andere Aufrufe: Loops, die warten (`while pgrep -f "cargo test"`), Dateien schreiben oder suchen. Der Parser des Push-Hooks unterscheidet das |
| Was kostet sonst noch? | 75 einzelne Läufe über 2 Minuten brauchen 294 der 565 Minuten aller einzelnen Läufe: 45-mal ein `cargo test` mit seinem Build (188 min), 12-mal eine ganze Suite (51 min) |
| Wie oft läuft ein Step doppelt so lange wie üblich und 5 Minuten länger? | Bei 32 von 10.409 Läufen. Alle 32 endeten von selbst: Die Meldung heißt „langsam“, nicht „kaputt“ |
| Wie oft wartet ein Step über 30 Minuten auf einen Slot? | Nie bei 5.615 Steps, simuliert mit den drei Queues; am längsten waren es 8 Minuten. Die Meldung heißt also, dass etwas nicht stimmt |
| Erkennt man einen Leftover am Ordner? | Nein, dort laufen auch Programme des Menschen und MCP-Server. An `FACTORY_RUN` in `/proc/<pid>/environ` schon; 996 Prozesse zu lesen dauert 20 ms |

**`factory test`**

- **Ein einzelner Lauf mit wenigen Tests bleibt frei, ohne Slot.** Im Schnitt dauert ein einzelner Lauf 27 s, und wer test-first arbeitet, braucht ihn
  sofort. Auch die 75 langen Läufe bleiben frei, bis auf 12: Das sind ganze Suites, und die gehen durch `factory test`.
- **Ein Slot und ein Zeitlimit für alle Läufe zusammen.** Sonst hielte `--repeat 100` den Slot stundenlang.
- **Kein Gate und kein Merge zählt ein Ergebnis.** Sonst gäbe es einen zweiten Weg zu Grün, neben `factory check`.
- **Eine ganze Suite außerhalb eines Checks ist eine Regel im Prompt, kein Fall für den Hook.** Der müsste raten, was eine ganze Suite ist.

**Der Hook gegen Test-Loops**

- **Die Regel steht in `factory-no-push.mjs`, nicht in einem neuen Hook.** Sie braucht denselben Parser, und Hooks dürfen nur `node:`-Module
  importieren. So gibt es keine zweite Kopie und keinen zweiten Prozess pro Shell-Aufruf.
- **Sie gilt nur in einem Worktree der factory** (`.git` ist eine Datei, und der Ordner heißt `factory-…`). Im Haupt-Checkout und in einem eigenen
  Worktree des Menschen gibt es keinen Job, für den man `factory test` starten könnte.
- **Im Zweifel geht der Aufruf durch,** auch bei einem Fehler in der Regel. Bei der Push-Regel ist es umgekehrt: im Zweifel nein. Ein
  übersehener Loop kostet nur Zeit, eine falsche Absage schickt den Agent auf einen Umweg.
- **`vitest`, `jest` und `pytest` zählen nur dort, wo ein Befehl beginnt,** oder hinter einem bekannten Launcher wie `npx` oder `uv run`. Sonst träfe die Regel
  auch, wer auf einen Test wartet (`pgrep -f pytest`), nach einem sucht oder `pytest` installiert. Preis: Ein Loop hinter einem
  unbekannten Wrapper geht durch.
- **Die Meldung nennt zwei Wege:** `--repeat <n>` für einen Test, sonst den ganzen Loop in Anführungszeichen hinter `--`. Denn viele Loops
  wiederholen nichts. Dabei zählt nur der Exit-Code des ganzen Loops. Darum steht `|| exit 1` in der Meldung: Sonst sähe ein roter Test in
  der Mitte grün aus. Und darum keine Pipe hinter dem Test: Bei `cargo test | tail -1 || exit 1` zählt nur der Exit-Code von `tail`. So
  schreiben Agents ihre Loops oft.
- **Ergebnis:** Von den 34.776 Aufrufen lehnt der Hook 83 ab, einen davon zu Unrecht: Dieser Loop listet Tests nur auf.

**Monitoring**

- **Jeder Slot und jeder Eintrag in der Warteliste sagt, wofür er ist:** Job, Task, Step, Log und Zeitlimit. `factory checks`, `factory status`, das
  Panel und `factory watch` lesen nur das. Einträge einer älteren CLI haben keinen Step. Sie werden ohne ihn gezeigt und nie als langsam gemeldet.
- **`FACTORY_RUN` ist der Pfad des Logs ohne `.log`.** So bleiben zwei Checkouts mit gleichem Namen getrennt, und das Log sagt, wann der Lauf endete.
- **Üblich ist die Dauer eines einzelnen Laufs.** Wiederholt der Check einen roten Step, beginnt die Zeit neu. Zusammengezählt wären es 42 Meldungen statt 32.
- **Ein Fill-Job darf lange warten.** Das meldet der Watch erst, wenn sein Check nach 60 Minuten als normal zählt.
- **Ein Leftover zählt nach 10 Minuten, ohne Ergebnisdatei erst nach 30.** Ein `setup` hält keinen Slot und schreibt vielleicht lange nichts ins Log. Nach
  10 Minuten hätte der Watch dem Menschen geraten, einen Check zu beenden, der noch arbeitet. Preis: Was ein abgebrochener Check
  übrig lässt, wird 20 Minuten später gemeldet. Ist auch das Log weg, zählt der Leftover sofort, und die Meldung nennt keine Zeit.
- **Niemand beendet einen Prozess von selbst.** Der Watch meldet jeden Fall einmal. Einen hängenden Check beendet der Lead, nachdem er das Log gelesen
  hat, einen Leftover der Mensch. Der `kill` in der Meldung hat nur die PIDs, die sie auch nennt, und eine Bedingung: Kindprozesse erben
  `FACTORY_RUN`, und ein Build-Daemon aus einem alten Check arbeitet vielleicht schon für den nächsten.
- **Eine Meldung über Checks schiebt den Alarm des Autopiloten nicht hinaus.** Jede Meldung löst beim Manager einen Turn aus, und ein Turn startet dessen
  15 Minuten neu. Bei einem neuen Fall alle paar Minuten käme der Alarm nie. Dieser eine Turn zählt deshalb nicht.
- **Der Night-Report nennt Uhrzeiten und `factory checks`, aber kein `kill`.** Er wird erst Stunden später gelesen. Dann kann die PID schon zu einem anderen
  Prozess gehören.
- **Von einer Kommandozeile bleiben das Programm und sein erstes Argument,** bis zur ersten Option. Der Rest kann ein Passwort enthalten, und der Text geht an
  ein Modell und in Dateien. Der Befehl eines Steps, der läuft oder wartet, steht in der Slot-Datei und im Log, nicht in `factory checks --json`.
- **Der Watch und der Night-Report melden nur Namen, wie die factory sie schreibt.** Die Slot-Dateien kann jeder beschreiben, und der Manager kopiert Befehle aus der Meldung. Wie
  eine Komponente heißt, entscheidet das Projekt: Ein ungewöhnlicher Name fehlt in der Zeile, die Meldung kommt trotzdem.
- **Das Panel fragt `factory checks --json`,** alle 15 Sekunden und nur, solange es sichtbar ist. So steht die Regel an einer Stelle. Findet herdr kein `factory`
  im PATH, fehlt die Zeile.

**Grenzen**

- Ein Leftover, der mit bereinigter Umgebung gestartet wurde, fällt nicht auf. Der einzige sichere, der sich beim Messen fand, war so
  einer: ein Hilfsprozess eines UI-Tests, 46 Stunden alt. Prozesse in Containern fehlen auch, und Programme, die ihre Umgebung
  überschreiben, zum Beispiel Chromium.
- Wird der letzte Job innerhalb von 10 Minuten nach seinem Check gemergt und der Autopilot ist aus, hat sich der Watch vorher beendet.
  `factory checks` zeigt den Leftover trotzdem.

## Queues füllen sich selbst, Queue und Rerun im Settings-Tab (0.35.0, 2026-12-24)

Seit 0.32.0 sollte der Mensch für jeden Step eine `queue` in `project.json` schreiben. In zwei Projekten wären das 11 Zeilen gewesen, und
`factory doctor` kannte jede davon schon. Seine Frage: „Kann das nicht automatisch passieren?“

- **Der Wert wird einmal geschrieben und bleibt dann in der Datei.** `factory update` und `factory config --queue auto` füllen nur, was fehlt, ab drei
  gemessenen Läufen des heutigen Befehls. Verworfen: die Queue bei jedem Lauf aus den neuesten Zeiten bestimmen. Dann wartete derselbe Step an
  verschiedenen Tagen an verschiedenen Stellen, und niemand könnte in git nachlesen, warum.
- **Ein Wert, der da ist, gilt als der des Menschen,** auch wenn ihn die factory geschrieben hat. Passt er nicht mehr zur Zeit, sagen es `factory doctor`
  und der Settings-Tab. Ändern muss ihn jemand mit einem Klick.
- **`factory init` lässt `queue` weg.** Vorher stand überall `long`, und es hätte nie etwas gefehlt.
- **Den Commit nach `factory update` macht weiter der Mensch,** das Auffüllen in einem neuen Projekt der Manager: Dort gibt es beim ersten Update noch keine Zeiten.
- **Eine andere `queue` auf main schickt keinen fertigen Job in den Rebase,** wie bei `maxParallel`. Wo ein Step wartet, ändert sein Ergebnis nicht. Ein
  anderes `rerun` schon, denn es entscheidet, wann ein roter Step grün wird (seit 0.36.0 nicht mehr in einem `--full`-Check, darum auch hier kein Rebase).
- **`rerun` schaltet nur der Mensch ein.** Braucht ein Test, was ein anderer hinterlassen hat, wird er allein grün, obwohl er im ganzen Lauf rot ist. Das
  sieht keine Prüfung. Darum steht der Satz dazu direkt neben dem Schalter, und kein Prompt fordert einen Agenten dazu auf.
  Seit 0.36.0 ist das überholt: Der nächste Abschnitt sagt, warum niemand mehr urteilen muss.
- **Angeboten wird nur ein Befehl, der sicher stimmt:** der Befehl des Steps selbst mit `--last-failed` am Ende, und nur, wenn Playwright darin genau einmal und
  als Letztes startet. Bei `a && b` bekäme nur `b` die Option. `npm run` braucht ein `--` davor, pnpm und npx nicht (ausprobiert). Im Zweifel gibt es kein Angebot, und alles bleibt wie bisher.
- **Die Regel zählt auf, was sicher geht, nicht, was schiefgeht.** Die erste Fassung verbot `maxFailures`, `-x` und `--pass-with-no-tests`. Das Review fand mit
  Playwright 1.66 zwei weitere Wege zu einem falschen Grün: Mit `globalTimeout` fehlt ein unterbrochener Test in der Liste, und mit `--shard`, `--only-changed` oder
  `--test-list` ist ein Lauf ohne Tests grün. Eine neue Option von Playwright wäre die nächste Lücke. Deshalb gibt es kein Angebot, sobald etwas nicht bekannt ist: eine
  andere Option, ein Paket, das die Config importiert, ein `cd` im Script. Auch ein Kommentar mit `maxFailures` verhindert das Angebot: Kommentar und Code sicher zu trennen,
  braucht einen Parser. Vor 1.63 listet Playwright Tests nicht, die nie liefen.
- **Der Tab fragt die Zeiten nur ab, solange er offen ist** (`factory band --steps`). Das Band fragt alle 3 Sekunden, und dafür müsste es jedes Mal alle Ergebnisse lesen.
- **Eine neue `queue` steht direkt vor `paths`,** nicht am Ende der Komponente. Am Ende änderte sie auch die Zeile davor (ein Komma) und stand dort, wo
  ein Job seine neue Komponente anfügt. Dann gab es beim Merge einen Konflikt, und ein Klick schickte den fertigen Job doch in den Rebase.
- **`project.json` wird nur geschrieben, wenn sie noch so ist wie gelesen.** Das Lesen der Zeiten dauert rund 100 ms. Beginnt in dieser Zeit ein Merge, gingen sonst dessen Zeilen verloren.
- **Ein Name oder Befehl, den das Band nicht ganz zeigen kann, hat keinen Schalter.** Sonst würde jemand etwas ändern, das er nicht gelesen hat.

## Nur die roten Tests, aber nie vor dem Merge (0.36.0, 2026-12-24)

0.35.0 bat den Menschen, `rerun` einzuschalten, wenn kein Test braucht, was ein anderer hinterlassen hat. Seine Antwort: „Wie soll ich 5 denn wissen?“
Er kann es nicht wissen. Gebraucht wird das Urteil nur wegen einer Gefahr: Ein Test ist im ganzen Lauf rot und allein grün.

- **Die Checks während eines Jobs wiederholen von selbst nur die roten Tests, ein `--full`-Check immer den ganzen Step.** `factory merge` nimmt nur einen
  grünen `--full`-Check genau dieses Commits. Damit kommt kein Grün aus einzelnen Tests nach main, und niemand muss die Tests beurteilen.
  Von 67 zweiten Läufen in project-b und project-a lagen 54 während eines Jobs (beide Läufe zusammen 253 min) und 13 im `--full`-Check (45 min).
- **Verworfen: Der Manager liest die Tests und fragt den Menschen mit einer Empfehlung.** Das deckte alle 67 ab. Aber das Urteil eines Agenten wäre die einzige
  Sicherung vor dem Merge, und der nächste Job mit einem neuen Test macht es ungültig.
- **Verworfen: jeden Test einmal allein laufen lassen.** In project-b sind das rund 1000 Tests, und das Ergebnis veraltet genauso schnell.
- **Ein Step sagt `whole: true`, nicht „nur einzelne Tests“.** Was ein Ergebnis nicht sagt, gilt nie als ganzer Lauf. Ein Ergebnis aus 0.33 bis 0.35 mit
  `rerun` läuft darum im `--full`-Check noch einmal. Ein Step aus einem ganzen Lauf wird übernommen, egal was `rerun` heute sagt.
- **Der Befehl wird bei jedem Check aus dem geprüften Worktree bestimmt,** nicht in `project.json` geschrieben. Bekommt die Playwright-Config später
  `globalTimeout`, wiederholt schon der nächste Check wieder den ganzen Step.
- **Ein eigenes `rerun` behält im `--full`-Check seinen Ordner** (`FACTORY_RERUN_DIR`), obwohl dort immer der ganze Step noch einmal läuft: Der Befehl des Steps
  schreibt seine Liste dorthin und würde ohne den Ordner scheitern.
- **`null` heißt aus.** Kein Eintrag heißt an, sonst bliebe alles beim Alten, bis jemand klickt. Nimmt ein Job das `null` wieder weg, braucht er eine
  Freigabe: Der Merge trüge das nach main, und das „Aus“ des Menschen wäre ohne ein Wort weg.
- **Eine leere Liste von Playwright zählt nicht.** Startet der Webserver einmal nicht, schreibt Playwright eine Liste ohne Tests, und `--last-failed` endet mit
  `No tests found`. Seit es von selbst läuft, machte das einen Check rot, den eine Wiederholung des ganzen Steps grün gemacht hätte.
- **Preis:** Einen Test, der nur wegen eines anderen rot ist, findet erst der `--full`-Check, also nach dem Review. Vorher steht er in jedem Check als `flaky`.
  Und was ein Step aus allen Tests zusammen baut (project-b: ein Blatt mit allen Bildern), entsteht nicht neu, wenn nur ein Test wiederholt wird.

## Zwei eingebaute Presets: low und high (0.37.0, 2026-12-24)

Der Mensch will selbst wählen, ob ein Job mehr Tokens für mehr Qualität ausgibt, und zwar in jeder Installation, ohne `presets.json` zu schreiben.

- **`Claude Code low` ist das bisherige `Claude Code`, `Claude Code high` ist neu.** Verworfen: `Claude Code` behalten und beide daneben stellen. Zwei von
  drei Einträgen wären gleich.
- **Der alte Name heißt überall low.** Boards, Jobs und `settings.json` nennen ihn schon, und ein Job, dessen Preset fehlt, startet nicht mehr. Er wird beim
  Lesen übersetzt, nicht umgeschrieben: Ein Board ändert nur, wer einen Befehl darauf ausführt.
- **Low nennt für die Rollen eines Jobs nichts.** Damit gelten `models` und `effort` aus `project.json` wie bisher.
- **High nennt für jede Rolle den Effort, ein Modell aber nur für den code-reviewer (opus statt sonnet).** Nennte es alle Modelle, setzte es eine Rolle, die
  ein Projekt auf opus gestellt hat, wieder auf sonnet. Der Effort aus `project.json` gilt dagegen nicht: Wer high wählt, will genau das ändern.
- **security-reviewer und spec-reviewer sind in beiden auf opus, high.** Was sie übersehen, findet danach niemand mehr. Kein Reviewer läuft auf dem Effort `low`:
  In den veröffentlichten Messungen zu Opus 5.5 findet er deutlich weniger Fehler als auf `medium`.
- **Der Manager läuft in beiden auf opus, medium,** aber nur mit `factory manager start`. Er verteilt Arbeit und prüft Berichte; mehr Effort bringt dort wenig.
- **Preis, geschätzt:** Ein Job kostet auf high rund 40 bis 65 % mehr. Grundlage sind die Kosten pro Rolle aus 30 Jobs in project-b und project-a, in
  denen der developer gut die Hälfte ausmacht. Gemessen ist high noch nicht.

## Schutz vor Signalen an alles (0.38.0, 2026-12-26)

Am 2026-12-26 wollte ein developer prüfen, was sein Skript bei einem Abbruch tut. `pgrep` fand nichts, `ps -o pgid= $pg` listete darum die Gruppen fast aller Prozesse,
und `kill -TERM -- -$g` beendete sie: alle Agents beider Projekte und die Desktop-Session.

- **Die Regel steht in `factory-no-push.mjs`,** wie die gegen Test-Loops: Sie braucht denselben Parser. Der merkt sich jetzt zu jedem Wort, ob eine Variable darin außerhalb von
  Anführungszeichen stand. Mit Anführungszeichen ist ein leerer oder mehrzeiliger Wert nur ein Fehler von `kill`.
- **Sie gilt in jeder Session,** auch im Haupt-Checkout. Der Schaden ist überall derselbe.
- **Im Zweifel geht der Befehl durch,** wie bei den Test-Loops. Sie verhindert ein Versehen, keinen Agent, der Schaden will. Skripte in Dateien, Heredocs und `trap` liest sie nicht.
- **Verworfen: ein Schutz im Kernel (Landlock).** Er hätte genau diesen Befehl gestoppt. Aber rootless Podman startet darunter nicht, und project-a braucht Podman.
- **Verworfen: nur eine Regel im Prompt.** Sie kostet in jedem Job Tokens und hilft gerade dann nicht, wenn der Agent den Fehler nicht sieht. Die Absage nennt die richtige Form in dem
  Moment, in dem sie gebraucht wird.
- **Gemessen:** Von 47.937 verschiedenen Bash-Aufrufen der Claude-Agents in project-a und project-b trifft sie genau einen, den vom Absturz, und von 33.549 Aufrufen der
  Codex-Agents keinen.

## Nach einem Neustart warten die Jobs auf den Menschen (0.39.0, 2026-12-26)

Nach dem Absturz standen alle Agents still, und so wollte es der Mensch auch. Es hielt aber nur durch Zufall: Die Watch hätte jeden Job nach 15 Minuten gemeldet, der Autopilot
neue gestartet. Und zwei Worktrees enthielten Code, den ein Agent für einen Test absichtlich kaputt gemacht hatte.

- **Pausiert ist, was in einem anderen Herdr-Prozess gestartet wurde.** Alle Terminals hängen an einem Prozess (`herdr-core hold`). Boot-ID, Prozess-ID und Startzeit
  zusammen sind sein Name, er steht als `herdrRun` am Job. Verworfen: die Uptime des Rechners. Sie sieht nicht, wenn nur die Desktop-Session oder Herdr abstürzt.
- **Die CLI hält die Pause, nicht der Prompt.** Alle Befehle fragen `src/restart.js`. Verworfen: nur eine Regel für den Manager. Watch und Autopilot lesen sie nicht.
- **`factory job start` beendet sie, `approve` und `rework` auch, wenn der Job auf den Menschen wartet.** Beide sind dann sein Wort für genau diesen Job. Das `approve`, mit dem der
  Manager nach den Reviews weitermacht, und `--night` sind es nicht und werden abgelehnt. Erst wenn der Lead die Nachricht hat, ist die Pause zu Ende.
- **Was andere Befehle dem Lead sagen wollten, wartet am Board** (`heldMessages`) und geht mit dem Start raus. Sonst weckte der Merge eines anderen Jobs ihn auf, oder die
  Nachricht wäre weg.
- **`needs-human` heißt nicht pausiert,** denn der Job wartet schon auf den Menschen und soll nichts blockieren. Sein Lead bekommt trotzdem erst mit dessen Antwort wieder eine Nachricht.
- **In eine Shell wird nie getippt.** Kommt ein Lead als Shell zurück, würde sie den Text ausführen. Sie wird beendet, und ein neuer Lead bekommt den Text.
- **Der Merge fasst den Worktree eines pausierten Jobs nicht an.** Scheitert `git merge` dort, wird er abgebrochen, und ein angefangener Merge des Agents wäre weg.
- **Die Schritte stehen in der Ausgabe von `factory job state`,** nicht in den Prompts. Sie kosten so nur nach einem Neustart Tokens.
- **Jobs einer älteren Factory** haben kein `herdrRun`. Sie erkennt man an der Zeit in `lead.json`, und bevor die CLI diese Datei schreibt, merkt sie sich die Pause am Board.
- **Slots kennen den Boot.** Nach einem Neustart kann ein fremder Prozess die alte Prozess-ID haben, und der Slot gälte als belegt.
- **Ohne `/proc` ist nichts pausiert** (macOS, eine Sandbox mit eigener Prozessliste). Im Zweifel bleibt alles, wie es war, statt jeden Job anzuhalten.

## Ein Temp-Ordner pro Job, und alte Daten gehen von selbst (0.40.0, 2026-12-26)

Vor dem Absturz lagen bis zu 21 GB in `/tmp`, also im Arbeitsspeicher: Cargo-Builds in den Scratchpads von Claude, Caches von Node, Playwright und Vite. Dazu kamen die `target/`-Ordner
fertiger Tasks und 28 GB Screenshots längst gemergter Jobs. Die Idee des Menschen: ein eigener Temp-Ordner pro Job, der mit dem Job verschwindet.

- **Die CLI legt den Ordner an und löscht ihn, nicht der Lead.** Ein Agent vergisst es, und ein Absturz verhindert es. So wird auch kein Prompt länger.
- **Ein Teil pro Task.** Er wird schon beim Merge des Tasks geleert. Sonst läge der größte Teil bis zum Ende des Jobs.
- **Unter `~/.cache`, mit kurzem Namen.** Auf der Platte sind die Tests fast so schnell wie in `/tmp` (gemessen ohne Last; unter Last stimmt es nicht, siehe 0.46.0). Kurz, weil ein Socket-Pfad höchstens 107 Zeichen haben darf. Verworfen:
  `~/.config/factory`, denn dort liegen Einstellungen, die niemand mit wegwerfen darf.
- **`target/` bleibt im Worktree** und geht zum selben Zeitpunkt. 27 Dateien der beiden Projekte nennen den Ort. Braucht der Task noch einen Build, kopiert die CLI ihn aus dem Job.
- **Der kopierte Build bekommt ein Datum vor dem Worktree.** Cargo vergleicht Zeiten. Mit denen des Jobs hielt es den Code des Tasks für schon gebaut, und kaputter Code war grün
  (mit echtem Cargo nachgestellt). So baut es den eigenen Code neu und behält die Abhängigkeiten.
- **Einen gemergten Task räumt nur sein eigener Merge auf.** Nach dem Review arbeitet der Developer weiter, `lead.json` sagt aber noch `merged`. Ein späteres Aufräumen von außen nähme ihm
  den Build-Ordner weg.
- **Dieser Merge wartet bis zu 30 s auf das Ende des Turns (0.40.1).** Der Lead mergt direkt auf den Bericht. In sieben von rund 20 Merges galt der Developer deshalb noch als
  beschäftigt, und bis zu 60 GB blieben liegen. Er war jedes Mal nach höchstens 10 s fertig. Verworfen: später nachholen, aus dem Grund im Punkt davor.
- **Dateien eines Containers löscht `podman unshare rm` (0.40.1).** Sie gehören einer Sub-UID. Es kommt erst dran, wenn das normale Löschen scheitert. Hängt podman, was hier schon
  vorkam, endet es nach 10 Minuten und wird im selben Befehl nicht noch einmal gefragt. Ein Worktree mit einem Ordner, den git nicht lesen kann und nicht ignoriert, bleibt ganz stehen:
  git meldet ihn sonst als sauber.
- **Gelöscht wird nur, was das Board als fertig kennt.** Der Name des Ordners beweist nichts, weil Projekt-Codes neu vergeben werden können. Deshalb steht der Besitzer in `owner.json`. Ohne Board
  oder ohne Antwort von `hc` bleibt alles liegen.
- **Die Ordner einer Claude-Session bleiben leer stehen.** Im Versuch lief die Session auch nach dem Löschen weiter, nur das Scratchpad legte sie nicht selbst wieder an.
- **`env TMPDIR=… claude` statt einer Einstellung.** `hc run` reicht keine Variablen weiter, und Claude Code ignoriert beide in der `settings.json` eines Projekts. Der Resume-Hook meldet sie
  mit, sonst wären sie nach einem Neustart weg.
- **Screenshots 14 Tage nach dem Merge,** als feste Zahl im Code. Verworfen: Löschen nach Alter oder bei wenig Platz. Beides trifft auch laufende Jobs.

## Fehler, die niemand sah (0.41.0, 2026-12-28)

Die Analyse von 122 Jobs fand Fehler, die ohne Meldung schiefgehen. Der schlimmste ist wirklich passiert: Nach dem Neustart vom 26.12. lief der Code-Reviewer in 9 Jobs auf Sonnet
statt auf Opus.

- **Der Lead startet neu, in derselben Session.** Herdr merkt sich höchstens 2 KB, die Modelle der Subagents brauchen etwa 33 KB. Die CLI übergibt sie deshalb noch einmal
  (`--agents … --resume <id>`), genau dort, wo jeder Job nach einem Neustart vorbeikommt. Verworfen: die Modelle in die Agent-Dateien des Worktrees schreiben. Sie wären dann
  geänderte Dateien im Job.
- **Ein Lead, der arbeitet oder einen Dialog zeigt, wird nie beendet.** Dann hat der Mensch dort schon etwas getippt. Er bekommt die Nachricht, und eine Warnung sagt, wie man ihn später neu startet.
- **Ein kaputtes Board ist kein leeres Board.** Vorher schrieb der nächste Befehl ein leeres darüber. Jetzt gibt es nach jedem Schreiben eine Kopie. Verworfen: `board.json` in git. Es
  ändert sich zu oft, und das Repo wäre ständig dirty.
- **`approve` prüft, dass das Gate an genau diesem Commit grün war.** Das Board wusste es schon (`gatePassed`), nur fragte niemand. Das Ja des Menschen zu `escalate` und `manual check`
  steht darüber. Nachts entscheidet der Manager, und sein Ja zu einem `manual check` braucht das Gate.
- **Ein Lock gehört einem Prozess.** Nach Alter zu gehen war falsch: Ein langsamer Merge verlor seinen Lock an den nächsten Befehl. In einer Sandbox kann niemand den Prozess
  beurteilen, dort gelten weiter 60 s.
- **Der Backlog-Lock umschließt den Board-Lock,** nie umgekehrt, sonst warten zwei Befehle aufeinander. Von Hand kann man die Datei weiter jederzeit ändern.
- **Ein offener Merge wird nie abgebrochen.** `git merge --abort` nach einem Fehlschlag hätte halb gelöste Konflikte weggeworfen.
- **Ein Job, den niemand mehr weckt, wird gemeldet, nicht von selbst gestartet.** Es passiert nur nach einem Absturz oder einer Änderung von Hand. Verworfen: automatisches `go` in der
  Watch, denn sie ändert sonst nichts.

## Die Bremse für Follow-ups (0.42.0, 2026-12-28)

113 von 122 Jobs kamen aus früheren Jobs, rund 76 % der Kosten, in Ketten bis zu 8 Generationen. Der Mensch hat entschieden: Eigene Jobs gibt es nur für belegte Fehler und
Sicherheitsprobleme. Aufräumen, Tests und Scripts warten, bis ein Job die Stelle sowieso anfasst.

- **Der Reviewer vergibt den Tag, die CLI sortiert.** Er hat den Code gerade gesehen und weiß, ob er das Problem belegt hat. Verworfen: nur die Triage-Regeln ändern (der Manager liest
  weiter alles und hat keinen Ort für „nicht jetzt“) und ein Budget pro Feature (es hält auch echte Fehler auf).
- **„Im Code gelesen“ ist kein Beleg.** Ein vermuteter Fehler wartet und behält den Tag `[bug]`, damit der nächste Job sieht, dass ihn niemand gezeigt hat. Der Approver achtet
  auf `[later]`-Einträge, die nach falschem Verhalten klingen.
- **Ein Eintrag ohne Datei geht in die Triage,** denn in der Warteliste fände ihn nie jemand wieder. Bei 925 echten Follow-ups waren das 8 %. Aus demselben Grund findet die CLI eine
  verschobene Datei über ihren Namen.
- **`factory/later.md` ist eine eigene Datei** und kein Abschnitt im Backlog. So kann kein Befehl, der Backlog-Zeilen startet, versehentlich dort zugreifen. Ein Eintrag verfällt nur, wenn
  seine Datei weg ist. Verworfen: Löschen nach Alter.
- **Höchstens 3 kleine Einträge pro Job.** Sonst wächst jeder Job um das, was die Bremse gerade eingespart hat.
- **Ein flaky Schritt zählt nach Jobs.** Einmal flaky kostet weniger als ein Job, dreimal mehr.

## factory brief (0.43.0, 2026-12-28)

Claude Code zeigt höchstens 30.000 Zeichen einer Ausgabe, von einer längeren nur die ersten 2 KB. `architecture.md` hatte 84 und 94 KB. Beim Developer kamen davon 11 % an, beim
Code-Reviewer 6 %. `factory brief` gibt jedem Agent zuerst, was zu seinen Dateien gehört.

- **Auswahl nach Dateinamen, ohne Modell.** Ein Eintrag zählt, wenn er eine Datei des Tasks nennt, auch über Ordner oder Glob. Verworfen: Die Agents lesen alles in Teilen (etwa 40.000
  Tokens pro Agent, und genau diese Anweisung hat nicht funktioniert) und viele kleine Dateien (jemand müsste rund 500 KB Projekttext umschreiben).
- **Nichts wird verschwiegen.** Was nicht passt, steht als Titel mit Zeilennummern da. Nur in Component-Dateien stehen Einträge zu Dateien in anderen Ordnern als eine Zeile je
  Überschrift, sonst brauchte ein Task in project-b im Median 4 Seiten.
- **Seiten mit eigenem Befehl** statt einer langen Ausgabe. Die erste Zeile sagt, dass der Befehl allein laufen soll: Sie bleibt auch sichtbar, wenn die Ausgabe doch gekürzt wird.
- **Die Dateien kommen aus dem Worktree**, in dem der Befehl läuft. So sieht ein Task, was ein früherer Task ergänzt hat.
- **Spec-Writer, Spec-Reviewer und Capability-Planner lesen `architecture.md` ganz.** Sie brauchen den Überblick, und der Spec-Writer hat kein Bash.
- **`factory doctor` gibt nur einen Hinweis** ab 60 KB. Eine große Datei ist kein Fehler, und Aufräumen entscheidet der Mensch.

## Nichts von einer Maschine im Kit (0.44.0, 2026-12-28)

Anlass: Die Factory soll öffentlich werden. `factory init` schrieb absolute Pfade in die committete `.claude/settings.json`. In einem Klon fehlten den Agents damit die Freigaben, und
das Band wurde nicht gefunden.

- **Pfade stehen in `.claude/settings.local.json` des Haupt-Checkouts.** Claude Code liest diese eine Datei auch in jedem Worktree (geprüft mit 2.1.358, mit Gegenprobe). So gilt sie für
  Manager, alle Agents und Sessions, die herdr zurückbringt. Verworfen: `--add-dir` bei jedem Start, denn nach einem Neustart fehlt der Parameter.
- **Ein Klon braucht einmal `factory update`.** `factory doctor` meldet das mit dem Check `folders`, sonst bliebe ein Agent mitten im Job an einer Freigabe hängen.
- **Die Marketplace-Datei des Bands gehört zum Checkout, nicht zum Kit.** Ihr Name hängt vom Pfad ab, weil Claude Code Namen pro User führt. Committet änderte jedes Update auf einer
  anderen Maschine zwei Dateien. Verworfen im Security-Review: den committeten Namen behalten. Dann könnte ein fremder Klon den Namen eines anderen Checkouts tragen, und sein Code
  liefe nach `factory update` in dessen Sessions (nachgestellt).
- **Ein abgeschaltetes Band bleibt aus.** `claude plugin install` würde es bei jedem Update wieder einschalten.
- **Claude Code ab 2.1.211.** Ältere Versionen lesen `settings.local.json` in einem Worktree nicht vom Haupt-Checkout. `factory doctor` prüft das.
- **Logging ist nach `init` aus.** Ein Log enthält alles, was Agents lesen, auch aus `.env`. Das soll man bewusst einschalten.
- **Der Mod `cc-tasks` ist raus.** Er war keine Voraussetzung, stand aber im Prompt des Leads.

## Bug-Jobs (0.45.0, 2026-12-30)

Anlass: Der Manager suchte die Ursache eines gemeldeten Bugs selbst. Seine Vermutung wurde zum Auftrag, niemand prüfte sie, und die Suche füllte den Kontext, den alle Jobs brauchen.

- **Ein eigener Agent beweist die Ursache, bevor jemand den Fix plant.** Der `factory-debugger` stellt den Bug nach, grenzt ihn ein und schaltet ihn mit einem Experiment aus und wieder
  ein. Verworfen: nur eine Regel „der Manager analysiert nicht“ (dann rät der Lead) und ein Skill für den Developer (dann stehen Größe, Spec und Tasks schon fest).
- **Ein normaler Job mit einem Schritt davor**, kein eigener Ablauf. Worktree, Reviews, Gate und Merge bleiben gleich, und es gibt nur eine Stelle für jede Regel.
- **Der Job hält nur an, wenn der Mensch etwas zu entscheiden hat:** Ursache nicht bewiesen, kein Bug, mehrere Wege, oder es war nur die Analyse gewünscht. Ein Halt bei jedem Bug
  hätte die Jobs nachts und bei klaren Fehlern nur aufgehalten.
- **Die CLI prüft die Form, der Reviewer den Inhalt.** `factory go` verlangt ein lesbares Urteil und die Antwort des Menschen (`fixPick` auf dem Board). Ob der Beweis stimmt, kann kein
  Parser sagen; der Code-Reviewer beantwortet dazu drei feste Fragen.
- **Auf dem Board bleibt die Stage `spec`**, nur `lead.json` sagt `diagnose`. So gelten alle Regeln für die Zeit vor `factory go` ohne Änderung.
- **`--fix none` ist ein regulärer Abschluss.** Der Job geht ohne Check und Review durch den Merge, damit die Diagnose in der History landet.
- **Der Typ steht in den herdr-Namen, nicht im hc-Namen.** `hc` kann ein Terminal nicht umbenennen, und `lead-hm126` ist die Adresse für Nachrichten. Am Anfang des Jobs ist der Typ
  unbekannt; dann steht dort nur `Job hm126`, nie eine Vermutung.

## Tests arbeiten im RAM (0.46.0, 2026-12-30)

Anlass: In einem Projekt wurden die Tests seit 0.40.0 immer langsamer. Dasselbe Testprogramm brauchte unter Last auf der Platte 143 statt 48 s, ein anderes 141 statt 71 s. Es legt viele kleine
git-Repos an. Ohne Last ist der Unterschied klein, deshalb fiel er bei 0.40.0 nicht auf.

- **Nur Test-Schritte, nur solange sie laufen.** Voll wurde der RAM vor 0.40.0 durch Builds und Caches der Agents, nicht durch Tests (dort 57 bis 98 MB). Verworfen: `TMPDIR` für alles zurück
  nach `/tmp`.
- **`/dev/shm`, nicht `/tmp`.** `/tmp` ist nicht überall RAM, und dort liegt schon vieles.
- **Im Zweifel die Platte.** Zu wenig Platz, zu wenig Speicher, ein Fehler beim Anlegen: Der Check läuft wie bisher, und das Log nennt den Grund. Der RAM-Ordner beendet nie einen Check.
- **Die CLI lernt aus den letzten 20 Läufen, wer viel schreibt.** Niemand muss etwas einstellen, und nach 20 Läufen auf der Platte bekommt der Schritt eine neue Chance. Verworfen: eine Angabe pro
  Komponente, denn sie wäre geraten und bald veraltet.
- **Ein Schritt darf höchstens 4 GB belegen,** bei weniger als 2 GB freiem Speicher 1 GB. Darüber beendet ihn die CLI, und er läuft auf der Platte noch einmal. Ohne Grenze könnte ein Test, der
  ohne Ende schreibt, die ganze Maschine anhalten: Dateien im RAM gibt kein beendeter Prozess frei. Deshalb reichen 6 GB freier Speicher am Anfang. Verworfen: `minFreeGb` plus 4 GB,
  denn neben den UI-Tests anderer Jobs schwankt der freie Speicher zwischen 7 und 21 GB, und der Gewinn fiele gerade dann weg.
- **systemd gibt jedem User nur 80 % von `/dev/shm`,** und der freie Platz zeigt das nicht an. Die CLI zieht das Fünftel ab, sonst merkt sie nie, dass der RAM voll ist.
- **Zu wenig RAM ist kein flaky Test.** Der Platz wird alle 2 s gemessen, weil ein Test seine Dateien vor dem Ende löschen kann. Aus der Wiederholung auf der Platte wird kein Follow-up.
- **Ein Prozess, der weiterlebt, behält den Ordner,** z. B. der Daemon von Gradle. Ohne den Ordner scheiterten die nächsten Builds. Der Sweep holt ihn später.
  Ausnahme: Nach zu viel RAM geht der Ordner trotzdem, sonst hielte ein Prozess den Speicher ohne Grenze fest.
- **Den Ordner löscht der Check selbst, auch nach einem Signal.** Nach `kill -9` nimmt ihn der nächste Test-Schritt irgendeines Projekts weg. Das geht nach dem Prozess in
  `owner.json`, nicht nach dem Alter. `rmSync` wird nirgends benutzt, denn es löscht auch, was ein Test im Ordner gemountet hat: Im Normalfall löscht das asynchrone `rm` von Node (es
  bricht an einem Mount ab), beim Ende durch ein Signal `rm --one-file-system`.
- **Ein roter Lauf, der mehr als 1 GB hinterlässt, bekommt für den zweiten Lauf die Platte.** Sonst könnten beide zusammen über 4 GB kommen, und einen dritten Lauf gibt es nicht. Ist er dann
  grün, gilt er als flaky, denn am RAM lag es nicht.
- **Der Ordner ist für jeden Schritt neu.** So hält nichts RAM, während ein Check auf den nächsten Slot wartet. Der Preis: Caches in `TMPDIR` (Jest, tsx) sind jedes Mal kalt. Verworfen:
  ein Ordner pro Check.
- **`tempInRam` zählt aus dem Haupt-Checkout,** wie `minFreeGb`: Es geht um die Maschine, nicht um den Code eines Jobs.

## Task-Checks wählen ihre UI-Tests (0.47.0, 2026-12-31)

Anlass: 29 % der Check-Zeit eines Projekts waren UI-Tests in Task-Checks. Ein Task ändert wenige Dateien, sein Check ließ trotzdem alle 131 Specs laufen, 14 bis 20 Minuten. Dazu kamen
Tests, die schon vor dem Task rot waren: Jeder Developer suchte die Ursache neu.

- **Gemessen, nicht geraten.** Chromium sagt, welcher Code in einem Test lief, und die Source Maps führen zu den Dateien. Verworfen: nach Ordnern oder Imports der App zuordnen. Fast alles hängt
  dort über den Einstieg zusammen, und eine Auswahl käme nie zustande.
- **Nur im Check eines Tasks.** Der Check des Jobs und jeder `--full`-Check lassen alles laufen. Eine falsche Auswahl kostet also Zeit, aber kein Fehler kommt damit durch Gate oder Merge.
- **Im Zweifel alles.** Eine Datei, die niemand kennt, ein Stylesheet, eine Config, mehr als 70 % der Tests: Dann läuft die ganze Suite. Ein neuer Test und einer, der noch nie grün war, laufen immer.
- **Ein gekürzter Schritt zählt nur für denselben Task mit derselben Auswahl.** Sonst wäre er im Job-Check grün, ohne dass alle Tests liefen. Er zählt auch nicht für die gemessenen Zeiten: Queues
  richten sich nach der ganzen Suite.
- **Eine Liste ohne Treffer ist bei Playwright grün.** Ohne Liste meldet es einen Fehler, mit `--test-list` nicht. Findet ein grüner Lauf keinen der erwarteten Tests, läuft der Schritt ohne Liste
  noch einmal.
- **Wer rote Tests hinterlässt, steht auf dem Zettel.** `factory task merge` trägt sie mit ihrem Task ein, andere Tasks lassen sie weg. Ein roter Test, den erst der Job-Check findet, wird für
  niemanden weggelassen: Sonst bekäme der Developer, der ihn reparieren soll, einen grünen Check ohne ihn.
- **Parallele Tasks kennen den Code des anderen nicht.** Beim Merge zählt der Check eines Tasks darum nur für Tests, an denen niemand gearbeitet haben kann, den er nicht gesehen hat. Sonst
  verschwindet ein roter Test vom Zettel, oder ein reparierter kommt wieder darauf und ein neuer Fehler bleibt bis zum Job-Check verborgen.
- **Ein Test gehört der Spec, die Playwright lädt,** nicht der Datei, in der `test()` steht. Playwrights Listen brauchen beide Dateien: Fehlt eine, läuft nichts, und der Lauf ist grün.
- **`red-tests.json` und die Aufzeichnungen liegen in JOB, und ein Agent kann sie ändern.** Das genügt, denn sie entscheiden nur über Task-Checks. Kein Gate und kein Merge liest sie; nur die Map des
  Projekts entsteht daraus, und eine falsche Map kann wieder nur Task-Checks verkürzen.
- **Während eines Jobs werden Aufzeichnungen zusammengelegt, nie ersetzt.** Zu viele Dateien an einem Test heißen nur, dass er einmal zu oft läuft.
- **Der Recorder gehört zum Kit, der Aufruf dem Projekt.** Die CLI kann keine Fixture in fremde Tests schreiben. `factory doctor` nennt darum die Zeile fürs Backlog, sobald die UI-Tests lange dauern.
- **Traces nur im zweiten Lauf.** Im ersten bremsen sie jeden Test, gebraucht werden sie nur für einen, der zweimal rot ist.

## Wofür die Check-Zeit draufgeht (0.48.0, 2026-12-31)

Anlass: Die Analysen Ende Dezember brauchten eigene Skripte.

- **`factory checks --spent` statt eines neuen Befehls.** Es ist dieselbe Frage, nur im Rückblick. Es liest die Ergebnisdateien, die es schon gibt, und schreibt keine neuen.
- **`--full`-Checks stehen bei „ran again unchanged“ extra.** Sie wiederholen absichtlich alles: In einem echten Projekt waren das 401 von 440 Minuten. Für `factory doctor` zählen sie darum nicht.
- **Kein Vergleich mit den Tagen davor.** „Slower than before“ war gebaut und kam vor dem Release wieder heraus: Zwischen zwei Wochen ändern sich Code, Tests, Factory und Last zugleich. Eine längere Zeit sagt darum
  nichts über den Grund, auch nicht pro Test gerechnet. „Ran again unchanged“ hat das Problem nicht, denn es zählt nur Läufe auf denselben Dateien.
- **Die Zeit eines Laufs ist die seiner Datei.** Eine Startzeit steht nicht im Ergebnis. Zwei Checks, die sich überschneiden, können darum als Wiederholung zählen, obwohl der zweite nichts wiederverwenden konnte.
- **Der Hinweis in `factory doctor` enthält nur eine Zahl.** Ergebnisdateien kann jeder Agent schreiben, und den Hinweis liest der Manager.

## Ein Budget für den Check eines Tasks (0.48.0, 2026-12-31)

Anlass: In einem Projekt lief in 41 % der aktiven Zeit nur ein Task-Check, und sonst passierte im Job nichts. Zwei lange Testschritte machten 74 % der Check-Zeit aus, und jeder Task ließ sie neu laufen.

- **Nach gemessener Zeit, nicht nach einer Liste.** Eine Liste teurer Tests müsste jemand pflegen. Die Zeiten stehen schon in den Ergebnisdateien, und wächst ein Test, fällt er von selbst aus dem Budget.
- **Das Budget kürzt nur Task-Checks.** Der Check des Jobs und `--full` lassen alles laufen. Ein Fehler fällt also später auf, kommt aber nicht durch Gate oder Merge.
- **Der Preis ist die spätere Meldung.** In der Nachrechnung an echten Checks fielen 229 Läufe weg, und 82 davon waren rot. Darum nennt der Check des Jobs die Tasks, die die roten Dateien geändert haben, und
  `--spent` zählt, wie oft ein weggelassener Schritt danach rot war.
- **Was im letzten Check des Jobs oder desselben Tasks rot war, wird nicht weggelassen.** Sonst bekäme der Developer nach der Reparatur Grün, ohne dass der Test lief, und der Job stünde wieder vor demselben roten Check. Doppelte Zeit
  kostet das selten: Der Check des Jobs übernimmt das grüne Ergebnis, solange sich die Dateien nicht ändern. War nur eine kleine Auswahl der UI-Tests rot, bleibt es bei dieser Auswahl: Sonst liefe nach jedem
  roten Versuch die ganze Suite. Ein ausdrückliches `never` geht vor.
- **Läufe über dem Zeitlimit zählen nicht für die übliche Zeit.** Ein überlasteter Rechner würde sonst einen kurzen Schritt aus jedem Task-Check werfen. Für die Queues zählen sie weiter.
- **Die Einstellung kommt aus dem Haupt-Checkout,** wie die der Queues. Sie gilt damit sofort für laufende Jobs, und kein Branch kann sein eigenes Budget ändern.
- **Die Tasks kommen aus den Merge-Commits, nicht aus dem Plan.** Der Plan sagt, was ein Task ändern sollte. Der Merge sagt, was er geändert hat.

## Checks und Tests in microVMs (0.48.0, 2026-12-31)

Anlass: Derselbe Check brauchte je nach Last ganz verschieden lange, ein Vergleich war nicht möglich. Tests hinterließen Dateien und Prozesse auf dem Rechner. Und das Zeitlimit traf Tests, die nur auf einen Kern warteten.

- **Eine neue VM pro Test-Schritt, aus einem Snapshot.** Verworfen: das Worktree in eine VM einhängen (gemessen 1,5- bis 3-mal langsamer, und die Build-Ordner blieben auf dem Rechner) und eine VM, die für alle Checks
  weiterläuft (Tests stören sich dort wie vorher auf dem Rechner).
- **Nur `src/vm.js` kennt `msb`.** microsandbox ist jung. Ein anderes Werkzeug ersetzt nur dieses Modul.
- **Kein stiller Rückfall auf den Rechner.** Fehlt `msb` oder KVM, endet der Check mit Exit 3. Grün hieße sonst einmal „in der sauberen VM“ und einmal „auf diesem Rechner“.
- **`vm init` schreibt die Einstellung ausgeschaltet.** Sonst stünde ein laufendes Projekt still, solange in der VM ein Werkzeug fehlt. `vm try` zeigt das vorher.
- **`network`, `user` und `env` zählen nur aus main.** Kein Branch öffnet das Netz oder holt eine Variable des Rechners in eine VM. Image, Setup und Start kommen mit dem Code des Jobs. Jede Änderung an `vm` braucht vor dem Merge die
  Freigabe des Menschen, auch solange `vm` aus ist: Danach gilt sie für alle.
- **Ein Worktree kann `vm` nicht selbst abschalten.** Sonst liefe Code auf dem Rechner, der für eine VM gedacht war. Ein Branch, der älter ist als `vm` in main, läuft noch auf dem Rechner und sagt das.
- **`--full` beginnt immer bei der Basis,** nie beim Stand eines Tasks. Vor dem Merge steckt so nichts aus einem früheren Lauf in der VM. Seit 0.48.1 läuft dort auch jedes `setup`: Was ein Setup liest, kann die CLI nicht wissen
  (ein Schema, ein eigenes Skript). Die anderen Checks sparen es, solange Kommando, Manifeste und die im Kommando genannten Dateien gleich sind;
  ihre Ergebnisse zählen deshalb nicht für `--full`. Eine Grenze bleibt: Das Setup läuft auf der Basis, in der das Setup von main schon lief. Macht es etwas nicht mehr, liegt dort noch das Alte. Eine Basis ohne Setups hieße, jeden Merge kalt zu bauen.
- **Der Platz im Pool gehört der VM, nicht dem Kommando (0.48.1).** Ihre Datei nennt ihn. Entfernt `msb` sie nicht, bleibt genau dieser Platz belegt, bis der nächste Check sie wegbekommt oder ihre längste Laufzeit vorbei ist.
- **Ein Stand, der mehr als doppelt so viel Platte braucht wie die Basis, wird nicht weitergebaut (0.48.1).** Jeder Stand behält alles, was in denen vor ihm je geschrieben wurde. Gemessen wird auf dem Rechner, denn in der VM
  sieht die Platte immer gleich voll aus. Gemessen an einem großen Rust-Projekt: 8 Stände, 297 GB in 75 Minuten.
- **Tests laufen nie in der VM, aus der ein Stand gespeichert wird.** Sonst sähe ein Test, was ein anderer hinterlassen hat.
- **Ein Schritt, der versionierte Dateien schreibt, ist rot.** Spätere Schritte wären sonst grün für Code, den das Worktree nicht hat.
- **Drei feste Größen statt freier Zahlen.** Gleiche Größe heißt vergleichbare Zeit. Eine Größe steigt von selbst nur wegen Speicher, nie wegen Tempo.
- **Kein VM-Manager als Dienst.** Der Pool sind Dateien mit einem Lock, wie vorher die Slots. Stirbt ein Prozess, ist sein Platz frei.
- **Niemand hält eine VM, während er auf eine andere wartet.** Sonst könnten zwei Checks einander für immer blockieren.
- **Limit und Budget rechnen in CPU-Zeit und Kernen.** Beides bedeutet damit auf einem schnellen und einem langsamen Rechner dasselbe. Wie viel ein Lauf brauchte, liest die CLI in der VM: Nur dort steht, wie lange er auf einen Kern gewartet hat.
- **Schreiben in der VM wartet nicht auf die Platte des Rechners.** Sonst sind die Kerne fest zugeteilt, die Platte aber nicht: Ein Datenbank-Test, der allein 16 s braucht, lief neben anderen Checks über sein eigenes Limit von 75 s. Die VM wird
  weggeworfen, ein Stromausfall schadet ihr nicht. Nur ein Stand wird vor dem Speichern wirklich geschrieben. Gemessen, je drei Paare gleichzeitig: 42 bis 44 s mit Warten, 19 bis 22 s ohne.
- **Der Runner ist ein Programm, kein Agent.** Teure Tests zu starten braucht kein Urteil. Er läuft zuletzt und macht jedem Check Platz. Das Gate zählt ihn nicht: Es liest nur den Check des Jobs, der seine grünen Ergebnisse übernimmt.
- **Das Archiv aus der VM liest die CLI selbst.** Projektcode hat es geschrieben, und `tar` folgt Links je nach Version anders.
- **Der alte Weg bleibt für Projekte ohne `vm`,** bekommt aber nichts Neues.

## Einstellungen für VMs und der Tab „VMs“ im Band (0.49.0, 2027-01-01)

- **Ein eigener Tab, und er ruft nur Kommandos auf.** Der Settings-Tab ist voll. Was ein Klick kann, geht auch im Terminal, und die Regeln (Grenzen, nur der Manager, ein Commit) stehen nur an einer Stelle.
- **Der Anteil der VMs gehört zum Rechner, nicht zum Projekt.** Alle Projekte teilen sich Kerne, Speicher und Platte. Deshalb steht er in `~/.config/factory/settings.json`. Zwei Drittel der Kerne und die Hälfte des Speichers sind nur noch der Standard.
- **Eine Änderung zählt sofort, auch für Wartende.** Jeder Blick in den Pool liest die Einstellung neu. Laufende VMs behalten ihre Größe. Ist die Datei gerade kaputt, gilt für Wartende der letzte gute Wert.
- **`vm off` gilt auch für offene Jobs.** Wer abschaltet, hat meist ein Problem mit VMs, und die offenen Jobs haben es auch. Ihr Check läuft auf dem Rechner und sagt das. Ein Job, der `vm` selbst einschaltet, behält seine VMs: Sonst ließe sich die Umstellung nicht in einem Job bauen.
- **Kein Schalter für alle Projekte zugleich.** Grün auf dem Rechner und grün in der VM heißen nicht dasselbe. Jedes Projekt entscheidet für sich.
- **Kein Klick stellt das Netz auf `all`.** Damit erreichen Tests das eigene Netz zu Hause oder in der Firma. Das soll niemand aus Versehen einschalten.
- **Speicher wird nicht zweimal versprochen.** Eine neue VM belegt ihren Speicher erst nach und nach, der freie Speicher sieht so lange zu groß aus. Zwei Minuten lang zählt deshalb, was sie bekommen hat.
- **Ein einzelner `factory test` ist nur in dem Platz zuerst dran, der für ihn frei bleibt.** Dieser Platz zählt nicht gegen die Checks. Vorher konnten viele kurze Tests hintereinander einen Job vor dem Merge aufhalten. Ist der Anteil zu klein für einen eigenen Platz, kommt ein Test gleich nach den Jobs vor dem Merge.
- **Podman in der VM** startet ohne `CONTAINER_HOST`: Damit wäre es nur ein Client und hätte keinen Dienst. `/run` liegt in der VM auf der Platte, ein Layer bringt also das alte Socket mit. Darum wird vorher aufgeräumt und gewartet, bis der Dienst antwortet, nicht bis das Socket da ist (0.49.1). `test/vm-real.test.js` prüft es in einer echten VM.
- **Eine volle Platte ist kein roter Test.** Unter der Hälfte dessen, was frei bleiben soll (10 GB, nie unter 5), endet der Lauf mit Exit 3. Auf btrfs zählt dabei auch, was es Dateien schon zugesagt, aber noch nicht verbucht hat (0.49.1, `bytes_may_use` und `bytes_reserved` in `/sys/fs/btrfs`): Während 8 GB geschrieben wurden, zeigte `statfs` erst nichts und nach 30 Sekunden die Hälfte, mit der Zusage stimmte es jede Sekunde. Ein großer Build schreibt in der Zeit viele GB. Verworfen: `Dirty` aus `/proc/meminfo`, es ist ungenauer und zählt auf ext4 doppelt. Vorher räumt jeder Check auch Layer anderer Projekte weg, die niemand benutzt: Sonst füllen ruhende Projekte die Platte für alle.

## Weniger UI-Tests, und nicht für Halbfertiges (0.50.0, 2027-01-01)

- **Was einen UI-Test bekommt, sagt eine Regel an einer Stelle** (`factory/ui-tests.md`). Vorher verlangten mehrere Prompts zusammen sehr viel: jedes sichtbare Verhalten als `[e2e]`, jeder Zustand als Screenshot, alle Themes. In einem Projekt
  waren es so 2.908 UI-Tests, rund 39 % ihrer Zeit entfielen auf Varianten von Größe und Theme. Eine eigene Datei, weil die README sonst über die 30.000 Zeichen käme, ab denen die Ausgabe abgeschnitten wird.
- **Die Regel des Projekts gewinnt, auch wenn sie mehr verlangt.** Die Factory weiß nicht, warum sie da steht.
- **Der UI-Schritt wartet, solange andere Tasks denselben Teil bauen.** Gemessen: 119 von 181 UI-Läufen in Task-Checks kamen zu früh, 65 davon waren rot. Beim letzten Task waren es 2 von 46. Das entscheidet die CLI, nicht der Prompt: Auch der
  Runner muss warten, und den startet kein Agent.
- **Gelesen werden dafür `plan.md` und `lead.json`, die Agents schreiben.** Das ist hier erlaubt: Es kürzt nur den Check eines Tasks, nie einen, den Gate oder Merge lesen. Ist eine Datei nicht lesbar, wartet nichts.
- **Keine Obergrenze für die Zahl der Tests.** Sonst packen Agents zwanzig Fälle in einen Test. `factory merge` nennt die Zahl und den Unterschied. Zeiten vergleicht es nicht: Die hängen auch an der Last des Rechners.
- **Ein Job mit nur einem Task bekommt kein Budget** (mit Staging seit 0.52.0 doch, siehe unten)**.** Der Check des Jobs übernimmt sein grünes Ergebnis, Auslassen würde denselben Lauf nur verschieben.

## Ein kleiner Job, der beim Bauen wächst (0.49.2, 2027-01-01)

- **Wo ein Task gebaut wird, entscheidet sein Start.** Beginnt er in einem Job der Größe S, bleibt er im Job-Worktree, auch wenn der Job danach auf M oder L wächst. Vorher ging die CLI nach der Größe von jetzt und suchte einen Branch, den es nie gab.
- **Das steht im Board (`inJobWorktree`, `taskMerges`), nicht in `lead.json` oder in den Merge-Betreffs.** Davon hängt ab, für welche Dateien der Task geradestehen muss. `JOB/` und Commit-Texte kann jeder Agent schreiben.
- **Eine Datei gilt nur dann als die eines anderen Tasks, wenn dessen Merge sie gebracht hat** und seither kein eigener Commit des Jobs sie geändert hat. Was main oder der Basis-Job dort ändert, zählt nicht als Änderung des Tasks.

## Ein Staging-Branch und Releases (0.51.0, 2027-01-01)

- **Alles wird einmal auf Staging geprüft, nicht in jedem Job.** Vorher lief vor jedem Merge das ganze Projekt. Zwei Jobs, die einzeln grün sind, können zusammen trotzdem rot sein. Deshalb prüft die Factory den Commit, der auf Staging wirklich liegt.
- **Vor dem Merge laufen die berührten Komponenten ganz, nicht nur ausgewählte Tests** (seit 0.52.0 nach Risiko und Modus, siehe unten)**.** So wird Staging selten rot, und ein roter Schritt hat wenige mögliche Ursachen.
- **Nach 10 Merges ohne grünen Check wartet der nächste.** Läuft der Check aus einem anderen Grund (Ende einer Capability, Nacht), mergen die Jobs solange weiter. So ist ein Fehler nie mehr als 10 Merges alt, wenn er auffällt.
- **Ist Staging rot, merged nur eine Reparatur, und die braucht einen Check von allem.** Sonst baut jeder weitere Merge auf einem kaputten Stand auf. Die Factory nimmt keinen Merge selbst zurück: Andere Jobs können schon darauf bauen.
- **Der Check läuft als Programm, nicht als Job.** Er braucht kein Modell. Sein Zustand steht im Board, das nur die CLI schreibt. Die Ergebnisse in `factory/staging/` sind Belege, aus ihnen wird nichts entschieden.
- **Ein Release prüft ganz von vorn.** Kein altes Ergebnis, kein warmer Build, in VMs eine eigene Grundlage: Sonst würde es nur bestätigen, was die Jobs schon gesagt haben. Ist es rot, gilt Staging deshalb nicht als rot. Die Ursache kann auch in den eigenen
  Schritten des Releases liegen, und das sagt erst der Check von Staging.
- **Den Merge macht der Mensch auf GitHub.** Die Factory pusht genau zwei Dinge: den Branch `release/<version>` und den Tag. Beide mit vollem Namen, als fester Commit und nie mit Gewalt. Vor dem Tag vergleicht sie die Dateien auf `main` mit den geprüften.
- **Der Merge kommt nach Staging zurück, ohne eine Datei zu ändern.** Der neue Commit hat genau die Dateien von Staging und beide Vorgänger. Das geht ohne Checkout, stört also keine offenen Änderungen, und es funktioniert auch nach einem Squash-Merge.
- **Jeder Schritt schaut zuerst, ob er schon getan ist.** Ein Release dauert Stunden, dazwischen liegen Neustarts. Nach einem Abbruch geht derselbe Befehl weiter.
- **Der Hook gegen Pushes schützt vor Versehen.** Wirklich sperren kann nur GitHub, und das geht in privaten Repos nicht mit jedem Tarif. `factory doctor` sagt, was fehlt.
- **Ist Staging nachts rot, läuft die Nacht weiter, solange eine Reparatur helfen kann.** Sie endet, wenn zwei Reparaturen nicht geholfen haben, eine auf den Menschen wartet oder der Check gar nicht laufen kann. Der Bericht sagt es. Danach wird Staging noch einmal geprüft.
- **Was der Mensch aus Staging herausnimmt, vergisst die Factory.** Ein roter Commit, den es im Branch nicht mehr gibt, würde sonst für immer blockieren: Kein späterer Commit enthält ihn je.
- **Ein Release gehört zu dem Repo, für das es begonnen wurde.** Die Adresse steht in einer Datei, die alle Worktrees teilen. Ein falsches `git remote set-url` eines Agents darf kein Ziel für einen Push werden.
- **Einen Pull Request aus einem Fork hält die Factory nie für ihren eigenen.** Jeder kann dort einen Branch mit demselben Namen haben. Es zählt nur der aus dem Repo selbst mit genau dem geprüften Commit.

## Modus und Risiko (0.52.0, 2027-01-01)

- **Der Modus sagt auch, wie viel geprüft wird.** Wer selbst auf jeden Job schaut, sieht mehr als ein UI-Test. Deshalb prüfen `manual` und `supervised` vor dem Merge am wenigsten, und die Nacht prüft am meisten, weil niemand hinschaut.
- **Das Risiko rechnet die CLI aus den Dateien des Diffs, kein Agent schätzt es.** Jeder Agent könnte sich sonst einen kürzeren Check geben. Die Regeln kommen aus dem Haupt-Checkout, nie aus dem Branch. Eine gelernte Zahl gibt es nicht: Der Mensch soll an einer
  Zeile sehen, warum ein Check so groß ist.
- **Was im Zweifel ist, wird ganz geprüft.** Eine Datei ohne Komponente, eine geänderte `project.json`, ein Job ohne lesbaren Modus: immer das Strengere.
- **Eine Funktion sagt, was ein Diff braucht** (`src/needs.js`). Check, Gate und Merge fragen dieselbe. Vorher hätte jeder eine eigene Regel gehabt, und ein Job, den der Check durchlässt und der Merge ablehnt, hängt für immer.
- **Was erlaubt ist, hängt nie an einer gemessenen Zeit.** Zeiten ändern sich mit jedem Lauf. Sonst wäre ein Check, der gereicht hat, eine Stunde später zu wenig.
- **Was in einem Job rot war, läuft immer, bis es grün ist.** Sonst könnte ein Check einen bekannten Fehler für Staging liegen lassen.
- **`critical` ersetzt die Pfade des Security-Reviewers.** Der bekommt ab `factory init` fast den ganzen Code, dann wäre fast jeder Job ein hohes Risiko. Solange die Liste fehlt, zählen seine Pfade weiter: Nichts wird von allein lockerer.
- **`shared` trennt „gehört mir“ von „benutze ich“.** Ein Kern-Ordner in den Pfaden von drei Komponenten ließ bei jeder Änderung alle Tests aller drei laufen. Was nur benutzt wird, bekommt im Job die schnellen Tests, den Rest macht Staging.
- **Mit Staging hat auch der einzige Task eines Jobs ein Budget.** Der Check des Jobs ist dort keine Kopie mehr, er richtet sich nach Risiko und Modus. Ohne Budget liefe im Task alles, was der Job gerade Staging überlässt.
- **Der Blick des Menschen kommt vor dem Merge, nicht danach.** Der Lead kennt den Job dann noch. Ein Wunsch ist ein Rework und kein neuer Job. `factory approve` prüft das selbst am Branch, damit kein Agent es vergisst.
- **Wer auf `standard` schaltet, gibt frei, was nur auf seinen Blick wartet.** Was der Approver von Hand geprüft haben will, wartet weiter. Der Text des nächsten Releases nennt, was niemand angesehen hat.
- **Ein strengerer Modus gilt sofort, ein lockerer nur für neue Jobs.** Sonst könnte ein kurzer Wechsel einen Job durchlassen, der in der Nacht gebaut wurde.
- **Staging wird auch geprüft, wenn es still ist.** Nach 30 Minuten ohne Arbeit und mit ausgelassenen Schritten läuft der Check. Dann stört er niemanden, und ein Fehler liegt nicht bis zum zehnten Merge.

## VM-Stände auf einer Platte ohne copy-on-write (0.52.1, 2027-01-02)

Entwickelt und gemessen war alles auf btrfs. Auf ext4 füllte ein Projekt in einer halben Stunde über 300 GB.

- **Ein abgelöster Stand geht sofort, auch wenn ein neuerer aus ihm entstanden ist.** `msb snapshot remove --all` verweigert das, `--checkpoint one --force` nicht: Jeder Stand hat seine eigene Kopie der Platte, der neuere startet weiter (mit dem echten msb 0.8.7 geprüft, `test/vm-real.test.js`). Übrig bleibt eine leere Gruppe, die `--all` danach löscht.
- **Was er mit dem nächsten geteilt hat, zählt ab dann bei diesem** (`passOn`). Sonst würde die Anzeige auf btrfs mit jedem Check kleiner als das, was wirklich belegt ist.
- **Ob eine Kopie Platz kostet, sagt das Dateisystem** (`copiesInFull`), nicht eine Messung: btrfs, XFS, APFS, ZFS und bcachefs teilen, alle anderen gelten als volle Kopie.
- **Vor dem Start muss Platz für die VM und für den Stand sein, den der Check danach speichert** (`startNeeds`). Mit nur einer Kopie begann ein Check, baute minutenlang und scheiterte erst beim Speichern, beim nächsten Versuch genauso. Dazu kommt ein Achtel der Platte für das, was der Build selbst schreibt: Genau weiß das vorher niemand.
- **Jede Kopie wird dort geprüft, wo sie beginnt** (`whileCopying` in `src/vm-disk.js`), nicht nur am Anfang des Checks: Test-VMs laufen nebeneinander, und drei zu je 48 GB füllen jede Reserve. Was gerade geschrieben wird, steht in `copies/` und zählt als belegt. Fehlt Platz, wartet die Kopie, der Reihe nach, bis eine andere VM ihren zurückgibt. Läuft keine, endet der Check mit Exit 3, spätestens nach einer Stunde. Neben anderen VMs lässt eine Kopie den ganzen eingestellten Platz frei, nicht nur die Hälfte: Sonst beendet das Nächste, was eine VM schreibt, alle Läufe.
- **Wer beim Speichern selbst eine VM hält, wartet nicht auf das Ende anderer**, nur auf Kopien, die gerade laufen. Sonst warten zwei aufeinander.
- **Die Kopie zählt auf der Platte mit `~/.microsandbox`**, im Home-Ordner muss nur der eingestellte Platz frei bleiben. Fehlt es nur dort, wird kein Stand gelöscht, denn das gäbe dort nichts frei. Während etwas läuft, zählt die vollere von beiden: Die zweite kann als Datei auf der ersten liegen.
- **Bei Platzmangel geht zuerst, was weder dieser Check noch main braucht und seit einem Tag niemand benutzt hat.** Jede andere Basis mit anderen VM-Einstellungen geht als Letztes: Sonst nehmen sich zwei Jobs bei jedem Check gegenseitig die Basis weg.

### Die Werkzeuge haben eine eigene Schicht (0.52.1, 2027-01-02)

Der Mensch wollte das: Jede neue Basis installierte alles aus `vm.setup` neu, in einem Projekt rund 7 Minuten, obwohl sich dort fast nie etwas ändert.

- **Die Schicht `tools` entsteht nach `vm.setup`, vor `vm.start`.** Eine neue Basis startet davon. Ihr Schlüssel ist Image, `vm.setup` und `vm.diskGb`, nicht `vm.start`: Das läuft ohnehin in jeder VM.
- **Eine Schicht für alles, nicht eine je Befehl.** Je Befehl würde nur das Neue installieren, kostet auf ext4 aber je Befehl eine volle Kopie. Eine neue Basis aus der alten zu bauen spart die zweite Schicht, behält aber alles, was je geschrieben wurde, und wächst ohne Ende.
- **Nach einer Woche werden sie neu installiert, aber nur, wenn niemand wartet** (runner, `factory vm build`). Sonst blieben die Pakete für immer alt. Ein Check nimmt, was da ist.
- **Ein Release nimmt sie nicht.** Dort soll nichts aus einem früheren Lauf in der VM sein, und es zeigt nebenbei, dass `vm.setup` noch geht.
- **Sie sparen nur Zeit,** deshalb gehen sie bei Platzmangel vor jeder Basis, die noch jemand braucht, für sie wird nichts anderes gelöscht, und ohne Platz entsteht die Basis trotzdem.
- **Der runner gibt seinen Platz auch während `vm.setup` her.** Vorher wartete ein Check dort minutenlang. Ist die Schicht einmal gespeichert, geht beim Abbruch nur noch der Build verloren.
- **Der runner lässt dem Check des Jobs den Vortritt und wiederholt nichts.** Solange dieser Check läuft, wartet er: Erst dessen Ergebnis sagt, was übrig ist. Er fragt noch einmal, wenn er seinen Platz hat, denn gewartet hat er oft genau hinter diesem Check. Ein `factory test` im Job zählt nicht dazu, das lässt keinen Schritt für ihn laufen. Auch ein roter Schritt auf denselben Dateien zählt als erledigt, denn den kennt der Lead schon.

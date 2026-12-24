# dsh-evolve-preset

[中文](README.md) | **English**

Evolution mode is an agent mode for DSH that performs better on long tasks and engineering tasks.

It fixes how the model works each turn into four stages: before acting, while working, before replying, and closing out. Before acting, it pins the job down — what this layer must achieve, which principles to follow, which boundaries cannot be crossed, what is only a direction — and lays it out in four lines in front of you, recorded in the task tree. Long tasks therefore stay anchored to their original goal and progress, and you can always see where the work stands and what it serves; on engineering tasks, the rationale, trade-offs, boundaries and acceptance criteria stay in plain view, working to the key principles and closing against gates. The model also builds a lasting profile of your preferences and conventions, and repetitive work settles into plugins and skills. Every reply comes in three blocks: alignment bar, body, closing check.

One package, the whole Evolution mode: the preset itself plus the task tree, profile injection and panel, alignment-bar styling, self-check tools, and the plan-mode entry tool.

## What this one package contains

| Capability | Form | Notes |
| --- | --- | --- |
| The mode | agent preset | persona (four stages) + composition rows + maintenance skill |
| Task tree | tool + sidebar panel | `task-tree` tool, per-turn alignment injection; trees under `$DSH_HOME/task-trees/sessions/` |
| Profile injection | host hook | injects `$DSH_HOME/evolve/user-profile.md` and the task-profile list at session start; ships no profile content |
| Profile panel | settings + sidebar | roster, per-entry editing, structure, settings, raw text |
| Alignment-bar styling | browser half | smaller, dimmer alignment bar and closing check; the body is untouched |
| Self-check tools | tools | `net-clean-check`, `profile-lint`, `gate-check`; `profile-lint` checks every profile entry: anything over 40 characters (list marker excluded, punctuation counted) is marked unusable and listed, so the AI shortens it on the spot; `gate-check` defaults to tool-drafted `entries` and writes the gate result back to the task tree on pass |
| Settings page | settings page + host routes | thinking reminder (start seconds / retry interval / content / on-off), closing-check switch, cross-session query switch, compression-plugin notice; stored in `$DSH_HOME/evolve/evolution-settings.json` |
| Plan-mode entry | tool | `enter_plan_mode`; not registered when the composition has no planMode service |
| Basic terms | host hook | once the dictionary's general layer exists, fills in the evolution-mode term set; adds only missing entries, never overwrites or deletes |

The term dictionary `dsh-term-dict` is a package dependency (requires 0.2.0 or newer) and installs with this package; it is a separate plugin with no auto-mount — enable it on the plugin page to use the `dict` tool and vocabulary checks. Once enabled, every start of this package fills in the evolution-mode terms the general layer is still missing (`assets/basic-terms.md`, 16 entries); existing entries are left untouched and `general.md.bak` is kept. If the dictionary does not exist yet nothing is written — the first build belongs to `dsh-term-dict`.

## Commands

| Command | What it does |
| --- | --- |
| `/task-tree` | Show this session's task tree (where you are, what it serves, what else is open); `--all` lists trees across sessions, `--check` runs the health check |

## Task-tree write guard

Repeated node edits (`align` / `set` / `move` / `drop`) with no new objective (`new` / `add`) in between are throttled: the 1st and 2nd pass; the **3rd is refused with a hint**; the 4th passes with a hint, the 5th is refused, the 6th passes with a hint — odd attempts are refused, even ones pass. Creating a new objective (`new` or `add`) resets the counter.

## How gates close

- **Tool-drafted by default**: the model calls `gate-check` with per-section conclusions and evidence (`entries=[{no, conclusion, evid}]`) instead of writing the file by hand. `stage=open` submits sections ①–③ at the start (not all passing is expected), and `stage=close` submits ④–⑤ or rejected sections at wrap-up, merging into the same round document.
- **Pass and cleanup**: the tool renders and validates with one shared rule set (by default ≥10 non-space characters per conclusion, a valid `EVID` pointer, bounded `SKIP` count). On a full pass it writes the gate verdict into the current task-tree node, deletes the round document, and returns the final alignment block with the `关卡` line ready to paste. On a partial pass the document stays and failing sections are listed for resubmission.
- **Staleness**: changing the four alignment items or switching target node clears the old gate verdict; a new `stage=open` also clears the previous verdict and older same-template documents. The manual `init` / hand-edit / validate path, `align` with `gate`, and `clean=true` remain available.
- **Templates**: the package bundles `assets/gate-templates/evolution.json` (5 sections). Dropping `$DSH_HOME/gate/templates/<name>.json` with the same name overrides only the specified threshold fields; a new name adds a custom template. `templateFile` points at a template JSON directly, and `templateAction=list/get/put/remove` manages user templates.

## Settings page

"Settings → 进化模式" contains:

- **Thinking reminder**: start seconds (5–600, default 40), retry interval (5–120, default 10), content (goal line only / full alignment bar, default goal line only), and an on-off switch. When the time comes it hands over the current alignment draft — in goal-line mode it goes out even before a goal is written, reading “(not written yet)”; the full alignment bar still needs a goal, with missing items reading “none”.
- **Closing check**: when off, replies carry only the alignment bar and body; the five checks are skipped and the third block does not appear. Turning it back on restores the block.
- **Rendering of the alignment bar and closing check**: when off, neither block stays a block — the plugin drops the quote block and bold run-in labels in the render layer, so the content shows up as ordinary body text in both the client and the session archive, nothing lost; the thinking reminder no longer inserts an alignment draft.
- **Cross-session query**: when off, the session search / dump / recover tools are refused.
- **Compression-plugin notice**: shows once on load (plus a banner on the settings page) when `billion-context` is installed and running.

Changes on the settings page are saved immediately — no Save button.

Settings live in `$DSH_HOME/evolve/evolution-settings.json`; notice state in `$DSH_HOME/evolve/billion-context-notice.json`.

## Install

```sh
dsh plugin --profile desktop add dsh-evolve-preset
```

Restart DSH, then pick "进化模式" in Settings → Modes.

Requires DSH >= 0.3.0-rc.2 (same as `engines.dsh`): the preset composition is aligned with that host release.

From the repository instead of npm:

```sh
git clone https://github.com/taoziliyouchong/dsh-evolve-preset
cd dsh-evolve-preset
node scripts/install.mjs --profile desktop
```

## Upgrading from 0.1.x

0.1.x shipped each capability as its own package. 0.2.0 merges everything into this package, so remove the old companion packages first or every capability mounts twice:

```sh
dsh plugin --profile desktop remove dsh-task-tree dsh-profile-inject dsh-profile-panel dsh-chat-density dsh-check dsh-plan-enter
dsh plugin --profile desktop add dsh-evolve-preset
```

Keep `dsh-term-dict`: it is a dependency, not a duplicate.

## Layout

- `index.js` — host entry: one apply mounts the seven capabilities under `host/`; a failing module does not take the package down
- `host/` — host implementations (basic-terms, task-tree, profile-inject, profile-panel, chat-density, check, plan-enter)
- `lib/client.js` — browser half: one entry hosting three UIs
- `cordis.patch.yml` — preset declaration, composition rows, this package's host row
- `skills/` — `evolve-maintenance` and `task-tree-workflow`
- `assets/` — the three self-check scripts, the bundled gate template `gate-templates/evolution.json` and the basic term set `basic-terms.md`

## Known limits

- After the merge you cannot disable one capability on its own; keep 0.1.x if you need that.
- A failing host hook logs one `[dsh-evolve-preset] <module> 未挂上` line and the rest still mount.
- The persona is about ten thousand characters read in full by every new session.
- Two closing items ("induction", "vocabulary") rely on `dsh-session-search` and `dsh-term-dict`; without them the model writes "none".

## Feedback

Open an issue: https://github.com/taoziliyouchong/dsh-evolve-preset/issues

## License

MIT

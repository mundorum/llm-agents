# Design decisions

Why the system is the way it is. Newest last. Add an entry whenever a change makes a non-obvious choice. Each entry gives the decision, the reason, and what was rejected.

## 2.0 refactor (2026-12)

1. **UI stack aligned with Mundorum noid.** Vue 3 global build, Tabler icons, marked + DOMPurify, platform `tokens.css` palette, Outfit, Lora and JetBrains Mono fonts. This replaced 1.x React + in-browser Babel + Tailwind. *Why*: this app is meant to be integrated with the Mundorum platform's noid (`~/git/mundorum/platform/noid`), and the user decided **this project adopts noid's choices, not the reverse**. Identical stacks make merging cheap; no build step. When noid or the platform `server/static/common/tokens.css` changes, re-check the alignment (`static/tokens.css` is a copy).
2. **Vue delimiters `[[ ]]`.** *Why*: prompt injection moved to `{{x}}`, and placeholders in the UI must render literally.
3. **Prompt injection `{{x}}`, single pass, unknown names kept.** *Why*: `{x}` clashed with JSON and Prolog in prompts. A single pass means injected content (e.g. a data source containing `{{secret}}`) is never expanded again. 1.x files are migrated only for names that were real placeholders.
4. **One stack of rows instead of a "horizontal split" block.** A row holds 1 or 2 blocks; drop zones decide before, after, beside or swap. *Rejected*: a split container block. It can end up empty or nested and needs its own drag rules.
5. **Agent kind separated from model.** `kind` = model|sql|prolog|ner2prolog; models come from an environment list (internal or external). *Why*: SQL, Prolog and NER→Prolog are not models. The server keeps the 1.x fallbacks so old requests and files still run.
6. **Model list per browser** (localStorage, defaults from `default_models.json`). *Why*: the app has no login, so a shared server-side list could be edited by anyone for everyone.
7. **External models through an OpenAI-compatible gateway** mirroring the platform's `llm_gateway` (VP Studio). Keys come from files (`secrets/`, `/run/secrets`), and also from `<PROVIDER>_API_KEY` env vars because HF Spaces exposes secrets that way. Keys never reach the browser. *Risk accepted*: anyone who can open a deployment with keys can spend the credit; this is documented in secrets/README.md.
8. **Config identity = version identity.** Each version has its own 32-hex id (the storage key), with `previousVersion`/`nextVersion` links. *Why*: versions are full independent configs; a package is rebuilt by following links. Branching from an old version is allowed, with a warning.
9. **Local storage for Save/Load; files for Import/Export.** Autosave on runs, config switches and page exit (`beforeunload`, `pagehide`, `visibilitychange`). Local storage writes are synchronous, so saving on exit works. Results and last messages are saved with the config, so single-agent runs can reuse earlier inputs.
10. **Single-agent run uses the last message on its subscribe topic.** Its output reaches views and passive data sources, but no other agent. *Why*: lets you re-run one step of a pipeline without re-running everything.
11. **Version controls and metadata editing in both modes**; the environment screen in development mode only.
12. **The UI sends an empty `user_question`** (as in 1.x), so START carries "System initialized" and `{{question}}` is empty. The server still supports a question. *Open*: add a question field if a use case needs it.

## After 2.0

13. **New version stores the in-memory state** (2026-12-08). `createVersion` writes the previous version straight from memory. *Why*: saving and then reading back could pick up a stale stored copy (another tab, or a skipped write).
14. **User Mode** is the name for development mode switched off (2026-12-08). Presentation choices (textual Raw/Markdown) are set in Development Mode and applied silently in User Mode. `?mode=user` added; `?mode=final` kept.
15. **In-page confirmation instead of `window.confirm`** (2026-12-08). *Why*: the HF Space runs in an iframe whose sandbox may lack `allow-modals`, where `confirm()` returns false silently and deletion or replacement would never happen.
16. **An untouched New Config is never autosaved** (2026-12-08). Only *Save Config* stores it, and *New version* is disabled for it. *Why*: avoid filling local storage with empty `Config <date>` entries. A reload after an untouched New Config reopens the last saved config.
17. **Tests live in the repo** (`tests/`, 2026-12-08), run by `tests/run_all.sh` against a throwaway server with no API keys. *Why*: future changes need regression checks that do not depend on a past session.

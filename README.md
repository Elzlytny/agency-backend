# Vektor Software Agency — Backend Core

Modular Monolith backend powering the **Client Dashboard** (`agency-dashboard`) and **Agency Control Center** (`agency-control-center`), featuring SQLite WAL persistence, a 10-agent specialized workforce, sandboxed workspace tool execution, an asynchronous Execution Engine, an LLM Gateway (OpenAI, Google Gemini, and deterministic local mock execution), and authenticated voice messaging/WebSocket support.

---

## Architecture Overview

- **Modular Monolith (`src/modules/`):**
  - `auth/` — Scrypt password hashing, SHA-256 hashed HttpOnly session cookies + Bearer tokens, password reset tokens, role guards (`client`, `owner`), and strict client/project isolation (`requireProjectAccess`).
  - `projects/` — Client project onboarding, requirements & deliverable approvals, file downloads, and revision requests.
  - `conversations/` & `voice/` — Persistent text threads, multipart audio upload/streaming (`multer`), Business Analyst AI onboarding & clarification, and `/ws/voice` WebSocket live voice channel.
  - `agents/` — The 10 permanent specialized agents (`Agency Orchestrator`, `Business Analyst`, `Project Manager`, `Software Architect`, `UI/UX Designer`, `Frontend Developer`, `Backend Developer`, `Database Engineer`, `QA Engineer`, `DevOps Engineer`) with per-agent LLM configs and tool allowlists.
  - `orchestrator/` — Conditional specialist selection, targeted revision task routing, and automatic QA-failure bugfix + retest routing.
  - `planning/` — Project Manager sprints, milestones, dependency-ordered tasks, and progress calculation.
  - `runtime/` — Isolated per-project workspaces (`storage/workspaces/<projectId>`), path-traversal defense, command allowlisting, and tool execution logging.
  - `engine/` — Persistent background worker (`EMBEDDED_WORKER=true` or standalone `npm run worker`) with atomic task claiming, dependency checks, timeouts, retries, cancellation, and startup crash recovery.
  - `llm/` — OpenAI + Google Gemini + Mock Gateway with capability checks, retries, token accounting, estimated cost calculation, and AES-256-GCM encrypted API keys at rest.
  - `owner/` — Owner-only endpoints for workforce configuration, provider keys, Execution Center, usage analytics, and security audit logs.

---

## Quick Start

```bash
npm install
cp .env.example .env
npm run migrate
npm run seed
npm run dev
```

Server listens on `http://127.0.0.1:4000`.

### Seeded Development Accounts

- **Agency Owner:** `owner@vektor.studio` / `VektorOwner2026!`
- **Demo Client:** `elena.vance@meridianfin.io` / `meridian-demo-2026`

### Commands

```bash
npm run dev          # Start API server + embedded background execution worker
npm run worker       # Run standalone background execution worker
npm run migrate      # Apply SQL migrations
npm run seed         # Seed permanent agents, providers, owner, and sample projects
npm run typecheck    # Run TypeScript check
npm run build        # Compile production output to dist/
npm test             # Run Vitest + Supertest integration, security, and lifecycle tests
```

---

## Production & Docker Notes

- Use `docker compose up --build -d` to run `agency-api` and a dedicated `agency-worker` sharing a persistent `/app/storage` volume.
- Set strong random values for `SESSION_SECRET` and `ENCRYPTION_KEY`, and configure `OPENAI_API_KEY` / `GEMINI_API_KEY` via `.env` or the Control Center UI.
- Health endpoints: `GET /api/health` and `GET /api/ready`.
